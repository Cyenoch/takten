/** 2D vectors as plain `{ x, y }`. Functions that return a vector write into `out` so hot loops do not allocate. */
export interface Vec2 {
  x: number;
  y: number;
}

export const vec2 = (x = 0, y = 0): Vec2 => ({ x, y });

export function set(out: Vec2, x: number, y: number): Vec2 {
  out.x = x;
  out.y = y;
  return out;
}

export function add(out: Vec2, a: Readonly<Vec2>, b: Readonly<Vec2>): Vec2 {
  return set(out, a.x + b.x, a.y + b.y);
}

export function sub(out: Vec2, a: Readonly<Vec2>, b: Readonly<Vec2>): Vec2 {
  return set(out, a.x - b.x, a.y - b.y);
}

export function scale(out: Vec2, a: Readonly<Vec2>, s: number): Vec2 {
  return set(out, a.x * s, a.y * s);
}

export const dot = (a: Readonly<Vec2>, b: Readonly<Vec2>): number => a.x * b.x + a.y * b.y;

/** z of the 3D cross product: positive when `b` is counter-clockwise from `a` (y up). */
export const cross = (a: Readonly<Vec2>, b: Readonly<Vec2>): number => a.x * b.y - a.y * b.x;

export const lengthSq = (a: Readonly<Vec2>): number => a.x * a.x + a.y * a.y;

/** Math.sqrt is correctly rounded by the spec, so this is bit-exact across engines. */
export const length = (a: Readonly<Vec2>): number => Math.sqrt(a.x * a.x + a.y * a.y);

/** Unit vector of `a`; the zero vector stays zero instead of becoming NaN. */
export function normalize(out: Vec2, a: Readonly<Vec2>): Vec2 {
  const len = length(a);
  return len === 0 ? set(out, 0, 0) : set(out, a.x / len, a.y / len);
}

export function lerp(out: Vec2, a: Readonly<Vec2>, b: Readonly<Vec2>, t: number): Vec2 {
  return set(out, a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t);
}

export const lerpScalar = (a: number, b: number, t: number): number => a + (b - a) * t;

export const clamp = (v: number, min: number, max: number): number =>
  v < min ? min : v > max ? max : v;
