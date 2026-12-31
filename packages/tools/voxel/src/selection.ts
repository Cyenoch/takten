import { dataEqual } from "@takten/commands";
import { xxHash32Words } from "@takten/math";
import { own } from "@takten/scene";
import {
  axes,
  boxCheck,
  identity,
  inside,
  invalid,
  maskInfo,
  root,
  visitMask,
  volume,
  voxelIndex,
  voxelLine,
  voxelPoint,
  type Mask,
} from "./geometry";
import { flood, neighbor, ownerAt } from "./topology";
import type {
  VoxelBox,
  VoxelChange,
  VoxelDocument,
  VoxelGrid,
  VoxelPoint,
  VoxelRun,
  VoxelSelector,
  VoxelStamp,
  VoxelSwatch,
} from "./schema";

function seed(size: VoxelPoint, p: VoxelPoint, file: string, path: string) {
  if (!p.every(Number.isInteger) || !inside(p, size))
    invalid(file, path, `cell ${p} outside ${size}`);
  return voxelIndex(size, p);
}
export function maskCells(size: VoxelPoint, mask: Mask, file = "voxel", path = "/mask") {
  const { bounds } = maskInfo(mask, root, file, path);
  boxCheck(bounds, size, file, path);
  const cells = new Uint8Array(volume(size));
  visitMask(mask, root, (x, y, z) => {
    cells[x + size[0] * (y + size[1] * z)] = 1;
  });
  return cells;
}
// A page only needs the count of skipped runs. Avoid allocating tuples for those rows.
function scanRuns(
  size: VoxelPoint,
  selected: Uint8Array,
  visit: (z: number, y: number, x: number, end: number, color: number) => void,
  cells?: Uint8Array,
) {
  if (selected.length !== volume(size))
    invalid("voxel", "/selection", "selection grid sizes differ");
  const [width, height] = size;
  for (let i = 0; i < selected.length; i++) {
    const color = cells ? cells[i]! : 1;
    if (!selected[i] || !color) continue;
    const row = Math.floor(i / width);
    const x = i % width;
    let end = x + 1;
    while (end < width && selected[i + 1] && (!cells || cells[i + 1] === color)) {
      i++;
      end++;
    }
    visit(Math.floor(row / height), row % height, x, end, color);
  }
}
export function voxelRunPage(size: VoxelPoint, values: Uint8Array, start: number, limit: number) {
  const runs: VoxelRun[] = [];
  let total = 0;
  scanRuns(size, values, (z, y, x, end) => {
    if (total++ >= start && runs.length < limit) runs.push([z, y, x, end]);
  });
  return { runs, total };
}

// Coordinates and role IDs use ASCII. Account for the two brackets, three commas
// and the optional separator before retaining a generated run.
function runBytes(z: number, y: number, x: number, end: number, previous: number) {
  return (
    5 +
    String(z).length +
    String(y).length +
    String(x).length +
    String(end).length +
    Number(previous > 0)
  );
}
export function voxelRuns(size: VoxelPoint, values: Uint8Array): VoxelRun[] {
  const runs: VoxelRun[] = [];
  let bytes = 2;
  scanRuns(size, values, (z, y, x, end) => {
    bytes += runBytes(z, y, x, end, runs.length);
    if (bytes > 2 ** 21)
      invalid("voxel", "/runs", "generated runs exceed 2 MiB. Select a smaller region.");
    runs.push([z, y, x, end]);
  });
  return runs;
}
export function combineVoxelSelections(
  a: Uint8Array,
  b: Uint8Array,
  mode: "replace" | "union" | "subtract" | "intersect",
) {
  if (a.length !== b.length) invalid("voxel", "/selection", "selection grid sizes differ");
  return a.map((value, i) => {
    const other = b[i]!;
    switch (mode) {
      case "replace":
        return other;
      case "union":
        return value | other;
      case "subtract":
        return value & ~other;
      case "intersect":
        return value & other;
    }
  });
}
function normalAxis(normal: VoxelPoint, file: string, path: string) {
  const axis = axes.find((i) => Math.abs(normal[i]) === 1);
  if (axis === undefined || normal.some((n, i) => i !== axis && n !== 0))
    invalid(file, path + "/normal", `expected a signed axis, got ${normal}`);
  return axis;
}
/** Fingerprint the selected cell positions in XYZ order at a known project revision. */
export function voxelSelectionDigest(size: VoxelPoint, selected: Uint8Array): string {
  const words = new Uint32Array(3 + Math.ceil(selected.length / 32));
  words.set(size);
  for (let i = 0; i < selected.length; i++)
    if (selected[i]) {
      const index = 3 + (i >>> 5);
      words[index] = words[index]! | (1 << (i & 31));
    }
  return xxHash32Words(words).toString(16).padStart(8, "0");
}
export function selectVoxel(
  grid: VoxelGrid,
  selector: VoxelSelector,
  file = "voxel",
  path = "/select",
): Uint8Array {
  const {
    cells,
    doc: { size },
  } = grid;
  const { owners, writers, swatches, operation, bounds, shape, runs, face, connected } = selector;
  if (bounds) boxCheck(bounds, size, file, path + "/bounds");
  for (const id of [...(owners ?? []), ...(writers ?? [])])
    if (!Object.hasOwn(grid.doc.parts, id)) invalid(file, path, `unknown part ${id}`);
  for (const id of swatches ?? [])
    if (!Object.hasOwn(grid.doc.palette, id)) invalid(file, path, `unknown swatch ${id}`);
  const ref = operation
    ? grid.operations.findIndex((op) => op.part === operation.part && op.id === operation.id) + 1
    : undefined;
  if (ref === 0)
    invalid(file, path + "/operation", `unknown operation ${operation?.part}/${operation?.id}`);
  const allowedOwners = owners && new Set(owners),
    allowedWriters = writers && new Set(writers),
    colors = swatches && new Set(swatches);
  const selected = shape
    ? maskCells(size, { shape }, file, path + "/shape")
    : new Uint8Array(cells.length).fill(1);
  const explicit = runs?.length
    ? maskCells(size, { shape: { kind: "runs", runs } }, file, path + "/runs")
    : undefined;
  const axis = face ? normalAxis(face.normal, file, path + "/face") : undefined;
  const start = face?.at ?? connected;
  const origin = start ? seed(size, start, file, path) : undefined;
  if (face && connected) invalid(file, path, "choose either a face or a volume seed");
  for (let i = 0; i < cells.length; i++) {
    if (
      !cells[i] ||
      !selected[i] ||
      (runs && !explicit?.[i]) ||
      (bounds && !inside(voxelPoint(size, i), bounds.max, bounds.min)) ||
      (allowedOwners && !allowedOwners.has(ownerAt(grid, i)!)) ||
      (allowedWriters && !allowedWriters.has(grid.operations[grid.writers[i]! - 1]!.part)) ||
      (colors && !colors.has(grid.swatches[cells[i]! - 1]!)) ||
      (ref && grid.owners[i] !== ref && grid.writers[i] !== ref) ||
      (face &&
        axis !== undefined &&
        (ownerAt(grid, i) !== ownerAt(grid, origin!) ||
          (face.matchColor && cells[i] !== cells[origin!]) ||
          cells[neighbor(size, i, axis, face.normal[axis])]))
    )
      selected[i] = 0;
  }
  if (origin !== undefined) {
    if (!selected[origin])
      invalid(file, path, `seed ${start} is outside the selected surface or solid`);
    const queue = new Uint32Array(cells.length);
    selected[origin] = 2;
    queue[0] = origin;
    flood(
      size,
      queue,
      1,
      (i) => {
        if (selected[i] !== 1) return false;
        selected[i] = 2;
        return true;
      },
      axis,
    );
    for (let i = 0; i < cells.length; i++) selected[i] = Number(selected[i] === 2);
  }
  if (selector.invert)
    for (let i = 0; i < cells.length; i++)
      selected[i] = Number(
        !!cells[i] &&
          !selected[i] &&
          (!bounds || inside(voxelPoint(size, i), bounds.max, bounds.min)),
      );
  if (selector.expectedDigest) {
    const current = voxelSelectionDigest(size, selected);
    if (current !== selector.expectedDigest)
      invalid(
        file,
        path + "/expectedDigest",
        `selection changed, expected ${selector.expectedDigest}, got ${current}`,
      );
  }
  return selected;
}

export function voxelStroke(
  size: VoxelPoint,
  samples: readonly (VoxelPoint | null)[],
  diameter = 1,
): VoxelRun[] {
  if (!Number.isInteger(diameter) || diameter < 1 || diameter > 128)
    invalid("voxel", "/diameter", "expected 1..128");
  const mask = new Uint8Array(volume(size));
  const lo = -Math.floor(diameter / 2),
    hi = lo + diameter;
  let previous: VoxelPoint | undefined,
    visits = 0;
  for (const p of samples) {
    if (!p) {
      previous = undefined;
      continue;
    }
    const line = previous ? voxelLine(previous, p) : [p];
    visits += line.length * diameter ** 3;
    if (visits > 2 ** 25) invalid("voxel", "/stroke", "exceeds 33554432 visits");
    for (const [x, y, z] of line)
      for (let k = lo; k < hi; k++)
        for (let j = lo; j < hi; j++)
          for (let i = lo; i < hi; i++)
            mask[seed(size, [x + i, y + j, z + k], "voxel", "/stroke")] = 1;
    previous = p;
  }
  return voxelRuns(size, mask);
}
export function voxelStamp(
  grid: VoxelGrid,
  selected: Uint8Array,
  anchor: VoxelPoint,
  file = "voxel",
): VoxelStamp {
  const colors = new Map<string, VoxelRun[]>();
  let bytes = JSON.stringify({ anchor, colors: {} }).length;
  scanRuns(
    grid.doc.size,
    selected,
    (z, y, x, end, color) => {
      const id = grid.swatches[color - 1]!;
      let runs = colors.get(id);
      if (!runs) {
        bytes += id.length + 5 + Number(colors.size > 0);
        runs = [];
        colors.set(id, runs);
      }
      bytes += runBytes(z, y, x, end, runs.length);
      if (bytes > 2 ** 21)
        invalid(file, "/stamp", "stamp exceeds 2 MiB. Select a smaller region or fewer swatches.");
      runs.push([z, y, x, end]);
    },
    grid.cells,
  );
  return { anchor, colors: Object.fromEntries(colors) };
}

type StampSource = {
  file?: string;
  palette: Readonly<Record<string, VoxelSwatch>>;
  mapping?: Readonly<Record<string, string>>;
};
type StampPlacement = Omit<Extract<VoxelChange, { kind: "stamp" }>, "kind" | "stamp">;

/** An empty choice requires the artist to resolve two different colors with the same ID. */
export function voxelStampMapping(
  doc: VoxelDocument,
  stamp: VoxelStamp,
  source: StampSource,
): Record<string, string> {
  return Object.fromEntries(
    Object.keys(stamp.colors).map((id) => {
      const target = own(doc.palette, id);
      const conflict = target !== undefined && !dataEqual(target, own(source.palette, id));
      return [id, own(source.mapping, id) ?? (conflict ? "" : id)] as const;
    }),
  );
}

function mergeRuns(runs: VoxelRun[]) {
  runs.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
  let kept = 0;
  for (const run of runs) {
    const previous = runs[kept - 1];
    if (previous && previous[0] === run[0] && previous[1] === run[1] && previous[3] === run[2]) {
      runs[kept - 1] = [run[0], run[1], previous[2], run[3]];
    } else runs[kept++] = run;
  }
  runs.length = kept;
}

/** Use the requested part ID if free, or allocate motif1, motif2, … for an existing target. */
export function planVoxelStamp(
  doc: VoxelDocument,
  stamp: VoxelStamp,
  placement: StampPlacement,
  source: StampSource = doc,
) {
  const file = source.file ?? "voxel";
  const mapping = voxelStampMapping(doc, stamp, source);
  for (const id of Object.keys(source.mapping ?? {}))
    if (!Object.hasOwn(stamp.colors, id))
      invalid(file, "/stamp/mapping", "unused stamp mapping " + id);
  const additions = new Map<string, VoxelSwatch>();
  const colors = new Map<string, VoxelRun[]>();
  for (const [id, runs] of Object.entries(stamp.colors)) {
    const target = mapping[id];
    if (!target) invalid(file, "/stamp/mapping/" + id, "Choose a color for " + id);
    if (!Object.hasOwn(doc.palette, target)) {
      const color = own(source.palette, id);
      if (!color) invalid(file, "/stamp/mapping/" + id, "Missing stamp color " + id);
      if (additions.has(target) && !dataEqual(additions.get(target), color))
        invalid(file, "/stamp/mapping/" + id, "Choose one color for new swatch " + target);
      additions.set(target, color);
    }
    const group = colors.get(target) ?? [];
    for (const run of runs) group.push(run);
    colors.set(target, group);
  }
  if (!colors.size) invalid(file, "/stamp", "Stamp selection is empty.");
  if (Object.keys(doc.palette).length + additions.size > 255)
    invalid(
      file,
      "/stamp/mapping",
      "Stamp exceeds 255 swatches. Map more colors to existing swatches.",
    );
  for (const runs of colors.values()) mergeRuns(runs);
  let part = placement.part;
  let suffix = 1;
  while (!part || Object.hasOwn(doc.parts, part)) part = "motif" + suffix++;
  const changes: VoxelChange[] = [];
  for (const [id, color] of additions) changes.push({ kind: "swatch", id, color });
  changes.push(
    { kind: "insertPart", part },
    {
      kind: "stamp",
      basis: identity,
      ...placement,
      part,
      stamp: { anchor: stamp.anchor, colors: Object.fromEntries(colors) },
    },
  );
  return { part, mapping, changes };
}
export function voxelExtrusion(
  grid: VoxelGrid,
  face: NonNullable<VoxelSelector["face"]>,
  inset = false,
  file = "voxel",
  path = "/extrude",
) {
  const selected = selectVoxel(grid, { face }, file, path);
  const {
    doc: { size },
  } = grid;
  const a = normalAxis(face.normal, file, path),
    sign = face.normal[a] * (inset ? -1 : 1);
  const footprint: number[] = [];
  for (let i = 0; i < selected.length; i++) if (selected[i]) footprint.push(i);
  const owner = ownerAt(grid, footprint[0]!);
  const stride = [1, size[0], size[0] * size[1]][a]!;
  for (let depth = 0; ; depth++) {
    const offset = (depth + Number(!inset)) * sign;
    for (const i of footprint) {
      const coordinate = (Math.floor(i / stride) % size[a]) + offset;
      const j = i + offset * stride;
      if (
        coordinate < 0 ||
        coordinate >= size[a] ||
        (inset ? ownerAt(grid, j) !== owner : !!grid.cells[j])
      ) {
        const obstacle: [number, number, number] = [...voxelPoint(size, i)];
        obstacle[a] = coordinate;
        return { depth, obstacle, footprint, stride: stride * sign };
      }
    }
  }
}

export function fillAir(
  grid: VoxelGrid,
  at: VoxelPoint,
  bounds: VoxelBox | undefined,
  file: string,
  path: string,
) {
  const {
    cells,
    doc: { size },
  } = grid;
  if (bounds) boxCheck(bounds, size, file, path + "/bounds");
  const origin = seed(size, at, file, path + "/at"),
    selected = new Uint8Array(cells.length);
  const queue = new Uint32Array(cells.length);
  function accept(i: number) {
    if (selected[i] || cells[i]) return false;
    const p = voxelPoint(size, i);
    if (bounds && !inside(p, bounds.max, bounds.min)) return false;
    if (!bounds && axes.some((a) => p[a] === 0 || p[a] + 1 === size[a]))
      invalid(file, path + "/at", `air at ${p} reaches the exterior, supply bounds`);
    selected[i] = 1;
    return true;
  }
  if (!accept(origin)) invalid(file, path + "/at", `expected air inside bounds at ${at}`);
  queue[0] = origin;
  flood(size, queue, 1, accept);
  return selected;
}
export function frontier(
  grid: VoxelGrid,
  selected: Uint8Array,
  depth: number,
  grow: boolean,
  file: string,
  path: string,
) {
  const {
    cells,
    doc: { size },
  } = grid;
  const queue = new Uint32Array(cells.length),
    visited = new Uint8Array(cells.length);
  let tail = 0;
  for (let i = 0; i < selected.length; i++)
    if (
      selected[i] &&
      (grow ||
        axes.some((a) => !selected[neighbor(size, i, a, -1)] || !selected[neighbor(size, i, a, 1)]))
    ) {
      queue[tail++] = i;
      visited[i] = 1;
    }
  let head = 0;
  for (let layer = grow ? 0 : 1; layer < depth && head < tail; layer++) {
    const end = tail;
    while (head < end) {
      const i = queue[head++]!;
      for (const a of axes)
        for (const sign of [-1, 1]) {
          const j = neighbor(size, i, a, sign);
          if (j < 0) {
            if (grow) invalid(file, path, `growth crosses the canvas at ${voxelPoint(size, i)}`);
            continue;
          }
          if (visited[j] || (grow ? !!cells[j] : !selected[j])) continue;
          visited[j] = 1;
          queue[tail++] = j;
        }
    }
  }
  return visited;
}
