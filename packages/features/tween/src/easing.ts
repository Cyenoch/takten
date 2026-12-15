import { cubicBezier as bezier1d, detCos, detExp, detSin, solveCubicBezier } from "@takten/math";

/** Maps progress in [0, 1] to eased progress; 0 and 1 map to exactly 0 and 1, values outside are clamped. */
export type EaseFn = (t: number) => number;

const exact =
  (fn: EaseFn): EaseFn =>
  (t) =>
    t <= 0 ? 0 : t >= 1 ? 1 : fn(t);

/** Builds `in`, `out`, `inOut` and `outIn` from the `in` curve; `half` is what each half of `inOut` uses. */
function family(easeIn: EaseFn, half: EaseFn = easeIn): readonly [EaseFn, EaseFn, EaseFn, EaseFn] {
  const easeOut: EaseFn = (t) => 1 - easeIn(1 - t);
  return [
    exact(easeIn),
    exact(easeOut),
    exact((t) => (t < 0.5 ? half(2 * t) / 2 : 1 - half(2 - 2 * t) / 2)),
    exact((t) => (t < 0.5 ? easeOut(2 * t) / 2 : 0.5 + easeIn(2 * t - 1) / 2)),
  ];
}

const pow2 = (x: number): number => detExp(x * Math.LN2);

const back =
  (overshoot: number): EaseFn =>
  (t) =>
    t * t * (t + overshoot * (t - 1));

/** `period` is the length of one oscillation, as a fraction of the curve. */
const elastic =
  (period: number): EaseFn =>
  (t) =>
    -pow2(10 * t - 10) * detSin(((t - 1 - period / 4) * 2 * Math.PI) / period);

/** A damped spring that swings past the end twice; the cosine is 0 at t = 1, so it ends without a jump. */
const spring: EaseFn = (t) => 1 - detExp(-7 * t) * detCos(4.5 * Math.PI * t);

function bounce(t: number): number {
  const n = 7.5625;
  if (t < 1 / 2.75) return n * t * t;
  if (t < 2 / 2.75) return n * (t - 1.5 / 2.75) * (t - 1.5 / 2.75) + 0.75;
  if (t < 2.5 / 2.75) return n * (t - 2.25 / 2.75) * (t - 2.25 / 2.75) + 0.9375;
  return n * (t - 2.625 / 2.75) * (t - 2.625 / 2.75) + 0.984375;
}

const [quadIn, quadOut, quadInOut, quadOutIn] = family((t) => t * t);
const [cubicIn, cubicOut, cubicInOut, cubicOutIn] = family((t) => t * t * t);
const [quartIn, quartOut, quartInOut, quartOutIn] = family((t) => t * t * t * t);
const [quintIn, quintOut, quintInOut, quintOutIn] = family((t) => t * t * t * t * t);
const [sineIn, sineOut, sineInOut, sineOutIn] = family((t) => 1 - detCos((t * Math.PI) / 2));
const [expoIn, expoOut, expoInOut, expoOutIn] = family((t) => pow2(10 * t - 10));
const [circIn, circOut, circInOut, circOutIn] = family((t) => 1 - Math.sqrt(1 - t * t));
const [backIn, backOut, backInOut, backOutIn] = family(back(1.70158), back(1.70158 * 1.525));
const [elasticIn, elasticOut, elasticInOut, elasticOutIn] = family(elastic(0.3), elastic(0.45));
const [bounceIn, bounceOut, bounceInOut, bounceOutIn] = family((t) => 1 - bounce(1 - t));
const [springIn, springOut, springInOut, springOutIn] = family((t) => 1 - spring(1 - t));

/**
 * Every easing by name. Only uses deterministic math, so it is safe in the simulation; presentation code
 * may call these directly. `Tween.ease` stores the position in this object: append new ones at the end.
 */
export const easings = {
  linear: exact((t) => t),
  quadIn,
  quadOut,
  quadInOut,
  quadOutIn,
  cubicIn,
  cubicOut,
  cubicInOut,
  cubicOutIn,
  quartIn,
  quartOut,
  quartInOut,
  quartOutIn,
  quintIn,
  quintOut,
  quintInOut,
  quintOutIn,
  sineIn,
  sineOut,
  sineInOut,
  sineOutIn,
  expoIn,
  expoOut,
  expoInOut,
  expoOutIn,
  circIn,
  circOut,
  circInOut,
  circOutIn,
  backIn,
  backOut,
  backInOut,
  backOutIn,
  elasticIn,
  elasticOut,
  elasticInOut,
  elasticOutIn,
  bounceIn,
  bounceOut,
  bounceInOut,
  bounceOutIn,
  springIn,
  springOut,
  springInOut,
  springOutIn,
} as const satisfies Readonly<Record<string, EaseFn>>;

export type EaseName = keyof typeof easings;

/** Easing names by `Tween.ease` id. */
export const easeNames = Object.keys(easings) as readonly EaseName[];

/** Easing functions by `Tween.ease` id. */
export const easeFns: readonly EaseFn[] = easeNames.map((name) => easings[name]);

export function easeId(name: EaseName): number {
  const id = easeNames.indexOf(name);
  if (id < 0) throw new Error(`[tween] unknown ease "${name}"; one of ${easeNames.join(", ")}`);
  return id;
}

/** Creates a deterministic cubic Bezier easing function with control points `(x1, y1)` and `(x2, y2)`. */
export function cubicBezier(x1: number, y1: number, x2: number, y2: number): EaseFn {
  if (!(x1 >= 0 && x1 <= 1 && x2 >= 0 && x2 <= 1)) {
    throw new RangeError(
      `[tween] cubicBezier x control points must be in [0, 1], got (${x1}, ${x2})`,
    );
  }
  if (!Number.isFinite(y1) || !Number.isFinite(y2)) {
    throw new RangeError(`[tween] cubicBezier y control points must be finite, got (${y1}, ${y2})`);
  }
  return exact((t) => bezier1d(0, y1, y2, 1, solveCubicBezier(x1, x2, t)));
}

/**
 * Finds `t` in `[0, 1]` where a monotone-increasing `fn(t)` matches `y` via deterministic binary search.
 * `iterations` must be a finite positive integer (bounded to 64).
 */
export function invertEase(fn: EaseFn, y: number, iterations = 24): number {
  if (!Number.isInteger(iterations) || iterations <= 0) {
    throw new RangeError(
      `[tween] invertEase iterations must be a finite positive integer, got ${iterations}`,
    );
  }
  if (Number.isNaN(y) || y <= 0) return 0;
  if (y >= 1) return 1;
  let lo = 0;
  let hi = 1;
  const steps = Math.min(iterations, 64);
  for (let i = 0; i < steps; i++) {
    const mid = (lo + hi) / 2;
    if (mid === lo || mid === hi) break;
    if (fn(mid) < y) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/** Smooth Hermite interpolation between 0 and 1 across `[edge0, edge1]`, returning a step when edges coincide. */
export function smoothstep(edge0: number, edge1: number, x: number): number {
  if (edge0 === edge1) return x < edge0 ? 0 : 1;
  const raw = (x - edge0) / (edge1 - edge0);
  const t = raw <= 0 ? 0 : raw >= 1 ? 1 : raw;
  return t * t * (3 - 2 * t);
}

/** Builds a `backOut` easing curve with a custom overshoot strength. */
export function backOutWith(overshoot: number): EaseFn {
  const easeIn = back(overshoot);
  return exact((t) => 1 - easeIn(1 - t));
}
