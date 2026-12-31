import {
  axes,
  axisIndex,
  boxCheck,
  inside,
  invalid,
  vector,
  voxelIndex,
  zero,
  type Vector,
} from "./geometry";
import { voxelColor } from "./palette";
import type { VoxelAxis, VoxelBox, VoxelGrid, VoxelPoint } from "./schema";

export function voxelCell(grid: VoxelGrid, cell: VoxelPoint) {
  if (!inside(cell, grid.doc.size) || cell.some((n) => !Number.isInteger(n))) return;
  const i = voxelIndex(grid.doc.size, cell);
  if (!grid.cells[i]) return;
  const swatch = grid.swatches[grid.cells[i]! - 1]!;
  return {
    cell,
    swatch,
    color: voxelColor(grid.doc.palette[swatch]!),
    owner: grid.operations[grid.owners[i]! - 1]!,
    writer: grid.operations[grid.writers[i]! - 1]!,
  };
}
export function voxelPlane(
  origin: VoxelPoint,
  direction: VoxelPoint,
  axis: VoxelAxis,
  layer: number,
  box: VoxelBox,
) {
  const i = axisIndex[axis];
  if (direction[i] === 0) return;
  const t = (layer + 0.5 - origin[i]) / direction[i];
  if (t < 0) return;
  const cell = vector((a) => Math.floor(origin[a] + direction[a] * t));
  return inside(cell, box.max, box.min) ? cell : undefined;
}

function tied(a: number, b: number) {
  return (
    a === b ||
    (Number.isFinite(a) &&
      Number.isFinite(b) &&
      Math.abs(a - b) <= 4 * Number.EPSILON * Math.max(Math.abs(a), Math.abs(b)))
  );
}
export function pickVoxel(
  grid: VoxelGrid,
  origin: VoxelPoint,
  direction: VoxelPoint,
  clip: VoxelBox = { min: zero, max: grid.doc.size },
) {
  boxCheck(clip, grid.doc.size, "voxel", "/clip");
  if (!origin.every(Number.isFinite) || !direction.every(Number.isFinite))
    invalid("voxel", "/ray", "expected a finite ray");
  if (direction.every((d) => d === 0)) return;
  const step = vector((i) => Math.sign(direction[i]));
  const near: Vector = [-Infinity, -Infinity, -Infinity];
  let end = Infinity;
  for (const a of axes) {
    const d = direction[a],
      o = origin[a];
    if (!d) {
      if (o < clip.min[a] || o >= clip.max[a]) return;
      continue;
    }
    near[a] = ((d < 0 ? clip.max[a] : clip.min[a]) - o) / d;
    end = Math.min(end, ((d < 0 ? clip.min[a] : clip.max[a]) - o) / d);
  }
  const start = Math.max(...near);
  let time = Math.max(0, start);
  if (!(time < end)) return;
  const cell = vector((i) => {
    const p = origin[i] + direction[i] * time;
    const n = step[i] < 0 ? Math.ceil(p) - 1 : Math.floor(p);
    return Math.max(clip.min[i], Math.min(n, clip.max[i] - 1));
  });
  function face(crossings: VoxelPoint, t: number, sign: number) {
    let best = -1;
    for (const a of axes)
      if (
        tied(crossings[a], t) &&
        (best < 0 || Math.abs(direction[a]) > Math.abs(direction[best]!))
      )
        best = a;
    return vector((i) => (i === best ? sign * step[i] : 0));
  }
  const occupied = () => !!grid.cells[voxelIndex(grid.doc.size, cell)];
  // At t=0 an integer plane can be an exposed entry even inside the clip box.
  const before = vector((i) => (Number.isInteger(origin[i]) ? cell[i] - step[i] : cell[i]));
  const entering =
    start < 0 &&
    occupied() &&
    (!inside(before, clip.max, clip.min) || !grid.cells[voxelIndex(grid.doc.size, before)]);
  const exiting = start < 0 && occupied() && !entering;
  let normal = face(
    entering ? vector((i) => (before[i] === cell[i] ? -Infinity : 0)) : near,
    time,
    -1,
  );
  while (inside(cell, clip.max, clip.min)) {
    if (!exiting && occupied()) return { ...voxelCell(grid, cell)!, normal, t: time };
    const next = vector((i) =>
      step[i] ? (cell[i] + (step[i] > 0 ? 1 : 0) - origin[i]) / direction[i] : Infinity,
    );
    time = Math.min(...next);
    if (!Number.isFinite(time)) return;
    normal = face(next, time, exiting ? 1 : -1);
    const previous: Vector = [...cell];
    for (const i of axes) if (tied(next[i], time)) cell[i] += step[i];
    if (exiting && (!inside(cell, clip.max, clip.min) || !occupied()))
      return { ...voxelCell(grid, previous)!, normal, t: time };
  }
  return undefined;
}
export type VoxelHit = NonNullable<ReturnType<typeof pickVoxel>>;
