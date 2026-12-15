import type { Rect, Vec2 } from "@takten/math";

import { isViewportEditable } from "../tree";
import { canvasColor } from "./colors";
import { around } from "./entityShapes";
import {
  clearDragHud,
  commandGesture,
  setDragHud,
  showTransform,
  type ViewportGesture,
} from "./gestures";
import {
  canWorldAxisEdgeResize,
  canWorldRotate,
  planTransformCohort,
  rotateCommands,
  scaleCommands,
  transformStarts,
  worldScaleCommands,
  type TransformStart,
} from "./transform";
import type { Viewport, ViewportInteraction } from "./types";

/** Pixels. */
const REACH = 7;
const HALF = 3.5;
/** A frame smaller than this is easier to drag without them. */
const LEAST = 32;
/** With one on each side there is no room for those of the edges. */
const LEAST_WITH_EDGES = 120;
/** Closer to the origin, a pixel would be a large factor. */
const LEAST_ARM = 10;
/** Distance above the unified multi-select bounds for the rotation knob, in pixels. */
const ROTATE_ARM = 22;
const ROTATE_RADIUS = 4;
const TURN_STEP = Math.PI / 12;
/** Of the new scale. */
const SCALE_STEP = { free: 0.01, snapping: 0.1 };
const MIN_MULTI_SCALE = 0.01;

interface SingleHandle {
  readonly kind: "single";
  readonly at: Vec2;
  readonly arm: Vec2;
  readonly cursor: string;
  /** Which way it scales. */
  readonly x: boolean;
  readonly y: boolean;
}

interface MultiResizeHandle {
  readonly kind: "multi-resize";
  readonly at: Vec2;
  readonly anchor: Vec2;
  readonly cursor: string;
  readonly x: boolean;
  readonly y: boolean;
}

interface MultiRotateHandle {
  readonly kind: "multi-rotate";
  readonly at: Vec2;
  readonly cursor: "grab";
}

type AnyHandle = SingleHandle | MultiResizeHandle | MultiRotateHandle;

type FrameModel =
  | {
      readonly mode: "single";
      readonly start: TransformStart;
      readonly size: { readonly width: number; readonly height: number };
      readonly handles: readonly SingleHandle[];
    }
  | {
      readonly mode: "multi";
      readonly rect: Rect;
      readonly pivot: Vec2;
      readonly resizeStarts: readonly TransformStart[];
      readonly rotateStarts: readonly TransformStart[];
      readonly rotateFrom: Vec2 | null;
      readonly handles: readonly (MultiResizeHandle | MultiRotateHandle)[];
    };

const middle = (a: Vec2, b: Vec2): Vec2 => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const distance = (a: Vec2, b: Vec2) => Math.hypot(a.x - b.x, a.y - b.y);

function unit(x: number, y: number): Vec2 {
  const len = Math.hypot(x, y);
  return len > 0 ? { x: x / len, y: y / len } : { x: 0, y: 0 };
}

function wrapAngle(rad: number): number {
  let a = rad;
  while (a > Math.PI) a -= 2 * Math.PI;
  while (a < -Math.PI) a += 2 * Math.PI;
  return a;
}

/** The CSS resize cursor for pulling along a screen-space direction vector. */
export function cursorAlong({ x, y }: Vec2): string {
  const eighth = Math.round(Math.atan2(y, x) / (Math.PI / 4)) & 3;
  return (["ew-resize", "nwse-resize", "ns-resize", "nesw-resize"] as const)[eighth] ?? "move";
}

function singleFrameOf(viewport: Viewport, start: TransformStart): FrameModel | null {
  const corners = viewport.corners(start.id);
  if (!corners) return null;
  const [a, b, c, d] = corners as readonly [Vec2, Vec2, Vec2, Vec2];
  const px = viewport.pixel;
  const width = distance(a, b);
  const height = distance(b, c);
  const least = Math.min(width, height) / px;
  if (least < LEAST) return null;
  const { world } = start;
  const origin = { x: world.tx, y: world.ty };
  const cornerDir = (corner: Vec2, adj1: Vec2, adj2: Vec2): Vec2 => {
    const u1 = unit(corner.x - adj1.x, corner.y - adj1.y);
    const u2 = unit(corner.x - adj2.x, corner.y - adj2.y);
    return { x: u1.x + u2.x, y: u1.y + u2.y };
  };
  const edgeDir = (from: Vec2, to: Vec2): Vec2 => ({ x: to.x - from.x, y: to.y - from.y });
  const armFor = (at: Vec2, x: boolean, y: boolean): Vec2 => {
    const raw = { x: at.x - origin.x, y: at.y - origin.y };
    if (x && y) return raw;
    const [bx, by] = x ? [world.a, world.b] : [world.c, world.d];
    const bLenSq = bx * bx + by * by;
    if (bLenSq <= 1e-8) return { x: 0, y: 0 };
    const along = (raw.x * bx + raw.y * by) / bLenSq;
    return { x: bx * along, y: by * along };
  };
  const [midBC, midDA, midAB, midCD] = [middle(b, c), middle(d, a), middle(a, b), middle(c, d)];
  const handle = (at: Vec2, x: boolean, y: boolean, dir: Vec2): SingleHandle => ({
    kind: "single",
    at,
    arm: armFor(at, x, y),
    x,
    y,
    cursor: cursorAlong(dir),
  });
  const all: SingleHandle[] = [
    handle(a, true, true, cornerDir(a, b, d)),
    handle(b, true, true, cornerDir(b, a, c)),
    handle(c, true, true, cornerDir(c, b, d)),
    handle(d, true, true, cornerDir(d, a, c)),
    ...(least < LEAST_WITH_EDGES
      ? []
      : [
          handle(midBC, true, false, edgeDir(midDA, midBC)),
          handle(midDA, true, false, edgeDir(midBC, midDA)),
          handle(midAB, false, true, edgeDir(midCD, midAB)),
          handle(midCD, false, true, edgeDir(midAB, midCD)),
        ]),
  ];
  return {
    mode: "single",
    start,
    size: { width, height },
    handles: all.filter(({ arm }) => Math.hypot(arm.x, arm.y) >= LEAST_ARM * px),
  };
}

function entityPointsById(viewport: Viewport, id: string): readonly Vec2[] {
  const corners = viewport.corners(id);
  if (corners && corners.length > 0) return corners;
  const box = viewport.box(id);
  if (box) {
    const { x, y, width, height } = box.rect;
    return [
      { x, y },
      { x: x + width, y },
      { x: x + width, y: y + height },
      { x, y: y + height },
    ];
  }
  const m = viewport.matrix(id);
  return m ? [{ x: m.tx, y: m.ty }] : [];
}

function multiFrameOf(viewport: Viewport, cohort: readonly string[]): FrameModel | null {
  const rect = around(cohort.flatMap((id) => entityPointsById(viewport, id)));
  const pivot = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  const px = viewport.pixel;

  const resizePlan = planTransformCohort(viewport, cohort, ["x", "y", "scaleX", "scaleY"]);
  const rotatePlan = planTransformCohort(viewport, cohort, ["x", "y", "rotation"]);

  const resizeStarts = resizePlan.covered ? resizePlan.starts : [];
  const rotateStarts =
    rotatePlan.covered && rotatePlan.starts.every((s) => s.inherited.rotation || canWorldRotate(s))
      ? rotatePlan.starts
      : [];
  if (resizeStarts.length === 0 && rotateStarts.length === 0) return null;

  const handles: (MultiResizeHandle | MultiRotateHandle)[] = [];

  if (resizeStarts.length > 0) {
    const hasW = rect.width > 1e-3;
    const hasH = rect.height > 1e-3;
    const minSpanPx = Math.min(rect.width, rect.height) / px;
    const allowCorners = hasW && hasH && minSpanPx >= LEAST;
    const allowEdgeResize = resizeStarts.every(canWorldAxisEdgeResize);
    const [left, top, right, bottom] = [rect.x, rect.y, rect.x + rect.width, rect.y + rect.height];

    if (allowCorners) {
      handles.push(
        {
          kind: "multi-resize",
          at: { x: left, y: top },
          anchor: { x: right, y: bottom },
          x: true,
          y: true,
          cursor: "nwse-resize",
        },
        {
          kind: "multi-resize",
          at: { x: right, y: top },
          anchor: { x: left, y: bottom },
          x: true,
          y: true,
          cursor: "nesw-resize",
        },
        {
          kind: "multi-resize",
          at: { x: right, y: bottom },
          anchor: { x: left, y: top },
          x: true,
          y: true,
          cursor: "nwse-resize",
        },
        {
          kind: "multi-resize",
          at: { x: left, y: bottom },
          anchor: { x: right, y: top },
          x: true,
          y: true,
          cursor: "nesw-resize",
        },
      );
    }
    if (
      allowEdgeResize &&
      hasW &&
      rect.width / px >= LEAST &&
      (rect.height / px >= LEAST_WITH_EDGES || !allowCorners)
    ) {
      handles.push(
        {
          kind: "multi-resize",
          at: { x: right, y: pivot.y },
          anchor: { x: left, y: pivot.y },
          x: true,
          y: false,
          cursor: "ew-resize",
        },
        {
          kind: "multi-resize",
          at: { x: left, y: pivot.y },
          anchor: { x: right, y: pivot.y },
          x: true,
          y: false,
          cursor: "ew-resize",
        },
      );
    }
    if (
      allowEdgeResize &&
      hasH &&
      rect.height / px >= LEAST &&
      (rect.width / px >= LEAST_WITH_EDGES || !allowCorners)
    ) {
      handles.push(
        {
          kind: "multi-resize",
          at: { x: pivot.x, y: top },
          anchor: { x: pivot.x, y: bottom },
          x: false,
          y: true,
          cursor: "ns-resize",
        },
        {
          kind: "multi-resize",
          at: { x: pivot.x, y: bottom },
          anchor: { x: pivot.x, y: top },
          x: false,
          y: true,
          cursor: "ns-resize",
        },
      );
    }
  }

  let rotateFrom: Vec2 | null = null;
  if (rotateStarts.length > 0) {
    rotateFrom = { x: pivot.x, y: rect.y };
    handles.push({
      kind: "multi-rotate",
      at: { x: pivot.x, y: rect.y - ROTATE_ARM * px },
      cursor: "grab",
    });
  }

  return {
    mode: "multi",
    rect,
    pivot,
    resizeStarts,
    rotateStarts,
    rotateFrom,
    handles,
  };
}

function modelOf(viewport: Viewport): FrameModel | null {
  const { editor } = viewport;
  const open = editor.document;
  if (open.kind !== "ok") return null;
  const file = open.file ?? editor.ui?.state?.file ?? null;
  const cohort = [...new Set(viewport.selection)].filter((id) => {
    if (!isViewportEditable(file, open.resolved, id) || viewport.isBackground(id)) return false;
    const entity = open.resolved.entities.get(id);
    return Boolean(entity?.components["Transform2D"] && viewport.matrix(id));
  });

  if (cohort.length >= 2) {
    return multiFrameOf(viewport, cohort);
  }
  const scaleStarts = transformStarts(viewport, ["scaleX", "scaleY"]).filter(
    (s) => !viewport.isBackground(s.id),
  );
  const [only, ...others] = scaleStarts;
  if (!only || others.length > 0) return null;
  return singleFrameOf(viewport, only);
}

/** From a point to the nearest of them. */
export function distanceToFrame(viewport: Viewport, p: Vec2): number {
  const handles: readonly AnyHandle[] = modelOf(viewport)?.handles ?? [];
  return Math.min(...handles.map(({ at }) => distance(at, p)));
}

/**
 * Corners and edges of the selected entity (or unified AABB + rotation handle for 2+ unlocked entities),
 * scaling or rotating cleanly in one atomic transaction.
 */
export function frameHandles(viewport: Viewport): ViewportInteraction {
  const handleAt = (p: Vec2) => {
    const now = modelOf(viewport);
    if (!now) return null;
    const reach = REACH * viewport.pixel;
    let best: AnyHandle | null = null;
    let bestDist = reach;
    for (const handle of now.handles) {
      const d = distance(handle.at, p);
      if (d <= bestDist) {
        bestDist = d;
        best = handle;
      }
    }
    return best ? { model: now, handle: best } : null;
  };
  let activeRotate: { readonly pivot: Vec2; readonly from: number; readonly to: number } | null =
    null;

  return {
    draw(draw) {
      const now = modelOf(viewport);
      if (!now) return;
      const px = viewport.pixel;
      if (now.mode === "multi") {
        const { rect, pivot, rotateFrom } = now;
        draw.rect(rect.x, rect.y, rect.width, rect.height, {
          color: canvasColor.accent,
          width: 1.5,
        });
        draw.circle(pivot.x, pivot.y, 2.5 * px, { color: canvasColor.accent, fill: true });
        if (rotateFrom) {
          const knob = now.handles.find((h) => h.kind === "multi-rotate");
          if (knob) {
            draw.line(rotateFrom.x, rotateFrom.y, knob.at.x, knob.at.y, {
              color: canvasColor.accent,
              width: 1.5,
            });
            draw.circle(knob.at.x, knob.at.y, ROTATE_RADIUS * px, { color: 0xffffff, fill: true });
            draw.circle(knob.at.x, knob.at.y, ROTATE_RADIUS * px, {
              color: canvasColor.accent,
              width: 1.5,
            });
          }
        }
        if (activeRotate) {
          const arm = ROTATE_ARM * px;
          for (const angle of [activeRotate.from, activeRotate.to]) {
            draw.line(
              activeRotate.pivot.x,
              activeRotate.pivot.y,
              activeRotate.pivot.x + Math.cos(angle) * arm,
              activeRotate.pivot.y + Math.sin(angle) * arm,
              { color: canvasColor.accent, alpha: 0.7 },
            );
          }
        }
      }
      const half = HALF * px;
      for (const handle of now.handles) {
        if (handle.kind === "multi-rotate") continue;
        const box = [handle.at.x - half, handle.at.y - half, 2 * half, 2 * half] as const;
        draw.rect(...box, { color: 0xffffff, fill: true });
        draw.rect(...box, { color: canvasColor.accent, width: 1.5 });
      }
    },
    press(pointer): ViewportGesture | null {
      const pressed = handleAt(pointer);
      if (!pressed) return null;
      const { model, handle } = pressed;

      if (handle.kind === "single" && model.mode === "single") {
        const { start, size } = model;
        const { local } = start;
        const { arm } = handle;
        const length = arm.x * arm.x + arm.y * arm.y;
        if (length <= 1e-8) return null;
        let lastFactor = 1;
        const gesture = commandGesture(viewport, "viewport.scale", (to) => {
          const by = ((to.x - pointer.x) * arm.x + (to.y - pointer.y) * arm.y) / length;
          const step = viewport.snapping ? SCALE_STEP.snapping : SCALE_STEP.free;
          const from = handle.x ? local.scaleX : local.scaleY;
          // Nothing is left to drag of what has no size.
          const nextSize = Math.max(step, Math.round((Math.abs(from) * (1 + by)) / step) * step);
          const factor = nextSize / Math.abs(from);
          lastFactor = factor;
          return scaleCommands(viewport.editor, [start], {
            x: handle.x ? factor : 1,
            y: handle.y ? factor : 1,
          });
        });
        return {
          cursor: handle.cursor,
          move(to) {
            gesture.move(to);
            showTransform(viewport, [start], "scaleX", "scaleY");
            setDragHud(viewport, {
              kind: "resize",
              width: size.width * (handle.x ? lastFactor : 1),
              height: size.height * (handle.y ? lastFactor : 1),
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
      }

      if (handle.kind === "multi-resize" && model.mode === "multi") {
        const { rect, pivot, resizeStarts } = model;
        let lastScale = { x: 1, y: 1 };
        const gesture = commandGesture(
          viewport,
          "viewport.scale",
          (to) => {
            const anchor = to.alt ? pivot : handle.anchor;
            const rawTarget = {
              x: handle.at.x + (to.x - pointer.x),
              y: handle.at.y + (to.y - pointer.y),
            };
            const target = viewport.snapping ? viewport.snap(rawTarget.x, rawTarget.y) : rawTarget;
            let sx = 1;
            let sy = 1;
            if (handle.x && handle.y) {
              const v0 = { x: handle.at.x - anchor.x, y: handle.at.y - anchor.y };
              const denom = v0.x * v0.x + v0.y * v0.y;
              let factor = 1;
              if (denom > 0) {
                if (viewport.snapping) {
                  const useX =
                    Math.abs(to.x - pointer.x) * Math.abs(v0.y) >=
                    Math.abs(to.y - pointer.y) * Math.abs(v0.x);
                  const rawFactor = useX
                    ? (target.x - anchor.x) / v0.x
                    : (target.y - anchor.y) / v0.y;
                  factor = Math.max(MIN_MULTI_SCALE, rawFactor);
                } else {
                  const v1 = { x: target.x - anchor.x, y: target.y - anchor.y };
                  factor = Math.max(MIN_MULTI_SCALE, (v1.x * v0.x + v1.y * v0.y) / denom);
                }
              }
              sx = factor;
              sy = factor;
            } else if (handle.x) {
              const span = handle.at.x - anchor.x;
              sx = span !== 0 ? Math.max(MIN_MULTI_SCALE, (target.x - anchor.x) / span) : 1;
            } else if (handle.y) {
              const span = handle.at.y - anchor.y;
              sy = span !== 0 ? Math.max(MIN_MULTI_SCALE, (target.y - anchor.y) / span) : 1;
            }
            lastScale = { x: sx, y: sy };
            return worldScaleCommands(viewport.editor, resizeStarts, anchor, lastScale);
          },
          () => clearDragHud(viewport),
        );
        return {
          cursor: handle.cursor,
          move(to) {
            gesture.move(to);
            setDragHud(viewport, {
              kind: "resize",
              width: rect.width * lastScale.x,
              height: rect.height * lastScale.y,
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
      }

      if (handle.kind === "multi-rotate" && model.mode === "multi") {
        const { pivot, rotateStarts } = model;
        const angleOf = (p: Vec2) => Math.atan2(p.y - pivot.y, p.x - pivot.x);
        const from = angleOf(pointer);
        let lastAngle = 0;
        const finish = () => {
          activeRotate = null;
          clearDragHud(viewport);
        };
        const gesture = commandGesture(
          viewport,
          "viewport.rotate",
          (to) => {
            let angle = wrapAngle(angleOf(to) - from);
            if (viewport.snapping || to.shift) angle = Math.round(angle / TURN_STEP) * TURN_STEP;
            lastAngle = angle;
            activeRotate = { pivot, from, to: from + angle };
            return rotateCommands(viewport.editor, rotateStarts, pivot, angle);
          },
          finish,
        );
        return {
          cursor: "grabbing",
          move(to) {
            gesture.move(to);
            setDragHud(viewport, {
              kind: "rotate",
              degrees: (lastAngle * 180) / Math.PI,
              at: to,
            });
          },
          end(to) {
            finish();
            gesture.end(to);
          },
          cancel() {
            finish();
            gesture.cancel();
          },
        };
      }

      return null;
    },
    hover: (pointer) => handleAt(pointer)?.handle.cursor ?? null,
  };
}
