import { detAtan2 } from "./detMath";
import type { Mat2d } from "./mat2d";

/** A matrix as rotation, then scale. `shear` is what is left over; it is 0 when the matrix is exactly that. */
export interface Trs {
  x: number;
  y: number;
  rotation: number;
  scaleX: number;
  scaleY: number;
  /** x axis units per y axis unit, relative to the size of the matrix. */
  shear: number;
}

/** Inverse of `mat2d.fromTRS`, bit-exact across engines. A mirrored matrix gets a negative `scaleY`. */
export function decomposeTRS(out: Trs, m: Readonly<Mat2d>): Trs {
  const sx = Math.sqrt(m.a * m.a + m.b * m.b);
  const sy = Math.sqrt(m.c * m.c + m.d * m.d);
  out.x = m.tx;
  out.y = m.ty;
  // With no width left, the y axis is the only one that still has a direction.
  out.rotation = sx > 0 ? detAtan2(m.b, m.a) : sy > 0 ? detAtan2(-m.c, m.d) : 0;
  out.scaleX = sx;
  out.scaleY = sx > 0 && m.a * m.d - m.b * m.c < 0 ? -sy : sy;
  out.shear = sx > 0 && sy > 0 ? (m.a * m.c + m.b * m.d) / (sx * sy) : 0;
  return out;
}
