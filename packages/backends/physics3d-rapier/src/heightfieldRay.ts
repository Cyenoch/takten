import { affine3D, type Vec3 } from "@takten/math";
import type { GeometryShape3D } from "@takten/physics3d";
import type { QueryScratch } from "./queryScratch";
import { HeightfieldSphere } from "./heightfieldSphere";

// Zero-length casts still use a direction for the finite-edge capsule test.
const vertical = { x: 0, y: 1, z: 0 };

type Field = Extract<GeometryShape3D, { kind: "heightfield" }>;

// Negating the entry time for the reversed ray gives the exit time.
function enter(at: number, speed: number, half: number) {
  if (speed > 0) return (-half - at) / speed;
  if (speed < 0) return (half - at) / speed;
  return Math.abs(at) > half ? Infinity : -Infinity;
}

function firstCell(at: number, cells: number) {
  // Add the whole-cell offset after floor. Adding it before can erase a
  // small negative coordinate beside the center line, even in double precision.
  const index = Math.floor(at + (cells % 2) * 0.5) + Math.floor(cells / 2);
  return Math.max(0, Math.min(cells - 1, index));
}

/**
 * Rapier's float32 cell selection can skip the incident face even with an
 * exact cell size. Walk the finite catalog grid in double precision, using
 * the committed native pose and the 01–10 diagonal of heightfieldMesh.
 */
export class HeightfieldQueries {
  private readonly sphere;
  private readonly heights;
  private readonly pose = {
    x: 0,
    y: 0,
    z: 0,
    qx: 0,
    qy: 0,
    qz: 0,
    qw: 1,
    scaleX: 1,
    scaleY: 1,
    scaleZ: 1,
  };
  private readonly toLocal = affine3D.identity();
  private readonly origin = { x: 0, y: 0, z: 0 };
  private readonly direction = { x: 0, y: 0, z: 0 };

  constructor(private readonly field: Field) {
    this.heights = field.heights;
    this.sphere = new HeightfieldSphere(field, this.heights, this.origin, this.direction);
  }

  private writeNormal(buffer: Float32Array, dx: number, dz: number, speed: number) {
    // Inverse transpose of the field transform, facing the incoming ray.
    const m = this.toLocal;
    const nx = m.m10 - m.m00 * dx - m.m20 * dz;
    const ny = m.m11 - m.m01 * dx - m.m21 * dz;
    const nz = m.m12 - m.m02 * dx - m.m22 * dz;
    const length = Math.sqrt(nx * nx + ny * ny + nz * nz);
    const sign = speed < 0 ? 1 : -1;
    buffer[0] = (sign * nx) / length;
    buffer[1] = (sign * ny) / length;
    buffer[2] = (sign * nz) / length;
  }

  private local(
    scratch: QueryScratch,
    handle: number,
    origin: Vec3,
    direction: Vec3,
    shape: "sphere" | "ray",
  ) {
    const { native, buffer } = scratch;
    const { toLocal: m, pose, origin: p, direction: v } = this;
    native.colliders.coTranslation(handle, buffer);
    pose.x = buffer[0]!;
    pose.y = buffer[1]!;
    pose.z = buffer[2]!;
    native.colliders.coRotation(handle, buffer);
    pose.qx = buffer[0]!;
    pose.qy = buffer[1]!;
    pose.qz = buffer[2]!;
    pose.qw = buffer[3]!;
    // Sphere radii require a rigid transform. Rays retain the committed
    // affine transform and use its inverse transpose for normals.
    if (shape === "sphere") affine3D.normalizeRotation(pose);
    affine3D.invert(m, affine3D.fromTRS(m, pose));
    affine3D.transformPoint(p, m, origin);
    m.m03 = 0;
    m.m13 = 0;
    m.m23 = 0;
    affine3D.transformPoint(v, m, direction);
  }

  overlaps(scratch: QueryScratch, handle: number, origin: Vec3, radius: number) {
    this.local(scratch, handle, origin, vertical, "sphere");
    return this.sphere.cast(radius, 0, true) === 0;
  }

  sweep(
    scratch: QueryScratch,
    handle: number,
    origin: Vec3,
    direction: Vec3,
    metres: number,
    radius: number,
    stopAtPenetration: boolean,
    point: Vec3,
    normal: Vec3,
  ) {
    this.local(scratch, handle, origin, direction, "sphere");
    const { direction: v, sphere } = this;
    if (metres > 0) {
      const length = Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z);
      v.x /= length;
      v.y /= length;
      v.z /= length;
    }
    const travel = sphere.cast(radius, metres, stopAtPenetration);
    if (travel < 0 || (travel === 0 && stopAtPenetration)) return travel;
    const m = affine3D.fromTRS(this.toLocal, this.pose);
    affine3D.transformPoint(point, m, sphere.point);
    m.m03 = 0;
    m.m13 = 0;
    m.m23 = 0;
    affine3D.transformPoint(normal, m, sphere.normal);
    return travel;
  }

  cast(
    scratch: QueryScratch,
    handle: number,
    origin: Vec3,
    direction: Vec3 & { length: number },
    metres: number,
  ) {
    this.local(scratch, handle, origin, direction, "ray");
    const { buffer } = scratch;
    // Normalizing each component before clipping can turn a corner contact
    // into two disjoint time intervals. Convert to metres only at the hit.
    return this.trace(buffer, metres / direction.length, direction.length);
  }

  private trace(buffer: Float32Array, limit: number, length: number) {
    const { origin: p, direction: v, heights } = this;
    const { columns, rows, width, depth } = this.field;
    let from = Math.max(0, enter(p.x, v.x, width / 2), enter(p.z, v.z, depth / 2));
    const to = Math.min(limit, -enter(p.x, -v.x, width / 2), -enter(p.z, -v.z, depth / 2));
    if (from > to) return -1;
    const sx = columns / width;
    const sz = rows / depth;
    let i = firstCell((p.x + from * v.x) * sx, columns);
    let j = firstCell((p.z + from * v.z) * sz, rows);
    const stepX = Math.sign(v.x);
    const stepZ = Math.sign(v.z);
    const diagonalSpeed = v.x * sx + v.z * sz;
    const stride = rows + 1;
    let gap: number | undefined;
    while (i >= 0 && i < columns && j >= 0 && j < rows) {
      const x = i - columns / 2;
      const z = j - rows / 2;
      const u = p.x - (x * width) / columns;
      const w = p.z - (z * depth) / rows;
      const edgeX = stepX ? (((x + Number(stepX > 0)) * width) / columns - p.x) / v.x : Infinity;
      const edgeZ = stepZ ? (((z + Number(stepZ > 0)) * depth) / rows - p.z) / v.z : Infinity;
      const end = Math.min(edgeX, edgeZ, to);
      const base = i * stride + j;
      if (edgeX <= edgeZ) i += stepX;
      if (edgeZ <= edgeX) j += stepZ;
      // At a seam the cell exiting at the origin lies behind the ray.
      // Use the actual edge time even when the cell size has no exact reciprocal.
      // Preserve a single-point contact when clipping at the terrain perimeter.
      if (end < from || (end === 0 && to > 0)) continue;
      const h00 = heights[base]!;
      const h10 = heights[base + stride]!;
      const h01 = heights[base + 1]!;
      const h11 = heights[base + stride + 1]!;
      // Reject an entire cell when the ray stays above or below all four samples.
      const y0 = p.y + from * v.y;
      const y1 = p.y + end * v.y;
      if (
        Math.min(y0, y1) > Math.max(h00, h01, h10, h11) ||
        Math.max(y0, y1) < Math.min(h00, h01, h10, h11)
      ) {
        gap = undefined;
      } else {
        // Split at the 01–10 diagonal in normalized cell coordinates. Both
        // faces can intersect a single ray, so visit them in travel order.
        const diagonal = 1 - u * sx - w * sz;
        const split = diagonalSpeed ? diagonal / diagonalSpeed : Infinity;
        const upperFirst = diagonalSpeed ? diagonalSpeed < 0 : diagonal < 0;
        // At the origin the first face lies behind the ray when it starts on the diagonal.
        for (let face = split === 0 ? 1 : 0; face < 2; face++) {
          const lo = face === 0 ? from : Math.max(from, split);
          const hi = face === 0 ? Math.min(end, split) : end;
          if (lo > hi) continue;
          const upper = face === 0 ? upperFirst : !upperFirst;
          const dx = (upper ? h11 - h01 : h10 - h00) * sx;
          const dz = (upper ? h11 - h10 : h01 - h00) * sz;
          const height = upper ? h11 : h00;
          const x0 = upper ? p.x - ((x + 1) * width) / columns : u;
          const z0 = upper ? p.z - ((z + 1) * depth) / rows : w;
          // The signed vertical gap is linear on a face. Share its value at a
          // seam so independently rounded plane intersections cannot leave a gap.
          const before: number =
            gap ?? p.y + lo * v.y - (height + dx * (x0 + lo * v.x) + dz * (z0 + lo * v.z));
          gap = p.y + hi * v.y - (height + dx * (x0 + hi * v.x) + dz * (z0 + hi * v.z));
          if (before * gap > 0) continue;
          const speed = v.y - dx * v.x - dz * v.z;
          // As in Rapier, a ray leaving the surface at its origin may still
          // meet another face farther along the ray.
          if (speed === 0 || (lo === 0 && before === 0 && speed > 0)) continue;
          const time = before === 0 ? lo : lo + (hi - lo) * (before / (before - gap));
          this.writeNormal(buffer, dx, dz, speed);
          return Math.fround(time * length);
        }
      }
      if (end >= to) break;
      from = end;
    }
    return -1;
  }
}
