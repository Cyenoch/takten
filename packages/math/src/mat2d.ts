import { detCos, detSin } from "./detMath";
import { lerpScalar, type Vec2 } from "./vec2";

/**
 * 2D affine matrix `[a b c d tx ty]`, applied as `x' = a*x + c*y + tx`, `y' = b*x + d*y + ty`
 * (the same layout as PixiJS and Canvas2D).
 */
export interface Mat2d {
  a: number;
  b: number;
  c: number;
  d: number;
  tx: number;
  ty: number;
}

export const identity = (): Mat2d => ({ a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 });

/** Translation, then rotation (radians), then scale. Uses detSin/detCos so the result is bit-exact everywhere. */
export function fromTRS(
  out: Mat2d,
  x: number,
  y: number,
  rotation: number,
  sx: number,
  sy: number,
): Mat2d {
  const cos = rotation === 0 ? 1 : detCos(rotation);
  const sin = rotation === 0 ? 0 : detSin(rotation);
  out.a = cos * sx;
  out.b = sin * sx;
  out.c = -sin * sy;
  out.d = cos * sy;
  out.tx = x;
  out.ty = y;
  return out;
}

/** `out = p * c` (apply `c` first, then `p`); `out` may alias either input. */
export function multiply(out: Mat2d, p: Readonly<Mat2d>, c: Readonly<Mat2d>): Mat2d {
  const a = p.a * c.a + p.c * c.b;
  const b = p.b * c.a + p.d * c.b;
  const cc = p.a * c.c + p.c * c.d;
  const d = p.b * c.c + p.d * c.d;
  const tx = p.a * c.tx + p.c * c.ty + p.tx;
  const ty = p.b * c.tx + p.d * c.ty + p.ty;
  out.a = a;
  out.b = b;
  out.c = cc;
  out.d = d;
  out.tx = tx;
  out.ty = ty;
  return out;
}

/** Scaled to nothing, apart from rounding: there is no way back to what is inside, so it must not be inverted. */
export function isFlat({ a, b, c, d }: Readonly<Mat2d>): boolean {
  return Math.abs(a * d - b * c) <= 1e-12 * (Math.abs(a * d) + Math.abs(b * c));
}

/** Inverse of `m`; throws on a singular matrix (zero scale) instead of producing Infinity. */
export function invert(out: Mat2d, m: Readonly<Mat2d>): Mat2d {
  const det = m.a * m.d - m.b * m.c;
  if (det === 0) throw new Error("mat2d.invert: matrix is singular (a zero scale?)");
  const a = m.d / det;
  const b = -m.b / det;
  const c = -m.c / det;
  const d = m.a / det;
  const tx = -(a * m.tx + c * m.ty);
  const ty = -(b * m.tx + d * m.ty);
  out.a = a;
  out.b = b;
  out.c = c;
  out.d = d;
  out.tx = tx;
  out.ty = ty;
  return out;
}

/** `out = m · (x, y)`. */
export function transformPoint(out: Vec2, m: Readonly<Mat2d>, x: number, y: number): Vec2 {
  const px = m.a * x + m.c * y + m.tx;
  out.y = m.b * x + m.d * y + m.ty;
  out.x = px;
  return out;
}

/**
 * PRESENTATION ONLY (uses engine Math trig, not bit-exact): the matrix `alpha` of the way from `prev` to `cur`. Rotation takes the shorter way round and keeps the
 * size, which a per-element lerp would shrink. A mirror flip snaps, so the image never collapses to a line.
 */
export function interpolate(
  out: Mat2d,
  prev: Readonly<Mat2d>,
  cur: Readonly<Mat2d>,
  alpha: number,
): Mat2d {
  if (alpha === 0) {
    out.a = prev.a;
    out.b = prev.b;
    out.c = prev.c;
    out.d = prev.d;
    out.tx = prev.tx;
    out.ty = prev.ty;
    return out;
  }
  if (alpha === 1) {
    out.a = cur.a;
    out.b = cur.b;
    out.c = cur.c;
    out.d = cur.d;
    out.tx = cur.tx;
    out.ty = cur.ty;
    return out;
  }
  const tx = lerpScalar(prev.tx, cur.tx, alpha);
  const ty = lerpScalar(prev.ty, cur.ty, alpha);
  const still = prev.a === cur.a && prev.b === cur.b && prev.c === cur.c && prev.d === cur.d;
  const detPrev = prev.a * prev.d - prev.b * prev.c;
  const detCur = cur.a * cur.d - cur.b * cur.c;
  if (still || !(detPrev * detCur > 0)) {
    out.a = cur.a;
    out.b = cur.b;
    out.c = cur.c;
    out.d = cur.d;
  } else {
    // Each linear part is rotation * [scaleX, shear; 0, scaleY].
    const sxPrev = Math.sqrt(prev.a * prev.a + prev.b * prev.b);
    const sxCur = Math.sqrt(cur.a * cur.a + cur.b * cur.b);
    const shearPrev = (prev.a * prev.c + prev.b * prev.d) / sxPrev;
    const shearCur = (cur.a * cur.c + cur.b * cur.d) / sxCur;
    const syPrev = detPrev / sxPrev;
    const syCur = detCur / sxCur;
    const from = Math.atan2(prev.b, prev.a);
    const turn = Math.atan2(prev.a * cur.b - prev.b * cur.a, prev.a * cur.a + prev.b * cur.b);
    const cos = Math.cos(from + turn * alpha);
    const sin = Math.sin(from + turn * alpha);
    const sx = lerpScalar(sxPrev, sxCur, alpha);
    const shear = lerpScalar(shearPrev, shearCur, alpha);
    const sy = lerpScalar(syPrev, syCur, alpha);
    out.a = cos * sx;
    out.b = sin * sx;
    out.c = cos * shear - sin * sy;
    out.d = sin * shear + cos * sy;
  }
  out.tx = tx;
  out.ty = ty;
  return out;
}
