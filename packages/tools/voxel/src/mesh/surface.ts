import type { VoxelGrid, VoxelPoint } from "../index";
import { maxVoxelAxis } from "../geometry";
import type { VoxelMeshOptions } from "./index";

export class VoxelLimitError extends Error {
  constructor(
    readonly phase: string,
    readonly actual: number,
    readonly limit: number,
  ) {
    super(`RESOURCE_LIMIT: ${phase} needs at least ${actual}, limit ${limit}`);
  }
}

export interface Rectangle {
  axis: number;
  sign: number;
  plane: number;
  u: number;
  v: number;
  width: number;
  height: number;
  partition: number;
  chart: number;
  firstVertex: number;
  vertexCount: number;
  firstIndex: number;
}

/** One oriented pass per side also retains both sides of a moving contact. */
export function rectangles(grid: VoxelGrid, options: VoxelMeshOptions) {
  const {
    doc: { size },
    cells,
    owners,
  } = grid;
  const stride = [1, size[0], size[0] * size[1]];
  const groups = [0, ...grid.operations.map((op) => 1 + (options.partitions?.get(op.part) ?? 0))];
  const { min, max } = options.region ?? { min: [0, 0, 0], max: size };
  const rects: Rectangle[] = [];
  let faces = 0;
  let contactFaces = 0;
  for (let axis = 0; axis < 3; axis++) {
    const a = (axis + 1) % 3,
      b = (axis + 2) % 3;
    const col = options.transposed ? b : a,
      row = options.transposed ? a : b;
    const width = max[col]! - min[col]!,
      height = max[row]! - min[row]!;
    const mask = new Uint16Array(width * height);
    for (const sign of [-1, 1]) {
      for (let layer = min[axis]!; layer < max[axis]!; layer++) {
        const border = layer + sign < 0 || layer + sign >= size[axis]!;
        const start = layer * stride[axis]! + min[col]! * stride[col]! + min[row]! * stride[row]!;
        for (let y = 0; y < height; y++) {
          let i = start + y * stride[row]!;
          for (let x = 0; x < width; x++, i += stride[col]!) {
            if (!cells[i]) continue;
            const group = groups[owners[i]!]!;
            if (!border) {
              const neighbor = i + sign * stride[axis]!;
              if (cells[neighbor]) {
                if (groups[owners[neighbor]!] === group) continue;
                contactFaces++;
              }
            }
            mask[y * width + x] = group;
            faces++;
          }
        }
        for (let i = 0; i < mask.length; i++) {
          const group = mask[i]!;
          if (!group) continue;
          if (rects.length === 65536)
            throw new VoxelLimitError("surface rectangles", rects.length + 1, 65536);
          const x = i % width,
            y = Math.floor(i / width);
          let w = 1,
            h = 1;
          while (x + w < width && mask[i + w] === group) w++;
          rows: while (y + h < height) {
            for (let k = 0; k < w; k++) if (mask[i + h * width + k] !== group) break rows;
            h++;
          }
          for (let k = 0; k < h; k++) mask.fill(0, i + k * width, i + k * width + w);
          rects.push({
            axis,
            sign,
            plane: layer + Number(sign > 0),
            u: min[a]! + (options.transposed ? y : x),
            v: min[b]! + (options.transposed ? x : y),
            width: options.transposed ? h : w,
            height: options.transposed ? w : h,
            partition: group - 1,
            chart: 0,
            firstVertex: 0,
            vertexCount: 0,
            firstIndex: 0,
          });
        }
      }
    }
  }
  rects.sort((a, b) => a.partition - b.partition);
  return { rects, faces, contactFaces };
}

function corners(r: Rectangle) {
  const out: VoxelPoint[] = [];
  for (const [s, t] of [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
  ] as const) {
    const p: [number, number, number] = [0, 0, 0];
    p[r.axis] = r.plane;
    p[(r.axis + 1) % 3] = r.u + (r.sign > 0 ? s : 1 - s) * r.width;
    p[(r.axis + 2) % 3] = r.v + t * r.height;
    out.push(p);
  }
  return out;
}

// Include both ends of each grid edge in the key.
const cornerCount = maxVoxelAxis + 1;
function lineKey(partition: number, p: VoxelPoint, axis: number) {
  return (
    ((partition * 3 + axis) * cornerCount + p[(axis + 1) % 3]!) * cornerCount + p[(axis + 2) % 3]!
  );
}

function collectLines(rects: Rectangle[]) {
  const lines = new Map<number, number[]>();
  for (const r of rects) {
    for (const p of corners(r)) {
      for (let axis = 0; axis < 3; axis++) {
        const key = lineKey(r.partition, p, axis);
        const line = lines.get(key);
        if (line) line.push(p[axis]!);
        else lines.set(key, [p[axis]!]);
      }
    }
  }
  for (const line of lines.values()) {
    line.sort((a, b) => a - b);
    let unique = 1;
    for (const value of line) if (value !== line[unique - 1]) line[unique++] = value;
    line.length = unique;
  }
  return lines;
}

function boundary(r: Rectangle, lines: Map<number, number[]>) {
  const points = corners(r);
  const out: VoxelPoint[] = [];
  for (let k = 0; k < 4; k++) {
    const start = points[k]!,
      end = points[(k + 1) % 4]!;
    out.push(start);
    const axis = (r.axis + 1 + (k % 2)) % 3;
    const line = lines.get(lineKey(r.partition, start, axis))!;
    const from = start[axis]!,
      to = end[axis]!,
      step = Math.sign(to - from);
    let previous = from;
    for (let j = step > 0 ? 0 : line.length - 1; j >= 0 && j < line.length; j += step) {
      const value = line[j]!;
      if ((value - to) * step >= 0) break;
      if ((value - previous) * step <= 0) continue;
      const p: [number, number, number] = [...start];
      p[axis] = value;
      out.push(p);
      previous = value;
    }
  }
  return out;
}

// In a convex polygon an ear diagonal can cross a retained vertex only on a collinear edge.
// The last positive ear is forbidden until the remaining boundary has just three points.
function ears(r: Rectangle, points: VoxelPoint[], indices: Uint32Array) {
  const u = (r.axis + 1) % 3,
    v = (r.axis + 2) % 3;
  const pending = points.map((_, i) => i);
  let remainingArea = 2 * r.width * r.height;
  let at = r.firstIndex;
  while (pending.length >= 3) {
    const n = pending.length;
    let k = 0;
    for (; k < n; k++) {
      const i = pending[(k + n - 1) % n]!,
        j = pending[k]!,
        l = pending[(k + 1) % n]!;
      const a = points[i]!,
        b = points[j]!,
        c = points[l]!;
      const area = r.sign * ((b[u]! - a[u]!) * (c[v]! - a[v]!) - (b[v]! - a[v]!) * (c[u]! - a[u]!));
      if (area <= 0 || (n > 3 && area >= remainingArea)) continue;
      indices[at++] = r.firstVertex + i;
      indices[at++] = r.firstVertex + j;
      indices[at++] = r.firstVertex + l;
      pending.splice(k, 1);
      remainingArea -= area;
      break;
    }
    if (k === n)
      throw new Error(`Cannot triangulate voxel patch at axis ${r.axis}, plane ${r.plane}`);
  }
  if (remainingArea !== 0) throw new Error("Incomplete voxel patch coverage");
}

// Around a lattice vertex the eight incident cells form a cube graph. Separated
// octants pinch at the vertex, alternating quadrants pinch along an edge.
function disconnected(mask: number) {
  let connected = mask & -mask;
  for (;;) {
    const adjacent =
      ((connected & 0x55) << 1) |
      ((connected & 0xaa) >> 1) |
      ((connected & 0x33) << 2) |
      ((connected & 0xcc) >> 2) |
      ((connected & 15) << 4) |
      (connected >> 4);
    const expanded = connected | (adjacent & mask);
    if (expanded === connected) return connected !== mask;
    connected = expanded;
  }
}
const pinches = Array.from({ length: 256 }, (_, mask) => {
  if (disconnected(mask) || disconnected(255 ^ mask)) return true;
  for (const [a, b] of [
    [9, 6],
    [144, 96],
    [33, 18],
    [132, 72],
    [65, 20],
    [130, 40],
  ] as const) {
    const occupied = mask & (a | b);
    if (occupied === a || occupied === b) return true;
  }
  return false;
});

function nonManifold(grid: VoxelGrid, options: VoxelMeshOptions, rects: Rectangle[]) {
  const [w, h, d] = grid.doc.size;
  const groups = grid.operations.map((op) => options.partitions?.get(op.part) ?? 0);
  const seen = new Set<number>();
  let count = 0;
  for (const r of rects)
    for (const [x, y, z] of corners(r)) {
      const key = ((r.partition * cornerCount + z) * cornerCount + y) * cornerCount + x;
      if (seen.has(key)) continue;
      seen.add(key);
      let mask = 0;
      for (let i = 0; i < 8; i++) {
        const a = x - (i & 1),
          b = y - ((i >> 1) & 1),
          c = z - (i >> 2);
        if (a < 0 || a >= w || b < 0 || b >= h || c < 0 || c >= d) continue;
        const owner = grid.owners[a + w * (b + h * c)]!;
        if (groups[owner - 1] === r.partition) mask |= 1 << i;
      }
      if (pinches[mask]) count++;
    }
  return count;
}

export function triangulate(grid: VoxelGrid, rects: Rectangle[], options: VoxelMeshOptions) {
  const lines = collectLines(rects);
  let vertices = 0,
    triangles = 0;
  for (const r of rects) {
    r.firstVertex = vertices;
    r.firstIndex = triangles * 3;
    r.vertexCount = boundary(r, lines).length;
    vertices += r.vertexCount;
    triangles += r.vertexCount - 2;
    if (triangles > 262144) throw new VoxelLimitError("seam triangles", triangles, 262144);
  }
  const positions = new Float32Array(vertices * 3);
  const normals = new Float32Array(vertices * 3);
  const uvs = new Float32Array(vertices * 2);
  const indices = new Uint32Array(triangles * 3);
  const { cellSize, pivot, size } = grid.doc;
  const coordinates = size.map((length, axis) => {
    const values = Float32Array.from(
      { length: length + 1 },
      (_, i) => (i - pivot[axis]!) * cellSize,
    );
    for (let i = 0; i < values.length; i++) {
      if (!Number.isFinite(values[i]) || (i > 0 && values[i]! <= values[i - 1]!))
        throw new Error(`cellSize: collapsed or non-finite float32 edge on axis ${axis} at ${i}`);
    }
    return values;
  });
  for (const r of rects) {
    const points = boundary(r, lines);
    for (const [i, p] of points.entries()) {
      const vertex = r.firstVertex + i;
      for (let axis = 0; axis < 3; axis++)
        positions[vertex * 3 + axis] = coordinates[axis]![p[axis]!]!;
      normals[vertex * 3 + r.axis] = r.sign;
      const s = (p[(r.axis + 1) % 3]! - r.u) / r.width;
      uvs[vertex * 2] = r.sign > 0 ? s : 1 - s;
      uvs[vertex * 2 + 1] = 1 - (p[(r.axis + 2) % 3]! - r.v) / r.height;
    }
    ears(r, points, indices);
  }
  return {
    positions,
    normals,
    uvs,
    indices: vertices <= 65535 ? new Uint16Array(indices) : indices,
    triangles,
    vertices,
    nonManifoldVertices: nonManifold(grid, options, rects),
  };
}
