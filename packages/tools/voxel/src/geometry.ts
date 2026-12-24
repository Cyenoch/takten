import { DocumentError } from "@takten/scene";
import type { VoxelBox, VoxelDocument, VoxelPoint, VoxelShape, VoxelOperation } from "./schema";

export const axes = [0, 1, 2] as const;
export const maxVoxelAxis = 256;
export const axisIndex = { x: 0, y: 1, z: 2 } as const;
export const zero: VoxelPoint = [0, 0, 0];
export const identity: VoxelPoint = [1, 2, 3];
export type Vector = [number, number, number];
export type Transform = { basis: VoxelPoint; offset: VoxelPoint };
export const root = { basis: identity, offset: zero };
export function invalid(file: string, path: string, message: string): never {
  throw new DocumentError({ issues: [{ file, path, message }] });
}
export function vector(f: (a: 0 | 1 | 2) => number): Vector {
  return [f(0), f(1), f(2)];
}
export function add(p: VoxelPoint, q: VoxelPoint): Vector {
  return [p[0] + q[0], p[1] + q[1], p[2] + q[2]];
}
export function subtract(p: VoxelPoint, q: VoxelPoint): Vector {
  return [p[0] - q[0], p[1] - q[1], p[2] - q[2]];
}
export function volume(size: VoxelPoint): number {
  return size[0] * size[1] * size[2];
}
export function voxelIndex(size: VoxelPoint, [x, y, z]: VoxelPoint): number {
  return x + size[0] * (y + size[1] * z);
}
export function voxelPoint([width, height]: VoxelPoint, index: number): VoxelPoint {
  return [index % width, Math.floor(index / width) % height, Math.floor(index / (width * height))];
}
export function inside(p: VoxelPoint, max: VoxelPoint, min: VoxelPoint = zero): boolean {
  return axes.every((a) => p[a] >= min[a] && p[a] < max[a]);
}
export function boxCheck(box: VoxelBox, size: VoxelPoint, file: string, path: string) {
  if (axes.some((a) => box.min[a] < 0 || box.min[a] >= box.max[a] || box.max[a] > size[a]))
    invalid(file, path, `expected a nonempty box in [0, ${size}), received ${box.min}..${box.max}`);
}
export function voxelBounds(size: VoxelPoint, values: ArrayLike<number>): VoxelBox | undefined {
  const min: Vector = [...size],
    max: Vector = [0, 0, 0];
  for (let i = 0; i < values.length; i++)
    if (values[i]) {
      const p = voxelPoint(size, i);
      for (const a of axes) {
        min[a] = Math.min(min[a], p[a]);
        max[a] = Math.max(max[a], p[a] + 1);
      }
    }
  return max[0] ? { min, max } : undefined;
}
export function union(a: VoxelBox | undefined, b: VoxelBox): VoxelBox {
  return a
    ? {
        min: vector((i) => Math.min(a.min[i], b.min[i])),
        max: vector((i) => Math.max(a.max[i], b.max[i])),
      }
    : b;
}
export function basisCheck(b: VoxelPoint, file: string, path: string) {
  if (new Set(b.map(Math.abs)).size !== 3 || b.some((n) => Math.abs(n) < 1 || Math.abs(n) > 3))
    invalid(file, path, `expected signed permutation of 1,2,3, got ${b}`);
}
function orient(b: VoxelPoint, p: VoxelPoint): Vector {
  return vector((i) => Math.sign(b[i]) * p[Math.abs(b[i]) - 1]!);
}
export function transform(t: Transform, p: VoxelPoint, cell = false): Vector {
  return vector(
    (i) =>
      t.offset[i] +
      Math.sign(t.basis[i]) * p[Math.abs(t.basis[i]) - 1]! -
      (cell && t.basis[i] < 0 ? 1 : 0),
  );
}
export function compose(a: Transform, b: Transform): Transform {
  return { basis: orient(a.basis, b.basis), offset: transform(a, b.offset) };
}
export function inverse(t: Transform): Transform {
  const basis: Vector = [0, 0, 0];
  for (const i of axes) basis[Math.abs(t.basis[i]) - 1] = Math.sign(t.basis[i]) * (i + 1);
  return { basis, offset: orient(basis, subtract(zero, t.offset)) };
}
export function transformedBounds(t: Transform, box: VoxelBox): VoxelBox {
  const p = transform(t, box.min),
    q = transform(t, box.max);
  return { min: vector((i) => Math.min(p[i], q[i])), max: vector((i) => Math.max(p[i], q[i])) };
}
export function transforms(doc: VoxelDocument, file: string) {
  const result = new Map<string, Transform>();
  for (const id of doc.order) {
    const part = doc.parts[id]!;
    const basis = part.basis ?? identity;
    basisCheck(basis, file, `/parts/${id}/basis`);
    const parent = part.parent ? result.get(part.parent) : root;
    if (!parent)
      invalid(file, `/parts/${id}/parent`, `expected earlier parent, got ${part.parent}`);
    result.set(id, compose(parent, { basis, offset: part.offset ?? zero }));
  }
  return result;
}
export function voxelLine(from: VoxelPoint, to: VoxelPoint): VoxelPoint[] {
  const first = axes.find((i) => from[i] !== to[i]);
  if (first !== undefined && from[first] > to[first]) return voxelLine(to, from);
  const delta = subtract(to, from);
  const steps = delta.map(Math.abs);
  const path: VoxelPoint[] = [from];
  const current: Vector = [...from];
  const crossed: Vector = [0, 0, 0];
  if (
    !from.every(Number.isSafeInteger) ||
    !to.every(Number.isSafeInteger) ||
    steps.some((n) => n >= maxVoxelAxis)
  )
    invalid("voxel", "/line", `endpoints ${from}..${to} exceed ${maxVoxelAxis} cells per axis`);
  while (true) {
    let next: number | undefined;
    for (const i of axes) {
      if (crossed[i] >= steps[i]!) continue;
      if (
        next === undefined ||
        (2 * crossed[i] + 1) * steps[next]! < (2 * crossed[next]! + 1) * steps[i]!
      )
        next = i;
    }
    if (next === undefined) return path;
    current[next] = current[next]! + Math.sign(delta[next]!);
    crossed[next] = crossed[next]! + 1;
    path.push([...current]);
  }
}

export function shapeInfo(shape: VoxelShape, file: string, path: string) {
  let box: VoxelBox | undefined;
  let tests = 0;
  switch (shape.kind) {
    case "point":
      box = { min: shape.at, max: add(shape.at, [1, 1, 1]) };
      tests = 1;
      break;
    case "line":
      box = {
        min: vector((i) => Math.min(shape.from[i], shape.to[i])),
        max: vector((i) => Math.max(shape.from[i], shape.to[i]) + 1),
      };
      tests = 1 + axes.reduce<number>((sum, i) => sum + Math.abs(shape.from[i] - shape.to[i]), 0);
      break;
    case "runs": {
      let last: readonly number[] | undefined;
      for (const run of shape.runs) {
        const [z, y, x, end] = run;
        if (
          x >= end ||
          (last &&
            (z < last[0]! || (z === last[0] && (y < last[1]! || (y === last[1] && x < last[3]!)))))
        )
          invalid(file, path, `expected ordered non-overlapping [z,y,x,end) runs, got ${run}`);
        box = union(box, { min: [x, y, z], max: [end, y + 1, z + 1] });
        tests += end - x;
        last = run;
      }
      break;
    }
    default:
      box = { min: shape.min, max: shape.max };
      tests = volume(subtract(shape.max, shape.min));
  }
  if (
    !box ||
    axes.some((i) => box!.max[i] <= box!.min[i] || box!.max[i] - box!.min[i] > maxVoxelAxis)
  )
    invalid(
      file,
      path,
      `expected extents of 1..${maxVoxelAxis} cells, got ${box?.min}..${box?.max}`,
    );
  return { box, tests };
}
type Visit = (x: number, y: number, z: number) => void;
function raster(shape: VoxelShape, visit: Visit, clip?: VoxelBox) {
  switch (shape.kind) {
    case "point":
      visit(...shape.at);
      return;
    case "line":
      for (const p of voxelLine(shape.from, shape.to)) visit(...p);
      return;
    case "runs":
      for (const [z, y, x, end] of shape.runs) for (let i = x; i < end; i++) visit(i, y, z);
      return;
  }
  const { min, max } = shape;
  const [dx, dy, dz] = subtract(max, min);
  const axis = shape.kind === "cylinder" ? axisIndex[shape.axis] : -1;
  const u = axis === 0 ? 0 : dy * dy * dz * dz,
    v = axis === 1 ? 0 : dx * dx * dz * dz,
    w = axis === 2 ? 0 : dx * dx * dy * dy;
  const limit = dx * dx * dy * dy * dz * dz;
  function contains(x: number, y: number, z: number) {
    if (x < min[0] || y < min[1] || z < min[2] || x >= max[0] || y >= max[1] || z >= max[2])
      return false;
    if (shape.kind === "box") return true;
    const a = 2 * x + 1 - min[0] - max[0],
      b = 2 * y + 1 - min[1] - max[1],
      c = 2 * z + 1 - min[2] - max[2];
    return a * a * u + b * b * v + c * c * w <= limit;
  }
  // Only clip iteration. Membership and shell thickness use the original shape.
  const lo = clip ? vector((i) => Math.max(clip.min[i], min[i])) : min;
  const hi = clip ? vector((i) => Math.min(clip.max[i], max[i])) : max;
  for (let z = lo[2]; z < hi[2]; z++)
    for (let y = lo[1]; y < hi[1]; y++)
      for (let x = lo[0]; x < hi[0]; x++) {
        if (!contains(x, y, z)) continue;
        if (
          shape.shell &&
          contains(x - 1, y, z) &&
          contains(x + 1, y, z) &&
          contains(x, y - 1, z) &&
          contains(x, y + 1, z) &&
          contains(x, y, z - 1) &&
          contains(x, y, z + 1)
        )
          continue;
        visit(x, y, z);
      }
}
export type Mask = Pick<VoxelOperation, "shape" | "repeat" | "mirror">;
export function maskInfo(mask: Mask, t: Transform, file: string, path: string) {
  const { box, tests } = shapeInfo(mask.shape, file, path);
  const count = mask.repeat?.count ?? [1, 1, 1];
  const stride = mask.repeat?.stride ?? zero;
  const planes = [mask.mirror?.x, mask.mirror?.y, mask.mirror?.z];
  if (count.some((n) => n < 1)) invalid(file, path, `repeat counts must be positive, got ${count}`);
  const instances = volume(count) * 2 ** planes.filter((p) => p !== undefined).length;
  if (instances > 2 ** 21 || instances * tests > 2 ** 25)
    invalid(
      file,
      path,
      `${instances} instances / ${instances * tests} tests exceed limits 2097152 / 33554432`,
    );
  const shift = vector((i) => (count[i] - 1) * stride[i]);
  const min = vector((i) => box.min[i] + Math.min(0, shift[i]));
  const max = vector((i) => box.max[i] + Math.max(0, shift[i]));
  for (const i of axes) {
    const plane = planes[i];
    if (plane === undefined) continue;
    if (!Number.isSafeInteger(2 * plane))
      invalid(file, path, `mirror plane ${plane} must be a half-cell multiple`);
    const low = min[i];
    min[i] = Math.min(low, 2 * plane - max[i]);
    max[i] = Math.max(max[i], 2 * plane - low);
  }
  return { bounds: transformedBounds(t, { min, max }), instances, tests: tests * instances };
}
export function visitMask(mask: Mask, t: Transform, visit: Visit, clip?: VoxelBox) {
  const count = mask.repeat?.count ?? [1, 1, 1],
    stride = mask.repeat?.stride ?? zero;
  const { x, y, z } = mask.mirror ?? {};
  const p: Vector = [0, 0, 0];
  const [a, b, c] = t.basis;
  const ai = Math.abs(a) - 1,
    bi = Math.abs(b) - 1,
    ci = Math.abs(c) - 1;
  const [ox, oy, oz] = transform(t, zero, true);
  if (!mask.repeat && !mask.mirror) {
    if (t.basis.every((v, i) => v === i + 1)) {
      raster(mask.shape, (x, y, z) => visit(x + ox, y + oy, z + oz), clip);
    } else {
      raster(
        mask.shape,
        (x, y, z) => {
          p[0] = x;
          p[1] = y;
          p[2] = z;
          visit(ox + Math.sign(a) * p[ai]!, oy + Math.sign(b) * p[bi]!, oz + Math.sign(c) * p[ci]!);
        },
        clip,
      );
    }
    return;
  }
  raster(mask.shape, (u, v, w) => {
    for (let k = 0; k < count[2]; k++)
      for (let j = 0; j < count[1]; j++)
        for (let i = 0; i < count[0]; i++) {
          const px = u + i * stride[0],
            py = v + j * stride[1],
            pz = w + k * stride[2];
          for (let mz = 0; mz <= (z === undefined ? 0 : 1); mz++)
            for (let my = 0; my <= (y === undefined ? 0 : 1); my++)
              for (let mx = 0; mx <= (x === undefined ? 0 : 1); mx++) {
                p[0] = mx ? 2 * x! - 1 - px : px;
                p[1] = my ? 2 * y! - 1 - py : py;
                p[2] = mz ? 2 * z! - 1 - pz : pz;
                visit(
                  ox + Math.sign(a) * p[ai]!,
                  oy + Math.sign(b) * p[bi]!,
                  oz + Math.sign(c) * p[ci]!,
                );
              }
        }
  });
}
