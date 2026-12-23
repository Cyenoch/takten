import type { EntityId } from "@takten/ecs";
import type { Vec2, Vec3 } from "@takten/math";
import { checkDistances } from "./components";

export type ListenMode = "nearest" | "viewport-pan";
export type Dimension = "2d" | "3d";
export type ListenersOf = "game" | "presentation";

export interface Listener extends Readonly<Vec2> {
  readonly panDistance: number;
  readonly viewportCenterX?: number;
}

interface Seat {
  readonly seat: number;
  readonly viewportCenterX?: number;
  /** Body in the simulation World to exclude from obstruction. */
  readonly body?: EntityId;
}

export interface ListenerPose2D extends Listener, Seat {}
export interface ListenerPose3D extends Readonly<Vec3>, Seat {
  /** Unit vector along the listener's local +X. */
  readonly right: Readonly<Vec3>;
}

export type Ear = (Listener | Omit<ListenerPose3D, "seat">) & {
  readonly world: ListenersOf;
  readonly entity?: EntityId;
  readonly seat?: number;
  readonly destination?: number;
  readonly body?: EntityId;
};

export interface LocatedListeners {
  readonly listeners: readonly Ear[];
  readonly mode: ListenMode;
}

export interface Spatialized {
  readonly gain: number;
  readonly pan: number;
}

export interface Location extends Spatialized {
  readonly distance: number;
  readonly listener?: Ear;
}

export const CENTERED: Location = { gain: 1, pan: 0, distance: 0 };

const clampPan = (pan: number): number => Math.max(-1, Math.min(1, pan));

function attenuation(distance: number, minDistance: number, maxDistance: number): number {
  if (distance <= minDistance) return 1;
  if (distance < maxDistance) return (maxDistance - distance) / (maxDistance - minDistance);
  return 0;
}

export function spatialize(
  listener: Listener,
  x: number,
  y: number,
  minDistance: number,
  maxDistance: number,
): Spatialized {
  const dx = x - listener.x;
  const gain = attenuation(Math.hypot(dx, y - listener.y), minDistance, maxDistance);
  const pan = listener.panDistance > 0 ? clampPan(dx / listener.panDistance) : 0;
  return { gain, pan };
}

function viewportPan(local: number, mode: ListenMode, center = 0.5) {
  if (mode === "nearest") return local;
  return clampPan(0.55 * local + 0.45 * (Number.isFinite(center) ? clampPan(2 * center - 1) : 0));
}

// A common monotonically decreasing curve makes the nearest listener the loudest.
// Preserve the locator's identity order on exact ties.
function nearest<T extends Listener | Ear>(
  listeners: readonly T[],
  x: number,
  y: number,
  z: number,
) {
  let best: T | undefined;
  let distance = Infinity;
  for (const ear of listeners) {
    const d = Math.hypot(x - ear.x, y - ear.y, "z" in ear ? z - ear.z : 0);
    if (d < distance) {
      best = ear;
      distance = d;
    }
  }
  return { best, distance };
}

export function spatializeMany(
  listeners: readonly Listener[],
  x: number,
  y: number,
  minDistance: number,
  maxDistance: number,
  mode: ListenMode = "nearest",
): Spatialized {
  const { best } = nearest(listeners, x, y, 0);
  if (!best) return { gain: 0, pan: 0 };
  const { gain, pan } = spatialize(best, x, y, minDistance, maxDistance);
  return { gain, pan: gain > 0 ? viewportPan(pan, mode, best.viewportCenterX) : 0 };
}

export type Point = Readonly<Vec2> & { readonly z?: number };

export function locate(
  heard: LocatedListeners | undefined,
  at: Point,
  min: number,
  max: number,
  where?: string,
): Location {
  checkDistances(min, max, where);
  if (!heard) return CENTERED;
  const { best, distance } = nearest(heard.listeners, at.x, at.y, at.z ?? 0);
  if (!best) return { gain: 0, pan: 0, distance: 0 };
  const dx = at.x - best.x;
  let local = 0;
  if ("right" in best) {
    const { right } = best;
    if (distance > 0)
      local = clampPan(
        (dx * right.x + (at.y - best.y) * right.y + ((at.z ?? 0) - best.z) * right.z) / distance,
      );
  } else if (best.panDistance > 0) local = clampPan(dx / best.panDistance);
  return {
    gain: attenuation(distance, min, max),
    pan: viewportPan(local, heard.mode, best.viewportCenterX),
    distance,
    listener: best,
  };
}

export function submitted(
  poses: readonly (ListenerPose2D | ListenerPose3D)[],
  mode: ListenMode,
  dimension: Dimension,
): LocatedListeners {
  const seats = new Set<number>();
  const listeners = poses.map((pose): Ear => {
    const { seat, x, y, viewportCenterX = 0.5 } = pose;
    if (!Number.isSafeInteger(seat) || seat < 0 || seats.has(seat))
      throw new RangeError(`[audio] invalid or duplicate seat ${seat}`);
    seats.add(seat);
    if (
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      !(viewportCenterX >= 0 && viewportCenterX <= 1)
    )
      throw new RangeError(`[audio] seat ${seat}: invalid listener position or viewportCenterX`);
    if ("right" in pose) {
      const { right, z } = pose;
      if (
        dimension !== "3d" ||
        !Number.isFinite(z) ||
        !(Math.abs(Math.hypot(right.x, right.y, right.z) - 1) < 1e-6)
      )
        throw new RangeError(
          `[audio] seat ${seat}: expected a finite position and unit right vector`,
        );
      return { ...pose, world: "presentation", right: { ...right } };
    }
    if (dimension !== "2d" || !(pose.panDistance >= 0 && Number.isFinite(pose.panDistance)))
      throw new RangeError(`[audio] seat ${seat}: invalid panDistance`);
    return { ...pose, world: "presentation" };
  });
  if (dimension === "3d") listeners.sort((a, b) => a.seat! - b.seat!);
  return { listeners, mode };
}
