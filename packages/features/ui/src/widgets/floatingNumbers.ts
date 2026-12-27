import type { App, WorldRef } from "@takten/core";
import { v2, type Rect, type Vec2, type Vec3 } from "@takten/math";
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
import { clearOccluded } from "../clearance";
import { toRgbNumber } from "../color";
import { createNode } from "../create";
import { screenRect, toLocal } from "../geometry";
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
const SPATIAL_SPOTS = [
  [0, 0],
  [0, -1],
  [1, 0],
  [1, -1],
  [-1, 0],
  [-1, -1],
  [0, 1],
  [1, 1],
  [-1, 1],
] as const;

export interface FloatingNumbersOptions<K extends string> {
  /** More looks, or others for `normal`, `strong` and `heal`. */
  readonly looks?: Readonly<Record<K, NumberLook>>;
  /** Most numbers at a time, default 48. A new one takes the place of the least important. */
  readonly max?: number;
  /** Hits on one target within this many seconds become one number. Default 0.1; 0 shows each. */
  readonly merge?: number;
  /** Screen rectangles in UI units to keep clear on every 3D projection. */
  readonly avoid?: (view: View3D) => readonly Rect[];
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
  /** Preferred displacement from the projected point, in the layer's UI units. */
  readonly offset?: Readonly<Vec2>;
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
  readonly reason:
    "lower-priority" | "oldest-equal-priority" | "below-pool-priority" | "pending-replay";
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

interface Contribution {
  readonly delivery: NonNullable<App["onceDelivery"]>;
  readonly occurrence: string | number | undefined;
  readonly time: number;
  readonly value: number;
  readonly worldX: number;
  readonly worldY: number;
  readonly worldZ: number;
  readonly offsetX: number;
  readonly offsetY: number;
}

interface Item extends Label {
  /** Still alive in the pool (`age < duration`); may be temporarily `visible: false` when offscreen in 3D. */
  active: boolean;
  is3D: boolean;
  readonly contributions: Contribution[];
  /** Has a new value, or also needs a place. Both wait for the frame, as many hits are pushed out before it. */
  pending: "value" | "place" | undefined;
  value: number;
  lookName: string;
  look: NumberLook;
  target: number | string | undefined;
  targetRef: WorldRef | undefined;
  viewRef: ViewRef | undefined;
  viewport: Rect | undefined;
  obstacles: readonly Rect[] | undefined;
  occurrence: string | number | undefined;
  worldX: number;
  worldY: number;
  worldZ: number;
  offsetX: number;
  offsetY: number;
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

// Before the first reclaimed delivery, born is still Infinity. Use the
// original display time to order totals that are waiting for replay.
function birthTime(item: Item) {
  return item.active ? item.born : item.contributions[0]!.time;
}

function retiresFirst(item: Item, current: Item) {
  if (item.active !== current.active) return !item.active;
  const priority = item.look.priority ?? 0;
  const other = current.look.priority ?? 0;
  if (priority !== other) return priority < other;
  const born = birthTime(item);
  const previous = birthTime(current);
  return born < previous || (born === previous && item.seq < current.seq);
}

function viewKey(ref: ViewRef): string {
  return `${ref.world}:${ref.entity}:${ref.seat}:${ref.destination ?? "canvas"}`;
}

function occurrenceKey(ref: ViewRef, occurrence: string | number): string {
  return `${viewKey(ref)}\0${typeof occurrence}:${String(occurrence)}`;
}

/**
 * A pool of numbers that jump out of what was hit. Fill it from `app.onceEvent`, so that a rollback does not show one
 * twice. The labels are reused without a layout per hit.
 */
export class FloatingNumbers<K extends string = never> {
  private readonly looks: Readonly<Record<string, NumberLook>>;
  private readonly styles: readonly NumberLook[];
  private readonly items: Item[] = [];
  private readonly max: number;
  private readonly merge: number;
  private readonly avoid: FloatingNumbersOptions<K>["avoid"];
  private readonly fps: number;
  private readonly format: (value: number) => string;
  private readonly characters: string;
  private readonly occurrenceWindow: number;
  private readonly occurrenceCap: number;
  private readonly seenOccurrences = new Map<string, number>();
  /** A rollback can span frames. A reclaimed delivery will not dispatch a second time. */
  private readonly replaying = new Map<Contribution, Item>();
  private readonly retirements: FloatingNumberRetirement[] = [];
  /** Width of a digit, in font sizes. */
  private digit = 0.6;
  private readonly advances = new Map<NumberLook, Map<string, number>>();
  private node: UiNode | undefined;
  private theme: Theme | undefined;
  private textVersion = -1;
  private timelineId = "";
  private restoreCount = 0;
  private time = 0;
  private checkedTime = -1;
  private zoom = 1;
  private count = 0;

  constructor(options: FloatingNumbersOptions<K> = {}) {
    this.looks = { ...LOOKS, ...options.looks };
    this.styles = Object.values(this.looks);
    this.max = options.max ?? 48;
    this.merge = options.merge ?? 0.1;
    this.avoid = options.avoid;
    this.fps = options.fps ?? 0;
    this.characters = options.characters ?? "0123456789+-.,%×!";
    this.format = options.format ?? ((value) => String(Math.round(value)));
    let maxDuration = 1;
    for (const look of this.styles) {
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
      this.contribute(same, value, hit);
      return;
    }
    const item = this.freeSlot(name, look) ?? this.replace2D(value);
    if (!item) return;
    item.is3D = false;
    item.target = target;
    item.targetRef = undefined;
    item.viewRef = undefined;
    item.viewport = undefined;
    item.obstacles = undefined;
    this.begin(item, name, look, value, hit);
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
    this.remember(occKey);
    const same = target === undefined ? undefined : this.mergeable3D(view, target, name, look);
    if (same) {
      this.contribute(same, value, worldPt, occurrence, hit.offset);
      return;
    }

    const item = this.freeSlot(name, look) ?? this.replace3D(name, look, view, occurrence);
    if (!item) return;
    item.is3D = true;
    item.target = undefined;
    item.targetRef = target ? { world: target.world, entity: target.entity } : undefined;
    item.viewRef = { ...view };
    this.begin(item, name, look, value, worldPt, occurrence, hit.offset);
  }

  private remember(occKey: string): void {
    this.seenOccurrences.set(occKey, this.time);
    if (this.seenOccurrences.size > this.occurrenceCap) {
      const oldest = this.seenOccurrences.keys().next().value;
      if (oldest !== undefined) this.seenOccurrences.delete(oldest);
    }
  }

  private begin(
    item: Item,
    name: string,
    look: NumberLook,
    value: number,
    at: Readonly<Vec2> & { readonly z?: number },
    occurrence?: string | number,
    offset?: Readonly<Vec2>,
  ) {
    this.forgetContributions(item);
    item.active = true;
    item.value = 0;
    item.born = this.time;
    item.occurrence = occurrence;
    item.worldX = at.x;
    item.worldY = at.y;
    item.worldZ = at.z ?? 0;
    item.offsetX = offset?.x ?? 0;
    item.offsetY = offset?.y ?? 0;
    item.lookName = name;
    item.look = look;
    item.baseX = 0;
    item.baseY = 0;
    item.spotX = 0;
    item.spotY = 0;
    item.visible = !item.is3D;
    item.seq = this.count++;
    item.order = look.fontSize * 1e6 + item.seq;
    item.pending = "place";
    this.contribute(item, value, at, occurrence, offset);
  }

  private contribute(
    item: Item,
    value: number,
    at: Readonly<Vec2> & { readonly z?: number },
    occurrence?: string | number,
    offset?: Readonly<Vec2>,
  ) {
    const delivery = this.node!.ui.services.onceDelivery?.();
    if (delivery) {
      item.contributions.push({
        delivery,
        occurrence,
        value,
        time: this.time,
        worldX: at.x,
        worldY: at.y,
        worldZ: at.z ?? 0,
        offsetX: offset?.x ?? 0,
        offsetY: offset?.y ?? 0,
      });
    }
    item.value += value;
    item.last = this.time;
    item.pending ??= "value";
  }

  private forgetContributions(item: Item): void {
    if (this.replaying.size) for (const part of item.contributions) this.replaying.delete(part);
    item.contributions.length = 0;
  }

  private release(item: Item): void {
    this.forgetContributions(item);
    item.active = false;
    item.visible = false;
    item.pending = undefined;
  }

  clear(): void {
    for (const item of this.items) this.release(item);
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
    if (current !== this.timelineId) {
      this.clearTimeline();
      this.restoreCount = restoreCount;
      return;
    }
    if (restoreCount !== this.restoreCount) {
      this.restoreCount = restoreCount;
      this.seenOccurrences.clear();
      this.retirements.length = 0;
      this.replaying.clear();
      for (const item of this.items) {
        item.value = 0;
        item.born = Infinity;
        item.last = -Infinity;
        item.active = false;
        item.visible = false;
        item.pending = undefined;
        for (const part of item.contributions) this.replaying.set(part, item);
      }
    }
    if (!this.replaying.size && this.checkedTime === this.time) return;
    this.checkedTime = this.time;

    const stepIndex = node.ui.services.stepIndex?.() ?? 0;
    for (const [part, item] of this.replaying) {
      if (!part.delivery.live || part.delivery.step >= stepIndex) continue;
      this.replaying.delete(part);
      if (item.viewRef && part.occurrence !== undefined) {
        const key = occurrenceKey(item.viewRef, part.occurrence);
        if (this.seenOccurrences.has(key)) continue;
        this.remember(key);
      }
      if (part.time < item.born) {
        item.born = part.time;
        item.occurrence = part.occurrence;
        item.worldX = part.worldX;
        item.worldY = part.worldY;
        item.worldZ = part.worldZ;
        item.offsetX = part.offsetX;
        item.offsetY = part.offsetY;
        item.pending = "place";
      }
      item.last = Math.max(item.last, part.time);
      item.active = true;
      item.value += part.value;
      item.pending ??= "value";
    }

    // An event can request a slot before this frame's placement pass.
    // Retain the original amount and anchor of a faded subtotal only
    // while a later delivery can still reclaim it.
    for (const item of this.items) {
      if (!item.active && !item.contributions.length) continue;
      if (this.step(this.time - item.last) < item.look.duration) continue;
      const waiting =
        this.replaying.size &&
        item.contributions.some(
          (part) =>
            this.replaying.has(part) && this.step(this.time - part.time) < item.look.duration,
        );
      if (waiting) {
        item.active = false;
        item.visible = false;
      } else this.release(item);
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
    this.advances.clear();
    for (const item of this.items) if (item.active) item.pending ??= "value";
    node.labels = {
      items: this.items,
      characters: this.characters,
      fonts: this.styles.map((look) => ({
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
    let lastView: View3D | undefined;
    let obstacles: readonly Rect[] | undefined;
    // Measure all changed totals before choosing a spot, including simultaneous hits.
    for (const item of this.items) {
      if (!item.active) continue;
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
        item.baseX = local.x + item.offsetX;
        item.baseY = local.y + item.offsetY;
        item.viewport = through.viewport;
        if (this.avoid && lastView !== through) {
          lastView = through;
          obstacles = this.avoid(through);
        }
        item.obstacles = obstacles;
      }
      item.visible = true;
      if (item.pending) {
        item.font = this.styles.indexOf(item.look);
        item.color = toRgbNumber(resolveColor(item.look.color, theme));
        this.write(item);
      }
      if (item.is3D) {
        const inset = this.fitSpot(item, 0, 0);
        if (!inset) {
          item.visible = false;
          continue;
        }
        item.baseX += inset.x;
        item.baseY += inset.y;
      }
    }

    // Keep the previous displacement through re-projection whenever it still fits.
    for (const item of this.items) {
      if (!item.visible) continue;
      if (item.pending === "place") this.findSpot(item);
      else if (item.is3D) {
        const { spotX, spotY } = item;
        const spot = spotX || spotY ? this.fitSpot(item, spotX, spotY) : undefined;
        const displaced = (spotX || spotY) && (!spot || spot.x !== spotX || spot.y !== spotY);
        if (displaced || this.coveredAt(item, spotX, spotY, 1) > 0) this.findSpot(item);
      }
      item.pending = undefined;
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

  private freeSlot(lookName: string, look: NumberLook): Item | undefined {
    for (const item of this.items) {
      if (!item.active && !item.contributions.length) return item;
    }
    if (this.items.length >= this.max) return undefined;
    const item: Item = {
      active: false,
      is3D: false,
      contributions: [],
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
      value: 0,
      lookName,
      look,
      target: undefined,
      targetRef: undefined,
      viewRef: undefined,
      viewport: undefined,
      obstacles: undefined,
      occurrence: undefined,
      worldX: 0,
      worldY: 0,
      worldZ: 0,
      offsetX: 0,
      offsetY: 0,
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
  private replace2D(value: number): Item | undefined {
    let least: Item | undefined;
    let worth = Math.abs(value);
    for (const item of this.items) {
      if (!item.active) {
        if (!least || retiresFirst(item, least)) least = item;
        continue;
      }
      if (least && !least.active) continue;
      const left = 1 - (this.time - item.last) / item.look.duration;
      if (Math.abs(item.value) * left > worth) continue;
      least = item;
      worth = Math.abs(item.value) * left;
    }
    return least;
  }

  /** Priority-then-oldest capacity retirement for spatial feedback, recording every decision for inspection. */
  private replace3D(
    lookName: string,
    look: NumberLook,
    view: ViewRef,
    occurrence: string | number,
  ): Item | undefined {
    let victim: Item | undefined;
    for (const item of this.items) {
      if (!victim || retiresFirst(item, victim)) victim = item;
    }
    if (!victim) return undefined;
    const victimPriority = victim.look.priority ?? 0;
    const incomingPriority = look.priority ?? 0;
    const rejected = victim.active && victimPriority > incomingPriority;
    this.recordRetirement({
      action: rejected ? "rejected" : "evicted",
      reason: !victim.active
        ? "pending-replay"
        : rejected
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
      victimBorn: birthTime(victim),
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
    // A late hit can catch an older one even if their starting boxes are clear.
    // Reserve the full vertical path once, including the pop of a merged value.
    if (item.is3D) {
      // Number labels draw isolated glyphs, without pair kerning.
      let advances = this.advances.get(look);
      if (!advances) {
        const node = this.node!;
        const style = node.labels!.fonts[item.font]!.style;
        advances = new Map();
        for (const char of this.characters) {
          const layout = node.ui.text.layout(char, style);
          advances.set(char, layout.glyphs[0]?.advance ?? layout.width);
        }
        this.advances.set(look, advances);
      }
      let width = 0;
      for (const char of item.text) width += advances.get(char) ?? look.fontSize;
      const scale = Math.max(1, look.pop);
      item.width = (width + 2 * OUTLINE) * scale;
      item.height = (item.height + 2 * OUTLINE) * scale + Math.abs(look.rise);
    }
  }

  /** Beside the numbers that do not fade yet, as long as there is room near the hit. */
  private findSpot(item: Item): void {
    let best = Infinity;
    const direction = item.is3D && item.offsetX < 0 ? -1 : 1;
    let width = item.width;
    let height = item.height;
    if (item.is3D) {
      // The preferred position already fits this viewport.
      if (!this.coveredAt(item, 0, 0, 1)) {
        item.spotX = item.spotY = 0;
        return;
      }
      for (const other of this.items) {
        if (
          other === item ||
          !other.visible ||
          !other.viewRef ||
          !sameViewRef(other.viewRef, item.viewRef!)
        )
          continue;
        width = Math.max(width, other.width);
        height = Math.max(height, other.height);
      }
      width += 2;
      height += 2;
    }
    for (const [sx, sy] of item.is3D ? SPATIAL_SPOTS : SPOTS) {
      const spot = this.fitSpot(item, sx * width * direction, sy * height);
      if (!spot) continue;
      const { x, y } = spot;
      const covered = this.coveredAt(item, x, y, best);
      if (covered >= best) continue;
      best = covered;
      item.spotX = x;
      item.spotY = y;
      if (covered === 0) return;
    }
  }

  /** Constrain the entire path to this seat after applying the layer's transform. */
  private fitSpot(item: Item, x: number, y: number): Vec2 | undefined {
    if (item.viewport) {
      const node = this.node!;
      const { scale, safeArea, width, height } = node.ui.viewport.peek();
      const view = item.viewport;
      const bounds = screenRect(node, {
        x: item.baseX + x - item.width / 2,
        y: item.baseY + y - (item.height + item.look.rise) / 2,
        width: item.width,
        height: item.height,
      });
      const left = Math.max(safeArea.left, view.x / scale);
      const top = Math.max(safeArea.top, view.y / scale);
      const right = Math.min(width - safeArea.right, (view.x + view.width) / scale) - bounds.width;
      const bottom =
        Math.min(height - safeArea.bottom, (view.y + view.height) / scale) - bounds.height;
      let spot = {
        x: v2.clamp(bounds.x, left, Math.max(left, right)),
        y: v2.clamp(bounds.y, top, Math.max(top, bottom)),
      };
      if (item.obstacles?.length) {
        const clear = clearOccluded(
          spot,
          { left, top, right, bottom },
          0,
          0,
          bounds.width,
          bounds.height,
          item.obstacles,
          item.look.rise > 0,
        );
        if (!clear) return;
        spot = clear;
      }
      if (spot.x !== bounds.x || spot.y !== bounds.y) {
        const from = toLocal(node, bounds.x, bounds.y);
        const to = toLocal(node, spot.x, spot.y);
        x += to.x - from.x;
        y += to.y - from.y;
      }
    }
    return { x, y };
  }

  /** Area that other numbers take from it there. Stops counting at `enough`. */
  private coveredAt(item: Item, x: number, y: number, enough: number): number {
    let covered = 0;
    for (const o of this.items) {
      if (o === item || !o.visible || o.pending === "place") continue;
      if (item.is3D !== o.is3D) continue;
      // Leave settled labels in place while a changing total finds room.
      if (item.is3D && !item.pending && o.pending === "value") continue;
      if (item.is3D && item.viewRef && o.viewRef && !sameViewRef(item.viewRef, o.viewRef)) {
        continue;
      }
      const dx = item.is3D ? item.baseX - o.baseX : (item.worldX - o.worldX) * this.zoom;
      const dy = item.is3D
        ? item.baseY - o.baseY - (item.look.rise - o.look.rise) / 2
        : (item.worldY - o.worldY) * this.zoom;
      const h = (item.height + o.height) / 2 - Math.abs(dy + y - o.spotY);
      if (h <= 0) continue;
      const w = (item.width + o.width) / 2 - Math.abs(dx + x - o.spotX);
      if (w <= 0 || (!item.is3D && this.time - o.last >= o.look.duration * (1 - FADE))) continue;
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
