import type { Viewport } from "@takten/platform";
import { detHypot, v2, type Rect } from "@takten/math";

/**
 * A place that keeps its distance to a corner, an edge or the centre of the safe area, i.e. the canvas without notches.
 * A control there moves aside for the menu button of a mini game.
 */
export interface Placement {
  /** Fractions of the safe area: (1, 1) is its bottom right corner. */
  readonly anchor: { readonly x: number; readonly y: number };
  /** Canvas CSS px from there. */
  readonly offset: { readonly x: number; readonly y: number };
}

/** A virtual stick. Data only: drawing it is up to the UI. */
export interface JoystickDef {
  /** Where a touch may start it, as fractions of the canvas size. Not used by a fixed stick. */
  readonly region: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  /** Finger travel in CSS px for full deflection. */
  readonly radius: number;
  /** Fraction of the radius that reads as 0. */
  readonly deadzone: number;
  /** Whether the base is dragged along when the finger goes beyond the radius. */
  readonly follow: boolean;
  /** Centre of a stick that stays in one place. Without it the stick appears where the finger lands. */
  readonly place?: Placement;
}

/** An on-screen button: a circle, or with a `size` a rectangle with round corners. Data only, like a stick. */
export interface VirtualButtonDef extends Placement {
  /** Of the circle or the corners, CSS px. */
  readonly radius: number;
  /** CSS px. With a `radius` of half the height it is a pill. */
  readonly size?: { readonly width: number; readonly height: number };
  /** A finger that slides here from another button lets go of that one and presses this one. */
  readonly slide?: boolean;
}

/** How a player wants an on-screen control. */
export interface TouchLayout {
  /** In place of the offset of the definition. A floating stick has none. */
  readonly offset?: { readonly x: number; readonly y: number };
  /** Factor on the size, 0.5 to 2. */
  readonly scale: number;
  /** 0 to 1, for drawing. */
  readonly opacity: number;
}

/** Defaults: left half of the canvas, 56 px radius, 8% dead zone, follows the finger. */
export function floatingJoystick(def: Partial<Omit<JoystickDef, "place">> = {}): JoystickDef {
  return {
    region: { x: 0, y: 0, width: 0.5, height: 1 },
    radius: 56,
    deadzone: 0.08,
    follow: true,
    ...def,
  };
}

/** A stick that stays where it is. A touch within its radius starts it. */
export function fixedJoystick(
  def: Placement & { readonly radius?: number; readonly deadzone?: number },
): JoystickDef {
  const { anchor, offset, radius = 56, deadzone = 0.08 } = def;
  return {
    region: { x: 0, y: 0, width: 1, height: 1 },
    radius,
    deadzone,
    follow: false,
    place: { anchor, offset },
  };
}

export function virtualButton(
  def: Placement & Partial<Pick<VirtualButtonDef, "radius" | "size" | "slide">>,
): VirtualButtonDef {
  return { radius: 36, ...def };
}

/** The part of the viewport that placing needs. */
export type Surface = Pick<Viewport, "width" | "height" | "safeArea" | "occluded">;

/** Where an anchor is in canvas CSS px. */
export function anchorPoint(
  { width, height, safeArea: s }: Surface,
  { anchor }: Placement,
): { x: number; y: number } {
  return {
    x: s.left + anchor.x * (width - s.left - s.right),
    y: s.top + anchor.y * (height - s.top - s.bottom),
  };
}

/** A circle or rounded rectangle: all points within `radius` of a box around the centre. */
export interface ControlShape {
  readonly width: number;
  readonly height: number;
  readonly radius: number;
}

export function shapeOf(
  def: Pick<VirtualButtonDef, "radius" | "size">,
  scale: number,
): ControlShape {
  const { width, height } = def.size ?? { width: 2 * def.radius, height: 2 * def.radius };
  return {
    width: width * scale,
    height: height * scale,
    radius: Math.min(def.radius, width / 2, height / 2) * scale,
  };
}

/** How far a rectangle or point is outside of a shape at (x, y); negative inside. */
function gapTo(shape: ControlShape, x: number, y: number, r: Rect): number {
  const boxX = shape.width / 2 - shape.radius;
  const boxY = shape.height / 2 - shape.radius;
  const left = r.x - (x + boxX);
  const right = x - boxX - (r.x + r.width);
  const above = r.y - (y + boxY);
  const below = y - boxY - (r.y + r.height);
  const dx = Math.max(0, left, right);
  const dy = Math.max(0, above, below);
  if (dx > 0 || dy > 0) return detHypot(dx, dy) - shape.radius;
  // They overlap: by as much as the least overlap, so that square corners count as well.
  return Math.max(left, right, above, below) - shape.radius;
}

export const isInside = (
  shape: ControlShape & { readonly x: number; readonly y: number },
  point: { readonly x: number; readonly y: number },
): boolean => gapTo(shape, shape.x, shape.y, { x: point.x, y: point.y, width: 0, height: 0 }) <= 0;

/** Centre of a control in canvas CSS px: inside the safe area if it fits, and clear of what the host draws. */
export function placeOn(
  surface: Surface,
  placement: Placement,
  shape: ControlShape,
): { x: number; y: number } {
  const { width, height, safeArea, occluded } = surface;
  const { offset } = placement;
  const { left, top } = safeArea;
  const right = width - safeArea.right;
  const bottom = height - safeArea.bottom;
  // Where the area is too small for it, the middle.
  const within = (v: number, from: number, to: number, half: number) =>
    to - from < 2 * half ? (from + to) / 2 : v2.clamp(v, from + half, to - half);
  const halfWidth = shape.width / 2;
  const halfHeight = shape.height / 2;
  const inside = (x: number, y: number) => ({
    x: within(x, left, right, halfWidth),
    y: within(y, top, bottom, halfHeight),
  });
  const from = anchorPoint(surface, placement);
  let at = inside(from.x + offset.x, from.y + offset.y);
  for (const r of occluded) {
    const covers = ({ x, y }: { readonly x: number; readonly y: number }) =>
      gapTo(shape, x, y, r) < -1e-6;
    if (!covers(at)) continue;
    const { x, y } = at;
    const way = (to: { readonly x: number; readonly y: number }) => detHypot(to.x - x, to.y - y);
    const free = [
      inside(x, r.y + r.height + halfHeight),
      inside(r.x - halfWidth, y),
      inside(r.x + r.width + halfWidth, y),
      inside(x, r.y - halfHeight),
    ].filter((to) => !covers(to));
    at = free.reduce((best, to) => (way(to) < way(best) ? to : best), free[0] ?? at);
  }
  return at;
}
