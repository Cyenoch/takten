import type { EntityId } from "@takten/ecs";
import { v2, type Rect, type Vec2 } from "@takten/math";
import { requireView2D, worldToScreen, type View2D } from "@takten/render";

import { Box, type BoxProps } from "../box";
import { wayOut } from "../clearance";
import { useUi } from "../create";
import type { UiChild } from "../element";
import { toLocal } from "../geometry";
import { Icon } from "../image";
import { markPaint, type UiNode } from "../node";
import { onCleanup, signal, type ReadSignal } from "@takten/signals";
import type { Ui } from "../ui";

/** An entity, or a function that gives a position in the world; undefined hides what follows it. */
export type Followed = EntityId | (() => Readonly<Vec2> | undefined);

interface FollowBase {
  readonly at: Followed;
  /** World units from there, such as up to the top of a head. */
  readonly offset?: Readonly<Vec2>;
  /** One of `render.views`, for split screens. Default: the main one. */
  readonly view?: () => View2D;
}

/** Where it is on the screen, in UI units. */
function screenPoint(ui: Ui, { at, offset }: FollowBase, view: View2D): Vec2 | undefined {
  const world = typeof at === "function" ? at() : ui.services.positionOf(at);
  if (!world) return undefined;
  const p = worldToScreen(view, world.x + (offset?.x ?? 0), world.y + (offset?.y ?? 0));
  const { scale } = ui.viewport.peek();
  return v2.scale(p, p, 1 / scale);
}

/** Puts a point of the node's box to a place on the screen. Nothing is laid out for that. */
function moveTo(node: UiNode, at: Vec2, origin: Readonly<Vec2>): void {
  const p = node.parent ? toLocal(node.parent, at.x, at.y) : at;
  const dx = p.x - node.box.x - origin.x * node.box.width;
  const dy = p.y - node.box.y - origin.y * node.box.height;
  const moved = dx !== node.paint.dx || dy !== node.paint.dy;
  // Once more when it stops, to land on whole pixels.
  if (!moved && !node.drifting) return;
  node.drifting = moved;
  node.paint.dx = dx;
  node.paint.dy = dy;
  markPaint(node);
}

function show(node: UiNode, visible: boolean): void {
  if (node.concealed === !visible) return;
  node.concealed = !visible;
  markPaint(node);
}

export interface FollowProps extends FollowBase, Omit<BoxProps, "position" | "sharedId"> {
  /** The point of the box that is there: (0, 0) is its top-left corner. Default (0.5, 0.5). */
  readonly origin?: Readonly<Vec2>;
}

/**
 * Stays on something in the world while it and the camera move: health bars, names, speech bubbles. Its size on the
 * screen does not depend on the zoom. Mount it with `safeArea: false`, below the views that should cover it. A
 * layout transition would fight with the place it follows, so leave `layout` out of its `transition`.
 */
export function Follow(props: FollowProps, children?: UiChild): UiNode {
  const { at: _at, offset: _offset, view, origin = { x: 0.5, y: 0.5 }, ...box } = props;
  const ui = useUi();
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
  /** World units from the middle of the view. */
  readonly distance: number;
}

export interface OffscreenProps extends FollowBase, Omit<BoxProps, "position" | "sharedId"> {
  /** From the edge of the safe area to its middle, in UI units. Default 32. */
  readonly inset?: number;
}

/**
 * Stands at the edge of the screen in the direction of something that is out of view. Default content: an arrow in the
 * colour of its text. Mount it with `safeArea: false`; it keeps clear of notches and the menu button itself.
 */
export function Offscreen(
  props: OffscreenProps,
  content?: (state: ReadSignal<PointerState>) => UiChild,
): UiNode {
  const { at: _at, offset: _offset, view, inset = 32, ...box } = props;
  const ui = useUi();
  const state = signal<PointerState>({ angle: 0, distance: 0 });
  const away = signal(false);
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
