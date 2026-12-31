import type { Vec3 } from "@takten/math";
import type { Native } from "./native";
const SPHERE_BOUNDARY_EPS = 2e-5;

/**
 * Transform a collider-local hit witness and normal to world space using scalar math.
 * Writes directly into `outPoint` and `outNormal` with zero allocations.
 */
export function colliderLocalToWorld(
  native: Native,
  handle: number,
  buf: Float32Array,
  lx: number,
  ly: number,
  lz: number,
  lnx: number,
  lny: number,
  lnz: number,
  outPoint: Vec3,
  outNormal: Vec3,
) {
  const { colliders } = native;
  colliders.coTranslation(handle, buf);
  const cx = buf[0]!;
  const cy = buf[1]!;
  const cz = buf[2]!;
  colliders.coRotation(handle, buf);
  const qx = buf[0]!;
  const qy = buf[1]!;
  const qz = buf[2]!;
  const qw = buf[3]!;
  if (qx === 0 && qy === 0 && qz === 0 && qw === 1) {
    outPoint.x = cx + lx;
    outPoint.y = cy + ly;
    outPoint.z = cz + lz;
    outNormal.x = lnx;
    outNormal.y = lny;
    outNormal.z = lnz;
    return;
  }
  const ptX = 2 * (qy * lz - qz * ly);
  const ptY = 2 * (qz * lx - qx * lz);
  const ptZ = 2 * (qx * ly - qy * lx);
  outPoint.x = cx + lx + qw * ptX + (qy * ptZ - qz * ptY);
  outPoint.y = cy + ly + qw * ptY + (qz * ptX - qx * ptZ);
  outPoint.z = cz + lz + qw * ptZ + (qx * ptY - qy * ptX);
  const ntX = 2 * (qy * lnz - qz * lny);
  const ntY = 2 * (qz * lnx - qx * lnz);
  const ntZ = 2 * (qx * lny - qy * lnx);
  outNormal.x = lnx + qw * ntX + (qy * ntZ - qz * ntY);
  outNormal.y = lny + qw * ntY + (qz * ntX - qx * ntZ);
  outNormal.z = lnz + qw * ntZ + (qx * ntY - qy * ntX);
}

/**
 * Sphere sweep against a committed ball. Zero denotes an initial overlap.
 * Defer ambiguous starts and tangencies to Rapier with -2.
 */
export function analyticSphereSweepBall(
  native: Native,
  handle: number,
  buf: Float32Array,
  ox: number,
  oy: number,
  oz: number,
  ux: number,
  uy: number,
  uz: number,
  maxT: number,
  radius: number,
  outPoint: Vec3,
  outNormal: Vec3,
): number {
  const { colliders } = native;
  colliders.coTranslation(handle, buf);
  const cx = buf[0]!;
  const cy = buf[1]!;
  const cz = buf[2]!;
  const cr = colliders.coRadius(handle)!;
  // Rapier receives float32 inputs and forms its relative pose in float32.
  // Rounding only the final travel can still move a ball one ULP ahead of a capsule.
  const sumR = Math.fround(Math.fround(radius) + cr);
  const rx = Math.fround(Math.fround(ox) - cx);
  const ry = Math.fround(Math.fround(oy) - cy);
  const rz = Math.fround(Math.fround(oz) - cz);
  const dx = Math.fround(ux);
  const dy = Math.fround(uy);
  const dz = Math.fround(uz);
  const scale = Math.max(
    1,
    Math.abs(ox),
    Math.abs(oy),
    Math.abs(oz),
    Math.abs(cx),
    Math.abs(cy),
    Math.abs(cz),
    sumR,
  );
  const eps = SPHERE_BOUNDARY_EPS * scale;
  const bandSq = eps * sumR * 2;
  // A float32 unit vector can have a squared length other than one. Keep the
  // quadratic in double precision so distant contacts retain their normals.
  const a = dx * dx + dy * dy + dz * dz;
  const b = rx * dx + ry * dy + rz * dz;
  const c = rx * rx + ry * ry + rz * rz - sumR * sumR;
  if (c < -bandSq) return 0;
  if (c <= bandSq) return -2;
  const disc = b * b - a * c;
  if (disc < -bandSq) return -1;
  if (disc <= bandSq || !Number.isFinite(disc)) return -2;
  const travel = (-b - Math.sqrt(disc)) / a;
  if (travel < -eps) return -1;
  if (travel <= eps) return -2;
  // Clipping a query at a previous hit must not switch the intersection test.
  const distance = Math.fround(travel);
  if (distance > Math.fround(maxT)) return -1;
  const invR = 1 / sumR;
  const nx = (rx + dx * travel) * invR;
  const ny = (ry + dy * travel) * invR;
  const nz = (rz + dz * travel) * invR;
  outNormal.x = nx;
  outNormal.y = ny;
  outNormal.z = nz;
  outPoint.x = cx + nx * cr;
  outPoint.y = cy + ny * cr;
  outPoint.z = cz + nz * cr;
  return distance;
}
