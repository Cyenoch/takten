import type { App, WorldRef } from "@takten/core";
import type { Vec3 } from "@takten/math";
import {
  isVisualPointRef,
  projectUnclipped3D,
  requireView2D,
  sameViewRef,
  type View,
  type View2D,
  type View3D,
  type ViewRef,
  type VisualPoint,
} from "@takten/render";
import { onCleanup } from "@takten/signals";
import { easings } from "@takten/tween";

import { bindBox, type BoxProps } from "../box";
import { toRgbNumber } from "../color";
import { createNode } from "../create";
import { toLocal } from "../geometry";
import type { Label, UiNode } from "../node";
import { resolveColor, type Color } from "../style";
import type { Theme } from "../theme";

/** How one kind of number looks and moves. Lengths are UI units, times seconds. */
export interface NumberLook {
  readonly color: Color;
  readonly fontSize: number;
  readonly duration: number;
  /** How much larger it starts; it is back to its size after `SETTLE` seconds. */
  readonly pop: number;
  readonly rise: number;
  /** Relative retention priority when the pool is full (higher stays longer). */
  readonly priority?: number;
}

const LOOKS = {
  normal: { color: "#ffffff", fontSize: 18, duration: 0.6, pop: 1.3, rise: 36, priority: 0 },
  strong: { color: "#ffd23c", fontSize: 28, duration: 0.9, pop: 1.7, rise: 44, priority: 1 },
  heal: { color: "#7ee081", fontSize: 18, duration: 0.7, pop: 1.2, rise: 36, priority: 0 },
} as const satisfies Record<string, NumberLook>;

const SETTLE = 0.08;
/** The last part of its time in which it fades. */
const FADE = 0.35;
/** Hits are put together for at most this long, so that steady fire still gives a number now and then. */
const MERGE_FOR = 0.5;
const OUTLINE = 2;
const MAX_RETIREMENT_LOG = 32;
/** Where else it can go, in sizes of the number. */
const SPOTS = [
  [0, 0],
  [0.75, -0.35],
  [-0.75, -0.35],
  [0, -0.9],
  [1.1, 0.5],
  [-1.1, 0.5],
  [0.8, -1.2],
  [-0.8, -1.2],
] as const;

export interface FloatingNumbersOptions<K extends string> {
  /** More looks, or others for `normal`, `strong` and `heal`. */
  readonly looks?: Readonly<Record<K, NumberLook>>;
  /** Most numbers at a time, default 48. A new one takes the place of the least important. */
  readonly max?: number;
  /** Hits on one target within this many seconds become one number. Default 0.1; 0 shows each. */
  readonly merge?: number;
  readonly format?: (value: number) => string;
  /** All that `format` can write. Default `0123456789+-.,%×!`. */
  readonly characters?: string;
  /** Poses per second, for a hand-drawn look. Default: every frame. */
  readonly fps?: number;
}

export interface FloatingNumber<K extends string> {
  readonly value: number;
  /** In the world. It stays there while the camera moves. */
  readonly x: number;
  readonly y: number;
  /** Default "normal". */
  readonly look?: K;
  /** What was hit. Without it, nothing is merged. */
  readonly target?: number | string;
}

export interface FloatingNumber3D<K extends string> {
  readonly space: "3d";
  /** Displayed point captured at event delivery and reprojected each frame. */
  readonly at: VisualPoint;
  readonly value: number;
  /** Default "normal". */
  readonly look?: K;
  /** Full World-tagged generational target identity for merge windows; omit to keep distinct. */
  readonly target?: WorldRef;
  /** Complete view identity (World, full camera entity ID, seat, optional destination). */
  readonly view: ViewRef;
  /** Caller-supplied occurrence ID deduplicated per `(timeline, view, occurrence)`. */
  readonly occurrence: string | number;
}

export interface FloatingNumberRetirement {
  readonly action: "evicted" | "rejected";
  readonly reason: "lower-priority" | "oldest-equal-priority" | "below-pool-priority";
  readonly incomingLook: string;
  readonly incomingPriority: number;
  readonly incomingOccurrence?: string | number;
  readonly incomingView?: ViewRef;
  readonly victimLook?: string;
  readonly victimPriority?: number;
  readonly victimOccurrence?: string | number;
  readonly victimView?: ViewRef;
  readonly victimBorn?: number;
}

export interface InspectedFloatingNumberItem {
  readonly space: "2d" | "3d";
  readonly text: string;
  readonly value: number;
  readonly look: string;
  readonly priority: number;
  readonly visible: boolean;
  readonly x: number;
  readonly y: number;
  readonly worldX: number;
  readonly worldY: number;
  readonly worldZ: number;
  readonly view?: ViewRef;
  readonly target?: WorldRef | number | string;
  readonly occurrence?: string | number;
}

export interface InspectedFloatingNumbers {
  readonly max: number;
  readonly active: number;
  readonly visible: number;
  readonly items: readonly InspectedFloatingNumberItem[];
  readonly retirements: readonly FloatingNumberRetirement[];
}

interface Item extends Label {
  /** Still alive in the pool (`age < duration`); may be temporarily `visible: false` when offscreen in 3D. */
  active: boolean;
  is3D: boolean;
  delivery: App["onceDelivery"];
  /** Has a new value, or also needs a place. Both wait for the frame, as many hits are pushed out before it. */
  pending: "value" | "place" | undefined;
  value: number;
  lookName: string;
  look: NumberLook;
  target: number | string | undefined;
  targetRef: WorldRef | undefined;
  viewRef: ViewRef | undefined;
  occurrence: string | number | undefined;
  worldX: number;
  worldY: number;
  worldZ: number;
  baseX: number;
  baseY: number;
  spotX: number;
  spotY: number;
  width: number;
  height: number;
  born: number;
  last: number;
  seq: number;
}

function viewKey(ref: ViewRef): string {
  return `${ref.world}:${ref.entity}:${ref.seat}:${ref.destination ?? "canvas"}`;
}

function occurrenceKey(ref: ViewRef, occurrence: string | number): string {
  return `${viewKey(ref)}\0${typeof occurrence}:${String(occurrence)}`;
}

/**
 * A pool of numbers that jump out of what was hit. Fill it from `app.onceEvent`, so that a rollback does not show one
 * twice. Nothing is made or laid out per hit.
 */
export class FloatingNumbers<K extends string = never> {
  private readonly looks: Readonly<Record<string, NumberLook>>;
  private readonly items: Item[] = [];
  private readonly max: number;
  private readonly merge: number;
  private readonly fps: number;
  private readonly format: (value: number) => string;
  private readonly characters: string;
  private readonly occurrenceWindow: number;
  private readonly occurrenceCap: number;
  private readonly seenOccurrences = new Map<string, number>();
  private readonly retirements: FloatingNumberRetirement[] = [];
  /** Width of a digit, in font sizes. */
  private digit = 0.6;
  private node: UiNode | undefined;
  private theme: Theme | undefined;
  private textVersion = -1;
  private timelineId = "";
  private restoreCount = 0;
  private time = 0;
  private zoom = 1;
  private count = 0;

  constructor(options: FloatingNumbersOptions<K> = {}) {
    this.looks = { ...LOOKS, ...options.looks };
    this.max = options.max ?? 48;
    this.merge = options.merge ?? 0.1;
    this.fps = options.fps ?? 0;
    this.characters = options.characters ?? "0123456789+-.,%×!";
    this.format = options.format ?? ((value) => String(Math.round(value)));
    let maxDuration = 1;
    for (const look of Object.values(this.looks)) {
      if (look.duration > maxDuration) maxDuration = look.duration;
    }
    this.occurrenceWindow = Math.max(5, maxDuration * 4);
    this.occurrenceCap = Math.max(256, this.max * 16);
  }

  /** Numbers currently visible on the screen. */
  get size(): number {
    let n = 0;
    for (const item of this.items) if (item.visible) n++;
    return n;
  }

  /** Numbers currently alive in the pool (including temporarily offscreen 3D items). */
  get activeSize(): number {
    let n = 0;
    for (const item of this.items) if (item.active) n++;
    return n;
  }

  add(hit: FloatingNumber<K | keyof typeof LOOKS>): void {
    if (!this.node) throw new Error("[ui] mount FloatingNumberLayer before adding numbers");
    this.syncTimeline();
    const { value, target, look: name = "normal" } = hit;
    const look = this.looks[name];
    if (!look) throw new Error(`[ui] floating numbers have no look "${name}"`);
    const same = target === undefined ? undefined : this.mergeable2D(target, look);
    if (same) {
      same.value += value;
      same.last = this.time;
      same.pending ??= "value";
      return;
    }
    const item = this.free2D(value, name, look);
    if (!item) return;
    item.delivery = this.node.ui.services.onceDelivery?.();
    item.is3D = false;
    item.active = true;
    item.value = value;
    item.lookName = name;
    item.look = look;
    item.target = target;
    item.targetRef = undefined;
    item.viewRef = undefined;
    item.occurrence = undefined;
    item.worldX = hit.x;
    item.worldY = hit.y;
    item.worldZ = 0;
    item.baseX = 0;
    item.baseY = 0;
    item.born = this.time;
    item.last = this.time;
    item.spotX = 0;
    item.spotY = 0;
    item.visible = true;
    item.seq = this.count++;
    item.order = look.fontSize * 1e6 + item.seq;
    item.pending = "place";
  }

  push3D(hit: FloatingNumber3D<K | keyof typeof LOOKS>): void {
    if (!this.node) throw new Error("[ui] mount FloatingNumberLayer before adding numbers");
    this.syncTimeline();
    const { value, target, look: name = "normal", view, occurrence } = hit;
    const look = this.looks[name];
    if (!look) throw new Error(`[ui] floating numbers have no look "${name}"`);
    if (!Number.isFinite(value)) return;

    const worldPt = this.resolvePoint3D(hit.at);
    if (!worldPt) return;

    this.pruneOccurrences();
    const occKey = occurrenceKey(view, occurrence);
    if (this.seenOccurrences.has(occKey)) return;
    this.seenOccurrences.set(occKey, this.time);
    if (this.seenOccurrences.size > this.occurrenceCap) {
      const oldest = this.seenOccurrences.keys().next().value;
      if (oldest !== undefined) this.seenOccurrences.delete(oldest);
    }

    const same = target === undefined ? undefined : this.mergeable3D(view, target, name, look);
    if (same) {
      same.value += value;
      same.last = this.time;
      same.pending ??= "value";
      return;
    }

    const item = this.free3D(name, look, view, occurrence);
    if (!item) return;
    item.delivery = this.node.ui.services.onceDelivery?.();
    item.is3D = true;
    item.active = true;
    item.value = value;
    item.lookName = name;
    item.look = look;
    item.target = undefined;
    item.targetRef = target ? { world: target.world, entity: target.entity } : undefined;
    item.viewRef =
      view.destination === undefined
        ? { world: view.world, entity: view.entity, seat: view.seat }
        : {
            world: view.world,
            entity: view.entity,
            seat: view.seat,
            destination: view.destination,
          };
    item.occurrence = occurrence;
    item.worldX = worldPt.x;
    item.worldY = worldPt.y;
    item.worldZ = worldPt.z;
    item.baseX = 0;
    item.baseY = 0;
    item.born = this.time;
    item.last = this.time;
    item.spotX = 0;
    item.spotY = 0;
    item.visible = false;
    item.seq = this.count++;
    item.order = look.fontSize * 1e6 + item.seq;
    item.pending = "place";
  }

  clear(): void {
    for (const item of this.items) {
      item.active = false;
      item.visible = false;
      item.pending = undefined;
    }
  }

  /** Clears pool entries and occurrence deduplication state after a timeline rewind or restore. */
  clearTimeline(): void {
    this.clear();
    this.seenOccurrences.clear();
    this.retirements.length = 0;
    if (this.node) this.timelineId = this.node.ui.timelineId;
  }

  /** Inspects active entries, visibility, captured world coordinates, and priority retirement decisions. */
  inspect(): InspectedFloatingNumbers {
    const activeItems: InspectedFloatingNumberItem[] = [];
    let visible = 0;
    for (const item of this.items) {
      if (!item.active) continue;
      if (item.visible) visible++;
      activeItems.push({
        space: item.is3D ? "3d" : "2d",
        text: item.pending ? this.format(item.value) : item.text,
        value: item.value,
        look: item.lookName,
        priority: item.look.priority ?? 0,
        visible: item.visible,
        x: item.x,
        y: item.y,
        worldX: item.worldX,
        worldY: item.worldY,
        worldZ: item.worldZ,
        ...(item.viewRef !== undefined && { view: item.viewRef }),
        ...(item.targetRef !== undefined
          ? { target: item.targetRef }
          : item.target !== undefined
            ? { target: item.target }
            : {}),
        ...(item.occurrence !== undefined && { occurrence: item.occurrence }),
      });
    }
    return {
      max: this.max,
      active: activeItems.length,
      visible,
      items: activeItems,
      retirements: [...this.retirements],
    };
  }

  /** @internal */
  attach(node: UiNode): void {
    if (this.node) {
      throw new Error("[ui] these floating numbers are already mounted");
    }
    this.node = node;
    this.timelineId = node.ui.timelineId;
    this.restoreCount = node.ui.services.restoreCount?.() ?? 0;
    this.describe(node);
  }

  /** @internal Its clock stands still now, so what is there would come back later. */
  detach(): void {
    this.node = undefined;
    this.clear();
    this.seenOccurrences.clear();
    this.retirements.length = 0;
  }

  private syncTimeline(): void {
    const node = this.node;
    if (!node) return;
    const current = node.ui.timelineId;
    const restoreCount = node.ui.services.restoreCount?.() ?? 0;
    if (current !== this.timelineId || restoreCount !== this.restoreCount) {
      const stepIndex = node.ui.services.stepIndex?.() ?? 0;
      this.seenOccurrences.clear();
      for (const item of this.items) {
        if (
          current === this.timelineId &&
          item.active &&
          item.delivery?.live &&
          item.delivery.step < stepIndex
        ) {
          if (item.viewRef && item.occurrence !== undefined)
            this.seenOccurrences.set(occurrenceKey(item.viewRef, item.occurrence), item.last);
          continue;
        }
        item.active = false;
        item.visible = false;
        item.pending = undefined;
      }
      this.timelineId = current;
      this.restoreCount = restoreCount;
      this.retirements.length = 0;
    }
  }

  private pruneOccurrences(): void {
    const cutoff = this.time - this.occurrenceWindow;
    for (const [key, recordedAt] of this.seenOccurrences) {
      if (recordedAt < cutoff) this.seenOccurrences.delete(key);
      else break;
    }
  }

  private resolvePoint3D(point: VisualPoint): Vec3 | undefined {
    const node = this.node;
    if (node?.ui.services.resolvePoint3D) {
      return node.ui.services.resolvePoint3D(point);
    }
    if (isVisualPointRef(point)) return undefined;
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y) || !Number.isFinite(point.z)) {
      return undefined;
    }
    return point;
  }

  private resolveView3D(ref: ViewRef, fallbackView: View | undefined): View3D | undefined {
    const node = this.node;
    if (!node) return undefined;
    if (node.ui.services.resolveView) {
      const resolved = node.ui.services.resolveView(ref);
      return resolved?.kind === "3d" ? resolved : undefined;
    }
    const matches = (view: View | undefined): view is View3D =>
      view !== undefined &&
      view.kind === "3d" &&
      view.camera === ref.entity &&
      (view.seat ?? 0) === ref.seat;
    if (ref.destination === undefined) {
      if (matches(fallbackView)) return fallbackView;
      const views = node.ui.services.views?.();
      if (views) {
        for (const view of views) {
          if (matches(view)) return view;
        }
      }
    }
    return undefined;
  }

  /** What the renderer needs to make the characters. */
  private describe(node: UiNode): void {
    this.theme = node.theme.current();
    this.textVersion = node.ui.text.version;
    const { font } = this.theme;
    const styleOf = (size: number) => ({ font, size, lineHeight: 1, weight: "bold" }) as const;
    this.digit = node.ui.text.layout("0", styleOf(100)).width / 100;
    node.labels = {
      items: this.items,
      characters: this.characters,
      fonts: Object.values(this.looks).map((look) => ({
        style: styleOf(look.fontSize),
        outlineWidth: OUTLINE,
        outlineColor: 0x000000,
      })),
    };
  }

  /** @internal Once per frame. */
  update(dt: number, view: View | undefined): void {
    const node = this.node as UiNode;
    this.syncTimeline();
    const { scale } = node.ui.viewport.peek();
    let has2D = false;
    for (const item of this.items) {
      if (item.active && !item.is3D) {
        has2D = true;
        break;
      }
    }
    let view2: View2D | undefined;
    let origin = { x: 0, y: 0 };
    if (has2D) {
      view2 = requireView2D(view ?? node.ui.services.mainView());
      const { a, b } = view2.matrix;
      this.zoom = Math.hypot(a, b) / scale;
      origin = toLocal(node, 0, 0);
    }

    const theme = node.theme.current();
    if (theme !== this.theme || node.ui.text.version !== this.textVersion) this.describe(node);
    const looks = Object.values(this.looks);
    const colors = looks.map((look) => toRgbNumber(resolveColor(look.color, theme)));

    // First expire finished entries and project active 3D entries so spot placement knows screen coordinates.
    for (const item of this.items) {
      if (!item.active) continue;
      const age = this.step(this.time - item.last);
      if (age >= item.look.duration) {
        item.active = false;
        item.visible = false;
        item.pending = undefined;
        continue;
      }
      if (item.is3D) {
        const through = item.viewRef ? this.resolveView3D(item.viewRef, view) : undefined;
        if (!through || !(scale > 0 && Number.isFinite(scale))) {
          item.visible = false;
          continue;
        }
        const proj = projectUnclipped3D(through, {
          x: item.worldX,
          y: item.worldY,
          z: item.worldZ,
        });
        if (proj.kind !== "inside") {
          item.visible = false;
          continue;
        }
        const local = toLocal(node, proj.x / scale, proj.y / scale);
        if (!Number.isFinite(local.x) || !Number.isFinite(local.y)) {
          item.visible = false;
          continue;
        }
        item.baseX = local.x;
        item.baseY = local.y;
        item.visible = true;
      } else {
        item.visible = true;
      }
    }

    // Format and find non-overlapping spots for pending items.
    for (const item of this.items) {
      if (!item.active || !item.pending) continue;
      item.font = looks.indexOf(item.look);
      item.color = colors[item.font] as number;
      this.write(item);
      if (item.pending === "place") {
        if (item.visible) {
          this.findSpot(item);
          item.pending = undefined;
        }
      } else {
        item.pending = undefined;
      }
    }

    // Apply pose (pop, fade, rise, world/screen anchor).
    for (const item of this.items) {
      if (!item.active || !item.visible) continue;
      const { look } = item;
      const age = this.step(this.time - item.last);
      const settled = Math.min(1, age / SETTLE);
      item.scale = look.pop + (1 - look.pop) * settled;
      item.alpha = Math.min(1, (look.duration - age) / (look.duration * FADE));
      const risen = Math.min(1, this.step(this.time - item.born) / look.duration);
      const riseOffset = easings.cubicOut(risen) * look.rise;
      if (item.is3D) {
        item.x = item.baseX + item.spotX;
        item.y = item.baseY + item.spotY - riseOffset;
      } else {
        const { a, b, c, d, tx, ty } = (view2 as View2D).matrix;
        const { worldX: x, worldY: y } = item;
        item.x = origin.x + (a * x + c * y + tx) / scale + item.spotX;
        item.y = origin.y + (b * x + d * y + ty) / scale + item.spotY - riseOffset;
      }
    }

    // Afterwards, so that a new number is first drawn at its full pop.
    this.time += dt;
    this.pruneOccurrences();
  }

  private step(t: number): number {
    return this.fps > 0 ? Math.floor(t * this.fps + 1e-6) / this.fps : t;
  }

  private mergeable2D(target: number | string, look: NumberLook): Item | undefined {
    if (!(this.merge > 0)) return undefined;
    return this.items.find(
      (item) =>
        item.active &&
        !item.is3D &&
        item.target === target &&
        item.look === look &&
        this.time - item.last <= this.merge &&
        this.time - item.born <= MERGE_FOR,
    );
  }

  private mergeable3D(
    view: ViewRef,
    target: WorldRef,
    lookName: string,
    look: NumberLook,
  ): Item | undefined {
    if (!(this.merge > 0)) return undefined;
    return this.items.find(
      (item) =>
        item.active &&
        item.is3D &&
        item.viewRef !== undefined &&
        sameViewRef(item.viewRef, view) &&
        item.targetRef !== undefined &&
        item.targetRef.world === target.world &&
        item.targetRef.entity === target.entity &&
        item.lookName === lookName &&
        item.look === look &&
        this.time - item.last <= this.merge &&
        this.time - item.born <= MERGE_FOR,
    );
  }

  private allocateSlot(value: number, lookName: string, look: NumberLook): Item {
    const item: Item = {
      active: false,
      is3D: false,
      delivery: undefined,
      visible: false,
      text: "",
      font: 0,
      x: 0,
      y: 0,
      scale: 1,
      alpha: 1,
      color: 0,
      order: 0,
      pending: undefined,
      value,
      lookName,
      look,
      target: undefined,
      targetRef: undefined,
      viewRef: undefined,
      occurrence: undefined,
      worldX: 0,
      worldY: 0,
      worldZ: 0,
      baseX: 0,
      baseY: 0,
      spotX: 0,
      spotY: 0,
      width: 0,
      height: 0,
      born: 0,
      last: 0,
      seq: 0,
    };
    this.items.push(item);
    return item;
  }

  /** A slot, or that of the least important number: small, or nearly gone. None if the new one is less important. */
  private free2D(value: number, lookName: string, look: NumberLook): Item | undefined {
    let least: Item | undefined;
    let worth = Math.abs(value);
    for (const item of this.items) {
      if (!item.active) return item;
      const left = 1 - (this.time - item.last) / item.look.duration;
      if (Math.abs(item.value) * left > worth) continue;
      least = item;
      worth = Math.abs(item.value) * left;
    }
    if (this.items.length >= this.max) return least;
    return this.allocateSlot(value, lookName, look);
  }

  /** Priority-then-oldest capacity retirement for spatial feedback, recording every decision for inspection. */
  private free3D(
    lookName: string,
    look: NumberLook,
    view: ViewRef,
    occurrence: string | number,
  ): Item | undefined {
    for (const item of this.items) {
      if (!item.active) return item;
    }
    if (this.items.length < this.max) {
      return this.allocateSlot(0, lookName, look);
    }
    let victim: Item | undefined;
    let victimPriority = Infinity;
    for (const item of this.items) {
      const p = item.look.priority ?? 0;
      if (
        victim === undefined ||
        p < victimPriority ||
        (p === victimPriority &&
          (item.born < victim.born || (item.born === victim.born && item.seq < victim.seq)))
      ) {
        victim = item;
        victimPriority = p;
      }
    }
    if (!victim) return undefined;
    const incomingPriority = look.priority ?? 0;
    const rejected = victimPriority > incomingPriority;
    this.recordRetirement({
      action: rejected ? "rejected" : "evicted",
      reason: rejected
        ? "below-pool-priority"
        : victimPriority < incomingPriority
          ? "lower-priority"
          : "oldest-equal-priority",
      incomingLook: lookName,
      incomingPriority,
      incomingOccurrence: occurrence,
      incomingView: view,
      victimLook: victim.lookName,
      victimPriority,
      victimOccurrence: victim.occurrence,
      victimView: victim.viewRef,
      victimBorn: victim.born,
    });
    return rejected ? undefined : victim;
  }

  private recordRetirement(entry: FloatingNumberRetirement): void {
    this.retirements.push(entry);
    if (this.retirements.length > MAX_RETIREMENT_LOG) {
      this.retirements.shift();
    }
  }

  private write(item: Item): void {
    const { look } = item;
    item.text = this.format(item.value);
    item.width = item.text.length * this.digit * look.fontSize;
    item.height = look.fontSize;
  }

  /** Beside the numbers that do not fade yet, as long as there is room near the hit. */
  private findSpot(item: Item): void {
    let best = Infinity;
    for (const [sx, sy] of SPOTS) {
      const x = sx * item.width;
      const y = sy * item.height;
      const covered = this.coveredAt(item, x, y, best);
      if (covered >= best) continue;
      best = covered;
      item.spotX = x;
      item.spotY = y;
      if (covered === 0) return;
    }
  }

  /** Area that other numbers take from it there. Stops counting at `enough`. */
  private coveredAt(item: Item, x: number, y: number, enough: number): number {
    let covered = 0;
    for (const o of this.items) {
      if (o === item || !o.visible || o.pending === "place") continue;
      if (item.is3D !== o.is3D) continue;
      if (item.is3D && item.viewRef && o.viewRef && !sameViewRef(item.viewRef, o.viewRef)) {
        continue;
      }
      const dx = item.is3D ? item.baseX - o.baseX : (item.worldX - o.worldX) * this.zoom;
      const dy = item.is3D ? item.baseY - o.baseY : (item.worldY - o.worldY) * this.zoom;
      const h = (item.height + o.height) / 2 - Math.abs(dy + y - o.spotY);
      if (h <= 0) continue;
      const w = (item.width + o.width) / 2 - Math.abs(dx + x - o.spotX);
      if (w <= 0 || this.time - o.last >= o.look.duration * (1 - FADE)) continue;
      covered += w * h;
      if (covered >= enough) break;
    }
    return covered;
  }
}

export interface FloatingNumberLayerProps extends BoxProps {
  /** One of `render.views`. Default: the main one. */
  readonly view?: () => View | undefined;
}

/** Shows a pool of numbers. Mount it once with `safeArea: false`, above the game and below the rest of the interface. */
export function FloatingNumberLayer<K extends string>(
  numbers: FloatingNumbers<K>,
  props: FloatingNumberLayerProps = {},
): UiNode {
  const { view, ...box } = props;
  const node = createNode("FloatingNumbers");
  const { ui } = node;
  bindBox(node, { position: "absolute", inset: 0, hit: "ignoreAll", ...box });
  numbers.attach(node);
  onCleanup(() => numbers.detach());
  onCleanup(ui.onTimelineRestore(() => numbers.clearTimeline()));
  let dt = 0;
  onCleanup(ui.onFrame((seconds) => void (dt = seconds)));
  onCleanup(ui.onPlace(() => numbers.update(dt, view?.() ?? ui.services.mainView())));
  return node;
}
