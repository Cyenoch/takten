import { cubicBezier } from "./bezier";
import { clamp, type Vec2 } from "./vec2";

/** A point of a cubic Bezier curve. Handles are relative to the point; a missing one is a sharp corner. */
export interface CurvePoint {
  readonly x: number;
  readonly y: number;
  /** Shapes the curve arriving here. */
  readonly in?: Readonly<Vec2>;
  /** Shapes the curve leaving here. */
  readonly out?: Readonly<Vec2>;
}

/** A curve with its arc-length table, made by `bakeCurve2d`. Only uses exactly rounded math, so it is the same everywhere. */
export interface Curve2d {
  readonly closed: boolean;
  readonly length: number;
  /** Arc length at every point the curve was made of. */
  readonly points: Float64Array;
  /** Eight numbers per segment: start, two control points, end. */
  readonly segments: Float64Array;
  /** Arc length at every table entry. Entries are closer together where the curve bends or speeds up. */
  readonly distances: Float64Array;
  /** x and y at every table entry. Good enough as a polyline for drawing. */
  readonly polyline: Float64Array;
  /** Where the interval after each table entry lies: its segment's offset in `segments`, and its parameters. */
  readonly offsets: Uint32Array;
  readonly from: Float64Array;
  readonly to: Float64Array;
  /**
   * Five coefficients per interval, of the polynomial that turns its arc length into its parameter, both from 0 to 1.
   * All 0 where no polynomial is precise enough, mostly where the curve nearly stands still.
   */
  readonly inverse: Float64Array;
}

/** A position on a curve and the unit direction in which it goes on. */
export interface CurveSample {
  x: number;
  y: number;
  tangentX: number;
  tangentY: number;
}

const MIN_INTERVALS = 8;
/** Next to a point where the curve nearly stands still an interval is halved at most this often. */
const MAX_HALVINGS = 16;
/** Relative error allowed in the length of an interval. */
const PRECISION = 1e-7;
/** Error allowed in the position of a point along the curve, as a part of its interval. */
const INVERSE_PRECISION = 1e-6;
/** An interval is halved at most this often only to make its polynomial precise enough. */
const INVERSE_HALVINGS = 3;
const NO_INVERSE: readonly number[] = [0, 0, 0, 0, 0];

const at = (a: Float64Array, i: number): number => a[i] as number;

/** Derivative of `cubicBezier`. */
function slope(a: number, b: number, c: number, d: number, u: number): number {
  const v = 1 - u;
  return 3 * (v * v * (b - a) + 2 * v * u * (c - b) + u * u * (d - c));
}

const axis = (f: typeof cubicBezier, p: Float64Array, o: number, u: number): number =>
  f(at(p, o), at(p, o + 2), at(p, o + 4), at(p, o + 6), u);

/** The length of the derivative. Written out: following a path spends most of its time here. */
function speed(p: Float64Array, o: number, u: number): number {
  const v = 1 - u;
  const a = v * v;
  const b = 2 * v * u;
  const c = u * u;
  const x1 = at(p, o + 2);
  const y1 = at(p, o + 3);
  const x2 = at(p, o + 4);
  const y2 = at(p, o + 5);
  const x = 3 * (a * (x1 - at(p, o)) + b * (x2 - x1) + c * (at(p, o + 6) - x2));
  const y = 3 * (a * (y1 - at(p, o + 1)) + b * (y2 - y1) + c * (at(p, o + 7) - y2));
  return Math.sqrt(x * x + y * y);
}

/** Arc length between two parameters of one segment (5-point Gauss-Legendre). */
function arc(p: Float64Array, o: number, from: number, to: number): number {
  const half = (to - from) / 2;
  const mid = (to + from) / 2;
  const near = half * 0.5384693101056831;
  const far = half * 0.906179845938664;
  return (
    half *
    (0.5688888888888889 * speed(p, o, mid) +
      0.47862867049936647 * (speed(p, o, mid - near) + speed(p, o, mid + near)) +
      0.23692688505618908 * (speed(p, o, mid - far) + speed(p, o, mid + far)))
  );
}

const quintic = (c: ArrayLike<number>, k: number, t: number): number =>
  t *
  ((c[k] as number) +
    t *
      ((c[k + 1] as number) +
        t * ((c[k + 2] as number) + t * ((c[k + 3] as number) + t * (c[k + 4] as number)))));

/** First and second derivative of the parameter by arc length. */
function parameterRates(p: Float64Array, o: number, u: number): [first: number, second: number] {
  const bend = (i: number) =>
    6 *
    ((1 - u) * (at(p, i + 4) - 2 * at(p, i + 2) + at(p, i)) +
      u * (at(p, i + 6) - 2 * at(p, i + 4) + at(p, i + 2)));
  const s = speed(p, o, u);
  const dot = axis(slope, p, o, u) * bend(o) + axis(slope, p, o + 1, u) * bend(o + 1);
  return [1 / s, -dot / (s * s * s * s)];
}

/** Coefficients for `Curve2d.inverse`, or undefined if they would not be precise enough. */
function invert(
  p: Float64Array,
  o: number,
  from: number,
  to: number,
  length: number,
): number[] | undefined {
  // With the right value, slope and bend at both ends.
  const scale = length / (to - from);
  const start = parameterRates(p, o, from);
  const end = parameterRates(p, o, to);
  const a1 = start[0] * scale;
  const b1 = end[0] * scale;
  const c2 = (start[1] * scale * length) / 2;
  const b2 = end[1] * scale * length;
  const rest = 1 - a1 - c2;
  const restSlope = b1 - a1 - 2 * c2;
  const restBend = b2 - 2 * c2;
  const c = [
    a1,
    c2,
    10 * rest - 4 * restSlope + restBend / 2,
    -15 * rest + 7 * restSlope - restBend,
    6 * rest - 3 * restSlope + restBend / 2,
  ];
  const good = [0.25, 0.5, 0.75].every((t) => {
    const reached = arc(p, o, from, from + (to - from) * quintic(c, 0, t));
    return Math.abs(reached - t * length) <= INVERSE_PRECISION * length;
  });
  return good ? c : undefined;
}

function segmentBetween(a: CurvePoint, b: CurvePoint): number[] {
  const out = a.out ?? { x: 0, y: 0 };
  const into = b.in ?? { x: 0, y: 0 };
  if (out.x === 0 && out.y === 0 && into.x === 0 && into.y === 0) {
    // The same straight line with an even parameter, so that it never stands still at its ends.
    const dx = (b.x - a.x) / 3;
    const dy = (b.y - a.y) / 3;
    return [a.x, a.y, a.x + dx, a.y + dy, b.x - dx, b.y - dy, b.x, b.y];
  }
  return [a.x, a.y, a.x + out.x, a.y + out.y, b.x + into.x, b.y + into.y, b.x, b.y];
}

/** Builds the arc-length table. Throws for a curve without any length. */
export function bakeCurve2d(points: readonly CurvePoint[], closed = false): Curve2d {
  const segments: number[] = [];
  /** The segment that begins at each point, or the next one if that has no length. */
  const segmentAt: number[] = [];
  const count = closed ? points.length : points.length - 1;
  for (let i = 0; i < count; i++) {
    const a = points[i] as CurvePoint;
    const b = points[(i + 1) % points.length] as CurvePoint;
    const s = segmentBetween(a, b);
    segmentAt.push(segments.length / 8);
    if (s.some((v, k) => v !== s[k % 2])) segments.push(...s);
  }
  if (segments.length === 0) throw new Error("a curve needs at least two different points");

  const p = Float64Array.from(segments);
  const distances = [0];
  const polyline = [at(p, 0), at(p, 1)];
  const offsets: number[] = [];
  const from: number[] = [];
  const to: number[] = [];
  const inverse: number[] = [];
  let length = 0;
  const starts: number[] = [];
  const add = (o: number, u0: number, u1: number, halvings: number) => {
    const mid = (u0 + u1) / 2;
    const whole = arc(p, o, u0, u1);
    const halves = arc(p, o, u0, mid) + arc(p, o, mid, u1);
    const precise = Math.abs(whole - halves) <= PRECISION * halves;
    const inverted = precise ? invert(p, o, u0, u1, whole) : undefined;
    if (halvings < (precise ? INVERSE_HALVINGS : MAX_HALVINGS) && !inverted) {
      add(o, u0, mid, halvings + 1);
      add(o, mid, u1, halvings + 1);
      return;
    }
    length += whole;
    distances.push(length);
    polyline.push(axis(cubicBezier, p, o, u1), axis(cubicBezier, p, o + 1, u1));
    offsets.push(o);
    from.push(u0);
    to.push(u1);
    inverse.push(...(inverted ?? NO_INVERSE));
  };
  for (let o = 0; o < p.length; o += 8) {
    starts.push(length);
    for (let i = 0; i < MIN_INTERVALS; i++) add(o, i / MIN_INTERVALS, (i + 1) / MIN_INTERVALS, 0);
  }
  return {
    closed,
    length,
    points: Float64Array.from(points, (_, i) => starts[segmentAt[i] ?? starts.length] ?? length),
    segments: p,
    distances: Float64Array.from(distances),
    polyline: Float64Array.from(polyline),
    offsets: Uint32Array.from(offsets),
    from: Float64Array.from(from),
    to: Float64Array.from(to),
    inverse: Float64Array.from(inverse),
  };
}

/** The parameter in table interval `i` whose arc length from its start is `target`. */
function solveArc(curve: Curve2d, i: number, target: number): number {
  const { segments: p, distances, inverse } = curve;
  const from = at(curve.from, i);
  const to = at(curve.to, i);
  const length = at(distances, i + 1) - at(distances, i);
  if (target <= 0) return from;
  if (target >= length) return to;
  const k = i * 5;
  if (at(inverse, k) !== 0) return from + (to - from) * quintic(inverse, k, target / length);

  const o = curve.offsets[i] as number;
  let lo = from;
  let hi = to;
  let u = from + (to - from) * (target / length);
  for (let n = 0; n < 32; n++) {
    const error = arc(p, o, from, u) - target;
    if (Math.abs(error) <= length * 1e-10) break;
    if (error > 0) hi = u;
    else lo = u;
    const newton = u - error / speed(p, o, u);
    // Newton leaves the bracket next to a point where the curve stands still.
    u = newton > lo && newton < hi ? newton : (lo + hi) / 2;
  }
  return u;
}

/** Where `distance` lies: the offset of its segment in `segments`, and the parameter there. */
export function locateOnCurve2d(
  curve: Curve2d,
  distance: number,
  out: { offset: number; parameter: number },
): void {
  const { distances, length } = curve;
  const d = curve.closed
    ? distance - length * Math.floor(distance / length)
    : clamp(distance, 0, length);
  let i = 0;
  let last = distances.length - 2;
  while (i < last) {
    const mid = (i + last + 1) >> 1;
    if (at(distances, mid) <= d) i = mid;
    else last = mid - 1;
  }
  out.offset = curve.offsets[i] as number;
  out.parameter = solveArc(curve, i, d - at(distances, i));
}

const place = { offset: 0, parameter: 0 };

/** Position and direction at `distance` along the curve. A closed curve wraps around, an open one clamps. */
export function sampleCurve2d<T extends CurveSample>(curve: Curve2d, distance: number, out: T): T {
  const { segments: p, length } = curve;
  locateOnCurve2d(curve, distance, place);
  const { offset: o, parameter: u } = place;
  out.x = axis(cubicBezier, p, o, u);
  out.y = axis(cubicBezier, p, o + 1, u);

  let dx = axis(slope, p, o, u);
  let dy = axis(slope, p, o + 1, u);
  // A missing handle makes the derivative 0 at that end; the direction there is towards the next control point.
  if (dx * dx + dy * dy <= 1e-18 * length * length) {
    if (u < 0.5) {
      const k = at(p, o + 4) === at(p, o) && at(p, o + 5) === at(p, o + 1) ? 6 : 4;
      dx = at(p, o + k) - at(p, o);
      dy = at(p, o + k + 1) - at(p, o + 1);
    } else {
      const k = at(p, o + 2) === at(p, o + 6) && at(p, o + 3) === at(p, o + 7) ? 0 : 2;
      dx = at(p, o + 6) - at(p, o + k);
      dy = at(p, o + 7) - at(p, o + k + 1);
    }
  }
  const norm = Math.sqrt(dx * dx + dy * dy);
  out.tangentX = norm === 0 ? 1 : dx / norm;
  out.tangentY = norm === 0 ? 0 : dy / norm;
  return out;
}

/** Distance along the curve of the point on it closest to (x, y); the first one of equally close points. */
export function closestDistanceOnCurve2d(curve: Curve2d, x: number, y: number): number {
  const { segments: p, distances, polyline } = curve;
  const toEntry = (i: number) => {
    const dx = at(polyline, i * 2) - x;
    const dy = at(polyline, i * 2 + 1) - y;
    return Math.sqrt(dx * dx + dy * dy);
  };
  let best = Infinity;
  let result = 0;
  for (let i = 0; i < distances.length; i++) {
    const d = toEntry(i);
    if (d >= best) continue;
    best = d;
    result = at(distances, i);
  }

  let right = toEntry(0);
  for (let i = 0; i + 1 < distances.length; i++) {
    const left = right;
    right = toEntry(i + 1);
    // Nothing on an arc of this length between its two ends can be closer than this.
    const length = at(distances, i + 1) - at(distances, i);
    if ((left + right - length) / 2 >= best) continue;
    const o = curve.offsets[i] as number;
    const from = at(curve.from, i);
    const toParameter = (u: number) => {
      const dx = axis(cubicBezier, p, o, u) - x;
      const dy = axis(cubicBezier, p, o + 1, u) - y;
      return Math.sqrt(dx * dx + dy * dy);
    };
    let lo = from;
    let hi = at(curve.to, i);
    for (let k = 0; k < 40; k++) {
      const a = lo + (hi - lo) / 3;
      const b = hi - (hi - lo) / 3;
      if (toParameter(a) <= toParameter(b)) hi = b;
      else lo = a;
    }
    const u = (lo + hi) / 2;
    const d = toParameter(u);
    if (d >= best) continue;
    best = d;
    result = at(distances, i) + arc(p, o, from, u);
  }
  return result;
}
