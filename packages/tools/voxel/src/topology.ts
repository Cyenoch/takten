import { axes, axisIndex, invalid, subtract, vector, voxelBounds, voxelPoint } from "./geometry";
import type { VoxelAxis, VoxelGrid, VoxelPoint } from "./schema";

export function neighbor(size: VoxelPoint, i: number, a: 0 | 1 | 2, sign: number): number {
  const stride = a === 0 ? 1 : a === 1 ? size[0] : size[0] * size[1];
  const coord = (Math.floor(i / stride) % size[a]) + sign;
  return coord >= 0 && coord < size[a] ? i + sign * stride : -1;
}
export function faceMask(grid: VoxelGrid, i: number) {
  let mask = 0;
  for (const a of axes) {
    if (!grid.cells[neighbor(grid.doc.size, i, a, 1)]) mask |= 1 << (2 * a);
    if (!grid.cells[neighbor(grid.doc.size, i, a, -1)]) mask |= 2 << (2 * a);
  }
  return mask;
}
export function flood(
  size: VoxelPoint,
  queue: Uint32Array,
  initial: number,
  accept: (index: number) => boolean,
  skipAxis = -1,
) {
  let tail = initial;
  for (let head = 0; head < tail; head++) {
    const cell = queue[head]!;
    for (const a of axes) {
      if (a === skipAxis) continue;
      for (let sign = -1; sign <= 1; sign += 2) {
        const other = neighbor(size, cell, a, sign);
        if (other >= 0 && accept(other)) queue[tail++] = other;
      }
    }
  }
  return tail;
}
export function voxelComponents(grid: VoxelGrid, air = false) {
  const {
    cells,
    doc: { size },
  } = grid;
  const labels = new Uint32Array(cells.length),
    queue = new Uint32Array(cells.length);
  const counts = new Uint32Array(cells.length + 1);
  let total = 0;
  if (air) {
    // The outside padding connects all boundary air, even on opposite sides of a wall.
    let tail = 0;
    for (let i = 0; i < cells.length; i++)
      if (
        !cells[i] &&
        axes.some((a) => neighbor(size, i, a, 1) < 0 || neighbor(size, i, a, -1) < 0)
      ) {
        labels[i] = 0xffffffff;
        queue[tail++] = i;
      }
    flood(size, queue, tail, (i) => {
      if (cells[i] || labels[i]) return false;
      labels[i] = 0xffffffff;
      return true;
    });
  }
  for (let i = 0; i < cells.length; i++) {
    if (!!cells[i] === air || labels[i]) continue;
    labels[i] = ++total;
    queue[0] = i;
    counts[total] = flood(size, queue, 1, (j) => {
      if (labels[j] || !!cells[j] === air) return false;
      labels[j] = total;
      return true;
    });
  }
  if (air) for (let i = 0; i < labels.length; i++) if (labels[i] === 0xffffffff) labels[i] = 0;
  return { labels, counts: counts.subarray(0, total + 1), total };
}
function componentRows(grid: VoxelGrid, air: boolean, start: number, limit: number) {
  const { labels, counts, total } = voxelComponents(grid, air);
  const rows: {
    id: number;
    size: number;
    seed: VoxelPoint;
    bounds: { min: [number, number, number]; max: [number, number, number] };
  }[] = [];
  for (let i = 0; i < labels.length; i++) {
    const id = labels[i]!;
    if (id <= start || id > start + limit) continue;
    const p = voxelPoint(grid.doc.size, i);
    const row = (rows[id - start - 1] ??= {
      id,
      size: counts[id]!,
      seed: p,
      bounds: { min: [...p], max: [...p] },
    });
    for (const a of axes) {
      row.bounds.min[a] = Math.min(row.bounds.min[a], p[a]);
      row.bounds.max[a] = Math.max(row.bounds.max[a], p[a] + 1);
    }
  }
  return { rows, total, cells: counts.reduce((sum, n) => sum + n, 0) };
}
export function ownerAt(grid: VoxelGrid, i: number) {
  return grid.operations[grid.owners[i]! - 1]?.part;
}

export function voxelFaces(grid: VoxelGrid) {
  const {
    cells,
    doc: { size },
  } = grid;
  const areas = new Map<string, number>(),
    pairs = new Map<string, number>();
  let solids = 0,
    faces = 0;
  for (let i = 0; i < cells.length; i++) {
    if (!cells[i]) continue;
    solids++;
    const owner = ownerAt(grid, i)!;
    let count = 0;
    for (const a of axes) {
      if (!cells[neighbor(size, i, a, -1)]) count++;
      const other = neighbor(size, i, a, 1);
      if (!cells[other]) count++;
      else {
        const second = ownerAt(grid, other)!;
        if (second === owner) continue;
        const key = owner < second ? owner + "/" + second : second + "/" + owner;
        pairs.set(key, (pairs.get(key) ?? 0) + 1);
      }
    }
    faces += count;
    areas.set(owner, (areas.get(owner) ?? 0) + count);
  }
  const contacts = Array.from(pairs, ([key, faces]) => {
    const [a, b] = key.split("/");
    return { a: a!, b: b!, faces };
  });
  return { solids, faces, contacts, facesByOwner: Object.fromEntries(areas) };
}
export function voxelTopology(grid: VoxelGrid, start = 0, limit = 100) {
  const components = componentRows(grid, false, start, limit),
    cavities = componentRows(grid, true, start, limit);
  return {
    ...voxelFaces(grid),
    bounds: voxelBounds(grid.doc.size, grid.cells),
    components: components.rows,
    componentCount: components.total,
    cavities: cavities.rows,
    cavityCount: cavities.total,
    sealedAir: cavities.cells,
  };
}
export function voxelGap(grid: VoxelGrid, a: string, b: string) {
  if (a === b || !Object.hasOwn(grid.doc.parts, a) || !Object.hasOwn(grid.doc.parts, b))
    invalid("voxel", "/gap", `expected two distinct parts, got ${a}, ${b}`);
  const {
    cells,
    doc: { size },
  } = grid;
  const queue = new Uint32Array(cells.length),
    source = new Uint32Array(cells.length);
  let tail = 0,
    faces = 0;
  for (let i = 0; i < cells.length; i++)
    if (ownerAt(grid, i) === a) {
      source[i] = i + 1;
      queue[tail++] = i;
      for (const axis of axes)
        for (const sign of [-1, 1]) if (ownerAt(grid, neighbor(size, i, axis, sign)) === b) faces++;
    }
  for (let head = 0; head < tail; head++) {
    const i = queue[head]!;
    if (ownerAt(grid, i) === b) {
      const from = voxelPoint(size, source[i]! - 1),
        to = voxelPoint(size, i);
      const displacement = subtract(to, from);
      const separation = displacement.reduce((sum, n) => sum + Math.abs(n), 0);
      return { a, b, faces, from, to, displacement, separation, gap: separation - 1 };
    }
    for (const axis of axes)
      for (const sign of [-1, 1]) {
        const j = neighbor(size, i, axis, sign);
        if (j < 0 || source[j]) continue;
        source[j] = source[i]!;
        queue[tail++] = j;
      }
  }
  invalid("voxel", "/gap", `both ${a} and ${b} must own cells`);
}
export function voxelSlice(grid: VoxelGrid, axis: VoxelAxis, coordinate: number) {
  const a = axisIndex[axis],
    u = (a + 1) % 3,
    v = (a + 2) % 3;
  const { size } = grid.doc;
  if (!Number.isInteger(coordinate) || coordinate < 0 || coordinate >= size[a])
    invalid("voxel", "/coordinate", `expected 0..${size[a] - 1}, got ${coordinate}`);
  const runs: {
    row: number;
    start: number;
    end: number;
    swatch: string;
    owner: number;
    writer: number;
  }[] = [];
  for (let row = 0; row < size[v]!; row++)
    for (let col = 0; col < size[u]!; col++) {
      const p = vector((i) => (i === a ? coordinate : i === u ? col : row));
      const index = p[0] + size[0] * (p[1] + size[1] * p[2]);
      if (!grid.cells[index]) continue;
      const swatch = grid.swatches[grid.cells[index]! - 1]!,
        owner = grid.owners[index]!,
        writer = grid.writers[index]!;
      const last = runs.at(-1);
      if (
        last &&
        last.row === row &&
        last.end === col &&
        last.swatch === swatch &&
        last.owner === owner &&
        last.writer === writer
      )
        last.end++;
      else runs.push({ row, start: col, end: col + 1, swatch, owner, writer });
    }
  return { axis, coordinate, columnAxis: "xyz"[u]!, rowAxis: "xyz"[v]!, runs };
}
