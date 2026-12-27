import type {
  RawShapeCastHit,
  RawRayIntersection,
} from "@dimforge/rapier3d-deterministic/rapier_wasm3d";
import type { Vec3 } from "@takten/math";
import type { Native } from "./native";
import type { QueryScratch, QueryWorkCounters } from "./queryScratch";

const EDGE_NEAR_TIE_EPS = 1e-5;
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
 * Exact outward ray hit normal for analytic primitives (Ball, Cuboid, Capsule) without
 * allocating a RawRayIntersection wrapper. Handles Parry's multi-axis f32 edge/corner ties
 * and defers ambiguous rotated near-ties to native coCastRayAndGetNormal by returning false.
 */
export function analyticRayNormal(
  native: Native,
  handle: number,
  buf: Float32Array,
  ox: number,
  oy: number,
  oz: number,
  ux: number,
  uy: number,
  uz: number,
  toi: number,
  out: Vec3,
): boolean {
  const { colliders, raw } = native;
  const type = colliders.coShapeType(handle);
  const { Ball, Cuboid, Capsule } = raw.RawShapeType;
  if (type !== Ball && type !== Cuboid && type !== Capsule) return false;
  colliders.coTranslation(handle, buf);
  const cx = buf[0]!;
  const cy = buf[1]!;
  const cz = buf[2]!;
  const px = ox + ux * toi - cx;
  const py = oy + uy * toi - cy;
  const pz = oz + uz * toi - cz;
  if (type === Ball) {
    const len = Math.sqrt(px * px + py * py + pz * pz) || 1;
    out.x = px / len;
    out.y = py / len;
    out.z = pz / len;
    return true;
  }
  colliders.coRotation(handle, buf);
  const qx = buf[0]!;
  const qy = buf[1]!;
  const qz = buf[2]!;
  const qw = buf[3]!;
  const identity = qx === 0 && qy === 0 && qz === 0 && qw === 1;
  const ix = -qx;
  const iy = -qy;
  const iz = -qz;
  let nx = 0;
  let ny = 0;
  let nz = 0;
  if (type === Cuboid) {
    colliders.coHalfExtents(handle, buf);
    const hx = buf[0]!;
    const hy = buf[1]!;
    const hz = buf[2]!;
    // Match Parry's f32 ray origin/direction precision when computing slab entry times.
    const fox = Math.fround(ox);
    const foy = Math.fround(oy);
    const foz = Math.fround(oz);
    const fux = Math.fround(ux);
    const fuy = Math.fround(uy);
    const fuz = Math.fround(uz);
    const rox = Math.fround(fox - cx);
    const roy = Math.fround(foy - cy);
    const roz = Math.fround(foz - cz);
    let lox: number;
    let loy: number;
    let loz: number;
    let ldx: number;
    let ldy: number;
    let ldz: number;
    if (identity) {
      lox = rox;
      loy = roy;
      loz = roz;
      ldx = fux;
      ldy = fuy;
      ldz = fuz;
    } else {
      const otX = 2 * (iy * roz - iz * roy);
      const otY = 2 * (iz * rox - ix * roz);
      const otZ = 2 * (ix * roy - iy * rox);
      lox = Math.fround(rox + qw * otX + (iy * otZ - iz * otY));
      loy = Math.fround(roy + qw * otY + (iz * otX - ix * otZ));
      loz = Math.fround(roz + qw * otZ + (ix * otY - iy * otX));
      const dtX = 2 * (iy * fuz - iz * fuy);
      const dtY = 2 * (iz * fux - ix * fuz);
      const dtZ = 2 * (ix * fuy - iy * fux);
      ldx = Math.fround(fux + qw * dtX + (iy * dtZ - iz * dtY));
      ldy = Math.fround(fuy + qw * dtY + (iz * dtX - ix * dtZ));
      ldz = Math.fround(fuz + qw * dtZ + (ix * dtY - iy * dtX));
    }
    const tminX =
      ldx !== 0 ? Math.fround(Math.fround((ldx > 0 ? -hx : hx) - lox) / ldx) : -Infinity;
    const tminY =
      ldy !== 0 ? Math.fround(Math.fround((ldy > 0 ? -hy : hy) - loy) / ldy) : -Infinity;
    const tminZ =
      ldz !== 0 ? Math.fround(Math.fround((ldz > 0 ? -hz : hz) - loz) / ldz) : -Infinity;
    const tEnter = Math.max(tminX, tminY, tminZ);
    if (!Number.isFinite(tEnter)) return false;
    const nearX = tEnter - tminX <= EDGE_NEAR_TIE_EPS;
    const nearY = tEnter - tminY <= EDGE_NEAR_TIE_EPS;
    const nearZ = tEnter - tminZ <= EDGE_NEAR_TIE_EPS;
    // Defer any multi-axis entry tie or near-tie (including oblique edges/corners) to
    // native coCastRayAndGetNormal so edge normals match Parry/Rapier bit-for-bit.
    if (Number(nearX) + Number(nearY) + Number(nearZ) > 1) return false;
    if (tminX === tEnter) nx = ldx > 0 ? -1 : 1;
    else if (tminY === tEnter) ny = ldy > 0 ? -1 : 1;
    else nz = ldz > 0 ? -1 : 1;
  } else {
    let lx: number;
    let ly: number;
    let lz: number;
    if (identity) {
      lx = px;
      ly = py;
      lz = pz;
    } else {
      const ptX = 2 * (iy * pz - iz * py);
      const ptY = 2 * (iz * px - ix * pz);
      const ptZ = 2 * (ix * py - iy * px);
      lx = px + qw * ptX + (iy * ptZ - iz * ptY);
      ly = py + qw * ptY + (iz * ptX - ix * ptZ);
      lz = pz + qw * ptZ + (ix * ptY - iy * ptX);
    }
    const hh = colliders.coHalfHeight(handle)!;
    const cyCap = ly < -hh ? -hh : ly > hh ? hh : ly;
    const rx = lx;
    const ry = ly - cyCap;
    const rz = lz;
    const len = Math.sqrt(rx * rx + ry * ry + rz * rz) || 1;
    nx = rx / len;
    ny = ry / len;
    nz = rz / len;
  }
  if (identity) {
    out.x = nx;
    out.y = ny;
    out.z = nz;
  } else {
    const ntX = 2 * (qy * nz - qz * ny);
    const ntY = 2 * (qz * nx - qx * nz);
    const ntZ = 2 * (qx * ny - qy * nx);
    out.x = nx + qw * ntX + (qy * ntZ - qz * ntY);
    out.y = ny + qw * ntY + (qz * ntX - qx * ntZ);
    out.z = nz + qw * ntZ + (qx * ntY - qy * ntX);
  }
  return true;
}

/**
 * Zero-allocation sphere overlap fast path against Ball, Cuboid, and Capsule colliders.
 * Returns 1 on strictly interior overlap, 0 on strictly exterior disjoint, or -1 if the collider
 * shape is non-primitive or lies within the float32 tangent boundary band (deferring to Rapier).
 */
export function analyticSphereOverlap(
  native: Native,
  handle: number,
  buf: Float32Array,
  px: number,
  py: number,
  pz: number,
  radius: number,
): -1 | 0 | 1 {
  const { colliders, raw } = native;
  const type = colliders.coShapeType(handle);
  const { Ball, Cuboid, Capsule } = raw.RawShapeType;
  if (type !== Ball && type !== Cuboid && type !== Capsule) return -1;
  colliders.coTranslation(handle, buf);
  const cx = buf[0]!;
  const cy = buf[1]!;
  const cz = buf[2]!;
  const rx = px - cx;
  const ry = py - cy;
  const rz = pz - cz;
  const baseScale = Math.max(
    1,
    Math.abs(px),
    Math.abs(py),
    Math.abs(pz),
    Math.abs(cx),
    Math.abs(cy),
    Math.abs(cz),
    radius,
  );
  if (type === Ball) {
    const cr = colliders.coRadius(handle)!;
    const rr = radius + cr;
    const eps = SPHERE_BOUNDARY_EPS * Math.max(baseScale, rr);
    const dist = Math.sqrt(rx * rx + ry * ry + rz * rz);
    if (Math.abs(dist - rr) <= eps) return -1;
    return dist < rr ? 1 : 0;
  }
  colliders.coRotation(handle, buf);
  const qx = buf[0]!;
  const qy = buf[1]!;
  const qz = buf[2]!;
  const qw = buf[3]!;
  let lx: number;
  let ly: number;
  let lz: number;
  if (qx === 0 && qy === 0 && qz === 0 && qw === 1) {
    lx = rx;
    ly = ry;
    lz = rz;
  } else {
    const ix = -qx;
    const iy = -qy;
    const iz = -qz;
    const tx = 2 * (iy * rz - iz * ry);
    const ty = 2 * (iz * rx - ix * rz);
    const tz = 2 * (ix * ry - iy * rx);
    lx = rx + qw * tx + (iy * tz - iz * ty);
    ly = ry + qw * ty + (iz * tx - ix * tz);
    lz = rz + qw * tz + (ix * ty - iy * tx);
  }
  if (type === Cuboid) {
    colliders.coHalfExtents(handle, buf);
    const hx = buf[0]!;
    const hy = buf[1]!;
    const hz = buf[2]!;
    const dx = Math.max(0, Math.abs(lx) - hx);
    const dy = Math.max(0, Math.abs(ly) - hy);
    const dz = Math.max(0, Math.abs(lz) - hz);
    const eps = SPHERE_BOUNDARY_EPS * Math.max(baseScale, hx, hy, hz);
    const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (Math.abs(dist - radius) <= eps) return -1;
    return dist < radius ? 1 : 0;
  }
  const hh = colliders.coHalfHeight(handle)!;
  const cr = colliders.coRadius(handle)!;
  const cyCap = ly < -hh ? -hh : ly > hh ? hh : ly;
  const dy = ly - cyCap;
  const rr = radius + cr;
  const eps = SPHERE_BOUNDARY_EPS * Math.max(baseScale, hh, rr);
  const dist = Math.sqrt(lx * lx + dy * dy + lz * lz);
  if (Math.abs(dist - rr) <= eps) return -1;
  return dist < rr ? 1 : 0;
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

/** Extract travel distance and world hit point/normal from a RawShapeCastHit and free it safely. */
export function readShapeCast(
  native: Native,
  buf: Float32Array,
  work: QueryWorkCounters,
  handle: number,
  cast: RawShapeCastHit,
  outPoint: Vec3,
  outNormal: Vec3,
  charge: boolean,
): number {
  if (charge) {
    work.resultWrappers++;
    work.wasmAllocs++;
    work.jsAllocs++;
  }
  let travel: number;
  let lx: number;
  let ly: number;
  let lz: number;
  let lnx: number;
  let lny: number;
  let lnz: number;
  try {
    cast.getComponents(buf);
    travel = buf[0]!;
    lx = buf[1]!;
    ly = buf[2]!;
    lz = buf[3]!;
    lnx = buf[7]!;
    lny = buf[8]!;
    lnz = buf[9]!;
  } finally {
    cast.free();
  }
  colliderLocalToWorld(native, handle, buf, lx, ly, lz, lnx, lny, lnz, outPoint, outNormal);
  return travel;
}

/** Write the normal into the query buffer and release the native result. */
export function readRayHit(
  { work, buffer }: QueryScratch,
  cast: RawRayIntersection | undefined,
  charge = true,
) {
  if (!cast) return -1;
  if (charge) {
    work.resultWrappers++;
    work.wasmAllocs++;
    work.jsAllocs++;
  }
  try {
    cast.normal(buffer);
    return cast.time_of_impact();
  } finally {
    cast.free();
  }
}
