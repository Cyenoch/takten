import type { Vec2 } from "@takten/math";
import { Effect, Layer } from "effect";

import {
  canvasColor,
  commandGesture,
  definePlugin,
  EditorServiceKey,
  moveGesture,
  pivotOf,
  rotateCommands,
  scaleCommands,
  showTransform,
  t,
  transformStarts,
  type TransformStart,
  type Viewport,
  type ViewportInteraction,
} from "../../client/api";
import { cursorAlong } from "../../client/viewport/frameHandles";
import { clearDragHud, setDragHud } from "../../client/viewport/gestures";
import { canWorldRotate } from "../../client/viewport/transform";

const X_COLOR = canvasColor.axisX;
const Y_COLOR = canvasColor.axisY;
/** Pixels. */
const ARM = 64;
const REACH = 8;
const RING = 56;
const BOX = 5;
const TURN_STEP = Math.PI / 12;
/** Round enough to read, and fine enough that the pointer does not jerk. */
const SCALE_STEP = { free: 0.05, snapping: 0.1 };

const near = (a: Vec2, b: Vec2, reach: number) => Math.hypot(a.x - b.x, a.y - b.y) <= reach;

function nearArm(p: Vec2, from: Vec2, direction: Vec2, pixel: number): boolean {
  const along = (p.x - from.x) * direction.x + (p.y - from.y) * direction.y;
  const across = (p.x - from.x) * direction.y - (p.y - from.y) * direction.x;
  return along > 0 && along < (ARM + REACH) * pixel && Math.abs(across) < REACH * pixel;
}

/** `null` while nothing that could be changed is selected. */
function currentPivot(starts: TransformStart[]): { starts: TransformStart[]; pivot: Vec2 } | null {
  return starts.length === 0 ? null : { starts, pivot: pivotOf(starts) };
}

const movable = (viewport: Viewport) => transformStarts(viewport, ["x", "y"]);

/** Several entities also go around their middle. */
function turnable(viewport: Viewport): TransformStart[] {
  const starts = transformStarts(viewport, ["rotation"]);
  const resolved = starts.length > 1 ? transformStarts(viewport, ["x", "y", "rotation"]) : starts;
  return resolved.every(canWorldRotate) ? resolved : [];
}

function wrapAngle(rad: number): number {
  let a = rad;
  while (a > Math.PI) a -= 2 * Math.PI;
  while (a < -Math.PI) a += 2 * Math.PI;
  return a;
}

function moveTool(viewport: Viewport): ViewportInteraction {
  const axisAt = (p: Vec2): "x" | "y" | "both" | null => {
    const pivot = currentPivot(movable(viewport))?.pivot;
    if (!pivot) return null;
    if (near(p, pivot, REACH * viewport.pixel)) return "both";
    if (nearArm(p, pivot, { x: 1, y: 0 }, viewport.pixel)) return "x";
    return nearArm(p, pivot, { x: 0, y: -1 }, viewport.pixel) ? "y" : null;
  };
  const cursors = { x: "ew-resize", y: "ns-resize", both: "move" };
  return {
    draw(draw) {
      const pivot = currentPivot(movable(viewport))?.pivot;
      if (!pivot) return;
      const { x, y } = pivot;
      const px = viewport.pixel;
      const [arm, head] = [ARM * px, 6 * px];
      draw.line(x, y, x + arm, y, { color: X_COLOR, width: 2 });
      draw.line(x, y, x, y - arm, { color: Y_COLOR, width: 2 });
      const right = x + arm;
      const top = y - arm;
      draw.path([right, y - head, right + 2 * head, y, right, y + head], true, {
        color: X_COLOR,
        fill: true,
      });
      draw.path([x - head, top, x, top - 2 * head, x + head, top], true, {
        color: Y_COLOR,
        fill: true,
      });
      draw.rect(x - BOX * px, y - BOX * px, 2 * BOX * px, 2 * BOX * px, {
        color: canvasColor.accent,
        fill: true,
      });
    },
    press(pointer) {
      const axis = axisAt(pointer);
      return axis && moveGesture(viewport, pointer, axis);
    },
    hover(pointer) {
      const axis = axisAt(pointer);
      return axis && cursors[axis];
    },
  };
}

function rotateTool(viewport: Viewport): ViewportInteraction {
  const isOnRing = (p: Vec2) => {
    const pivot = currentPivot(turnable(viewport))?.pivot;
    if (!pivot) return false;
    const distance = Math.hypot(p.x - pivot.x, p.y - pivot.y) / viewport.pixel;
    return Math.abs(distance - RING) < REACH;
  };
  let turned: { from: number; to: number } | null = null;
  return {
    draw(draw) {
      const pivot = currentPivot(turnable(viewport))?.pivot;
      if (!pivot) return;
      const radius = RING * viewport.pixel;
      draw.circle(pivot.x, pivot.y, radius, { color: canvasColor.accent, width: 2 });
      draw.circle(pivot.x, pivot.y, 3 * viewport.pixel, { color: canvasColor.accent, fill: true });
      for (const angle of turned ? [turned.from, turned.to] : []) {
        const end = {
          x: pivot.x + Math.cos(angle) * radius,
          y: pivot.y + Math.sin(angle) * radius,
        };
        draw.line(pivot.x, pivot.y, end.x, end.y, { color: canvasColor.accent, alpha: 0.7 });
      }
    },
    press(pointer) {
      const current = isOnRing(pointer) ? currentPivot(turnable(viewport)) : null;
      if (!current) return null;
      const { starts, pivot } = current;
      const angleOf = (p: Vec2) => Math.atan2(p.y - pivot.y, p.x - pivot.x);
      const from = angleOf(pointer);
      let lastAngle = 0;
      const gesture = commandGesture(viewport, "viewport.rotate", (to) => {
        let angle = wrapAngle(angleOf(to) - from);
        if (viewport.snapping || to.shift) angle = Math.round(angle / TURN_STEP) * TURN_STEP;
        lastAngle = angle;
        turned = { from, to: from + angle };
        return rotateCommands(viewport.editor, starts, pivot, angle);
      });
      const done = (finish: () => void) => () => {
        turned = null;
        clearDragHud(viewport);
        finish();
      };
      return {
        cursor: "grabbing",
        move(p) {
          gesture.move(p);
          showTransform(viewport, starts, "rotation");
          setDragHud(viewport, {
            kind: "rotate",
            degrees: (lastAngle * 180) / Math.PI,
            at: p,
          });
        },
        end: (p) => done(() => gesture.end(p))(),
        cancel: done(() => gesture.cancel()),
      };
    },
    hover: (pointer) => (isOnRing(pointer) ? "grab" : null),
  };
}

/** The axes of the first entity, on screen. */
function axesOf({ world }: TransformStart): { x: Vec2; y: Vec2 } {
  const unit = (x: number, y: number, fallback: Vec2): Vec2 => {
    const length = Math.hypot(x, y);
    return length > 0 ? { x: x / length, y: y / length } : fallback;
  };
  return {
    x: unit(world.a, world.b, { x: 1, y: 0 }),
    y: unit(-world.c, -world.d, { x: 0, y: -1 }),
  };
}

const SCALES = ["scaleX", "scaleY"] as const;

/** Single screen-space axis vector shared by `scaleTool` hover cursor and drag projection. */
function scaleDirection(
  axes: { readonly x: Vec2; readonly y: Vec2 },
  axis: "x" | "y" | "both",
): Vec2 {
  if (axis === "x") return axes.x;
  if (axis === "y") return axes.y;
  const bx = axes.x.x + axes.y.x;
  const by = axes.x.y + axes.y.y;
  const len = Math.hypot(bx, by);
  return len > 1e-3 ? { x: bx / len, y: by / len } : { x: Math.SQRT1_2, y: -Math.SQRT1_2 };
}

function scaleTool(viewport: Viewport): ViewportInteraction {
  const current = () => {
    const [start] = transformStarts(viewport, SCALES);
    return start && { start, at: { x: start.world.tx, y: start.world.ty }, axes: axesOf(start) };
  };
  const axisAt = (p: Vec2): "x" | "y" | "both" | null => {
    const now = current();
    if (!now) return null;
    if (near(p, now.at, REACH * viewport.pixel)) return "both";
    if (nearArm(p, now.at, now.axes.x, viewport.pixel)) return "x";
    return nearArm(p, now.at, now.axes.y, viewport.pixel) ? "y" : null;
  };
  return {
    draw(draw) {
      const now = current();
      if (!now) return;
      const px = viewport.pixel;
      const box = (x: number, y: number, color: number) =>
        draw.rect(x - BOX * px, y - BOX * px, 2 * BOX * px, 2 * BOX * px, { color, fill: true });
      const { at, axes } = now;
      for (const [axis, color] of [
        [axes.x, X_COLOR],
        [axes.y, Y_COLOR],
      ] as const) {
        const [x, y] = [at.x + axis.x * ARM * px, at.y + axis.y * ARM * px];
        draw.line(at.x, at.y, x, y, { color, width: 2 });
        box(x, y, color);
      }
      box(at.x, at.y, canvasColor.accent);
    },
    press(pointer) {
      const axis = axisAt(pointer);
      const now = current();
      if (!axis || !now) return null;
      const starts = transformStarts(viewport, SCALES);
      const px = viewport.pixel;
      const dir = scaleDirection(now.axes, axis);
      const gain = axis === "both" ? Math.SQRT2 : 1;
      let lastScale = { x: 1, y: 1 };
      const gesture = commandGesture(viewport, "viewport.scale", (to) => {
        const [dx, dy] = [to.x - pointer.x, to.y - pointer.y];
        // Dragging an arm by its own length doubles the size; center box projects along the same screen bisector as its hover cursor.
        const along = (dx * dir.x + dy * dir.y) * gain;
        let factor = 1 + along / (ARM * px);
        const step = viewport.snapping ? SCALE_STEP.snapping : SCALE_STEP.free;
        factor = Math.round(factor / step) * step;
        lastScale = {
          x: axis === "y" ? 1 : factor,
          y: axis === "x" ? 1 : factor,
        };
        return scaleCommands(viewport.editor, starts, lastScale);
      });
      return {
        cursor: cursorAlong(dir),
        ...gesture,
        move(to) {
          gesture.move(to);
          showTransform(viewport, starts, "scaleX", "scaleY");
          setDragHud(viewport, {
            kind: "scale",
            scaleX: lastScale.x,
            scaleY: lastScale.y,
            at: to,
          });
        },
        end(to) {
          clearDragHud(viewport);
          gesture.end(to);
        },
        cancel() {
          clearDragHud(viewport);
          gesture.cancel();
        },
      };
    },
    hover(pointer) {
      const axis = axisAt(pointer);
      const now = current();
      return axis && now ? cursorAlong(scaleDirection(now.axes, axis)) : null;
    },
  };
}

/** The tools that move, rotate and scale the selection. */
export const transformPlugin = definePlugin({
  name: "editor-transform",
  requires: [EditorServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const editor = yield* EditorServiceKey;
        const owner = "editor-transform";
        const { move, rotate, scale } = t.viewport;
        yield* editor.viewportTool(
          { id: "move", title: move, icon: "move", shortcut: "W", create: moveTool },
          owner,
        );
        yield* editor.viewportTool(
          {
            id: "rotate",
            title: rotate,
            icon: "rotate",
            shortcut: "E",
            create: rotateTool,
          },
          owner,
        );
        yield* editor.viewportTool(
          {
            id: "scale",
            title: scale,
            icon: "scale",
            shortcut: "R",
            create: scaleTool,
          },
          owner,
        );
      }),
    ),
});
