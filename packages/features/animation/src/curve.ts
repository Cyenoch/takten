import { cubicBezier, solveCubicBezier, v2 } from "@takten/math";
import { easeFns, easeId, mixColor, type EaseFn } from "@takten/tween";

import type { KeyDoc, KeyEase, KeyHandle } from "./clipDoc";

/** Number keys in playback order, times in ticks. */
export interface CurveKey extends Omit<KeyDoc<number>, "ease"> {
  readonly time: number;
  readonly ease: KeyEase;
}

interface Segment {
  readonly mode: "step" | "ease" | "bezier";
  readonly ease: EaseFn;
  /** Control points: x as a fraction of the segment, y as a value. */
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
}

const LINEAR = easeFns[easeId("linear")] as EaseFn;
const STEP: Segment = { mode: "step", ease: LINEAR, x1: 0, y1: 0, x2: 1, y2: 0 };
const THIRD = 1 / 3;
// Blend the turn itself, so a held angle at the wrap boundary stays on
// the same side of the branch cut at every intermediate sample.
const FLAT_TURN: Segment = {
  ...STEP,
  mode: "ease",
  ease: (t) => cubicBezier(0, 0, 1, 1, t),
};

/** Value over time. At a key it is exactly the key's value; outside the keys it holds the nearest one. */
export class Curve {
  private readonly times: Float64Array;
  private readonly values: Float64Array;
  private readonly segments: readonly Segment[];

  constructor(
    keys: readonly CurveKey[],
    /** Packed colours: each byte is mixed on its own. */
    private readonly color: boolean,
    ticksPerSecond: number,
    private readonly shortest = false,
  ) {
    if (shortest) keys = unwrapAngles(keys);
    this.times = Float64Array.from(keys, (k) => k.time);
    this.values = Float64Array.from(keys, (k) => k.value);
    this.segments = keys.slice(1).map((_, i) => this.segment(keys, i, ticksPerSecond));
  }

  sample(time: number): number {
    const { times, values } = this;
    let lo = 0;
    let hi = times.length - 1;
    if (time <= (times[0] as number)) return values[0] as number;
    if (time >= (times[hi] as number)) return values[hi] as number;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if ((times[mid] as number) <= time) lo = mid;
      else hi = mid;
    }
    const start = times[lo] as number;
    const from = values[lo] as number;
    const segment = this.segments[lo] as Segment;
    if (time === start || segment.mode === "step") return from;
    const to = values[hi] as number;
    const x = (time - start) / ((times[hi] as number) - start);
    if (segment.mode === "bezier") {
      // With equally spaced time handles, x(u) = u. Inverting a rounded
      // polynomial here can move a fixed-step sample off its exact contact.
      const u =
        segment.x1 === THIRD && segment.x2 === 1 - THIRD
          ? x
          : solveCubicBezier(segment.x1, segment.x2, x);
      return cubicBezier(from, segment.y1, segment.y2, to, u);
    }
    const t = segment.ease(x);
    return this.color ? mixColor(from, to, t) : v2.lerpScalar(from, to, t);
  }

  private segment(keys: readonly CurveKey[], i: number, ticksPerSecond: number): Segment {
    const a = keys[i] as CurveKey;
    const b = keys[i + 1] as CurveKey;
    const length = b.time - a.time;
    if (a.ease === "step") return STEP;
    if (a.ease === "smooth") {
      const third = length / 3;
      const y1 = a.value + slopeAt(keys, i) * third;
      const y2 = b.value - slopeAt(keys, i + 1) * third;
      return { mode: "bezier", ease: LINEAR, x1: THIRD, y1, x2: 1 - THIRD, y2 };
    }
    if (a.ease === "bezier") {
      if (this.shortest && !a.out && !b.in) return FLAT_TURN;
      // A missing handle is flat: the curve eases out of, or into, the key.
      const third = length / (3 * ticksPerSecond);
      const x = (h: KeyHandle | undefined) =>
        !h || Math.abs(h.time) === third
          ? THIRD
          : Math.min(1, (Math.abs(h.time) * ticksPerSecond) / length);
      return {
        mode: "bezier",
        ease: LINEAR,
        x1: x(a.out),
        y1: a.value + (a.out?.value ?? 0),
        x2: 1 - x(b.in),
        y2: b.value + (b.in?.value ?? 0),
      };
    }
    return { mode: "ease", ease: easeFns[easeId(a.ease)] as EaseFn, x1: 0, y1: 0, x2: 1, y2: 0 };
  }
}

/** Catmull-Rom slope: from the previous key to the next one, whichever of them exist. */
function slopeAt(keys: readonly CurveKey[], i: number): number {
  const a = keys[Math.max(0, i - 1)] as CurveKey;
  const b = keys[Math.min(keys.length - 1, i + 1)] as CurveKey;
  return (b.value - a.value) / (b.time - a.time);
}

/** A half turn follows the negative arc, as in @takten/math angleDelta. */
function unwrapAngles(keys: readonly CurveKey[]): CurveKey[] {
  const turn = 2 * Math.PI;
  let previous = keys[0]?.value ?? 0;
  return keys.map((key) => {
    previous = key.value - turn * Math.round((key.value - previous) / turn);
    return { ...key, value: previous };
  });
}

/**
 * Keys of a looping clip plus the ones just outside it, so the last key runs into the first without a jump.
 * To hold the last value until the loop starts over, put a key at the very end.
 */
export function wrapKeys(keys: readonly CurveKey[], length: number): CurveKey[] {
  const first = keys[0] as CurveKey;
  const last = keys[keys.length - 1] as CurveKey;
  if (keys.length === 1) return [...keys];
  const out = [...keys];
  if (last.time < length) out.push({ ...first, time: first.time + length });
  if (first.time > 0) out.unshift({ ...last, time: last.time - length });
  return out;
}
