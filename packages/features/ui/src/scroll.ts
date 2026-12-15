import { v2 } from "@takten/math";

import { bindBox, Box, type BoxProps } from "./box";
import { createNode, useUi } from "./create";
import { For } from "./control";
import type { UiChild } from "./element";
import { mountChildren } from "./mount";
import { markPaint, type UiNode, type UiPointerEvent } from "./node";
import { Speed } from "./motion/speed";
import { DRAG_SLOP } from "./pointer";
import type { Color } from "./style";
import type { RadiusToken } from "./theme";
import {
  computed,
  onCleanup,
  read,
  signal,
  untrack,
  watch,
  type Reactive,
  type ReadSignal,
} from "@takten/signals";

/** Share of the speed lost per second, as the exponent of a decay. */
const FRICTION = 2.2;
/** How quickly content that was pulled too far returns, and how quickly it reaches a position asked for. */
const RETURN_RATE = 14;
/** Beyond its end, content follows the finger at this fraction. */
const RUBBER = 0.35;
const MIN_SPEED = 12;
/** A flick this fast goes on to the next item, however short it was. */
const FLICK_SPEED = 150;
/** After this long without wheel or stick, what snaps goes to an item. */
const SNAP_AFTER = 0.15;
/** Less than this share of the view was not meant as a step to the next item. */
const SNAP_IGNORES = 0.1;
const BAR_SECONDS = 0.8;
const BAR_MIN_LENGTH = 28;

export interface ScrollToIndexOptions {
  readonly align?: "start" | "center" | "end" | "nearest";
  readonly animate?: boolean;
}

export interface ScrollHandle {
  readonly x: ReadSignal<number>;
  readonly y: ReadSignal<number>;
  readonly width: ReadSignal<number>;
  readonly height: ReadSignal<number>;
  readonly maxX: ReadSignal<number>;
  readonly maxY: ReadSignal<number>;
  readonly dragging: ReadSignal<boolean>;
  scrollTo(position: { readonly x?: number; readonly y?: number }, animated?: boolean): void;
  /** Scrolls by `(dx, dy)` in UI units; returns whether either axis moved. */
  scrollBy(dx: number, dy: number, animated?: boolean): boolean;
  /** Scrolls the minimum distance needed to bring `(x, y, width, height)` into view. */
  reveal(x: number, y: number, width: number, height: number, animated?: boolean): void;
  /** Stops any active pointer drag, fling velocity, and animated scroll target. */
  cancel(): void;
  /** With `snap`: the item it is at or on its way to, and how many places it can stop at. */
  readonly index: ReadSignal<number>;
  readonly count: ReadSignal<number>;
  toIndex(index: number, animated?: boolean): void;
  /** Scrolls to item `index` by alignment using snap stops, layout children, or VirtualList offsets. */
  scrollToIndex(index: number, options?: ScrollToIndexOptions | boolean): void;
}

/** Customises scrollbar visibility, colours, and dimensions. */
export interface ScrollbarOptions {
  /** `"auto"` fades out after scrolling; `"always"` stays visible while content overflows. Default `"auto"`. */
  readonly visibility?: "auto" | "always";
  /** Thumb colour. Default `"borderStrong"`. */
  readonly color?: Color;
  /** Track colour behind the thumb. Omit for no track background. */
  readonly track?: Color;
  /** Bar thickness in UI units. Default 4. */
  readonly width?: number;
  /** Corner radius in UI units or theme token. Default `"full"`. */
  readonly radius?: number | RadiusToken;
  /** Inset from the viewport edge in UI units. Default 2. */
  readonly inset?: number;
  /** Opacity when visible. Default 0.8. */
  readonly opacity?: number;
  /** Minimum thumb length in UI units. Default 28. */
  readonly minLength?: number;
}

export type EdgeFade =
  | number
  | {
      readonly top?: number;
      readonly bottom?: number;
      readonly left?: number;
      readonly right?: number;
    };

export interface ScrollProps extends Omit<BoxProps, "ref"> {
  /** Default "vertical". */
  readonly scroll?: "vertical" | "horizontal" | "both";
  /** Default true: a thin bar while scrolling. */
  readonly scrollbar?: boolean | "always" | ScrollbarOptions;
  /**
   * Stops only where one of its children begins. Children as large as the view are pages: a flick turns one, and so do
   * the gamepad's shoulder buttons.
   */
  readonly snap?: boolean;
  /**
   * Soft alpha fade width (in UI units) along clip edges, tapering to 0 at scroll bounds.
   * Analytic edge fades apply exclusively to upright (axis-aligned, non-rotated) scroll viewports across
   * built-in UI shapes, text, and standard unshaded images/drawings; rotated scroll viewports (or viewports
   * inside a rotated ancestor) and meshes using custom `material` shaders fall back to standard hard clipping
   * without analytic edge fade.
   */
  readonly edgeFade?: EdgeFade;
  readonly ref?: (node: ScrollNode) => void;
}

export type ScrollNode = UiNode & { readonly scroll: ScrollHandle };

/** Keys that arrange the children belong to the scrolled content, the others to the window around it. */
const CONTENT_KEYS = new Set<string>([
  "padding",
  "paddingX",
  "paddingY",
  "paddingTop",
  "paddingRight",
  "paddingBottom",
  "paddingLeft",
  "gap",
  "rowGap",
  "columnGap",
  "direction",
  "wrap",
  "justify",
  "align",
  "alignContent",
  "justifyItems",
  "columns",
  "rows",
  "autoRows",
  "autoColumns",
  "autoFlow",
  "display",
]);

const nearestStop = (stops: readonly number[], at: number): number =>
  stops.reduce(
    (best, s, i) => (Math.abs(s - at) < Math.abs((stops[best] as number) - at) ? i : best),
    0,
  );

const maxBound = (enabled: boolean, content: number, view: number): number =>
  enabled ? Math.max(0, content - view) : 0;

type DragState =
  | { readonly phase: "idle" }
  | { readonly phase: "tracking"; readonly pointerId: number }
  | { readonly phase: "dragging"; readonly pointerId: number };

/** One direction of scrolling. */
class Axis {
  readonly position = signal(0);
  readonly view = signal(0);
  readonly content = signal(0);
  readonly max: ReadSignal<number>;
  velocity = 0;
  target: number | undefined;
  /** Where it may stop, if it snaps. */
  readonly stops = signal<readonly number[]>([]);
  readonly index = signal(0);
  private dragStart = 0;
  private readonly finger = new Speed();
  /** Active snap target index; cleared when canceled or overridden by non-snap motion. */
  private wanted: number | undefined = 0;

  /** The content is laid out again, so its size is not known until then. */
  private resized = false;
  private boundsDirty = false;

  constructor(readonly enabled: boolean) {
    this.max = computed(() => maxBound(this.enabled, this.content(), this.view()));
  }

  /** All of the content gets larger or smaller by a factor, and the same part of it stays in view. */
  rescale(factor: number): void {
    this.position.set(this.position.peek() * factor);
    if (this.target !== undefined) this.target *= factor;
    this.resized = true;
  }

  setView(value: number): void {
    if (this.view.peek() === value) return;
    this.view.set(value);
    this.boundsDirty = true;
  }

  setContent(value: number): void {
    if (this.content.peek() === value) return;
    this.content.set(value);
    this.boundsDirty = true;
  }

  laidOut(dragging: boolean): void {
    if (!this.resized && !this.boundsDirty) return;
    this.resized = false;
    this.boundsDirty = false;
    this.reconcile(dragging);
  }

  private reconcile(allowOverscroll: boolean): void {
    const limit = this.limit;
    if (this.target !== undefined) this.target = v2.clamp(this.target, 0, limit);
    if (!allowOverscroll) {
      const at = this.position.peek();
      const clamped = v2.clamp(at, 0, limit);
      if (at !== clamped) this.position.set(clamped);
    }
  }

  get limit(): number {
    return maxBound(this.enabled, this.content.peek(), this.view.peek());
  }

  /** Where it is going, for lists that prepare what will be shown. */
  get destination(): number {
    return v2.clamp(this.target ?? this.position.peek(), 0, this.limit);
  }

  get moving(): boolean {
    return this.velocity !== 0 || this.target !== undefined;
  }

  stop(): void {
    this.velocity = 0;
    this.target = undefined;
    this.wanted = undefined;
    const stops = this.stops.peek();
    if (stops.length > 0) this.index.set(nearestStop(stops, this.position.peek()));
  }

  startDrag(pointer: number, time: number): void {
    this.stop();
    this.dragStart = this.position.peek() + pointer;
    this.finger.start(pointer, time);
  }

  drag(pointer: number, time: number): void {
    const free = this.dragStart - pointer;
    const inside = v2.clamp(free, 0, this.limit);
    this.position.set(inside + (free - inside) * RUBBER);
    this.finger.move(pointer, time);
  }

  endDrag(time: number): void {
    this.velocity = -this.finger.end(time);
    const stops = this.stops.peek();
    if (stops.length === 0) return;
    const at = this.position.peek();
    const { velocity } = this;
    let next = nearestStop(stops, at + velocity / FRICTION);
    if (velocity > FLICK_SPEED) next = Math.max(next, this.stopFrom(at + 1, 1));
    if (velocity < -FLICK_SPEED) next = Math.min(next, this.stopFrom(at - 1, -1));
    const index = this.index.peek();
    // Pages are turned one by one.
    if (this.pitch >= this.view.peek() * 0.9) next = v2.clamp(next, index - 1, index + 1);
    this.toIndex(next, true);
  }

  private get pitch(): number {
    const [a = 0, b = Infinity] = this.stops.peek();
    return b - a;
  }

  /** The first stop from a position in a direction, or the last there is. */
  private stopFrom(position: number, direction: number): number {
    const stops = this.stops.peek();
    if (direction > 0) {
      const found = stops.findIndex((s) => s >= position);
      return found >= 0 ? found : stops.length - 1;
    }
    let last = stops.length - 1;
    while (last > 0 && (stops[last] as number) > position) last--;
    return Math.max(0, last);
  }

  toIndex(index: number, animated: boolean): void {
    const stops = this.stops.peek();
    const wanted = Math.max(0, index);
    if (stops.length === 0) {
      this.wanted = wanted;
      this.index.set(wanted);
      return;
    }
    const next = v2.clamp(index, 0, stops.length - 1);
    this.index.set(next);
    this.to(stops[next] as number, animated);
    this.wanted = wanted;
  }

  /** After wheel or stick moved it freely. */
  snapTowards(direction: number): void {
    const stops = this.stops.peek();
    const at = this.destination;
    const index = this.index.peek();
    const moved = Math.abs(at - (stops[index] ?? 0));
    const small = moved < this.view.peek() * SNAP_IGNORES;
    this.toIndex(small ? index : this.stopFrom(at, direction), true);
  }

  /** Brings an item into view that has the focus. */
  show(start: number, size: number, animated = true): void {
    const from = animated ? this.destination : v2.clamp(this.position.peek(), 0, this.limit);
    const view = this.view.peek();
    const snaps = this.stops.peek().length > 0;
    if (start < from) {
      if (snaps) this.toIndex(this.stopFrom(start, -1), animated);
      else this.to(start, animated);
    } else if (start + size > from + view) {
      if (snaps) this.toIndex(this.stopFrom(start + size - view, 1), animated);
      else this.to(start + size - view, animated);
    } else if (!animated) {
      this.to(from, false);
    }
  }

  /** The layout changed: it stays at the stop with the same number if snap intent is active. */
  setStops(next: readonly number[]): void {
    const before = this.stops.peek();
    if (next.length === before.length && next.every((s, i) => s === before[i])) return;
    this.stops.set(next);
    if (this.wanted !== undefined) this.toIndex(this.wanted, this.target !== undefined);
    else if (next.length > 0) this.index.set(nearestStop(next, this.position.peek()));
  }

  to(value: number, animated: boolean): void {
    this.velocity = 0;
    this.wanted = undefined;
    const clamped = v2.clamp(value, 0, this.limit);
    if (animated) this.target = clamped;
    else {
      this.target = undefined;
      this.position.set(clamped);
    }
  }

  step(dt: number): void {
    if (this.resized) return;
    const limit = this.limit;
    const at = this.position.peek();
    const inside = v2.clamp(at, 0, limit);
    if (this.target === undefined && at !== inside) {
      this.velocity = 0;
      this.target = inside;
    }
    if (this.target !== undefined) {
      const target = v2.clamp(this.target, 0, limit);
      this.target = target;
      const next = v2.lerpScalar(at, target, 1 - Math.exp(-RETURN_RATE * dt));
      const done = Math.abs(next - target) < 0.3;
      this.position.set(done ? target : next);
      if (done) this.target = undefined;
    } else if (this.velocity !== 0) {
      this.position.set(at + this.velocity * dt);
      this.velocity *= Math.exp(-FRICTION * dt);
      if (Math.abs(this.velocity) < MIN_SPEED) this.velocity = 0;
    }
  }
}

function resolveScrollbar(
  option: true | "always" | ScrollbarOptions,
): Required<Omit<ScrollbarOptions, "track">> & { readonly track: Color | undefined } {
  const custom = typeof option === "object" ? option : {};
  return {
    visibility: option === "always" ? "always" : (custom.visibility ?? "auto"),
    color: custom.color ?? "borderStrong",
    track: custom.track,
    width: custom.width ?? 4,
    radius: custom.radius ?? "full",
    inset: custom.inset ?? 2,
    opacity: custom.opacity ?? 0.8,
    minLength: custom.minLength ?? BAR_MIN_LENGTH,
  };
}

function Scrollbar(props: {
  readonly axis: Axis;
  readonly vertical: boolean;
  readonly visible: ReadSignal<boolean>;
  readonly config: true | "always" | ScrollbarOptions;
}): UiNode {
  const { axis, vertical } = props;
  const cfg = resolveScrollbar(props.config);
  const length = () =>
    Math.min(
      axis.view(),
      Math.max(cfg.minLength, (axis.view() * axis.view()) / Math.max(1, axis.content())),
    );
  const start = () => {
    const limit = Math.max(1, axis.max());
    return (v2.clamp(axis.position(), 0, limit) / limit) * (axis.view() - length());
  };
  const shown = () => (cfg.visibility === "always" || props.visible()) && axis.max() > 0;
  const thumb = Box({
    position: "absolute",
    hit: "ignoreAll",
    radius: cfg.radius,
    background: cfg.color,
    ...(cfg.track
      ? { opacity: cfg.opacity }
      : { opacity: () => (shown() ? cfg.opacity : 0), transition: "normal" }),
    ...(vertical
      ? { top: 0, right: cfg.track ? 0 : cfg.inset, width: cfg.width, height: length }
      : { left: 0, bottom: cfg.track ? 0 : cfg.inset, height: cfg.width, width: length }),
  });
  // Follows the content at once, unlike the fade.
  onCleanup(
    thumb.ui.onLayout(() => {
      const at = start();
      if ((vertical ? thumb.paint.dy : thumb.paint.dx) === at) return;
      if (vertical) thumb.paint.dy = at;
      else thumb.paint.dx = at;
      markPaint(thumb);
    }),
  );
  if (!cfg.track) return thumb;
  return Box(
    {
      position: "absolute",
      hit: "ignoreAll",
      radius: cfg.radius,
      background: cfg.track,
      opacity: () => (shown() ? 1 : 0),
      transition: "normal",
      ...(vertical
        ? { top: 0, bottom: 0, right: cfg.inset, width: cfg.width }
        : { left: 0, right: 0, bottom: cfg.inset, height: cfg.width }),
    },
    thumb,
  );
}

interface Scrolling {
  readonly x: Axis;
  readonly y: Axis;
}

interface ResolvedEdgeFade {
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly left: number;
}

const cleanFade = (value: number | undefined, field: string): number => {
  if (value === undefined) return 0;
  if (!Number.isFinite(value)) {
    throw new RangeError(`[ui] Scroll ${field} must be finite, got ${value}`);
  }
  return value <= 0 ? 0 : value;
};

function resolveEdgeFadeConfig(
  edgeFade: EdgeFade,
  scroll: "vertical" | "horizontal" | "both",
): ResolvedEdgeFade {
  if (typeof edgeFade === "number") {
    const n = cleanFade(edgeFade, "edgeFade");
    return {
      top: scroll === "horizontal" ? 0 : n,
      right: scroll === "vertical" ? 0 : n,
      bottom: scroll === "horizontal" ? 0 : n,
      left: scroll === "vertical" ? 0 : n,
    };
  }
  return {
    top: cleanFade(edgeFade.top, "edgeFade.top"),
    right: cleanFade(edgeFade.right, "edgeFade.right"),
    bottom: cleanFade(edgeFade.bottom, "edgeFade.bottom"),
    left: cleanFade(edgeFade.left, "edgeFade.left"),
  };
}

function axisFadePair(
  startFade: number,
  endFade: number,
  pos: number,
  limit: number,
  viewSize: number,
): readonly [number, number] {
  if (limit <= 0 || viewSize <= 0) return [0, 0];
  const half = viewSize * 0.5;
  const cappedStart = Math.min(startFade, half);
  const cappedEnd = Math.min(endFade, half);
  const start = cappedStart > 0 ? Math.min(cappedStart, Math.max(0, pos)) : 0;
  const end = cappedEnd > 0 ? Math.min(cappedEnd, Math.max(0, limit - pos)) : 0;
  return [start < 1e-4 ? 0 : start, end < 1e-4 ? 0 : end];
}

interface ScrollExtras {
  readonly indexTarget?: (
    index: number,
  ) => { readonly start: number; readonly size: number; readonly measured?: boolean } | undefined;
}

function scrollBox(
  props: ScrollProps,
  children: (axes: Scrolling) => UiChild,
  extras?: ScrollExtras,
): ScrollNode {
  const {
    scroll = "vertical",
    scrollbar = true,
    snap = false,
    edgeFade,
    ref,
    children: _propChildren,
    ...rest
  } = props;
  const ui = useUi();
  if (snap && scroll === "both") throw new Error("[ui] Scroll: `snap` needs one direction");
  const fadeConfig = edgeFade !== undefined ? resolveEdgeFadeConfig(edgeFade, scroll) : undefined;
  const x = new Axis(scroll !== "vertical");
  const y = new Axis(scroll !== "horizontal");
  const axes = [x, y];
  const main = scroll === "horizontal" ? x : y;
  const outer: Record<string, unknown> = {};
  const inner: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rest)) {
    (CONTENT_KEYS.has(key) ? inner : outer)[key] = value;
  }

  const barVisible = signal(false);
  let hideBar: (() => void) | undefined;
  const showBar = () => {
    barVisible.set(true);
    hideBar?.();
    hideBar = ui.after(BAR_SECONDS, () => barVisible.set(false));
  };
  onCleanup(() => hideBar?.());

  const dragState = signal<DragState>({ phase: "idle" });
  const dragging = computed(() => dragState().phase === "dragging");
  const isDragging = () => dragState.peek().phase === "dragging";
  let stopWaiting: (() => void) | undefined;
  onCleanup(() => stopWaiting?.());
  const down = (e: UiPointerEvent) => {
    if (dragState.peek().phase !== "idle") return;
    pendingIndexScroll = undefined;
    dragState.set({ phase: "tracking", pointerId: e.id });
    // Touching content in flight stops it, and is not meant for what happens to be there.
    if (axes.some((axis) => axis.moving)) e.capture();
    for (const axis of axes) axis.stop();
  };
  const move = (e: UiPointerEvent) => {
    const state = dragState.peek();
    if (state.phase === "idle" || state.pointerId !== e.id) return;
    if (state.phase === "tracking") {
      const dx = Math.abs(e.x - e.startX);
      const dy = Math.abs(e.y - e.startY);
      const mine =
        (x.enabled && x.limit > 0 && dx > DRAG_SLOP && (dx >= dy || y.limit > 0)) ||
        (y.enabled && y.limit > 0 && dy > DRAG_SLOP && (dy >= dx || x.limit > 0));
      if (!mine) return;
      dragState.set({ phase: "dragging", pointerId: e.id });
      e.capture();
      x.startDrag(e.x, ui.time);
      y.startDrag(e.y, ui.time);
    }
    if (process.env.NODE_ENV !== "production") ui.internalSignalWrites++;
    try {
      if (x.enabled) x.drag(e.x, ui.time);
      if (y.enabled) y.drag(e.y, ui.time);
      showBar();
    } finally {
      if (process.env.NODE_ENV !== "production") ui.internalSignalWrites--;
    }
  };
  const end = (e: UiPointerEvent) => {
    const state = dragState.peek();
    if (state.phase === "idle" || state.pointerId !== e.id) return;
    dragState.set({ phase: "idle" });
    if (state.phase === "tracking") {
      // It may have been caught between two items.
      if (snap) main.toIndex(nearestStop(main.stops.peek(), main.position.peek()), true);
      return;
    }
    x.endDrag(ui.time);
    y.endDrag(ui.time);
  };

  const revealRect = (
    left: number,
    top: number,
    width: number,
    height: number,
    animated = true,
  ) => {
    pendingIndexScroll = undefined;
    x.show(left, width, animated);
    y.show(top, height, animated);
    showBar();
  };
  const scrollByDelta = (dx: number, dy: number, animated = true): boolean => {
    pendingIndexScroll = undefined;
    let moved = false;
    for (const [axis, delta] of [
      [x, dx],
      [y, dy],
    ] as const) {
      const next = v2.clamp(axis.destination + delta, 0, axis.limit);
      if (Math.abs(next - axis.destination) < 0.01) continue;
      axis.to(next, animated);
      moved = true;
      if (!snap) continue;
      stopWaiting?.();
      stopWaiting = ui.after(SNAP_AFTER, () => {
        if (!isDragging()) axis.snapTowards(delta);
      });
    }
    if (moved) showBar();
    return moved;
  };

  const view = createNode("ScrollView");
  if (fadeConfig) view.clipFade = { top: 0, right: 0, bottom: 0, left: 0 };
  bindBox(view, {
    grow: 1,
    overflow: "hidden",
    direction: scroll === "vertical" ? "column" : "row",
    align: scroll === "both" ? "start" : "stretch",
    onPointerDown: down,
    onPointerMove: move,
    onPointerUp: end,
    onPointerCancel: end,
    onResize(width, height) {
      x.setView(width);
      y.setView(height);
    },
  });
  view.scroller = {
    reveal: (left, top, width, height) => revealRect(left, top, width, height),
    by: (dx, dy) => scrollByDelta(dx, dy),
  };
  const inside = Box(
    {
      shrink: 0,
      ...(scroll === "vertical" && { minHeight: "100%" }),
      ...(scroll === "horizontal" && { direction: "row" as const, minWidth: "100%" as const }),
      ...inner,
      onResize(width, height) {
        x.setContent(width);
        y.setContent(height);
      },
    },
    children({ x, y }),
  );
  mountChildren(view, inside);
  let pendingIndexScroll:
    | {
        readonly index: number;
        readonly align: "start" | "center" | "end" | "nearest";
        readonly animate: boolean;
        readonly nearestFrom: number;
      }
    | undefined;
  const applyPendingIndexScroll = (): void => {
    if (!pendingIndexScroll) return;
    const viewSize = main.view.peek();
    if (viewSize <= 0) return;
    const stops = main.stops.peek();
    if (stops.length > 0 && !extras?.indexTarget) {
      const { index, animate } = pendingIndexScroll;
      pendingIndexScroll = undefined;
      main.toIndex(index, animate);
      return;
    }
    const { index, align, animate, nearestFrom } = pendingIndexScroll;
    let resolved:
      { readonly start: number; readonly size: number; readonly measured?: boolean } | undefined;
    if (extras?.indexTarget) {
      resolved = extras.indexTarget(index);
    } else {
      const { padding } = inside.layout;
      const entries = inside.children.filter(
        (c) => c.layout.display !== "none" && !c.layout.absolute,
      );
      if (entries.length > 0) {
        const target = entries[v2.clamp(Math.floor(index), 0, entries.length - 1)]!;
        resolved =
          main === x
            ? { start: target.box.x - padding.left, size: target.box.width, measured: true }
            : { start: target.box.y - padding.top, size: target.box.height, measured: true };
      }
    }
    if (!resolved) {
      pendingIndexScroll = undefined;
      return;
    }
    const rawTarget =
      align === "center"
        ? resolved.start + (resolved.size - viewSize) * 0.5
        : align === "end"
          ? resolved.start + resolved.size - viewSize
          : align === "nearest"
            ? resolved.start < nearestFrom
              ? resolved.start
              : resolved.start + resolved.size > nearestFrom + viewSize
                ? resolved.start + resolved.size - viewSize
                : nearestFrom
            : resolved.start;
    const clampedTarget = v2.clamp(rawTarget, 0, main.limit);
    const currentTarget = animate
      ? main.destination
      : v2.clamp(main.position.peek(), 0, main.limit);
    if (resolved.measured !== false && Math.abs(clampedTarget - currentTarget) <= 0.5) {
      pendingIndexScroll = undefined;
    } else {
      main.to(clampedTarget, animate);
    }
  };
  const runScrollToIndex = (rawIndex: number, options?: ScrollToIndexOptions | boolean): void => {
    if (!Number.isFinite(rawIndex)) {
      pendingIndexScroll = undefined;
      return;
    }
    const opts = typeof options === "boolean" ? { animate: options } : (options ?? {});
    const animate = opts.animate ?? true;
    pendingIndexScroll = {
      index: rawIndex,
      align: opts.align ?? "start",
      animate,
      nearestFrom: animate ? main.destination : v2.clamp(main.position.peek(), 0, main.limit),
    };
    applyPendingIndexScroll();
  };

  onCleanup(
    ui.onLayout(() => {
      const active = isDragging();
      for (const axis of axes) axis.laidOut(active);
      if (snap && !active && main.view.peek() > 0 && main.content.peek() > 0) {
        const { padding } = inside.layout;
        const starts = inside.children
          .filter((c) => c.layout.display !== "none" && !c.layout.absolute)
          .map((c) => (main === x ? c.box.x - padding.left : c.box.y - padding.top))
          .map((start) => v2.clamp(start, 0, main.limit));
        main.setStops([...new Set(starts)]);
      }
      if (pendingIndexScroll) {
        applyPendingIndexScroll();
      }
      const sx = x.position.peek();
      const sy = y.position.peek();
      if (fadeConfig && view.clipFade) {
        const [fLeft, fRight] = axisFadePair(
          fadeConfig.left,
          fadeConfig.right,
          sx,
          x.limit,
          x.view.peek(),
        );
        const [fTop, fBottom] = axisFadePair(
          fadeConfig.top,
          fadeConfig.bottom,
          sy,
          y.limit,
          y.view.peek(),
        );
        const f = view.clipFade;
        if (f.top !== fTop || f.right !== fRight || f.bottom !== fBottom || f.left !== fLeft) {
          f.top = fTop;
          f.right = fRight;
          f.bottom = fBottom;
          f.left = fLeft;
          markPaint(view);
        }
      }
      if (view.scrollX === sx && view.scrollY === sy) return;
      view.scrollX = sx;
      view.scrollY = sy;
      for (const child of view.painted) markPaint(child);
      showBar();
    }),
  );
  onCleanup(
    ui.onFrame((dt) => {
      if (isDragging()) return;
      if (process.env.NODE_ENV !== "production") ui.internalSignalWrites++;
      try {
        for (const axis of axes) axis.step(dt);
      } finally {
        if (process.env.NODE_ENV !== "production") ui.internalSignalWrites--;
      }
    }),
  );
  const handle: ScrollHandle = {
    x: x.position,
    y: y.position,
    width: x.view,
    height: y.view,
    maxX: x.max,
    maxY: y.max,
    dragging,
    scrollTo(position, animated = true) {
      pendingIndexScroll = undefined;
      for (const [axis, to] of [
        [x, position.x],
        [y, position.y],
      ] as const) {
        if (to === undefined) continue;
        const stops = axis.stops.peek();
        if (stops.length > 0) axis.toIndex(nearestStop(stops, to), animated);
        else axis.to(to, animated);
      }
    },
    scrollBy: scrollByDelta,
    reveal: revealRect,
    cancel() {
      pendingIndexScroll = undefined;
      dragState.set({ phase: "idle" });
      stopWaiting?.();
      stopWaiting = undefined;
      for (const axis of axes) axis.stop();
    },
    index: main.index,
    count: () => main.stops().length,
    toIndex: (index, animated = true) => {
      pendingIndexScroll = undefined;
      if (extras?.indexTarget && main.stops.peek().length === 0) {
        runScrollToIndex(index, { align: "start", animate: animated });
      } else {
        main.toIndex(index, animated);
      }
    },
    scrollToIndex: runScrollToIndex,
  };
  const node = Box(
    // It is there to be smaller than its content.
    {
      minWidth: 0,
      minHeight: 0,
      ...(snap && {
        onShoulder(step: -1 | 1) {
          const before = main.index.peek();
          main.toIndex(before + step, true);
          return main.index.peek() !== before;
        },
      }),
      ...outer,
    },
    [
      view,
      scrollbar &&
        y.enabled &&
        Scrollbar({ axis: y, vertical: true, visible: barVisible, config: scrollbar }),
      scrollbar &&
        x.enabled &&
        Scrollbar({ axis: x, vertical: false, visible: barVisible, config: scrollbar }),
    ],
  );
  const result = Object.assign(node, { scroll: handle });
  ref?.(result);
  return result;
}

/** A window onto larger content: drag, flick, gamepad stick, or moving the focus. */
export function Scroll(props: ScrollProps, children?: UiChild): ScrollNode {
  return scrollBox(props, () => children ?? props.children);
}

export type VirtualListSize<T> = number | ((item: T, index: number) => number);

export interface VirtualListProps<T> extends Omit<ScrollProps, "scroll" | "snap" | "children"> {
  readonly each: Reactive<readonly T[]>;
  /** Scroll direction. Default "vertical". */
  readonly scroll?: "vertical" | "horizontal";
  /** Height (or width when horizontal) of every row, or of each one. A function without parameters stands for one size for all. */
  readonly itemHeight?: VirtualListSize<T>;
  /** Axis-neutral alias for `itemHeight`. */
  readonly itemSize?: VirtualListSize<T>;
  /** Enables dynamic measured item sizes along the main axis, using this initial estimate per item. */
  readonly estimateItemSize?: VirtualListSize<T>;
  /** Alias for `estimateItemSize`. */
  readonly estimateItemHeight?: VirtualListSize<T>;
  /** Items side by side in each row/column, for grids of cards. Needs a single fixed size. Default 1. */
  readonly lanes?: Reactive<number>;
  /** Space between rows, and between items of one row. */
  readonly itemGap?: number;
  /** What makes an item the same one after the list changed. Default: its position. */
  readonly by?: (item: T) => unknown;
  readonly children?: (item: ReadSignal<T>, index: ReadSignal<number>) => UiChild;
}

/** Rows kept beyond each edge, so the focus has somewhere to go before the list scrolls. */
const OVERSCAN = 2;

interface Entry<T> {
  readonly item: T;
  readonly index: number;
  readonly start: number;
  readonly size: number;
}

interface MeasuredEntry<T> {
  readonly size: number;
  readonly item: T;
  readonly estimate: number;
  readonly cross: number;
}

/** A list that only creates the rows in view, for thousands of items. */
export function VirtualList<T>(
  props: VirtualListProps<T>,
  row?: (item: ReadSignal<T>, index: ReadSignal<number>) => UiChild,
): ScrollNode {
  const {
    each,
    scroll = "vertical",
    itemHeight,
    itemSize,
    estimateItemSize,
    estimateItemHeight,
    lanes,
    itemGap = 0,
    by,
    children,
    ...rest
  } = props;
  const renderRow = row ?? children;
  if (!renderRow) {
    throw new Error("[ui] VirtualList requires a row render function");
  }
  const estimated = estimateItemSize ?? estimateItemHeight;
  const fixed = itemSize ?? itemHeight;
  if (estimated === undefined && fixed === undefined) {
    throw new Error("[ui] VirtualList requires itemHeight, itemSize, or estimateItemSize");
  }
  const horizontal = scroll === "horizontal";
  const dynamic = estimated !== undefined;
  const sizeSpec = (estimated ?? fixed) as VirtualListSize<T>;
  const same = !dynamic && (typeof sizeSpec === "number" || sizeSpec.length === 0);
  const measured = dynamic ? new Map<unknown, MeasuredEntry<T>>() : undefined;
  const sizesVersion = dynamic ? signal(0) : undefined;
  const crossView = dynamic ? signal(0) : undefined;
  const estimateOf = (item: T, i: number): number =>
    typeof sizeSpec === "function" ? sizeSpec(item, i) : sizeSpec;

  const offsets = computed(() => {
    if (same) return undefined;
    if (sizesVersion) sizesVersion();
    const cross = crossView ? crossView() : 0;
    const items = read(each);
    if (measured && by && measured.size > Math.max(256, items.length * 2)) {
      const keep = new Set(items.map(by));
      for (const key of measured.keys()) if (!keep.has(key)) measured.delete(key);
    }
    const starts = [0];
    for (let i = 0; i < items.length; i++) {
      const item = items[i] as T;
      const key = by ? by(item) : i;
      const est = estimateOf(item, i);
      let resolved: number | undefined;
      if (measured) {
        const cached = measured.get(key);
        if (cached !== undefined) {
          const crossValid = cross <= 0 || cached.cross <= 0 || cached.cross === cross;
          if (cached.item === item && cached.estimate === est && crossValid) {
            resolved = cached.size;
          } else {
            measured.delete(key);
          }
        }
      }
      const raw = resolved ?? est;
      starts.push((starts[i] as number) + Math.max(0, raw) + itemGap);
    }
    return starts;
  });
  const laneCount = computed(() => {
    const count = Math.max(1, Math.floor(read(lanes) ?? 1));
    if (count > 1 && !same) {
      throw new Error("[ui] VirtualList: lanes need one fixed itemHeight/itemSize for all items");
    }
    return count;
  });
  const rowCount = computed(() => Math.ceil(read(each).length / laneCount()));
  const pitch = () => read(sizeSpec as Reactive<number>) + itemGap;
  const startOf = (r: number) => offsets()?.[r] ?? r * pitch();
  const total = () => Math.max(0, startOf(rowCount()) - (rowCount() > 0 ? itemGap : 0));
  const rowAt = (pos: number): number => {
    const starts = offsets();
    if (!starts) return Math.floor(pos / pitch());
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if ((starts[middle] as number) <= pos) low = middle;
      else high = middle - 1;
    }
    return low;
  };
  const itemTarget = (rawIndex: number) => {
    const items = read(each);
    if (items.length === 0 || !Number.isFinite(rawIndex)) return undefined;
    const clamped = v2.clamp(Math.floor(rawIndex), 0, items.length - 1);
    const perRow = laneCount();
    const rowIdx = Math.floor(clamped / perRow);
    const start = startOf(rowIdx);
    const nextStart = startOf(rowIdx + 1);
    const size = Math.max(0, nextStart - start - itemGap);
    const rowMeasured = !measured || measured.has(by ? by(items[clamped] as T) : clamped);
    return { start, size, measured: rowMeasured };
  };

  return scrollBox(
    { ...rest, scroll },
    ({ x, y }) => {
      const axis = horizontal ? x : y;
      const crossAxis = horizontal ? y : x;
      if (crossView) {
        watch(() => {
          crossView.set(crossAxis.view());
        });
      }
      if (same) {
        let before = untrack(pitch);
        watch(() => {
          const now = pitch();
          if (now !== before) axis.rescale(now / before);
          before = now;
        });
      }
      /** Includes the rows it is about to scroll to, unless that is a long way. */
      const span = computed(() => {
        const viewSize = axis.view();
        const maxStart = Math.max(0, total() - viewSize);
        const at = v2.clamp(axis.position(), 0, maxStart);
        const to = v2.clamp(axis.destination, 0, maxStart);
        return Math.abs(to - at) > viewSize
          ? { from: at, until: at + viewSize }
          : { from: Math.min(at, to), until: Math.max(at, to) + viewSize };
      });
      const first = computed(() => Math.max(0, rowAt(span().from) - OVERSCAN));
      const last = computed(() => Math.min(rowCount(), rowAt(span().until) + 1 + OVERSCAN));
      const shown = computed(() => {
        const items = read(each);
        const perRow = laneCount();
        const out: Entry<T>[] = [];
        for (let i = first() * perRow; i < Math.min(items.length, last() * perRow); i++) {
          const r = Math.floor(i / perRow);
          const size = startOf(r + 1) - startOf(r) - itemGap;
          out.push({ item: items[i] as T, index: i, start: startOf(r), size });
        }
        return out;
      });
      const entry = (shownEntry: ReadSignal<Entry<T>>) =>
        Box(
          {
            position: "absolute",
            ...(horizontal
              ? {
                  left: () => shownEntry().start,
                  ...(dynamic ? {} : { width: () => shownEntry().size }),
                  top: () => `${((shownEntry().index % laneCount()) * 100) / laneCount()}%`,
                  height: () => `${100 / laneCount()}%`,
                  paddingBottom: () => (laneCount() > 1 ? itemGap : 0),
                }
              : {
                  top: () => shownEntry().start,
                  ...(dynamic ? {} : { height: () => shownEntry().size }),
                  left: () => `${((shownEntry().index % laneCount()) * 100) / laneCount()}%`,
                  width: () => `${100 / laneCount()}%`,
                  paddingRight: () => (laneCount() > 1 ? itemGap : 0),
                }),
            ...(measured &&
              sizesVersion && {
                onResize(w, h) {
                  const size = horizontal ? w : h;
                  if (!Number.isFinite(size) || size < 0) return;
                  const e = untrack(shownEntry);
                  const key = by ? by(e.item) : e.index;
                  const est = estimateOf(e.item, e.index);
                  const rowCross = horizontal ? h : w;
                  const cross = rowCross > 0 ? rowCross : crossView ? crossView.peek() : 0;
                  const prev = measured.get(key);
                  if (
                    prev &&
                    prev.size === size &&
                    prev.item === e.item &&
                    prev.estimate === est &&
                    prev.cross === cross
                  ) {
                    return;
                  }
                  measured.set(key, { size, item: e.item, estimate: est, cross });
                  sizesVersion.update((v) => v + 1);
                },
              }),
          },
          renderRow(
            () => shownEntry().item,
            () => shownEntry().index,
          ),
        );
      return Box(
        horizontal
          ? {
              width: total,
              height: "100%",
              marginBottom: () => (laneCount() > 1 ? -itemGap : 0),
            }
          : {
              height: total,
              marginRight: () => (laneCount() > 1 ? -itemGap : 0),
            },
        For(shown, entry, { by: (e) => (by ? by(e.item) : e.index), animate: false }),
      );
    },
    { indexTarget: itemTarget },
  );
}
