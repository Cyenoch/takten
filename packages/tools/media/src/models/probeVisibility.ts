import { probeDepthMax, probeFaceTolerance, probePlaneStart, probeRows } from "@takten/graphics3d";
import { type Ray, type Triangle, Vector3, Vector4 } from "three";
import { coveredTexels, maskPasses, type ProbeScene } from "./probeScene";
import type { LightProbeSurface3D } from "./probeSurfaces";

function cubeDirection(out: Vector3, face: number, u: number, v: number) {
  const sign = face & 1 ? -1 : 1;
  if (face < 2) return out.set(sign, u, v);
  if (face < 4) return out.set(u, sign, v);
  return out.set(u, v, sign);
}

/** Six exits from a one-sided solid invalidate a probe. Double-sided sheets also face the interior. */
function inSolid(scene: ProbeScene, ray: Ray) {
  let exits = 0;
  for (let face = 0; face < 6; face++) {
    cubeDirection(ray.direction, face, 0, 0);
    const hit = scene.trace(ray);
    if (!hit) continue;
    if (hit.intersection.distance < 1e-6) return true;
    if (hit.back && !hit.material.surface.doubleSided) exits++;
  }
  return exits === 6;
}

function samePlane(a: Vector4, b: Vector4) {
  return (
    Math.abs(a.w - b.w) < 1e-6 &&
    Math.abs(a.x - b.x) < 1e-6 &&
    Math.abs(a.y - b.y) < 1e-6 &&
    Math.abs(a.z - b.z) < 1e-6
  );
}

// The X/Y face tie break can project a ray just past a cube edge. Include
// that exact footprint when bounding triangles, masks and the nearest plane.
function edge(value: number, expand: boolean) {
  // The device rounds the selection threshold to float32 before the comparison.
  return expand && Math.abs(value) === 1 ? value / (1 - probeFaceTolerance - 2 ** -24) : value;
}

// Maximum dot product on a square of the unit cube. Linear functions peak at a corner.
function support(n: Vector3 | Vector4, face: number, u: number, v: number, half: number) {
  const a = face < 2 ? n.x : face < 4 ? n.y : n.z;
  const b = face < 2 ? n.y : n.x;
  const c = face < 4 ? n.z : n.y;
  return (
    (face & 1 ? -a : a) +
    b * edge(u + (b < 0 ? -half : half), face < 2) +
    c * edge(v + (c < 0 ? -half : half), face < 4)
  );
}

// In cell coordinates a triangle casts a pyramid from the probe. Its three edge
// half-spaces and depth plane bound every direction reaching it within one cell.
// Testing the whole bin conservatively catches bars narrower than a sample ray.
function project(triangle: Triangle, origin: Vector3, cell: Vector3) {
  const a = triangle.a.clone().sub(origin).divide(cell);
  const b = triangle.b.clone().sub(origin).divide(cell);
  const c = triangle.c.clone().sub(origin).divide(cell);
  const n = triangle.getNormal(new Vector3()).multiply(cell).normalize();
  const signed = n.dot(a);
  if (!signed) return;
  const order = Math.sign(signed);
  n.multiplyScalar(order);
  const plane = new Vector4(n.x, n.y, n.z, Math.abs(signed));
  const ab = new Vector3().crossVectors(a, b).multiplyScalar(order);
  const bc = new Vector3().crossVectors(b, c).multiplyScalar(order);
  const ca = new Vector3().crossVectors(c, a).multiplyScalar(order);
  // Conversely the triangle must cross each of the four sides of the cell cone.
  // Without this test a thin edge can project far beyond a triangle vertex.
  function outside(face: number, axis: number, limit: number, sign: number) {
    const depth = face >> 1;
    const k = edge(face & 1 ? -limit : limit, axis > depth);
    return (
      (a.getComponent(axis) - k * a.getComponent(depth)) * sign <= 0 &&
      (b.getComponent(axis) - k * b.getComponent(depth)) * sign <= 0 &&
      (c.getComponent(axis) - k * c.getComponent(depth)) * sign <= 0
    );
  }
  function covers(face: number, u: number, v: number, half: number) {
    const x = face < 2 ? 1 : 0,
      y = face < 4 ? 2 : 1;
    return (
      support(plane, face, u, v, half) > plane.w &&
      support(ab, face, u, v, half) > 0 &&
      support(bc, face, u, v, half) > 0 &&
      support(ca, face, u, v, half) > 0 &&
      !outside(face, x, u - half, 1) &&
      !outside(face, x, u + half, -1) &&
      !outside(face, y, v - half, 1) &&
      !outside(face, y, v + half, -1)
    );
  }
  function closest(face: number) {
    const axis = face >> 1;
    const sign = face & 1 ? -1 : 1;
    return Math.min(
      sign * a.getComponent(axis),
      sign * b.getComponent(axis),
      sign * c.getComponent(axis),
    );
  }
  return { plane, covers, closest, a, b, c };
}

type Projection = NonNullable<ReturnType<typeof project>>;

interface Bin {
  planes: { plane: Vector4; coverage: number; radius: number }[];
  depths: Float64Array;
  front: (Vector4 | undefined)[];
  blockers: { triangle: Projection; coverage: number }[];
}

function addPlane(bin: Bin, plane: Vector4, coverage: number, radius: number) {
  if (bin.planes.length === 4) return;
  const existing = bin.planes.find((other) => samePlane(plane, other.plane));
  if (existing) {
    existing.coverage |= coverage;
    existing.radius = Math.min(existing.radius, radius);
  } else bin.planes.push({ plane, coverage, radius });
}

// A finite rim may lie in front of a complete wall. Only the rim takes the
// angular cutoff and hole mask. The wall still has to pass its own depth test.
function rimRadius({ planes }: Bin) {
  if (planes.length === 1) return planes[0]!.radius;
  if (planes.length !== 2) return 0;
  if (planes[0]!.coverage === 0xffff && planes[1]!.radius) planes.reverse();
  return planes[1]!.coverage === 0xffff ? planes[0]!.radius : 0;
}

// Otherwise all shared planes are tested in an occupied subcell. Extending a finite
// blocker into another layer's subcell would seal an opening in front of it.
// An infinite plane beyond the one-cell influence radius cannot affect that ray.
function mayShare(bin: Bin, index: number, open: number) {
  if (bin.planes.length > 3) return false;
  const face = Math.floor(index / 16);
  const u = (index % 4) * 0.5 - 0.75;
  const v = (Math.floor(index / 4) % 4) * 0.5 - 0.75;
  for (const { plane, coverage } of bin.planes) {
    const missing = 0xffff & ~(coverage | open);
    if (!missing) continue;
    for (let j = 0; j < 16; j++) {
      if (!(missing & (1 << j))) continue;
      const x = u + ((j % 4) - 1.5) / 8;
      const y = v + (Math.floor(j / 4) - 1.5) / 8;
      if (support(plane, face, x, y, 1 / 16) > plane.w) return false;
    }
  }
  return true;
}

// A candidate can replace quantized depth only if every other blocker stays
// behind it. Check either the entire triangle or all rays of the subcell.
// For a ray d, inverse plane depth is linear in d, so its extrema are at corners.
function firstPlane(bin: Bin, i: number, face: number, x: number, y: number) {
  const diff = new Vector3();
  let n = bin.front[i]!;
  const behind = (p: Vector3) => n.x * p.x + n.y * p.y + n.z * p.z >= n.w;
  const nearer = (triangle: Projection) => {
    const { a, b, c, plane: p } = triangle;
    if (p === n || (behind(a) && behind(b) && behind(c))) return false;
    diff.set(p.x * n.w - n.x * p.w, p.y * n.w - n.y * p.w, p.z * n.w - n.z * p.w);
    return support(diff, face, x, y, 1 / 16) > 0;
  };
  // A triangle may extend outside the cone. If its lower bound picked the
  // wrong candidate, recheck the new nearest plane against earlier fragments.
  let check = 0;
  for (let j = 0; j < bin.blockers.length; j++) {
    const { triangle, coverage } = bin.blockers[j]!;
    if (coverage & (1 << i) && nearer(triangle)) {
      n = triangle.plane;
      check = j;
    }
  }
  for (let j = 0; j < check; j++) {
    const { triangle, coverage } = bin.blockers[j]!;
    if (coverage & (1 << i) && nearer(triangle)) return;
  }
  return n;
}

// Reuse the eight shared rows for the most common front surfaces. This keeps
// exact contact on walls and furniture even with many hidden triangles behind.
function sharedPlanes(bins: (Bin | undefined)[]) {
  const usage: { plane: Vector4; count: number }[] = [];
  for (const [index, bin] of bins.entries()) {
    if (!bin?.planes.length) continue;
    if (bin.planes.length === 1 && bin.planes[0]!.coverage === 0xffff) continue;
    const face = Math.floor(index / 16);
    const u = (index % 4) * 0.5 - 0.75;
    const v = (Math.floor(index / 4) % 4) * 0.5 - 0.75;
    let direct = bin.front[0];
    for (let i = 0; i < 16; i++) {
      if (!bin.front[i]) {
        direct = undefined;
        continue;
      }
      const x = u + ((i % 4) - 1.5) / 8,
        y = v + (Math.floor(i / 4) - 1.5) / 8;
      const plane = firstPlane(bin, i, face, x, y);
      bin.front[i] = plane;
      if (direct && (!plane || !samePlane(direct, plane))) direct = undefined;
    }
    if (direct) {
      // A front plane that subsumes other layers cannot retain its own holes.
      bin.planes = [{ plane: direct, coverage: 0xffff, radius: 0 }];
      continue;
    }
    for (const plane of bin.front) {
      if (!plane) continue;
      const found = usage.find((f) => samePlane(f.plane, plane));
      if (found) found.count++;
      else usage.push({ plane, count: 1 });
    }
  }
  return usage
    .sort((a, b) => b.count - a.count)
    .slice(0, probeRows - probePlaneStart)
    .map((f) => f.plane);
}

// Bound the entire projected UV and vertex-alpha footprint, including a one-texel
// bar between subcell sample rays. Clipping against the triangle keeps UVs finite.
function maskCoverage(
  triangle: Triangle,
  surface: LightProbeSurface3D,
  a: number,
  b: number,
  c: number,
  origin: Vector3,
  cell: Vector3,
  plane: Vector4,
) {
  const { colors, texture, alphaCutoff = 0.5 } = surface;
  const uv = texture?.uv;
  const point = new Vector3(),
    bary = new Vector3();
  const attributes = (i: number) =>
    new Vector3(uv?.[i * 2], uv?.[i * 2 + 1], colors?.[i * 4 + 3] ?? 1);
  const first = attributes(a),
    second = attributes(b),
    third = attributes(c);
  const min = first.clone().min(second).min(third),
    max = first.clone().max(second).max(third);
  const low = new Vector3(),
    high = new Vector3(),
    value = new Vector3();
  return (face: number, x: number, y: number, half = 1 / 16) => {
    if (!maskPasses(surface, max.z)) return false;
    if (!alphaCutoff || (!colors && !texture)) return true;
    low.setScalar(Infinity);
    high.setScalar(-Infinity);
    for (let i = 0; i < 4; i++) {
      cubeDirection(
        point,
        face,
        edge(x + (i & 1 ? half : -half), face < 2),
        edge(y + (i & 2 ? half : -half), face < 4),
      );
      const dot = plane.x * point.x + plane.y * point.y + plane.z * point.z;
      // The footprint reaches the horizon. Bound it by the whole triangle.
      if (dot <= 0) {
        low.copy(min);
        high.copy(max);
        break;
      }
      point
        .multiplyScalar(plane.w / dot)
        .multiply(cell)
        .add(origin);
      triangle.getBarycoord(point, bary);
      value
        .copy(first)
        .multiplyScalar(bary.x)
        .addScaledVector(second, bary.y)
        .addScaledVector(third, bary.z)
        .clamp(min, max);
      low.min(value);
      high.max(value);
    }
    return coveredTexels(surface, low.x, low.y, high.x, high.y, high.z);
  };
}

// Only the outermost subcells touch the seam. Bound their inner clear square
// using the same triangle and texture footprints as the rest of the face.
function clearRadius(
  face: number,
  projection: Projection,
  covered: ReturnType<typeof maskCoverage> | undefined,
) {
  const blocked = (half: number) =>
    projection.covers(face, 0, 0, half) && (!covered || covered(face, 0, 0, half));
  let lo = 7 / 8,
    hi = 1;
  if (blocked(lo)) return 0;
  // Starting with 1/8 of a face leaves a 2^-23 interval after 20 halvings.
  for (let step = 0; step < 20; step++) {
    const mid = (lo + hi) / 2;
    if (blocked(mid)) hi = mid;
    else lo = mid;
  }
  // Leave one float32 ulp for the product of this radius and the ray depth.
  return lo - 2 ** -23;
}

function rasterize(scene: ProbeScene, origin: Vector3, cell: Vector3) {
  const bins: (Bin | undefined)[] = [];
  scene.blockers(origin, cell, (triangle, mask, a, b, c) => {
    const projection = project(triangle, origin, cell);
    if (!projection) return;
    const { plane, covers, closest } = projection;
    const covered = mask && maskCoverage(triangle, mask, a, b, c, origin, cell, plane);
    for (let face = 0; face < 6; face++) {
      if (!covers(face, 0, 0, 1)) continue;
      const minimum = closest(face);
      let radius: number | undefined;
      for (let k = 0; k < 16; k++) {
        const u = (k % 4) * 0.5 - 0.75,
          v = Math.floor(k / 4) * 0.5 - 0.75;
        if (!covers(face, u, v, 0.25)) continue;
        const bin = (bins[face * 16 + k] ??= {
          planes: [],
          depths: new Float64Array(16).fill(Infinity),
          front: [],
          blockers: [],
        });
        let occupied = 0;
        for (let j = 0; j < 16; j++) {
          const x = u + ((j % 4) - 1.5) / 8,
            y = v + (Math.floor(j / 4) - 1.5) / 8;
          if (!covers(face, x, y, 1 / 16)) continue;
          if (covered && !covered(face, x, y)) continue;
          occupied |= 1 << j;
          const depth = Math.max(minimum, plane.w / support(plane, face, x, y, 1 / 16));
          if (depth < bin.depths[j]!) {
            bin.depths[j] = depth;
            bin.front[j] = plane;
          }
        }
        if (occupied) {
          // All inner directions lie in the square tested at the lower bound.
          const rim = Math.abs(u) === 0.75 || Math.abs(v) === 0.75;
          if (rim) radius ??= clearRadius(face, projection, covered);
          bin.blockers.push({ triangle: projection, coverage: occupied });
          addPlane(bin, plane, occupied, rim ? radius! : 0);
        }
      }
    }
  });
  return bins;
}

export function visibility(
  scene: ProbeScene,
  ray: Ray,
  cell: Vector3,
  data: Float32Array,
  base: number,
) {
  const valid = !inSolid(scene, ray);
  data[base + 27] = Number(valid);
  for (let k = base + 31; k < base + probeRows * 4; k += 4) data[k] = 2;
  if (!valid) return false;
  const bins = rasterize(scene, ray.origin, cell);
  const shared = sharedPlanes(bins);
  for (let k = 0; k < bins.length; k++) {
    const bin = bins[k];
    if (!bin?.planes.length) continue;
    const offset = base + 28 + k * 4;
    const single = bin.planes.length === 1;
    const radius = rimRadius(bin);
    let mask = 0;
    for (let j = 0; j < 16; j++) if (bin.depths[j] === Infinity) mask |= 1 << j;
    if (single && !mask && !radius) {
      bin.planes[0]!.plane.toArray(data, offset);
      continue;
    }
    if (radius || mayShare(bin, k, mask)) {
      const planes = bin.planes.map(({ plane }) => plane);
      const before = shared.length;
      for (const plane of planes) if (!shared.some((n) => samePlane(n, plane))) shared.push(plane);
      if (probePlaneStart + shared.length <= probeRows) {
        for (let j = 0; j < planes.length; j++)
          data[offset + j] = probePlaneStart + shared.findIndex((n) => samePlane(n, planes[j]!));
        if (single) data[offset + 1] = data[offset]!;
        if (radius) {
          data[offset + 2] = -radius;
          mask = 0xffff ^ bin.planes[0]!.coverage;
        }
        data[offset + 3] = -1 - mask;
        continue;
      }
      shared.length = before;
    }
    // Four six-bit codes fit exactly in each float32 mantissa. Keep ambiguous
    // directions conservative and leave the clear-space code for true openings.
    for (let j = 0; j < 16; j += 4) {
      let word = 0;
      for (let i = 0; i < 4; i++) {
        const plane = bin.front[j + i];
        const slot = plane ? shared.findIndex((n) => samePlane(n, plane)) : -1;
        let code = 63;
        if (slot >= 0) code = probeDepthMax + 1 + slot;
        else if (bin.depths[j + i] !== Infinity)
          code = Math.floor(probeDepthMax * bin.depths[j + i]!);
        word |= code << (6 * i);
      }
      data[offset + j / 4] = -1 - word;
    }
  }
  for (let i = 0; i < shared.length; i++)
    shared[i]!.toArray(data, base + (probePlaneStart + i) * 4);
  return true;
}
