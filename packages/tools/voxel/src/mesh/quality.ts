import { axes, voxelBounds, voxelPoint, volume, subtract } from "../geometry";
import { voxelMaterial } from "../palette";
import { voxelComponents, voxelFaces } from "../topology";
import type { VoxelGrid, VoxelPoint, VoxelBox } from "../schema";

export interface FaceSample {
  (index: number, axis: number, sign: number): number;
  /** Undefined when paint and writer come directly from the delivery cell. */
  sourceIndex(index: number, axis: number, sign: number): number | undefined;
}

export function compareVoxel(source: VoxelGrid, delivery: VoxelGrid, sample?: FaceSample) {
  const { size } = source.doc;
  const stride = [1, size[0], size[0] * size[1]];
  const names = [
    ["side", "left"],
    ["top", "bottom"],
    ["front", "back"],
  ];
  const colors = (grid: VoxelGrid) => [
    "",
    ...grid.swatches.map((id) =>
      JSON.stringify(voxelMaterial(grid.doc.palette[id]!)).toLowerCase(),
    ),
  ];
  const original = colors(source),
    selected = colors(delivery);
  let changedOccupancy = 0,
    union = 0,
    solids = 0;
  const changedCells: VoxelPoint[] = [];
  for (let i = 0; i < source.cells.length; i++) {
    const before = !!source.cells[i],
      after = !!delivery.cells[i];
    if (before || after) union++;
    if (after) solids++;
    if (before !== after) {
      changedOccupancy++;
      if (changedCells.length < 16) changedCells.push(voxelPoint(size, i));
    }
  }
  const views = [];
  for (const axis of axes) {
    const u = (axis + 1) % 3,
      v = (axis + 2) % 3;
    const step = stride[axis]!;
    for (const sign of [1, -1]) {
      let missing = 0,
        extra = 0,
        shared = 0,
        mismatch = 0,
        depthDelta = 0;
      for (let y = 0; y < size[v]!; y++)
        for (let x = 0; x < size[u]!; x++) {
          const start =
            x * stride[u]! + y * stride[v]! + (sign === 1 ? (size[axis] - 1) * step : 0);
          let a = -1,
            b = -1;
          for (let d = 0, i = start; d < size[axis]; d++, i -= sign * step) {
            if (a < 0 && source.cells[i]) a = i;
            if (b < 0 && delivery.cells[i]) b = i;
            if (a >= 0 && b >= 0) break;
          }
          if (a < 0 && b < 0) continue;
          if (a < 0) extra++;
          else if (b < 0) missing++;
          else {
            shared++;
            depthDelta = Math.max(depthDelta, Math.abs(b - a) / step);
            if (
              original[source.cells[a]!] !==
              selected[sample ? sample(b, axis, sign) : delivery.cells[b]!]
            )
              mismatch++;
          }
        }
      const rays = shared + missing + extra;
      views.push({
        view: names[axis]![Number(sign < 0)]!,
        missing,
        extra,
        shared,
        iou: rays ? shared / rays : 1,
        depthDelta,
        colorMismatch: shared ? mismatch / shared : Number(rays > 0),
      });
    }
  }
  return {
    views,
    minIou: Math.min(...views.map((v) => v.iou)),
    maxDepthDelta: Math.max(...views.map((v) => v.depthDelta)),
    maxColorMismatch: Math.max(...views.map((v) => v.colorMismatch)),
    volumeChange: union ? changedOccupancy / union : 0,
    changedOccupancy,
    changedCells,
    solids,
  };
}

export const thresholds = {
  minIou: 0.98,
  maxDepthDelta: 1,
  maxColorMismatch: 0.02,
  maxVolumeChange: 0.05,
};
export type VoxelQuality = ReturnType<typeof compareVoxel>;

export function qualityGates(grid: VoxelGrid, quality: VoxelQuality) {
  const limits = { ...thresholds, ...grid.doc.delivery };
  const gates: string[] = [];
  if (
    quality.minIou < limits.minIou ||
    quality.views.some((v) => !v.shared && (v.missing || v.extra))
  )
    gates.push("minIou");
  if (quality.maxDepthDelta > limits.maxDepthDelta) gates.push("maxDepthDelta");
  if (quality.maxColorMismatch > limits.maxColorMismatch) gates.push("maxColorMismatch");
  if (quality.volumeChange > limits.maxVolumeChange) gates.push("maxVolumeChange");
  return gates;
}

export function constraintGates(grid: VoxelGrid) {
  const { delivery, size } = grid.doc;
  const gates: string[] = [];
  let visits = delivery.contacts?.length ? grid.cells.length * 3 : 0;
  for (const [id, { min, max }] of (delivery.clearances ?? []).entries()) {
    visits += volume(subtract(max, min));
    if (visits > 2 ** 25)
      throw new Error(
        `RESOURCE_LIMIT: delivery.clearances[${id}] requires ${visits} guard visits, limit 33554432`,
      );
    scan: for (let z = min[2]; z < max[2]; z++)
      for (let y = min[1]; y < max[1]; y++) {
        const start = (z * size[1] + y) * size[0];
        for (let x = min[0]; x < max[0]; x++)
          if (grid.cells[start + x]) {
            gates.push(`clearances[${id}] occupied at ${x},${y},${z}`);
            break scan;
          }
      }
  }
  if (delivery.contacts?.length) {
    const { contacts } = voxelFaces(grid);
    for (const { a, b, minFaces } of delivery.contacts) {
      const actual =
        contacts.find((c) => (c.a === a && c.b === b) || (c.a === b && c.b === a))?.faces ?? 0;
      if (actual < minFaces) gates.push(`contacts[${a},${b}] ${actual} < ${minFaces}`);
    }
  }
  return gates;
}

function labels(grid: VoxelGrid, air: boolean) {
  const { labels, total } = voxelComponents(grid, air);
  return { labels, total };
}

function corresponds(a: ReturnType<typeof labels>, b: ReturnType<typeof labels>) {
  if (a.total !== b.total) return false;
  const forward = new Uint32Array(a.total + 1),
    reverse = new Uint32Array(b.total + 1);
  let matched = 0;
  for (let i = 0; i < a.labels.length; i++) {
    const x = a.labels[i]!,
      y = b.labels[i]!;
    if (!x || !y) continue;
    if (forward[x] === y) continue;
    if (forward[x] || reverse[y]) return false;
    forward[x] = y;
    reverse[y] = x;
    matched++;
  }
  return matched === a.total;
}

export function topologyCheck(source: VoxelGrid, bounds: VoxelBox) {
  let components: ReturnType<typeof labels> | undefined,
    cavities: ReturnType<typeof labels> | undefined;
  return (candidate: VoxelGrid) => {
    const limits = voxelBounds(candidate.doc.size, candidate.cells);
    if (
      !limits ||
      axes.some((a) => bounds.min[a] !== limits.min[a] || bounds.max[a] !== limits.max[a])
    )
      return "bounds";
    components ??= labels(source, false);
    if (!corresponds(components, labels(candidate, false))) return "components";
    cavities ??= labels(source, true);
    if (!corresponds(cavities, labels(candidate, true))) return "cavities";
    return undefined;
  };
}
