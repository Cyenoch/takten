import { detAtan2, detSin } from "./detMath";
import { lerpScalar } from "./vec2";

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface Quaternion {
  qx: number;
  qy: number;
  qz: number;
  qw: number;
}

export interface Pose3D extends Vec3, Quaternion {
  scaleX: number;
  scaleY: number;
  scaleZ: number;
}

/** Column vectors, indexed by row then column. The last row is always (0, 0, 0, 1). */
export interface Affine3D {
  m00: number;
  m01: number;
  m02: number;
  m03: number;
  m10: number;
  m11: number;
  m12: number;
  m13: number;
  m20: number;
  m21: number;
  m22: number;
  m23: number;
}

export function identity(): Affine3D {
  return {
    m00: 1,
    m01: 0,
    m02: 0,
    m03: 0,
    m10: 0,
    m11: 1,
    m12: 0,
    m13: 0,
    m20: 0,
    m21: 0,
    m22: 1,
    m23: 0,
  };
}

export function normalizeRotation<T extends Quaternion>(out: T): T {
  const { qx, qy, qz, qw } = out;
  const length = Math.sqrt(qx * qx + qy * qy + qz * qz + qw * qw);
  if (!Number.isFinite(length) || length === 0) throw new Error("Invalid quaternion length");
  out.qx /= length;
  out.qy /= length;
  out.qz /= length;
  out.qw /= length;
  return out;
}

/** Compose T × R × S using a unit quaternion. */
export function fromTRS(out: Affine3D, pose: Readonly<Pose3D>): Affine3D {
  const { x, y, z, qx, qy, qz, qw, scaleX, scaleY, scaleZ } = pose;
  out.m00 = (1 - 2 * (qy * qy + qz * qz)) * scaleX;
  out.m10 = 2 * (qx * qy + qw * qz) * scaleX;
  out.m20 = 2 * (qx * qz - qw * qy) * scaleX;
  out.m01 = 2 * (qx * qy - qw * qz) * scaleY;
  out.m11 = (1 - 2 * (qx * qx + qz * qz)) * scaleY;
  out.m21 = 2 * (qy * qz + qw * qx) * scaleY;
  out.m02 = 2 * (qx * qz + qw * qy) * scaleZ;
  out.m12 = 2 * (qy * qz - qw * qx) * scaleZ;
  out.m22 = (1 - 2 * (qx * qx + qy * qy)) * scaleZ;
  out.m03 = x;
  out.m13 = y;
  out.m23 = z;
  return out;
}

export function transformPoint(
  out: Vec3,
  m: Readonly<Affine3D>,
  { x, y, z }: Readonly<Vec3>,
): Vec3 {
  out.x = m.m00 * x + m.m01 * y + m.m02 * z + m.m03;
  out.y = m.m10 * x + m.m11 * y + m.m12 * z + m.m13;
  out.z = m.m20 * x + m.m21 * y + m.m22 * z + m.m23;
  return out;
}

/** Transform a surface normal with the inverse transpose and normalize it in world space. */
export function transformNormal(
  out: Vec3,
  inverse: Readonly<Affine3D>,
  { x, y, z }: Readonly<Vec3>,
): Vec3 {
  const nx = inverse.m00 * x + inverse.m10 * y + inverse.m20 * z;
  const ny = inverse.m01 * x + inverse.m11 * y + inverse.m21 * z;
  const nz = inverse.m02 * x + inverse.m12 * y + inverse.m22 * z;
  const length = Math.sqrt(nx * nx + ny * ny + nz * nz);
  out.x = nx / length;
  out.y = ny / length;
  out.z = nz / length;
  return out;
}

/** out = a × b. Either operand can be the destination. */
export function multiply(out: Affine3D, a: Readonly<Affine3D>, b: Readonly<Affine3D>): Affine3D {
  const { m00, m01, m02, m03, m10, m11, m12, m13, m20, m21, m22, m23 } = b;
  const a00 = a.m00,
    a01 = a.m01,
    a02 = a.m02;
  const a10 = a.m10,
    a11 = a.m11,
    a12 = a.m12;
  const a20 = a.m20,
    a21 = a.m21,
    a22 = a.m22;
  out.m00 = a00 * m00 + a01 * m10 + a02 * m20;
  out.m01 = a00 * m01 + a01 * m11 + a02 * m21;
  out.m02 = a00 * m02 + a01 * m12 + a02 * m22;
  out.m03 = a00 * m03 + a01 * m13 + a02 * m23 + a.m03;
  out.m10 = a10 * m00 + a11 * m10 + a12 * m20;
  out.m11 = a10 * m01 + a11 * m11 + a12 * m21;
  out.m12 = a10 * m02 + a11 * m12 + a12 * m22;
  out.m13 = a10 * m03 + a11 * m13 + a12 * m23 + a.m13;
  out.m20 = a20 * m00 + a21 * m10 + a22 * m20;
  out.m21 = a20 * m01 + a21 * m11 + a22 * m21;
  out.m22 = a20 * m02 + a21 * m12 + a22 * m22;
  out.m23 = a20 * m03 + a21 * m13 + a22 * m23 + a.m23;
  return out;
}

function length(x: number, y: number, z: number): number {
  return Math.sqrt(x * x + y * y + z * z);
}

function usableDeterminant(m: Readonly<Affine3D>): number | undefined {
  const det =
    m.m00 * (m.m11 * m.m22 - m.m12 * m.m21) +
    m.m01 * (m.m12 * m.m20 - m.m10 * m.m22) +
    m.m02 * (m.m10 * m.m21 - m.m11 * m.m20);
  const volume =
    length(m.m00, m.m10, m.m20) * length(m.m01, m.m11, m.m21) * length(m.m02, m.m12, m.m22);
  if (!Number.isFinite(det) || Math.abs(det) <= 1e-12 * volume) return;
  return det;
}

/** Test a basis with the same relative tolerance as inversion and decomposition. */
export function isInvertible(m: Readonly<Affine3D>): boolean {
  return usableDeterminant(m) !== undefined;
}

/** Signed volume of a nonsingular basis. A negative value reverses winding. */
export function determinant(m: Readonly<Affine3D>): number {
  const det = usableDeterminant(m);
  if (det === undefined) throw new Error("Singular or degenerate affine basis");
  return det;
}

export function invert(out: Affine3D, m: Readonly<Affine3D>): Affine3D {
  return writeInverse(out, m, determinant(m));
}

/** Return undefined for a degenerate basis, leaving the destination intact. */
export function tryInvert(out: Affine3D, m: Readonly<Affine3D>): Affine3D | undefined {
  const det = usableDeterminant(m);
  if (det === undefined) return;
  return writeInverse(out, m, det);
}

function writeInverse(out: Affine3D, m: Readonly<Affine3D>, det: number): Affine3D {
  const { m00, m01, m02, m03, m10, m11, m12, m13, m20, m21, m22, m23 } = m;
  out.m00 = (m11 * m22 - m12 * m21) / det;
  out.m01 = (m02 * m21 - m01 * m22) / det;
  out.m02 = (m01 * m12 - m02 * m11) / det;
  out.m10 = (m12 * m20 - m10 * m22) / det;
  out.m11 = (m00 * m22 - m02 * m20) / det;
  out.m12 = (m02 * m10 - m00 * m12) / det;
  out.m20 = (m10 * m21 - m11 * m20) / det;
  out.m21 = (m01 * m20 - m00 * m21) / det;
  out.m22 = (m00 * m11 - m01 * m10) / det;
  out.m03 = -(out.m00 * m03 + out.m01 * m13 + out.m02 * m23);
  out.m13 = -(out.m10 * m03 + out.m11 * m13 + out.m12 * m23);
  out.m23 = -(out.m20 * m03 + out.m21 * m13 + out.m22 * m23);
  return out;
}

/** A reflection goes on X. Reject any axis that cannot be reconstructed to 1e-9 relative accuracy. */
export function decompose(m: Readonly<Affine3D>): Pose3D {
  const scaleX = Math.sign(determinant(m)) * length(m.m00, m.m10, m.m20);
  const scaleY = length(m.m01, m.m11, m.m21);
  const scaleZ = length(m.m02, m.m12, m.m22);
  const { m03: x, m13: y, m23: z } = m;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
    throw new Error("Non-finite affine translation");
  }
  const xx = m.m00 / scaleX,
    yx = m.m10 / scaleX,
    zx = m.m20 / scaleX;
  const xy = m.m01 / scaleY,
    yy = m.m11 / scaleY,
    zy = m.m21 / scaleY;
  const xz = m.m02 / scaleZ,
    yz = m.m12 / scaleZ,
    zz = m.m22 / scaleZ;
  // Recover a quaternion proportional to a well-conditioned component, even at half turns.
  let rotation: Quaternion;
  if (xx + yy + zz > 0) {
    rotation = { qx: zy - yz, qy: xz - zx, qz: yx - xy, qw: 1 + xx + yy + zz };
  } else if (xx >= yy && xx >= zz) {
    rotation = { qx: 1 + xx - yy - zz, qy: xy + yx, qz: xz + zx, qw: zy - yz };
  } else if (yy >= zz) {
    rotation = { qx: xy + yx, qy: 1 - xx + yy - zz, qz: yz + zy, qw: xz - zx };
  } else {
    rotation = { qx: xz + zx, qy: yz + zy, qz: 1 - xx - yy + zz, qw: yx - xy };
  }
  const pose = normalizeRotation({ x, y, z, ...rotation, scaleX, scaleY, scaleZ });
  const r = fromTRS(identity(), pose);
  if (
    length(r.m00 - m.m00, r.m10 - m.m10, r.m20 - m.m20) > 1e-9 * Math.abs(scaleX) ||
    length(r.m01 - m.m01, r.m11 - m.m11, r.m21 - m.m21) > 1e-9 * scaleY ||
    length(r.m02 - m.m02, r.m12 - m.m12, r.m22 - m.m22) > 1e-9 * scaleZ
  )
    throw new Error("Affine shear cannot be represented by a local TRS pose");
  return pose;
}

/** Linear position and scale, shortest-arc interpolation of unit quaternions. */
export function interpolate(
  out: Pose3D,
  a: Readonly<Pose3D>,
  b: Readonly<Pose3D>,
  t: number,
): Pose3D {
  const dot = a.qx * b.qx + a.qy * b.qy + a.qz * b.qz + a.qw * b.qw;
  const cosine = Math.abs(dot);
  let start = 1 - t;
  let end = t;
  if (cosine < 1 - 1e-6) {
    const angle = detAtan2(Math.sqrt(1 - cosine * cosine), cosine);
    // The common sine denominator cancels when we normalize the result.
    start = detSin(start * angle);
    end = detSin(end * angle);
  }
  if (dot < 0) end = -end;
  out.x = lerpScalar(a.x, b.x, t);
  out.y = lerpScalar(a.y, b.y, t);
  out.z = lerpScalar(a.z, b.z, t);
  out.scaleX = lerpScalar(a.scaleX, b.scaleX, t);
  out.scaleY = lerpScalar(a.scaleY, b.scaleY, t);
  out.scaleZ = lerpScalar(a.scaleZ, b.scaleZ, t);
  out.qx = start * a.qx + end * b.qx;
  out.qy = start * a.qy + end * b.qy;
  out.qz = start * a.qz + end * b.qz;
  out.qw = start * a.qw + end * b.qw;
  return normalizeRotation(out);
}
