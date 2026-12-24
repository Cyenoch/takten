import { bandCreases, creaseIds } from "./creases";
import { readVoxel } from "./document";
import {
  axes,
  axisIndex,
  basisCheck,
  boxCheck,
  compose,
  identity,
  inside,
  invalid,
  inverse,
  maskInfo,
  root,
  subtract,
  transform,
  transforms,
  transformedBounds,
  volume,
  visitMask,
  voxelBounds,
  voxelIndex,
  voxelPoint,
  zero,
  type Mask,
  type Transform,
  type Vector,
} from "./geometry";
import { localMask, reflection, rotation } from "./parts";
import { replay, plan } from "./grid";
import { fillAir, frontier, maskCells, selectVoxel, voxelExtrusion } from "./selection";
import { neighbor, ownerAt, voxelComponents } from "./topology";
import type { VoxelChange, VoxelDocument, VoxelGrid, VoxelOperation, VoxelRun } from "./schema";

type CellChange = Extract<
  VoxelChange,
  {
    kind:
      | "brush"
      | "stamp"
      | "paint"
      | "cut"
      | "split"
      | "grow"
      | "clean"
      | "shell"
      | "shrink"
      | "bands"
      | "checker"
      | "fill"
      | "remap"
      | "extrude"
      | "moveSelection"
      | "rotateSelection"
      | "reflectSelection"
      | "intersect";
  }
>;
type Action = VoxelOperation["action"];
type Stroke = {
  part: string;
  target: string;
  action: Action;
  color?: string;
  count: number;
  min: Vector;
  max: Vector;
  runs: VoxelRun[];
  mask?: Mask;
};
type Charge = (n: number) => void;

function splitParts(
  doc: VoxelDocument,
  { part, axis, cuts, pieces, crease = true }: Extract<CellChange, { kind: "split" }>,
  file: string,
  path: string,
) {
  const a = axisIndex[axis];
  if (pieces.length !== cuts.length + 1)
    invalid(file, path + "/pieces", "expected one more piece than cuts");
  if (cuts.some((n, i) => n <= (cuts[i - 1] ?? 0) || n >= doc.size[a]))
    invalid(file, path + "/cuts", "expected increasing cut planes inside the grid");
  const parts = { ...doc.parts };
  const order = [...doc.order];
  // Replay the pieces immediately after the source so later adds cannot refill the cut.
  order.splice(order.indexOf(part) + 1, 0, ...pieces);
  const frame = transforms(doc, file).get(part)!;
  const bands = crease ? bandCreases(axis, cuts, creaseIds(doc), frame) : undefined;
  const local = Math.abs(frame.basis[a]) - 1;
  for (const [i, id] of pieces.entries()) {
    if (Object.hasOwn(parts, id)) invalid(file, path + "/pieces", `duplicate part ${id}`);
    const creases = (parts[part]!.creases ?? []).filter((mark) => {
      if (axisIndex[mark.axis] !== local) return true;
      const at = frame.offset[a] + Math.sign(frame.basis[a]) * mark.plane;
      return (i === 0 || at > cuts[i - 1]!) && (i === cuts.length || at < cuts[i]!);
    });
    if (bands) creases.push(...bands[i]!);
    parts[id] = { parent: part, ...(creases.length && { creases }), ops: [] };
  }
  return { ...doc, parts, order };
}

export function changeCells(
  doc: VoxelDocument,
  c: CellChange,
  file: string,
  path: string,
  charge: Charge,
): VoxelDocument {
  const { size } = doc;
  if (c.kind === "split") doc = splitParts(doc, c, file, path);
  const source = plan(doc, file);
  charge(source.tests);
  const grid = replay(doc, source.steps);
  const { cells } = grid;
  charge(cells.length);
  const colors = cells.slice(),
    owners = new Uint16Array(cells.length);
  const ids = new Map(doc.order.map((part, i) => [part, i + 1]));
  const additions = new Map<string, Mask>();
  const partIds = [0, ...grid.operations.map((op) => ids.get(op.part)!)];
  for (let i = 0; i < cells.length; i++) owners[i] = partIds[grid.owners[i]!]!;
  function color(id: string) {
    const n = grid.swatches.indexOf(id) + 1;
    if (!n) invalid(file, path, `unknown swatch ${id}`);
    return n;
  }
  function cut(i: number) {
    colors[i] = 0;
    owners[i] = 0;
  }
  function place(i: number, part: string, swatch: number) {
    if (colors[i])
      invalid(
        file,
        path,
        `occupied cell ${voxelPoint(size, i)} owned by ${doc.order[owners[i]! - 1]}`,
      );
    colors[i] = swatch;
    owners[i] = ids.get(part)!;
  }
  if (c.kind === "brush") {
    charge(maskInfo(c, root, file, path).tests);
    const selected = maskCells(size, c, file, path);
    if (c.action === "cut" ? c.color !== undefined : !c.color)
      invalid(file, path, `invalid color for ${c.action}`);
    const swatch = c.color ? color(c.color) : 0;
    if (c.action === "add")
      additions.set(
        c.color!,
        localMask(c, inverse(transforms(doc, file).get(c.part)!), file, path, charge),
      );
    for (let i = 0; i < cells.length; i++)
      if (selected[i]) {
        if (c.action === "add") {
          if (!cells[i]) place(i, c.part, swatch);
        } else if (ownerAt(grid, i) === c.part) {
          if (c.action === "cut") cut(i);
          else colors[i] = swatch;
        }
      }
  } else if (c.kind === "stamp") {
    const basis = c.basis ?? identity;
    basisCheck(basis, file, path);
    const frame = {
      basis,
      offset: subtract(c.at, transform({ basis, offset: zero }, c.stamp.anchor, true)),
    };
    const local = compose(inverse(transforms(doc, file).get(c.part)!), frame);
    for (const [id, runs] of Object.entries(c.stamp.colors)) {
      const swatch = color(id);
      const mask = { ...c, shape: { kind: "runs" as const, runs } };
      const info = maskInfo(mask, frame, file, path);
      charge(info.tests);
      boxCheck(info.bounds, size, file, path);
      additions.set(id, localMask(mask, local, file, path, charge));
      visitMask(mask, frame, (x, y, z) => {
        const i = voxelIndex(size, [x, y, z]);
        if (!cells[i] && colors[i] === swatch) return;
        place(i, c.part, swatch);
      });
    }
  } else if (c.kind === "extrude") {
    const { depth, obstacle, footprint, stride } = voxelExtrusion(grid, c, c.depth < 0, file, path);
    if (Math.abs(c.depth) > depth)
      invalid(file, path, `maximum depth ${depth}, blocked at ${obstacle}`);
    for (const i of footprint)
      for (let n = 0; n < Math.abs(c.depth); n++) {
        if (c.depth < 0) cut(i + stride * n);
        else place(i + stride * (n + 1), ownerAt(grid, i)!, cells[i]!);
      }
  } else if (c.kind === "fill") {
    const mask = fillAir(grid, c.at, c.bounds, file, path),
      swatch = color(c.color);
    for (let i = 0; i < cells.length; i++) if (mask[i]) place(i, c.part, swatch);
  } else {
    const selected = selectVoxel(grid, c.select ?? {}, file, path + "/select");
    switch (c.kind) {
      case "split": {
        const axis = axisIndex[c.axis];
        const stride = [1, size[0], size[0] * size[1]][axis]!;
        const bands = new Uint16Array(size[axis]);
        const used = new Set<number>();
        for (const [index, piece] of c.pieces.entries()) {
          bands.fill(ids.get(piece)!, c.cuts[index - 1] ?? 0, c.cuts[index] ?? bands.length);
        }
        const source = ids.get(c.part)!;
        for (let i = 0; i < cells.length; i++) {
          if (!selected[i] || owners[i] !== source) continue;
          const band = bands[Math.floor(i / stride) % bands.length]!;
          owners[i] = band;
          used.add(band);
        }
        for (const piece of c.pieces)
          if (!used.has(ids.get(piece)!)) invalid(file, path + "/cuts", `empty band for ${piece}`);
        break;
      }
      case "moveSelection":
      case "rotateSelection":
      case "reflectSelection": {
        if (c.kind === "rotateSelection" && !c.pivot.every((n) => Number.isSafeInteger(n * 2)))
          invalid(file, path, "rotation pivot must use half cells");
        const frame =
          c.kind === "moveSelection"
            ? { basis: identity, offset: c.by }
            : c.kind === "rotateSelection"
              ? rotation(c.axis, c.turns, c.pivot)
              : reflection(c.axis, c.plane);
        if (frame.offset.some((n) => !Number.isInteger(n)))
          invalid(file, path, "fractional selection transform");
        if (!c.copy) for (let i = 0; i < cells.length; i++) if (selected[i]) cut(i);
        for (let i = 0; i < cells.length; i++)
          if (selected[i]) {
            const dest = transform(frame, voxelPoint(size, i), true);
            if (!inside(dest, size)) invalid(file, path, `destination ${dest} outside ${size}`);
            place(voxelIndex(size, dest), ownerAt(grid, i)!, cells[i]!);
          }
        break;
      }
      case "shell":
      case "shrink":
      case "grow": {
        const visited = frontier(grid, selected, c.thickness, c.kind === "grow", file, path);
        const swatch = c.kind === "grow" ? color(c.color) : 0;
        for (let i = 0; i < cells.length; i++) {
          if (c.kind === "grow") {
            if (visited[i] && !selected[i]) place(i, c.part, swatch);
          } else if (selected[i] && !!visited[i] === (c.kind === "shrink")) cut(i);
        }
        break;
      }
      case "clean": {
        const { labels, counts } = voxelComponents(grid);
        const kept = new Uint8Array(counts.length);
        for (let i = 0; i < cells.length; i++) if (!selected[i]) kept[labels[i]!] = 1;
        for (let i = 0; i < cells.length; i++)
          if (selected[i] && !kept[labels[i]!] && counts[labels[i]!]! < c.below) cut(i);
        break;
      }
      case "intersect": {
        const mask = maskCells(size, { shape: c.shape }, file, path + "/shape");
        for (let i = 0; i < cells.length; i++) if (selected[i] && !mask[i]) cut(i);
        break;
      }
      case "cut":
        for (let i = 0; i < cells.length; i++) if (selected[i]) cut(i);
        break;
      case "paint": {
        const swatch = color(c.color);
        for (let i = 0; i < cells.length; i++) if (selected[i]) colors[i] = swatch;
        break;
      }
      case "remap": {
        const mapping = Array.from({ length: grid.swatches.length + 1 }, (_, i) => i);
        for (const [id, to] of Object.entries(c.mapping)) mapping[color(id)] = color(to);
        for (let i = 0; i < cells.length; i++) if (selected[i]) colors[i] = mapping[cells[i]!]!;
        break;
      }
      case "bands":
      case "checker": {
        const palette = c.colors.map(color),
          bounds = voxelBounds(size, selected);
        if (!palette.length) invalid(file, path, "expected at least one color");
        if (!bounds) break;
        for (let i = 0; i < cells.length; i++)
          if (selected[i]) {
            const p = voxelPoint(size, i);
            if (c.kind === "checker") {
              const [x, y, z] = subtract(p, c.origin);
              colors[i] = palette[(x + y + z) & 1]!;
            } else {
              const a = axisIndex[c.axis];
              colors[i] =
                palette[
                  Math.floor(
                    ((p[a] - bounds.min[a]) * palette.length) / (bounds.max[a] - bounds.min[a]),
                  )
                ]!;
            }
          }
      }
    }
  }
  return record(grid, colors, owners, ids, partIds, additions, file, path, charge);
}

// Record cuts before additions. Inverse transforms keep strokes attached to their authored parts.
function record(
  grid: VoxelGrid,
  colors: Uint8Array,
  owners: Uint16Array,
  ids: Map<string, number>,
  partIds: number[],
  additions: Map<string, Mask>,
  file: string,
  path: string,
  charge: Charge,
) {
  const { cells, doc } = grid;
  const frames = transforms(doc, file);
  const local = new Map<string, Transform>();
  for (const [id, frame] of frames) local.set(id, inverse(frame));
  const strokes = new Map<string, Stroke>();
  let runCount = 0;
  const labels = new Uint16Array(cells.length);
  for (const action of ["cut", "add", "paint"] as const) {
    labels.fill(0);
    const groups: Stroke[] = [];
    const indices = new Map<string, number>();
    for (let i = 0; i < cells.length; i++) {
      const original = partIds[grid.owners[i]!]!;
      const next = owners[i]!;
      if (action === "cut" && (!original || original === next)) continue;
      if (action === "add" && (!next || original === next)) continue;
      if (action === "paint" && (original !== next || colors[i] === cells[i])) continue;
      const target = doc.order[(action === "cut" ? original : next) - 1]!;
      const part = action === "paint" ? grid.operations[grid.writers[i]! - 1]!.part : target;
      const color = action === "cut" ? undefined : grid.swatches[colors[i]! - 1];
      const key = [part, target, action, color].join("/");
      let label = indices.get(key);
      if (!label) {
        const stroke: Stroke = {
          part,
          target,
          action,
          color,
          runs: [],
          count: 0,
          min: [...doc.size],
          max: [...zero],
        };
        strokes.set(key, stroke);
        label = groups.push(stroke);
        indices.set(key, label);
        if (strokes.size + grid.operations.length > 4096)
          invalid(file, path, "generated strokes exceed 4096 operations");
      }
      labels[i] = label;
      const stroke = groups[label - 1]!;
      const p = voxelPoint(doc.size, i);
      stroke.count++;
      for (const a of axes) {
        stroke.min[a] = Math.min(stroke.min[a], p[a]);
        stroke.max[a] = Math.max(stroke.max[a], p[a] + 1);
      }
    }
    // A full box needs one shape even if its cross-section contains 65,536 rows.
    for (const stroke of groups) {
      const { part, color, min, max, count } = stroke;
      const original = action === "add" && color ? additions.get(color) : undefined;
      if (original) stroke.mask = original;
      else if (count === volume(subtract(max, min))) {
        const bounds = transformedBounds(local.get(part)!, { min, max });
        stroke.mask = { shape: { kind: "box", ...bounds } };
      }
    }
    if (groups.every((group) => group.mask)) continue;
    for (let i = 0; i < labels.length; i++)
      if (labels[i]) {
        const group = groups[labels[i]! - 1]!;
        if (group.mask) continue;
        const frame = local.get(group.part)!;
        const axis = (Math.abs(frame.basis[0]) - 1) as 0 | 1 | 2;
        const sign = Math.sign(frame.basis[0]);
        if (labels[neighbor(doc.size, i, axis, -sign)] === labels[i]) continue;
        const [x, y, z] = transform(frame, voxelPoint(doc.size, i), true);
        let end = x + 1;
        for (
          let j = neighbor(doc.size, i, axis, sign);
          labels[j] === labels[i];
          j = neighbor(doc.size, j, axis, sign)
        )
          end++;
        group.runs.push([z, y, x, end]);
        if (++runCount > 174763) invalid(file, path, "generated runs exceed 2 MiB");
      }
  }
  if (!strokes.size) return doc;
  const parts = { ...doc.parts };
  for (const { part, target, action, color, runs, mask } of strokes.values()) {
    runs.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
    const value = parts[part]!,
      ops = value.ops;
    const used = new Set(ops.map((op) => op.id));
    let n = ops.length + 1;
    while (used.has("stroke." + n)) n++;
    const op: VoxelOperation = {
      id: "stroke." + n,
      action,
      ...(mask ?? { shape: { kind: "runs", runs } }),
      ...(color && { color }),
      ...(part !== target && { target }),
    };
    parts[part] = { ...value, ops: [...ops, op] };
  }
  const result = readVoxel({ ...doc, parts }, file);
  const candidate = plan(result, file);
  charge(candidate.tests);
  const cuts = candidate.steps.some((step) => step.op.action === "cut")
    ? new Uint16Array(cells.length)
    : undefined;
  const evaluated = replay(result, candidate.steps, { cuts });
  const actual = [0, ...evaluated.operations.map((op) => ids.get(op.part)!)];
  for (let i = 0; i < cells.length; i++) {
    if (evaluated.cells[i] !== colors[i] || actual[evaluated.owners[i]!] !== owners[i]) {
      const ref = evaluated.operations[(evaluated.writers[i] || cuts?.[i] || 0) - 1];
      invalid(
        file,
        path,
        `edit at ${voxelPoint(doc.size, i)} blocked by ${ref ? ref.part + "/" + ref.id : "a later cut"}`,
      );
    }
  }
  return result;
}
