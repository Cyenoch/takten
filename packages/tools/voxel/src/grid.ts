import { sortedKeys } from "@takten/scene";
import {
  axes,
  boxCheck,
  invalid,
  inverse,
  maskInfo,
  maxVoxelAxis,
  transforms,
  transformedBounds,
  vector,
  visitMask,
  volume,
  voxelPoint,
  type Transform,
} from "./geometry";
import type {
  VoxelBox,
  VoxelDocument,
  VoxelGrid,
  VoxelOperation,
  VoxelPoint,
  VoxelRef,
} from "./schema";

type Step = VoxelRef & { op: VoxelOperation; frame: Transform; bounds: VoxelBox };
export function plan(doc: VoxelDocument, file: string) {
  const frames = transforms(doc, file);
  const steps: Step[] = [];
  let instances = 0,
    tests = 0;
  const earlier = new Set<string>();
  for (const part of doc.order) {
    const frame = frames.get(part)!;
    const ids = new Set<string>();
    earlier.add(part);
    for (const [index, op] of doc.parts[part]!.ops.entries()) {
      const path = `/parts/${part}/ops/${index}`;
      const message = `${part}/${op.id}`;
      if (ids.has(op.id)) invalid(file, path + "/id", `duplicate operation ${message}`);
      ids.add(op.id);
      if (steps.length >= 4096) invalid(file, path, `${message} exceeds 4096 operations`);
      if (
        op.action === "cut"
          ? op.color !== undefined
          : !op.color || !Object.hasOwn(doc.palette, op.color)
      )
        invalid(
          file,
          path + "/color",
          `${message}: invalid ${op.action} color ${op.color}, ${op.action === "cut" ? "omit color" : "choose " + Object.keys(doc.palette).join(", ")}`,
        );
      if (op.target && (op.action === "add" || !earlier.has(op.target)))
        invalid(
          file,
          path + "/target",
          `${message}: invalid target ${op.target}, adds own their cells and cuts or paint target self or earlier parts`,
        );
      const info = maskInfo(op, frame, file, path + "/shape");
      instances += info.instances;
      tests += info.tests;
      if (instances > 2 ** 21 || tests > 2 ** 25)
        invalid(
          file,
          path,
          `${message}: ${instances} instances / ${tests} tests exceed 2097152 / 33554432`,
        );
      boxCheck(info.bounds, doc.size, file, path + "/shape");
      steps.push({ part, id: op.id, op, frame, bounds: info.bounds });
    }
  }
  return { steps, tests };
}
export type VoxelOperationInfo = VoxelRef & {
  bounds: VoxelBox;
  affected: number;
  missed: number;
  overlaps: number;
  overwritten: number;
  owned: number;
  painted: number;
};
export function replay(
  doc: VoxelDocument,
  steps: Step[],
  options: {
    incremental?: { previous: VoxelGrid; regions: Set<number> };
    stats?: VoxelOperationInfo[];
    cuts?: Uint16Array;
  } = {},
): VoxelGrid {
  const { previous, regions } = options.incremental ?? {};
  const { stats, cuts } = options;
  const [width, height] = doc.size;
  const length = volume(doc.size);
  const swatches = sortedKeys(doc.palette);
  const operations = steps.map(({ part, id }) => ({ part, id }));
  const cells = previous?.cells.slice() ?? new Uint8Array(length);
  const owners = previous?.owners.slice() ?? new Uint16Array(length);
  const writers = previous?.writers.slice() ?? new Uint16Array(length);
  const seen = stats ? new Uint16Array(length) : undefined;
  if (regions)
    for (const key of regions) {
      const [x, y, z] = regionBox(key, doc.size).min;
      for (let k = z; k < Math.min(z + 16, doc.size[2]); k++)
        for (let j = y; j < Math.min(y + 16, height); j++) {
          const start = x + width * (j + height * k),
            end = start + Math.min(width - x, 16);
          cells.fill(0, start, end);
          owners.fill(0, start, end);
          writers.fill(0, start, end);
        }
    }
  for (const [index, step] of steps.entries()) {
    const { part, op, frame, bounds } = step;
    const touched = regions && regionsOf(bounds).filter((key) => regions.has(key));
    if (touched?.length === 0) continue;
    const ref = index + 1;
    const target = op.target ?? part;
    const color = op.color ? swatches.indexOf(op.color) + 1 : 0;
    const row = stats?.[index];
    function apply(x: number, y: number, z: number) {
      if (regions && !regions.has(region(x, y, z))) return;
      const i = x + width * (y + height * z);
      // Repeated writes within one operation are idempotent. Only diagnostics need distinct counts.
      if (seen) {
        if (seen[i] === ref) return;
        seen[i] = ref;
      }
      if (op.action === "add") {
        if (cells[i]) {
          if (row) row.overlaps++;
          return;
        }
        owners[i] = ref;
      } else if (!cells[i] || operations[owners[i]! - 1]!.part !== target) {
        if (row) row.missed++;
        return;
      } else if (op.action === "cut") {
        owners[i] = 0;
        if (cuts) cuts[i] = ref;
      }
      if (
        stats &&
        writers[i] &&
        writers[i] !== owners[i] &&
        steps[writers[i]! - 1]!.op.action === "paint"
      )
        stats[writers[i]! - 1]!.overwritten++;
      cells[i] = color;
      writers[i] = color ? ref : 0;
      if (row) row.affected++;
    }
    if (touched && !op.repeat && !op.mirror && "min" in op.shape) {
      const local = inverse(frame);
      for (const key of touched)
        visitMask(op, frame, apply, transformedBounds(local, regionBox(key, doc.size)));
    } else visitMask(op, frame, apply);
  }
  if (stats)
    for (let i = 0; i < length; i++)
      if (cells[i]) {
        stats[owners[i]! - 1]!.owned++;
        if (owners[i] !== writers[i]) stats[writers[i]! - 1]!.painted++;
      }
  return { doc, cells, owners, writers, swatches, operations };
}
export function inspectVoxelOperations(doc: VoxelDocument): VoxelOperationInfo[] {
  const { steps } = plan(doc, "voxel");
  const rows = steps.map(({ part, id, bounds }) => ({
    part,
    id,
    bounds,
    affected: 0,
    missed: 0,
    overlaps: 0,
    overwritten: 0,
    owned: 0,
    painted: 0,
  }));
  replay(doc, steps, { stats: rows });
  return rows;
}
export function evaluateVoxel(doc: VoxelDocument): VoxelGrid {
  return replay(doc, plan(doc, "voxel").steps);
}
const regionsPerAxis = maxVoxelAxis / 16;
const regionGrid: VoxelPoint = [regionsPerAxis, regionsPerAxis, regionsPerAxis];
function region(x: number, y: number, z: number) {
  return (x >> 4) + regionsPerAxis * ((y >> 4) + regionsPerAxis * (z >> 4));
}
function regionBox(key: number, size: VoxelPoint): VoxelBox {
  const p = voxelPoint(regionGrid, key);
  const min = vector((i) => p[i] * 16);
  return { min, max: vector((i) => Math.min(size[i], min[i] + 16)) };
}
function regionsOf({ min, max }: VoxelBox) {
  const keys: number[] = [];
  for (let z = min[2] & ~15; z < max[2]; z += 16)
    for (let y = min[1] & ~15; y < max[1]; y += 16)
      for (let x = min[0] & ~15; x < max[0]; x += 16) keys.push(region(x, y, z));
  return keys;
}
export function replayVoxel(
  previous: VoxelGrid,
  doc: VoxelDocument,
): VoxelGrid & { dirty: VoxelBox[] } {
  const { steps } = plan(doc, "voxel");
  const full =
    axes.some((i) => previous.doc.size[i] !== doc.size[i]) ||
    sortedKeys(doc.palette).join("/") !== previous.swatches.join("/");
  const render = new Set<number>(),
    changed = new Set<number>();
  const all = { min: [0, 0, 0] as VoxelPoint, max: doc.size };
  if (
    full ||
    JSON.stringify(previous.doc.palette) !== JSON.stringify(doc.palette) ||
    JSON.stringify(previous.doc.delivery.ambientOcclusion) !==
      JSON.stringify(doc.delivery.ambientOcclusion) ||
    previous.doc.cellSize !== doc.cellSize ||
    String(previous.doc.pivot) !== String(doc.pivot)
  )
    for (const key of regionsOf(all)) render.add(key);
  if (!full) {
    const old = plan(previous.doc, "voxel").steps;
    for (let i = 0; i < Math.max(old.length, steps.length); i++) {
      const part = steps[i]?.part;
      if (
        part &&
        JSON.stringify(previous.doc.parts[part]?.creases) ===
          JSON.stringify(doc.parts[part]?.creases) &&
        JSON.stringify(old[i]) === JSON.stringify(steps[i])
      )
        continue;
      for (const step of [old[i], steps[i]]) {
        if (!step) continue;
        for (const key of regionsOf(step.bounds)) changed.add(key);
        // A corner sample can reach a diagonally adjacent region across all three axes.
        const neighbors = {
          min: vector((a) => Math.max(0, step.bounds.min[a] - 1)),
          max: vector((a) => Math.min(doc.size[a], step.bounds.max[a] + 1)),
        };
        for (const key of regionsOf(neighbors)) render.add(key);
      }
    }
  }
  const grid = full
    ? replay(doc, steps)
    : changed.size
      ? replay(doc, steps, { incremental: { previous, regions: changed } })
      : { ...previous, doc };
  const dirty = Array.from(render, (key) => regionBox(key, doc.size));
  return { ...grid, dirty };
}
