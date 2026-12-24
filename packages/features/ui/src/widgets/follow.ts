import type { EntityId } from "@takten/ecs";
import { v2, type Rect, type Vec2, type Vec3 } from "@takten/math";
import {
  isVisualPointRef,
  projectUnclipped3D,
  requireView2D,
  worldToScreen,
  type View2D,
  type View3D,
  type VisualPoint,
} from "@takten/render";
import { onCleanup, read, signal, type Reactive, type ReadSignal } from "@takten/signals";

import { Box, type BoxProps } from "../box";
import { wayOut } from "../clearance";
import { useUi } from "../create";
import type { UiChild } from "../element";
import { drawnHeight, screenRect, toParent, drawnWidth, toLocal } from "../geometry";
import { Icon } from "../image";
import { markPaint, type UiNode } from "../node";
import type { Ui } from "../ui";

/** An entity, or a function that gives a position in the world; undefined hides what follows it. */
export type Followed = EntityId | (() => EntityId | Readonly<Vec2> | undefined);

interface FollowBase {
  readonly at: Followed;
  /** World units from there, such as up to the top of a head. */
  readonly offset?: Readonly<Vec2>;
  /** One of `render.views`, for split screens. Default: the main one. */
  readonly view?: () => View2D;
}

/** Where it is on the screen, in UI units. */
function screenPoint(ui: Ui, { at, offset }: FollowBase, view: View2D): Vec2 | undefined {
  const target = typeof at === "function" ? at() : at;
  const world = typeof target === "number" ? ui.services.positionOf(target) : target;
  if (!world) return undefined;
  const p = worldToScreen(view, world.x + (offset?.x ?? 0), world.y + (offset?.y ?? 0));
  const { scale } = ui.viewport.peek();
  return v2.scale(p, p, 1 / scale);
}

function resolvePoint3D(ui: Ui, point: VisualPoint | undefined): Vec3 | undefined {
  if (!point) return undefined;
  if (ui.services.resolvePoint3D) return ui.services.resolvePoint3D(point);
  if (isVisualPointRef(point)) return undefined;
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y) || !Number.isFinite(point.z)) {
    return undefined;
  }
  return point;
}

/** Puts a point of the node's box to a place on the screen. Nothing is laid out for that. */
function moveTo(node: UiNode, at: Vec2, origin: Readonly<Vec2>): boolean {
  const p = node.parent ? toLocal(node.parent, at.x, at.y) : at;
  if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) return false;
  const anchor = toParent(node, {
    x: origin.x * drawnWidth(node),
    y: origin.y * drawnHeight(node),
  });
  const dx = node.paint.dx + (p.x - anchor.x);
  const dy = node.paint.dy + (p.y - anchor.y);
  const moved = dx !== node.paint.dx || dy !== node.paint.dy;
  // Once more when it stops, to land on whole pixels.
  if (!moved && !node.drifting) return true;
  node.drifting = moved;
  node.paint.dx = dx;
  node.paint.dy = dy;
  markPaint(node);
  return true;
}

function show(node: UiNode, visible: boolean): void {
  if (node.concealed === !visible) return;
  node.concealed = !visible;
  markPaint(node);
}

export interface Follow2DProps extends FollowBase, Omit<BoxProps, "position" | "sharedId"> {
  readonly space?: "2d";
  /** The point of the box that is there: (0, 0) is its top-left corner. Default (0.5, 0.5). */
  readonly origin?: Readonly<Vec2>;
}

export interface Follow3DProps extends Omit<BoxProps, "position" | "sharedId"> {
  readonly space: "3d";
  readonly at: Reactive<VisualPoint | undefined>;
  readonly view: () => View3D | undefined;
  /** The point of the box that is there: (0, 0) is its top-left corner. Default (0.5, 0.5). */
  readonly origin?: Readonly<Vec2>;
  /** Optional game-provided visibility gate evaluated during placement, outside layout. */
  readonly visible?: Reactive<boolean>;
}

export type FollowProps = Follow2DProps | Follow3DProps;

function is3DFollowProps(props: FollowProps): props is Follow3DProps {
  return props.space === "3d";
}

function is3DOffscreenProps(props: OffscreenProps): props is Offscreen3DProps {
  return props.space === "3d";
}

/**
 * Stays on something in the world while it and the camera move: health bars, names, speech bubbles. Its size on the
 * screen does not depend on the zoom. Mount it with `safeArea: false`, below the views that should cover it. A
 * layout transition would fight with the place it follows, so leave `layout` out of its `transition`.
 */
export function Follow(props: FollowProps, children?: UiChild): UiNode {
  const ui = useUi();
  if (is3DFollowProps(props)) {
    const {
      space: _space,
      at: _at,
      view,
      origin = { x: 0.5, y: 0.5 },
      visible: _visible,
      ...box
    } = props;
    const node = Box({ ...box, position: "absolute", left: 0, top: 0 }, children);
    const place = () => {
      if (props.visible !== undefined && !read(props.visible)) {
        show(node, false);
        return;
      }
      const through = view();
      if (!through || through.kind !== "3d") {
        show(node, false);
        return;
      }
      const worldPos = resolvePoint3D(ui, read(props.at));
      if (!worldPos) {
        show(node, false);
        return;
      }
      const proj = projectUnclipped3D(through, worldPos);
      if (proj.kind !== "inside") {
        show(node, false);
        return;
      }
      const { scale } = ui.viewport.peek();
      if (!(scale > 0 && Number.isFinite(scale))) {
        show(node, false);
        return;
      }
      const placed = moveTo(node, { x: proj.x / scale, y: proj.y / scale }, origin);
      show(node, placed);
    };
    onCleanup(ui.onPlace(place));
    return node;
  }

  const {
    space: _space,
    at: _at,
    offset: _offset,
    view,
    origin = { x: 0.5, y: 0.5 },
    ...box
  } = props;
  const node = Box({ ...box, position: "absolute", left: 0, top: 0 }, children);
  const place = () => {
    const p = screenPoint(ui, props, view?.() ?? requireView2D(ui.services.mainView()));
    show(node, p !== undefined);
    if (p) moveTo(node, p, origin);
  };
  onCleanup(ui.onPlace(place));
  return node;
}

export interface PointerState {
  /** Radians from the indicator to what it stands for; 0 is right, and it grows clockwise. */
  readonly angle: number;
  /** World units (or metres for 3D views) from the eye / view centre. */
  readonly distance: number;
}

export interface Offscreen2DProps extends FollowBase, Omit<BoxProps, "position" | "sharedId"> {
  readonly space?: "2d";
  /** From the edge of the safe area to its middle, in UI units. Default 32. */
  readonly inset?: number;
}

export interface Offscreen3DProps extends Follow3DProps {
  /** Margin inside the safe viewport edges around the marker, in UI units. Default 32. */
  readonly inset?: number;
  /** Invoked on visible placement with clockwise angle from +X (radians) and distance in metres from the eye. */
  readonly onDirection?: (angle: number, distance: number) => void;
}

export type OffscreenProps = Offscreen2DProps | Offscreen3DProps;

interface Bounds {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

function containsPoint(bounds: Bounds, x: number, y: number): boolean {
  return (
    x >= bounds.left - 1e-4 &&
    x <= bounds.right + 1e-4 &&
    y >= bounds.top - 1e-4 &&
    y <= bounds.bottom + 1e-4
  );
}

/** Shifts `spot` out of `occluded` rectangles while keeping the full marker inside `validBounds`. */
function clearOccluded(
  spot: Vec2,
  validBounds: Bounds,
  extLeft: number,
  extTop: number,
  markerW: number,
  markerH: number,
  occluded: readonly Rect[],
): Vec2 | undefined {
  const makeRect = (x: number, y: number): Rect => ({
    x: x - extLeft,
    y: y - extTop,
    width: markerW,
    height: markerH,
  });
  if (occluded.length === 0) return containsPoint(validBounds, spot.x, spot.y) ? spot : undefined;
  let current: Vec2 = { x: spot.x, y: spot.y };
  for (let pass = 0; pass < 4; pass++) {
    const own = makeRect(current.x, current.y);
    const out = wayOut(own, occluded);
    if (!out) return containsPoint(validBounds, current.x, current.y) ? current : undefined;
    // Try `wayOut`'s down/left displacements first (smaller displacement first), then up/right as fallback.
    const candidates: Vec2[] =
      out.down <= out.left
        ? [
            { x: current.x, y: current.y + out.down },
            { x: current.x - out.left, y: current.y },
          ]
        : [
            { x: current.x - out.left, y: current.y },
            { x: current.x, y: current.y + out.down },
          ];
    // Compute upward/rightward escape distances in case down/left both exit the usable viewport.
    let up = 0;
    let right = 0;
    for (const o of occluded) {
      const x0 = Math.max(own.x, o.x);
      const y0 = Math.max(own.y, o.y);
      const x1 = Math.min(own.x + own.width, o.x + o.width);
      const y1 = Math.min(own.y + own.height, o.y + o.height);
      if (x1 - x0 < 0.01 || y1 - y0 < 0.01) continue;
      up = Math.max(up, own.y + own.height + 6 - o.y);
      right = Math.max(right, o.x + o.width + 6 - own.x);
    }
    if (up > 0) candidates.push({ x: current.x, y: current.y - up });
    if (right > 0) candidates.push({ x: current.x + right, y: current.y });

    let next: Vec2 | undefined;
    // Prefer a candidate that is immediately clear and inside bounds; otherwise pick the first in-bounds shift.
    for (const cand of candidates) {
      if (!containsPoint(validBounds, cand.x, cand.y)) continue;
      if (!wayOut(makeRect(cand.x, cand.y), occluded)) return cand;
      next ??= cand;
    }
    if (!next) return undefined;
    current = next;
  }
  return containsPoint(validBounds, current.x, current.y) &&
    !wayOut(makeRect(current.x, current.y), occluded)
    ? current
    : undefined;
}

/**
 * Stands at the edge of the screen in the direction of something that is out of view. Default content: an arrow in the
 * colour of its text. Mount it with `safeArea: false`; it keeps clear of notches and the menu button itself.
 */
export function Offscreen(
  props: OffscreenProps,
  content?: (state: ReadSignal<PointerState>) => UiChild,
): UiNode {
  const ui = useUi();
  const state = signal<PointerState>({ angle: 0, distance: 0 });

  if (is3DOffscreenProps(props)) {
    const {
      space: _space,
      at: _at,
      view,
      origin = { x: 0.5, y: 0.5 },
      visible: _visible,
      inset = 32,
      onDirection,
      ...box
    } = props;
    const node = Box(
      {
        hit: "ignoreAll",
        color: "accent",
        ...box,
        position: "absolute",
        left: 0,
        top: 0,
      },
      content?.(state) ??
        Box(
          { padding: 8, radius: "full", background: "surface/80" },
          Icon({ name: "pointer", size: 24, rotate: () => state().angle }),
        ),
    );
    show(node, false);

    const hide = (): void => {
      show(node, false);
    };

    const place = () => {
      if (props.visible !== undefined && !read(props.visible)) {
        hide();
        return;
      }
      const through = view();
      if (!through || through.kind !== "3d") {
        hide();
        return;
      }
      const worldPos = resolvePoint3D(ui, read(props.at));
      if (!worldPos) {
        hide();
        return;
      }
      const proj = projectUnclipped3D(through, worldPos);
      if (proj.kind !== "outside") {
        hide();
        return;
      }
      const { scale, width, height, safeArea, occluded } = ui.viewport.peek();
      if (!(scale > 0 && Number.isFinite(scale))) {
        hide();
        return;
      }
      const margin = Number.isFinite(inset) && inset >= 0 ? inset : 0;
      const r = through.viewport;
      const vLeft = r.x / scale;
      const vTop = r.y / scale;
      const vRight = (r.x + r.width) / scale;
      const vBottom = (r.y + r.height) / scale;
      const safeLeft = Math.max(vLeft, safeArea.left);
      const safeTop = Math.max(vTop, safeArea.top);
      const safeRight = Math.min(vRight, width - safeArea.right);
      const safeBottom = Math.min(vBottom, height - safeArea.bottom);

      const marker = screenRect(node);
      const anchor = screenRect(node, {
        x: origin.x * drawnWidth(node),
        y: origin.y * drawnHeight(node),
        width: 0,
        height: 0,
      });
      const { width: markerW, height: markerH } = marker;
      const extLeft = anchor.x - marker.x;
      const extTop = anchor.y - marker.y;
      const extRight = markerW - extLeft;
      const extBottom = markerH - extTop;
      const validBounds: Bounds = {
        left: safeLeft + extLeft,
        top: safeTop + extTop,
        right: safeRight - extRight,
        bottom: safeBottom - extBottom,
      };
      const room: Bounds = {
        left: validBounds.left + margin,
        top: validBounds.top + margin,
        right: validBounds.right - margin,
        bottom: validBounds.bottom - margin,
      };
      if (room.left > room.right || room.top > room.bottom) {
        hide();
        return;
      }

      const p = { x: proj.x / scale, y: proj.y / scale };
      const vcx = (vLeft + vRight) / 2;
      const vcy = (vTop + vBottom) / 2;
      const rx = v2.clamp(vcx, room.left, room.right);
      const ry = v2.clamp(vcy, room.top, room.bottom);
      const dx = p.x - vcx;
      const dy = p.y - vcy;
      if (dx === 0 && dy === 0) {
        hide();
        return;
      }
      const tx = dx > 0 ? (room.right - rx) / dx : dx < 0 ? (room.left - rx) / dx : Infinity;
      const ty = dy > 0 ? (room.bottom - ry) / dy : dy < 0 ? (room.top - ry) / dy : Infinity;
      const share = Math.min(tx, ty);
      if (!Number.isFinite(share) || share < 0) {
        hide();
        return;
      }
      const initialSpot = { x: rx + dx * share, y: ry + dy * share };
      const spot = clearOccluded(
        initialSpot,
        validBounds,
        extLeft,
        extTop,
        markerW,
        markerH,
        occluded,
      );
      if (!spot) {
        hide();
        return;
      }

      const placed = moveTo(node, spot, origin);
      if (!placed) {
        hide();
        return;
      }
      show(node, true);

      const adx = p.x - spot.x;
      const ady = p.y - spot.y;
      const angle = Math.hypot(adx, ady) > 1e-6 ? Math.atan2(ady, adx) : Math.atan2(dy, dx);
      const distance = Math.hypot(
        worldPos.x - through.pose.m03,
        worldPos.y - through.pose.m13,
        worldPos.z - through.pose.m23,
      );
      const prev = state.peek();
      if (prev.angle !== angle || prev.distance !== distance) {
        state.set({ angle, distance });
      }
      onDirection?.(angle, distance);
    };
    onCleanup(ui.onPlace(place));
    return node;
  }

  const away = signal(false);
  const { space: _space, at: _at, offset: _offset, view, inset = 32, ...box } = props;
  const node = Box(
    {
      transition: "fast",
      hit: "ignoreAll",
      color: "accent",
      ...box,
      position: "absolute",
      left: 0,
      top: 0,
    },
    Box(
      { opacity: () => (away() ? 1 : 0), scale: () => (away() ? 1 : 0.6), transition: "fast" },
      content?.(state) ??
        Box(
          { padding: 8, radius: "full", background: "surface/80" },
          Icon({ name: "pointer", size: 24, rotate: () => state().angle }),
        ),
    ),
  );
  const place = () => {
    const through = view?.() ?? requireView2D(ui.services.mainView());
    const p = screenPoint(ui, props, through);
    const { scale, width, height, safeArea, occluded } = ui.viewport.peek();
    const r = through.viewport;
    const [left, top] = [r.x / scale, r.y / scale];
    const [right, bottom] = [left + r.width / scale, top + r.height / scale];
    away.set(p !== undefined && (p.x < left || p.x > right || p.y < top || p.y > bottom));
    // It fades out where it is.
    if (!p || !away.peek()) return;
    const room = {
      left: Math.max(left, safeArea.left) + inset,
      top: Math.max(top, safeArea.top) + inset,
      right: Math.min(right, width - safeArea.right) - inset,
      bottom: Math.min(bottom, height - safeArea.bottom) - inset,
    };
    const spot = edgePoint(room, p);
    const own: Rect = {
      x: spot.x - node.box.width / 2,
      y: spot.y - node.box.height / 2,
      width: node.box.width,
      height: node.box.height,
    };
    const out = wayOut(own, occluded);
    if (out && out.down <= out.left) spot.y += out.down;
    else if (out) spot.x -= out.left;
    moveTo(node, spot, { x: 0.5, y: 0.5 });
    const angle = Math.atan2(p.y - spot.y, p.x - spot.x);
    const zoom = Math.hypot(through.matrix.a, through.matrix.b) / scale;
    const distance = Math.hypot(p.x - (left + right) / 2, p.y - (top + bottom) / 2) / zoom;
    state.set({ angle, distance });
  };
  onCleanup(ui.onPlace(place));
  return node;
}

/** Where the line from the middle of a rectangle to a point outside leaves it. */
export function edgePoint(
  room: Readonly<Record<"left" | "top" | "right" | "bottom", number>>,
  p: Readonly<Vec2>,
): Vec2 {
  const x = (room.left + room.right) / 2;
  const y = (room.top + room.bottom) / 2;
  const dx = p.x - x;
  const dy = p.y - y;
  const share = Math.min(
    dx === 0 ? Infinity : (room.right - x) / Math.abs(dx),
    dy === 0 ? Infinity : (room.bottom - y) / Math.abs(dy),
  );
  return v2.vec2(x + dx * share, y + dy * share);
}
