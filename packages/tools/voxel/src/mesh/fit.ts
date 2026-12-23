import { axes, vector, voxelBounds, voxelIndex } from "../geometry";
import { neighbor } from "../topology";
import type { VoxelGrid, VoxelBox } from "../schema";
import { compareVoxel, constraintGates, qualityGates, topologyCheck } from "./quality";

function protection(source: VoxelGrid, bounds: VoxelBox, partitions?: ReadonlyMap<string, number>) {
  const {
    doc: { delivery, size },
    owners,
    writers,
    cells,
  } = source;
  const boxes = (delivery.fitRegions ?? [bounds]).map((box) => ({
    min: vector((a) => Math.max(bounds.min[a], box.min[a])),
    max: vector((a) => Math.min(bounds.max[a], box.max[a])),
  }));
  const region = new Uint8Array(cells.length);
  for (const [id, { min, max }] of boxes.entries()) {
    if (axes.some((a) => min[a] >= max[a])) continue;
    for (let z = min[2]; z < max[2]; z++)
      for (let y = min[1]; y < max[1]; y++) {
        const start = (z * size[1] + y) * size[0];
        region.fill(id + 1, start + min[0], start + max[0]);
      }
  }
  const frozen = new Uint8Array(cells.length);
  const protectedParts = new Set(delivery.protectParts);
  const protect = [false, ...source.operations.map((op) => protectedParts.has(op.part))];
  const moving = [false, ...source.operations.map((op) => partitions?.has(op.part) ?? false)];
  let fixedCells = 0;
  for (let i = 0; i < cells.length; i++) {
    if (!cells[i]) continue;
    const owner = owners[i]!;
    if (region[i] && !protect[owner] && !protect[writers[i]!] && !moving[owner]) {
      fixedCells++;
      continue;
    }
    frozen[i] = 1;
    for (const a of axes) {
      for (let sign = -1; sign <= 1; sign += 2) {
        const j = neighbor(size, i, a, sign);
        if (j >= 0) frozen[j] = 1;
      }
    }
  }
  return { boxes, region, frozen, moving, protect, fixedCells };
}

type Protection = ReturnType<typeof protection>;

// A multi-source breadth-first wave in XYZ seed order assigns exact Manhattan ties.
function reduce(source: VoxelGrid, guard: Protection, width: number, conservative: boolean) {
  const {
    cells,
    owners,
    writers,
    doc: { size },
  } = source;
  const next = {
    ...source,
    cells: cells.slice(),
    owners: owners.slice(),
    writers: writers.slice(),
  };
  const stride = [1, size[0], size[0] * size[1]];
  const origins = new Uint32Array(width ** 3),
    queue = new Uint32Array(width ** 3);
  let changes = 0;
  let protectedPart: string | undefined;
  function block(x0: number, y0: number, z0: number, max: VoxelBox["max"]) {
    const dx = Math.min(width, max[0] - x0),
      dy = Math.min(width, max[1] - y0),
      dz = Math.min(width, max[2] - z0);
    const length = dx * dy * dz;
    const offset = voxelIndex(size, [x0, y0, z0]);
    let tail = 0,
      occupied = 0;
    origins.fill(0, 0, length);
    for (let x = 0; x < dx; x++)
      for (let y = 0; y < dy; y++)
        for (let z = 0; z < dz; z++) {
          const i = offset + x + y * size[0] + z * stride[2]!;
          if (!cells[i]) continue;
          occupied++;
          if (guard.moving[owners[i]!]) continue;
          const key = x + dx * (y + dy * z);
          origins[key] = i + 1;
          queue[tail++] = key;
        }
    if (!tail || occupied === length) return;
    const fill = conservative || 2 * occupied >= length;
    if (fill) {
      const dimensions = [dx, dy, dz],
        steps = [1, dx, dx * dy];
      for (let head = 0; head < tail; head++) {
        const key = queue[head]!;
        for (const a of axes) {
          const step = steps[a]!,
            n = dimensions[a]!;
          const coord = Math.floor(key / step) % n;
          for (let sign = -1; sign <= 1; sign += 2) {
            const other = key + sign * step;
            if (coord + sign < 0 || coord + sign >= n || origins[other]) continue;
            origins[other] = origins[key]!;
            queue[tail++] = other;
          }
        }
      }
    }
    for (let z = 0; z < dz; z++)
      for (let y = 0; y < dy; y++)
        for (let x = 0; x < dx; x++) {
          const i = offset + x + y * size[0] + z * stride[2]!;
          if (guard.frozen[i] || !!cells[i] === fill) continue;
          const ref = origins[x + dx * (y + dy * z)]! - 1;
          if (fill) {
            const owner = owners[ref]!,
              writer = writers[ref]!;
            if (guard.protect[owner] || guard.protect[writer]) {
              const protectedRef = guard.protect[owner] ? owner : writer;
              protectedPart ??= source.operations[protectedRef - 1]!.part;
            }
          }
          next.cells[i] = fill ? cells[ref]! : 0;
          next.owners[i] = fill ? owners[ref]! : 0;
          next.writers[i] = fill ? writers[ref]! : 0;
          changes++;
        }
  }
  for (const { min, max } of guard.boxes) {
    for (let z = min[2]; z < max[2]; z += width)
      for (let y = min[1]; y < max[1]; y += width)
        for (let x = min[0]; x < max[0]; x += width) block(x, y, z, max);
  }
  function sourceIndex(i: number, axis: number, sign: number) {
    const box = guard.boxes[guard.region[i]! - 1];
    if (!box || guard.frozen[i]) return;
    const step = stride[axis]!;
    const coord = Math.floor(i / step) % size[axis]!;
    const start = box.min[axis]! + Math.floor((coord - box.min[axis]!) / width) * width;
    const end = Math.min(start + width, box.max[axis]!);
    for (let d = 0; d < width; d++) {
      for (let dir = -1; dir <= 1; dir += 2) {
        const at = coord + d * dir;
        if (at < start || at >= end) continue;
        const j = i + d * dir * step;
        if (!cells[j] || guard.moving[owners[j]!]) continue;
        if (at + sign < 0 || at + sign >= size[axis]! || !cells[j + sign * step]) return j;
      }
    }
    return undefined;
  }
  function sample(i: number, axis: number, sign: number) {
    const j = sourceIndex(i, axis, sign);
    return j === undefined ? next.cells[i]! : cells[j]!;
  }
  return { grid: next, sample: Object.assign(sample, { sourceIndex }), changes, protectedPart };
}

export function* fitVoxel(source: VoxelGrid, partitions?: ReadonlyMap<string, number>) {
  const bounds = voxelBounds(source.doc.size, source.cells);
  if (!bounds) return;
  const guard = protection(source, bounds, partitions);
  const { fitRegions, protectParts } = source.doc.delivery;
  const protectedAreas = [
    ...(partitions?.size ? ["moving partitions"] : []),
    ...(protectParts?.length ? ["protectParts: " + protectParts.join(", ")] : []),
    ...(fitRegions ? ["fitRegions"] : []),
  ];
  if (!guard.fixedCells) {
    yield {
      width: 1,
      threshold: "exact",
      gates: ["no eligible fixed cells", ...protectedAreas],
    } as const;
    return;
  }
  const topology = topologyCheck(source, bounds);
  for (const width of [2, 3, 4, 6, 8, 12, 16, 32])
    for (const threshold of ["half", "any"] as const) {
      const { grid, sample, changes, protectedPart } = reduce(
        source,
        guard,
        width,
        threshold === "any",
      );
      if (!changes) {
        yield { width, threshold, gates: ["unchanged", ...protectedAreas] } as const;
        continue;
      }
      const quality = compareVoxel(source, grid, sample);
      const gates = qualityGates(grid, quality);
      if (protectedPart) gates.push(`protectParts: would extend ${protectedPart}`);
      gates.push(...constraintGates(grid));
      const topologyGate = topology(grid);
      if (topologyGate) gates.push(topologyGate);
      yield { width, threshold, grid, sample, quality, gates };
    }
}
