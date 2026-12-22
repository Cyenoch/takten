import { requireView2D, type View2D } from "@takten/render";
import { easings } from "@takten/tween";

import { bindBox, type BoxProps } from "../box";
import { toRgbNumber } from "../color";
import { createNode } from "../create";
import { toLocal } from "../geometry";
import type { Label, UiNode } from "../node";
import { onCleanup } from "@takten/signals";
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
}

const LOOKS = {
  normal: { color: "#ffffff", fontSize: 18, duration: 0.6, pop: 1.3, rise: 36 },
  strong: { color: "#ffd23c", fontSize: 28, duration: 0.9, pop: 1.7, rise: 44 },
  heal: { color: "#7ee081", fontSize: 18, duration: 0.7, pop: 1.2, rise: 36 },
} as const satisfies Record<string, NumberLook>;

const SETTLE = 0.08;
/** The last part of its time in which it fades. */
const FADE = 0.35;
/** Hits are put together for at most this long, so that steady fire still gives a number now and then. */
const MERGE_FOR = 0.5;
const OUTLINE = 2;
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

interface Item extends Label {
  /** Has a new value, or also needs a place. Both wait for the frame, as many hits are pushed out before it. */
  pending: "value" | "place" | undefined;
  value: number;
  look: NumberLook;
  target: number | string | undefined;
  worldX: number;
  worldY: number;
  spotX: number;
  spotY: number;
  width: number;
  height: number;
  born: number;
  last: number;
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
  /** Width of a digit, in font sizes. */
  private digit = 0.6;
  private node: UiNode | undefined;
  private theme: Theme | undefined;
  private textVersion = -1;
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
  }

  /** Numbers on the screen. */
  get size(): number {
    return this.items.filter((item) => item.visible).length;
  }

  add(hit: FloatingNumber<K | keyof typeof LOOKS>): void {
    if (!this.node) throw new Error("[ui] mount FloatingNumberLayer before adding numbers");
    const { value, target, look: name = "normal" } = hit;
    const look = this.looks[name];
    if (!look) throw new Error(`[ui] floating numbers have no look "${name}"`);
    const same = target === undefined ? undefined : this.mergeable(target, look);
    if (same) {
      same.value += value;
      same.last = this.time;
      same.pending ??= "value";
      return;
    }
    const item = this.free(value, look);
    if (!item) return;
    item.value = value;
    item.look = look;
    item.target = target;
    item.worldX = hit.x;
    item.worldY = hit.y;
    item.born = this.time;
    item.last = this.time;
    item.spotX = 0;
    item.spotY = 0;
    item.visible = true;
    item.order = look.fontSize * 1e6 + this.count++;
    item.pending = "place";
  }

  clear(): void {
    for (const item of this.items) item.visible = false;
  }

  /** @internal */
  attach(node: UiNode): void {
    if (this.node) {
      throw new Error("[ui] these floating numbers are already mounted");
    }
    this.node = node;
    this.describe(node);
  }

  /** @internal Its clock stands still now, so what is there would come back later. */
  detach(): void {
    this.node = undefined;
    this.clear();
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
  update(dt: number, view: View2D): void {
    const node = this.node as UiNode;
    const { scale } = node.ui.viewport.peek();
    const { a, b, c, d, tx, ty } = view.matrix;
    this.zoom = Math.hypot(a, b) / scale;
    const origin = toLocal(node, 0, 0);
    const theme = node.theme.current();
    if (theme !== this.theme || node.ui.text.version !== this.textVersion) this.describe(node);
    const looks = Object.values(this.looks);
    const colors = looks.map((look) => toRgbNumber(resolveColor(look.color, theme)));
    for (const item of this.items) {
      if (!item.visible || !item.pending) continue;
      item.font = looks.indexOf(item.look);
      item.color = colors[item.font] as number;
      this.write(item);
      if (item.pending === "place") this.findSpot(item);
      item.pending = undefined;
    }
    for (const item of this.items) {
      if (!item.visible) continue;
      const { look } = item;
      const age = this.step(this.time - item.last);
      item.visible = age < look.duration;
      const settled = Math.min(1, age / SETTLE);
      item.scale = look.pop + (1 - look.pop) * settled;
      item.alpha = Math.min(1, (look.duration - age) / (look.duration * FADE));
      const risen = Math.min(1, this.step(this.time - item.born) / look.duration);
      const { worldX: x, worldY: y } = item;
      item.x = origin.x + (a * x + c * y + tx) / scale + item.spotX;
      item.y =
        origin.y + (b * x + d * y + ty) / scale + item.spotY - easings.cubicOut(risen) * look.rise;
    }
    // Afterwards, so that a new number is first drawn at its full pop.
    this.time += dt;
  }

  private step(t: number): number {
    return this.fps > 0 ? Math.floor(t * this.fps + 1e-6) / this.fps : t;
  }

  private mergeable(target: number | string, look: NumberLook): Item | undefined {
    return this.items.find(
      (item) =>
        item.visible &&
        item.target === target &&
        item.look === look &&
        this.time - item.last <= this.merge &&
        this.time - item.born <= MERGE_FOR &&
        this.merge > 0,
    );
  }

  /** A slot, or that of the least important number: small, or nearly gone. None if the new one is less important. */
  private free(value: number, look: NumberLook): Item | undefined {
    let least: Item | undefined;
    let worth = Math.abs(value);
    for (const item of this.items) {
      if (!item.visible) return item;
      const left = 1 - (this.time - item.last) / item.look.duration;
      if (Math.abs(item.value) * left > worth) continue;
      least = item;
      worth = Math.abs(item.value) * left;
    }
    if (this.items.length >= this.max) return least;
    const item: Item = {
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
      look,
      target: undefined,
      worldX: 0,
      worldY: 0,
      spotX: 0,
      spotY: 0,
      width: 0,
      height: 0,
      born: 0,
      last: 0,
    };
    this.items.push(item);
    return item;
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
      if (!o.visible || o.pending === "place") continue;
      const h =
        (item.height + o.height) / 2 - Math.abs((item.worldY - o.worldY) * this.zoom + y - o.spotY);
      if (h <= 0) continue;
      const w =
        (item.width + o.width) / 2 - Math.abs((item.worldX - o.worldX) * this.zoom + x - o.spotX);
      if (w <= 0 || this.time - o.last >= o.look.duration * (1 - FADE)) continue;
      covered += w * h;
      if (covered >= enough) break;
    }
    return covered;
  }
}

export interface FloatingNumberLayerProps extends BoxProps {
  /** One of `render.views`. Default: the main one. */
  readonly view?: () => View2D;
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
  let dt = 0;
  onCleanup(ui.onFrame((seconds) => void (dt = seconds)));
  onCleanup(
    ui.onPlace(() => numbers.update(dt, view?.() ?? requireView2D(ui.services.mainView()))),
  );
  return node;
}
