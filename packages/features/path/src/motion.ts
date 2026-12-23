import type { Curve2d } from "@takten/math";

import type { PathPlace } from "./paths";

/** Stops at either end. */
export const PATH_ONCE = 0;
/** Goes on at the other end. */
export const PATH_LOOP = 1;
/** Turns round at either end. */
export const PATH_PING_PONG = 2;

/** The fields of `PathFollow` that decide where it goes. */
export interface Follower {
  distance: number;
  backwards: boolean;
  waiting: number;
  readonly sampleLength: number;
  readonly speed: number;
  readonly loop: number;
  readonly easeDistance: number;
}

export interface MotionReport {
  end(atStart: boolean): void;
  marker(name: string): void;
}

/** Distances this close to an end or a marker count as reaching it, so that rounding does not delay it by a step. */
const SNAP = 1e-9;

/**
 * How far it gets in `dt` between two stops. The speed is `speed * sqrt(d / ease)` at the distance `d` from a stop, as
 * with constant acceleration. That changes `sqrt(d)` evenly, so the result is exact and does not depend on the step.
 */
function easedTravel(
  behind: number,
  ahead: number,
  speed: number,
  ease: number,
  dt: number,
): number {
  const span = behind + ahead;
  const zone = Math.min(ease, span / 2);
  const rate = speed / (2 * Math.sqrt(ease));
  let at = behind;
  let time = dt;
  if (at < zone) {
    const root = Math.sqrt(at) + rate * time;
    if (root * root <= zone) return root * root - behind;
    time -= (Math.sqrt(zone) - Math.sqrt(at)) / rate;
    at = zone;
  }
  const brake = span - zone;
  if (at < brake) {
    if (at + speed * time <= brake) return at + speed * time - behind;
    time -= (brake - at) / speed;
    at = brake;
  }
  const root = Math.sqrt(span - at) - rate * time;
  return root > 0 ? ahead - root * root : ahead;
}

/** How far it gets in `dt`, at most to the next stop if it slows down for stops. */
function travelled(
  f: Follower,
  length: number,
  places: readonly PathPlace[],
  at: number,
  direction: number,
  dt: number,
): number {
  const speed = Math.abs(f.speed);
  const ease = f.easeDistance;
  if (!(ease > 0)) return speed * dt;
  const loops = f.loop === PATH_LOOP;
  let ahead = Infinity;
  let behind = Infinity;
  if (!loops) {
    ahead = direction > 0 ? length - at : at;
    behind = direction > 0 ? at : length - at;
  }
  for (let i = 0; i < places.length; i++) {
    const { distance, wait } = places[i] as PathPlace;
    if (wait === 0) continue;
    let to = (distance - at) * direction;
    let from = -to;
    if (loops) {
      if (to <= 0) to += length;
      if (from < 0) from += length;
    }
    if ((to > 0 || loops) && to < ahead) ahead = to;
    if (from >= 0 && from < behind) behind = from;
  }
  return ahead === Infinity ? speed * dt : easedTravel(behind, ahead, speed, ease, dt);
}

/** Reports the markers of a place and says whether it waits there. */
function reach(f: Follower, { names, wait }: PathPlace, report: MotionReport): boolean {
  for (const name of names) report.marker(name);
  f.waiting = Math.max(f.waiting, wait);
  return wait > 0;
}

/** The same for a follower that has gone on at the other end of a loop. */
function reachEnd(
  f: Follower,
  places: readonly PathPlace[],
  end: number,
  report: MotionReport,
): boolean {
  const place = places.find(({ distance }) => distance === end);
  return place !== undefined && reach(f, place, report);
}

/** Reports a discontinuous sample on an open loop. */
export function moveFollower(
  { length, closed }: Curve2d,
  places: readonly PathPlace[],
  f: Follower,
  dt: number,
  report: MotionReport,
): boolean {
  if (f.waiting > 0 || f.speed === 0) {
    if (f.waiting > 0) f.waiting--;
    // Sampling clamps to the new end now. Keep the original distance for departure.
    return !closed && f.loop === PATH_LOOP && f.distance > length && f.sampleLength > length;
  }
  const { loop } = f;
  const pingPong = loop === PATH_PING_PONG;
  const lap = pingPong ? 2 * length : length;
  const snap = SNAP * length;

  let at = f.distance;
  let { backwards } = f;
  let crossedGap = false;
  if (loop === PATH_ONCE) {
    at = Math.min(Math.max(at, 0), length);
  } else if (at < 0 || at > length) {
    crossedGap = loop === PATH_LOOP && !closed;
    if (pingPong && backwards) at = lap - at;
    at -= lap * Math.floor(at / lap);
    if (pingPong) {
      backwards = at > length;
      if (backwards) at = lap - at;
    }
  }
  let direction = f.speed > 0 === backwards ? -1 : 1;
  let end = direction > 0 ? length : 0;
  if (loop === PATH_ONCE && at === end) {
    if (f.distance !== at) report.end(at === 0);
    f.distance = at;
    return false;
  }

  const heading = pingPong && at === end ? -direction : direction;
  let travel = travelled(f, length, places, at, heading, dt);
  // Rounds that fit into one step several times look the same as one.
  if (travel >= 2 * lap) travel = lap + (travel % lap);
  for (;;) {
    if (at === end) {
      if (loop === PATH_ONCE) break;
      if (pingPong) {
        backwards = !backwards;
        direction = -direction;
        end = length - end;
      } else {
        crossedGap = !closed;
        at = length - end;
        if (reachEnd(f, places, at, report)) break;
      }
    }
    const gap = Math.abs(end - at);
    const start = at;
    at = travel >= gap - snap ? end : start + direction * travel;
    let waits = false;
    for (let i = 0; i < places.length && !waits; i++) {
      const place = places[direction > 0 ? i : places.length - 1 - i] as PathPlace;
      const to = (place.distance - start) * direction;
      if (to <= 0) continue;
      if (to > travel + snap) break;
      waits = reach(f, place, report);
      if (waits || (place.distance - at) * direction > 0) at = place.distance;
    }
    if (at !== end) break;
    report.end(at === 0);
    // Both ends of a closed path are the same place.
    if (loop === PATH_LOOP && closed) {
      at = length - end;
      if (reachEnd(f, places, at, report)) waits = true;
    }
    travel -= gap;
    if (waits || travel <= snap) break;
  }
  f.distance = at;
  if (f.backwards !== backwards) f.backwards = backwards;
  return crossedGap;
}
