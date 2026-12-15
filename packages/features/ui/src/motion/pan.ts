import { v2 } from "@takten/math";

import { toLocal } from "../geometry";
import type { UiNode, UiPointerEvent } from "../node";
import { DRAG_SLOP } from "../pointer";
import type { Timing } from "../style";
import type { MotionToken } from "../theme";
import { Speed } from "./speed";
import { trackOf } from "./track";

/** Seconds of the release speed that a throw carries it on. */
const THROW = 0.2;

/** Limits for the `x` and `y` of the node. */
export interface PanBounds {
  readonly left?: number;
  readonly right?: number;
  readonly top?: number;
  readonly bottom?: number;
}

export interface PanRelease {
  readonly x: number;
  readonly y: number;
  /** Pointer displacement from press start (`startX`, `startY`) to release. */
  readonly totalX: number;
  readonly totalY: number;
  /** Per second. */
  readonly velocityX: number;
  readonly velocityY: number;
  /** Where the throw would carry it, inside the bounds. */
  readonly thrownX: number;
  readonly thrownY: number;
}

export interface PanOptions {
  /** Default: both. With one, drags in the other direction are left to whatever is around it. */
  readonly axis?: "x" | "y";
  readonly bounds?: PanBounds | (() => PanBounds);
  /** Beyond the bounds it follows the finger at this fraction. Default 0.35. */
  readonly elastic?: number;
  readonly onStart?: () => void;
  readonly onMove?: (x: number, y: number, totalX: number, totalY: number) => void;
  /** Says where it goes after the release, e.g. to the next page. Default: it stays, inside the bounds. */
  readonly settle?: (release: PanRelease) => { readonly x?: number; readonly y?: number } | void;
  /** How it goes there, starting with the speed of the finger. Default "spring". */
  readonly transition?: MotionToken | Timing;
}

/**
 * Lets a finger or the mouse move the node's `x` and `y`: cards to swipe away, sheets to pull up, knobs. Touching it
 * while it is still moving catches it. To drop things onto others, use `Draggable`.
 */
export function pan(node: UiNode, options: PanOptions): UiNode {
  const { axis, bounds, elastic = 0.35, onStart, onMove, settle, transition = "spring" } = options;
  const { ui, on } = node;
  const { onPointerDown, onPointerMove, onPointerUp, onPointerCancel } = on;
  const speed = { x: new Speed(), y: new Speed() };
  /** The finger minus the position, while it is held, plus the start position from pointerdown. */
  let grip:
    | {
        readonly finger: number;
        readonly x: number;
        readonly y: number;
        readonly startX: number;
        readonly startY: number;
      }
    | undefined;

  const fingerPos = (px: number, py: number) =>
    node.parent ? toLocal(node.parent, px, py) : { x: px, y: py };
  const finger = (e: UiPointerEvent) => fingerPos(e.x, e.y);
  const limit = (x: number, y: number) => {
    const b = (typeof bounds === "function" ? bounds() : bounds) ?? {};
    return {
      x: v2.clamp(x, b.left ?? -Infinity, b.right ?? Infinity),
      y: v2.clamp(y, b.top ?? -Infinity, b.bottom ?? Infinity),
    };
  };
  const place = (x: number, y: number) =>
    void node.animate(
      { ...(axis !== "y" && { x }), ...(axis !== "x" && { y }) },
      { duration: "none" },
    );
  const hold = (e: UiPointerEvent) => {
    const at = finger(e);
    const startAt = fingerPos(e.startX, e.startY);
    const { x, y } = node.paint;
    grip = { finger: e.id, x: at.x - x, y: at.y - y, startX: startAt.x, startY: startAt.y };
    speed.x.start(at.x, ui.time);
    speed.y.start(at.y, ui.time);
    place(x, y);
    e.capture();
    onStart?.();
  };
  const release = (velocityX: number, velocityY: number, e: UiPointerEvent) => {
    const at = finger(e);
    const totalX = grip ? at.x - grip.startX : e.x - e.startX;
    const totalY = grip ? at.y - grip.startY : e.y - e.startY;
    grip = undefined;
    const { x, y } = node.paint;
    const thrown = limit(x + velocityX * THROW, y + velocityY * THROW);
    const to = {
      ...limit(x, y),
      ...settle?.({
        x,
        y,
        totalX,
        totalY,
        velocityX,
        velocityY,
        thrownX: thrown.x,
        thrownY: thrown.y,
      }),
    };
    const timing = typeof transition === "string" ? { duration: transition } : transition;
    node.animate(
      { ...(axis !== "y" && { x: to.x }), ...(axis !== "x" && { y: to.y }) },
      { ...timing, velocity: { x: velocityX, y: velocityY } },
    );
  };

  on.onPointerDown = (e) => {
    onPointerDown?.(e);
    if (grip) return;
    if ((axis !== "y" && trackOf(node, "x")) || (axis !== "x" && trackOf(node, "y"))) hold(e);
  };
  on.onPointerMove = (e) => {
    onPointerMove?.(e);
    if (!grip) {
      const dx = Math.abs(e.x - e.startX);
      const dy = Math.abs(e.y - e.startY);
      const far = axis === "x" ? dx >= dy && dx : axis === "y" ? dy >= dx && dy : Math.max(dx, dy);
      if (Number(far) > DRAG_SLOP) hold(e);
      return;
    }
    if (grip.finger !== e.id) return;
    const at = finger(e);
    speed.x.move(at.x, ui.time);
    speed.y.move(at.y, ui.time);
    const free = { x: at.x - grip.x, y: at.y - grip.y };
    const inside = limit(free.x, free.y);
    const x = v2.lerpScalar(inside.x, free.x, elastic);
    const y = v2.lerpScalar(inside.y, free.y, elastic);
    place(x, y);
    onMove?.(node.paint.x, node.paint.y, at.x - grip.startX, at.y - grip.startY);
  };
  on.onPointerUp = (e) => {
    onPointerUp?.(e);
    if (grip?.finger !== e.id) return;
    release(axis === "y" ? 0 : speed.x.end(ui.time), axis === "x" ? 0 : speed.y.end(ui.time), e);
  };
  on.onPointerCancel = (e) => {
    onPointerCancel?.(e);
    if (grip?.finger === e.id) release(0, 0, e);
  };
  return node;
}
