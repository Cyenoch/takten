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
import { read, signal, type Reactive, type ReadSignal } from "@takten/signals";

import { Box, type BoxProps } from "../box";
import { clearOccluded, wayOut, type Bounds } from "../clearance";
import { useUi } from "../create";
import type { UiChild } from "../element";
import { drawnHeight, screenRect, toParent, drawnWidth, toLocal } from "../geometry";
import { Icon } from "../image";
import { isConcealed, setConcealed, type UiNode } from "../node";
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
function moveTo(node: UiNode, at: Readonly<Vec2>, origin: Readonly<Vec2>): boolean {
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
  node.ui.markFollowerMoved(node);
  return true;
}

interface FollowBoxProps extends Omit<BoxProps, "position" | "sharedId"> {
  /** The point of the box that is there: (0, 0) is its top-left corner. Default (0.5, 0.5). */
  readonly origin?: Readonly<Vec2>;
}

export interface Follow2DProps extends FollowBase, FollowBoxProps {
  readonly space?: "2d";
}

export interface Follow3DProps extends FollowBoxProps {
  readonly space: "3d";
  readonly at: Reactive<VisualPoint | undefined>;
  readonly view: () => View3D | undefined;
  /** Optional game-provided visibility gate evaluated during placement, outside layout. */
  readonly visible?: Reactive<boolean>;
}

export interface FollowScreenProps extends FollowBoxProps {
  readonly space: "screen";
  /** Position in viewport UI units, such as pointer.mousePosition. Undefined hides the subtree. */
  readonly at: Reactive<Readonly<Vec2> | undefined>;
}

export type FollowProps = Follow2DProps | Follow3DProps | FollowScreenProps;

const CENTER = { x: 0.5, y: 0.5 };
const PLACEMENT_KEYS = new Set([
  "at",
  "space",
  "view",
  "visible",
  "offset",
  "origin",
  "ref",
  "onDirection",
]);

// A forwarded JSX property can be a getter. Destructuring its value here would sample it at mount.
function boxProps(props: FollowProps | OffscreenProps, omit?: keyof BoxProps): BoxProps {
  const box: Record<string, unknown> = {};
  for (const key of Object.keys(props)) {
    if (key !== omit && !PLACEMENT_KEYS.has(key)) box[key] = Reflect.get(props, key);
  }
  return box;
}

function spatialTarget(ui: Ui, props: Follow3DProps) {
  const visible = props.visible;
  if (visible !== undefined && !read(visible)) return;
  const through = props.view();
  if (through?.kind !== "3d") return;
  const world = resolvePoint3D(ui, read(props.at));
  if (!world) return;
  return { through, world, projection: projectUnclipped3D(through, world) };
}

function followPoint(ui: Ui, props: FollowProps): Readonly<Vec2> | undefined {
  if (props.space === "screen") return read(props.at);
  if (props.space !== "3d") {
    return screenPoint(ui, props, props.view?.() ?? requireView2D(ui.services.mainView()));
  }
  const target = spatialTarget(ui, props);
  if (target?.projection.kind !== "inside") return;
  const { scale } = ui.viewport.peek();
  if (!(scale > 0 && Number.isFinite(scale))) return;
  return { x: target.projection.x / scale, y: target.projection.y / scale };
}

function track(
  node: UiNode,
  props: FollowProps | OffscreenProps,
  place: (sample: boolean) => void,
): UiNode {
  // Focus requests stay pending until the node has a mounted, reachable path.
  node.concealed = true;
  node.follow = { frame: -1, aligned: -1, place };
  props.ref?.(node);
  return node;
}

/** Track a world point or a screen position during placement, after layout.
 * Mount with `safeArea: false` and leave `layout` out of transitions.
 */
export function Follow(props: FollowProps, children?: UiChild): UiNode {
  const ui = useUi();
  const origin = props.origin ?? CENTER;
  const node = Box({ ...boxProps(props), position: "absolute", left: 0, top: 0 }, children);
  const point = v2.vec2();
  let target: Vec2 | undefined;
  return track(node, props, (sample) => {
    if (sample) {
      const at = followPoint(ui, props);
      target = at && v2.set(point, at.x, at.y);
    }
    setConcealed(node, !target || !moveTo(node, target, origin));
  });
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

  const { inset = 32 } = props;
  const body =
    content?.(state) ??
    Box(
      { padding: 8, radius: "full", background: "surface/80" },
      Icon({ name: "pointer", size: 24, rotate: () => state().angle }),
    );
  const markerProps = {
    hit: "ignoreAll",
    color: "accent",
    ...boxProps(props, "inset"),
    position: "absolute",
    left: 0,
    top: 0,
  } as const;
  if (props.space === "3d") {
    const origin = props.origin ?? CENTER;
    const node = Box(markerProps, body);
    const hide = () => setConcealed(node, true);
    let target: ReturnType<typeof spatialTarget>;
    let report: Offscreen3DProps["onDirection"];
    const notify = () => {
      if (!ui.followers.has(node) || isConcealed(node)) return;
      const { angle, distance } = state.peek();
      report?.(angle, distance);
    };
    return track(node, props, (sample) => {
      if (sample) {
        target = spatialTarget(ui, props);
        report = props.onDirection;
        if (report && target?.projection.kind === "outside") ui.placementReports.push(notify);
      }
      if (target?.projection.kind !== "outside") return hide();
      const { through, world: worldPos, projection: proj } = target;
      const { scale, width, height, safeArea, occluded } = ui.viewport.peek();
      if (!(scale > 0 && Number.isFinite(scale))) return hide();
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
      if (room.left > room.right || room.top > room.bottom) return hide();

      const p = { x: proj.x / scale, y: proj.y / scale };
      const vcx = (vLeft + vRight) / 2;
      const vcy = (vTop + vBottom) / 2;
      const rx = v2.clamp(vcx, room.left, room.right);
      const ry = v2.clamp(vcy, room.top, room.bottom);
      const dx = p.x - vcx;
      const dy = p.y - vcy;
      if (dx === 0 && dy === 0) return hide();
      const tx = dx > 0 ? (room.right - rx) / dx : dx < 0 ? (room.left - rx) / dx : Infinity;
      const ty = dy > 0 ? (room.bottom - ry) / dy : dy < 0 ? (room.top - ry) / dy : Infinity;
      const share = Math.min(tx, ty);
      if (!Number.isFinite(share) || share < 0) return hide();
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
      if (!spot) return hide();

      const placed = moveTo(node, spot, origin);
      if (!placed) return hide();
      setConcealed(node, false);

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
    });
  }

  const away = signal(false);
  const node = Box(
    { transition: "fast", ...markerProps },
    Box(
      { opacity: () => (away() ? 1 : 0), scale: () => (away() ? 1 : 0.6), transition: "fast" },
      body,
    ),
  );
  let spot: Vec2 | undefined;
  return track(node, props, (sample) => {
    // While it fades out the last placement stays put.
    if (!sample) {
      setConcealed(node, !!spot && !moveTo(node, spot, CENTER));
      return;
    }
    const through = props.view?.() ?? requireView2D(ui.services.mainView());
    const p = screenPoint(ui, props, through);
    const { scale, width, height, safeArea, occluded } = ui.viewport.peek();
    const r = through.viewport;
    const [left, top] = [r.x / scale, r.y / scale];
    const [right, bottom] = [left + r.width / scale, top + r.height / scale];
    away.set(p !== undefined && (p.x < left || p.x > right || p.y < top || p.y > bottom));
    if (!p || !away.peek()) {
      spot = undefined;
      setConcealed(node, false);
      return;
    }
    const room = {
      left: Math.max(left, safeArea.left) + inset,
      top: Math.max(top, safeArea.top) + inset,
      right: Math.min(right, width - safeArea.right) - inset,
      bottom: Math.min(bottom, height - safeArea.bottom) - inset,
    };
    spot = edgePoint(room, p);
    const own: Rect = {
      x: spot.x - node.box.width / 2,
      y: spot.y - node.box.height / 2,
      width: node.box.width,
      height: node.box.height,
    };
    const out = wayOut(own, occluded);
    if (out && out.down <= out.left) spot.y += out.down;
    else if (out) spot.x -= out.left;
    setConcealed(node, !moveTo(node, spot, CENTER));
    const angle = Math.atan2(p.y - spot.y, p.x - spot.x);
    const zoom = Math.hypot(through.matrix.a, through.matrix.b) / scale;
    const distance = Math.hypot(p.x - (left + right) / 2, p.y - (top + bottom) / 2) / zoom;
    const previous = state.peek();
    if (angle !== previous.angle || distance !== previous.distance) state.set({ angle, distance });
  });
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
