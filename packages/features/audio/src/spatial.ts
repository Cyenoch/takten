import type { EntityId } from "@takten/ecs";
import { detAtan2, detHypot, type Vec2, type Vec3 } from "@takten/math";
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
  readonly up: Readonly<Vec3>;
  /** Listener-local -Z. */
  readonly forward: Readonly<Vec3>;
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

export type Elevation = "above" | "level" | "below";

export interface Location extends Spatialized {
  /** World height difference in metres. */
  readonly dy: number;
  readonly elevation: Elevation;
  /** Listener-relative radians above the horizontal plane. */
  readonly elevationAngle: number;
  /** Radians from forward toward right, in [-pi, pi]. */
  readonly azimuth: number;
  /** Listener-space metres, with negative Z ahead. */
  readonly relative?: Readonly<Vec3>;
  readonly distance: number;
  readonly listener?: Ear;
}

export const CENTERED: Location = {
  gain: 1,
  pan: 0,
  distance: 0,
  dy: 0,
  elevation: "level",
  elevationAngle: 0,
  azimuth: 0,
};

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
  const gain = attenuation(detHypot(dx, y - listener.y), minDistance, maxDistance);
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
    const d = detHypot(detHypot(x - ear.x, y - ear.y), "z" in ear ? z - ear.z : 0);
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
  aboveThreshold = 1,
  belowThreshold = 1,
): Location {
  checkDistances(min, max, where);
  if (!heard) return CENTERED;
  const { best, distance } = nearest(heard.listeners, at.x, at.y, at.z ?? 0);
  if (!best) return { ...CENTERED, gain: 0 };
  const dx = at.x - best.x;
  const gain = attenuation(distance, min, max);
  if (!("right" in best)) {
    const local = best.panDistance > 0 ? clampPan(dx / best.panDistance) : 0;
    return {
      ...CENTERED,
      gain,
      distance,
      pan: viewportPan(local, heard.mode, best.viewportCenterX),
      listener: best,
    };
  }
  const dy = at.y - best.y;
  const dz = (at.z ?? 0) - best.z;
  const project = (axis: Readonly<Vec3>) => dx * axis.x + dy * axis.y + dz * axis.z;
  const x = project(best.right);
  const y = project(best.up);
  const front = project(best.forward);
  const horizontal = detHypot(x, front);
  return {
    gain,
    distance,
    listener: best,
    dy,
    elevation: dy > aboveThreshold ? "above" : dy < -belowThreshold ? "below" : "level",
    elevationAngle: distance ? detAtan2(y, horizontal) : 0,
    azimuth: horizontal ? detAtan2(x, front) : 0,
    relative: { x, y, z: -front },
    pan: viewportPan(distance ? clampPan(x / distance) : 0, heard.mode, best.viewportCenterX),
  };
}

function unit(v: Readonly<Vec3>) {
  return !!v && Math.abs(v.x * v.x + v.y * v.y + v.z * v.z - 1) < 1e-6;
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
      const { right, up, forward, z } = pose;
      if (
        dimension !== "3d" ||
        !Number.isFinite(z) ||
        !unit(right) ||
        !unit(up) ||
        !unit(forward) ||
        Math.abs(right.x * up.x + right.y * up.y + right.z * up.z) > 1e-6 ||
        Math.abs(right.z * up.y - right.y * up.z - forward.x) > 1e-6 ||
        Math.abs(right.x * up.z - right.z * up.x - forward.y) > 1e-6 ||
        Math.abs(right.y * up.x - right.x * up.y - forward.z) > 1e-6
      )
        throw new RangeError(
          `[audio] seat ${seat}: expected a finite position and orthonormal unit basis`,
        );
      return {
        ...pose,
        world: "presentation",
        right: { ...right },
        up: { ...up },
        forward: { ...forward },
      };
    }
    if (dimension !== "2d" || !(pose.panDistance >= 0 && Number.isFinite(pose.panDistance)))
      throw new RangeError(`[audio] seat ${seat}: invalid panDistance`);
    return { ...pose, world: "presentation" };
  });
  if (dimension === "3d") listeners.sort((a, b) => a.seat! - b.seat!);
  return { listeners, mode };
}
