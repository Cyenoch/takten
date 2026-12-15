import type { DataReader } from "@takten/assets";
import { parseColor, v2 } from "@takten/math";

import { easeNames, easings, type EaseName } from "./easing";
import { mixColor } from "./player";

/** A value at a point of a curve that runs from t = 0 to 1. */
export interface CurveKey {
  readonly t: number;
  readonly v: number;
  /** How the curve gets from here to the next key; linear by default. */
  readonly ease?: EaseName;
}

/** At least one key, in ascending `t`. Before the first key and after the last one the value stays. */
export type Curve = readonly CurveKey[];

export interface ColorStop {
  readonly t: number;
  /** "#rrggbb" or "#rrggbbaa". */
  readonly color: string;
}

/** Colours as 0xRRGGBBAA. */
export interface Gradient {
  readonly t: readonly number[];
  readonly colors: readonly number[];
}

/** Index of the last key at or before `t`, or -1. */
function keyBefore(count: number, at: (i: number) => number, t: number): number {
  let i = count - 1;
  while (i >= 0 && at(i) > t) i--;
  return i;
}

export function sampleCurve(curve: Curve, t: number): number {
  const i = keyBefore(curve.length, (k) => (curve[k] as CurveKey).t, t);
  const from = curve[Math.max(0, i)] as CurveKey;
  const to = curve[i + 1];
  if (i < 0 || !to) return from.v;
  const eased = easings[from.ease ?? "linear"]((t - from.t) / (to.t - from.t));
  return v2.lerpScalar(from.v, to.v, eased);
}

export function sampleGradient({ t: stops, colors }: Gradient, t: number): number {
  const i = keyBefore(stops.length, (k) => stops[k] as number, t);
  const from = colors[Math.max(0, i)] as number;
  const next = colors[i + 1];
  if (i < 0 || next === undefined) return from;
  const start = stops[i] as number;
  return mixColor(from, next, (t - start) / ((stops[i + 1] as number) - start));
}

/** Pieces an eased stretch is split into when a curve is drawn with straight lines. */
const EASED_PIECES = 12;

/** Where a chain of straight lines needs points to follow the curve. */
export function curveStops(curve: Curve): number[] {
  return curve.flatMap((key, i) => {
    const next = curve[i + 1];
    if (!next || (key.ease ?? "linear") === "linear") return [key.t];
    return Array.from({ length: EASED_PIECES }, (_, k) =>
      v2.lerpScalar(key.t, next.t, k / EASED_PIECES),
    );
  });
}

function ascending(r: DataReader, times: readonly number[]): void {
  if (times.length === 0) r.fail("needs at least one entry");
  if (times.some((t, i) => i > 0 && t <= (times[i - 1] as number))) {
    r.fail("entries must be in ascending order of t");
  }
}

/** `[{ "t": 0, "v": 1 }, { "t": 1, "v": 0, "ease": "quadOut" }]` */
export function readCurve(r: DataReader): Curve {
  const keys = r.list().map((k): CurveKey => {
    k.only("t", "v", "ease");
    const t = k.at("t").number(0, 1);
    const v = k.at("v").number();
    return k.has("ease") ? { t, v, ease: k.at("ease").oneOf(easeNames) } : { t, v };
  });
  ascending(
    r,
    keys.map((k) => k.t),
  );
  return keys;
}

/** `[{ "t": 0, "color": "#ffffff" }, { "t": 1, "color": "#ff880000" }]` */
export function readGradient(r: DataReader): Gradient {
  const stops = r.list().map((s) => s.only("t", "color"));
  const t = stops.map((s) => s.at("t").number(0, 1));
  ascending(r, t);
  return { t, colors: stops.map((s) => s.at("color").parsed(parseColor)) };
}
