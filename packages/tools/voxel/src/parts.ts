import { compareKeys, own } from "@takten/scene";
import {
  add,
  axes,
  axisIndex,
  compose,
  identity,
  inside,
  invalid,
  inverse,
  maskInfo,
  root,
  subtract,
  transform,
  transformedBounds,
  transforms,
  union,
  vector,
  visitMask,
  volume,
  voxelIndex,
  voxelPoint,
  zero,
  type Mask,
  type Transform,
  type Vector,
} from "./geometry";
import { creaseIds } from "./creases";
import { voxelRuns } from "./selection";
import { plan } from "./grid";
import type {
  VoxelAxis,
  VoxelBox,
  VoxelChange,
  VoxelDocument,
  VoxelOperation,
  VoxelPart,
  VoxelPoint,
  VoxelShape,
} from "./schema";

function moveShape(shape: VoxelShape, by: VoxelPoint): VoxelShape {
  switch (shape.kind) {
    case "point":
      return { ...shape, at: add(shape.at, by) };
    case "line":
      return { ...shape, from: add(shape.from, by), to: add(shape.to, by) };
    case "runs":
      return {
        ...shape,
        runs: shape.runs.map(([z, y, x, end]) => [z + by[2], y + by[1], x + by[0], end + by[0]]),
      };
    default:
      return { ...shape, min: add(shape.min, by), max: add(shape.max, by) };
  }
}
// Preserve the original copy count and planes so each occurrence stays editable.
export function localMask(
  { shape, repeat, mirror }: Mask,
  frame: Transform,
  file: string,
  path: string,
  charge: (n: number) => void,
): Mask {
  const names = ["x", "y", "z"] as const;
  const source = vector((a) => Math.abs(frame.basis[a]) - 1);
  const planes: Partial<Record<"x" | "y" | "z", number>> = {};
  for (const a of axes) {
    const plane = mirror?.[names[source[a]]!];
    if (plane !== undefined) planes[names[a]] = frame.offset[a] + Math.sign(frame.basis[a]) * plane;
  }
  let local: VoxelShape;
  if (frame.basis.every((n, i) => n === i + 1)) local = moveShape(shape, frame.offset);
  else if ("min" in shape) {
    const box = transformedBounds(frame, shape);
    local =
      shape.kind === "cylinder"
        ? { ...shape, ...box, axis: names[source.indexOf(axisIndex[shape.axis])]! }
        : { ...shape, ...box };
  } else if (shape.kind === "point")
    local = { kind: "point", at: transform(frame, shape.at, true) };
  else {
    // Rasterize line ties in the drawing frame before permuting their axes.
    const { bounds } = maskInfo({ shape }, frame, file, path);
    const size = subtract(bounds.max, bounds.min);
    charge(volume(size));
    const cells = new Uint8Array(volume(size));
    visitMask({ shape }, frame, (x, y, z) => {
      cells[voxelIndex(size, subtract([x, y, z], bounds.min))] = 1;
    });
    local = moveShape({ kind: "runs", runs: voxelRuns(size, cells) }, bounds.min);
  }
  return {
    shape: local,
    ...(mirror && { mirror: planes }),
    ...(repeat && {
      repeat: {
        count: vector((a) => repeat.count[source[a]]!),
        stride: vector((a) => Math.sign(frame.basis[a]) * repeat.stride[source[a]]!),
      },
    }),
  };
}

function detach(
  ops: VoxelOperation[],
  index: number,
  at: VoxelPoint,
  id: string,
  file: string,
  path: string,
  charge: (n: number) => void,
) {
  const { repeat, mirror, ...base } = ops[index]!;
  maskInfo(ops[index]!, root, file, path);
  const count = repeat?.count ?? [1, 1, 1];
  const stride = repeat?.stride ?? zero;
  const planes = [mirror?.x, mirror?.y, mirror?.z];
  // The second half of each mirrored axis addresses reflected copies.
  const extent = vector((i) => count[i] * (planes[i] === undefined ? 1 : 2));
  const n = volume(extent);
  if (n < 2 || !inside(at, extent))
    invalid(file, path, `unknown pattern occurrence ${at}, expected an index within ${extent}`);
  if (n + ops.length - 1 > 4096 || n * JSON.stringify(base.shape).length > 2097152)
    invalid(file, path, "detached pattern exceeds operation or source limit");
  const used = new Set(ops.map((op) => op.id));
  if (used.has(id)) invalid(file, path, `duplicate operation ID ${id}`);
  used.add(id);
  let suffix = 1;
  function nextId() {
    let key: string;
    do key = base.id.slice(0, 58) + "." + suffix++;
    while (used.has(key));
    used.add(key);
    return key;
  }
  const chosen = voxelIndex(extent, at);
  const original = chosen === 0 ? 1 : 0;
  const expanded: VoxelOperation[] = [];
  let bytes = 0;
  for (let i = 0; i < n; i++) {
    const position = voxelPoint(extent, i);
    const basis = vector((a) => (position[a] < count[a] ? a + 1 : -(a + 1)));
    const offset = vector((a) => {
      const delta = (position[a] % count[a]) * stride[a];
      return basis[a] > 0 ? delta : 2 * planes[a]! - delta;
    });
    const key = i === chosen ? id : i === original ? base.id : nextId();
    const { shape } = localMask({ shape: base.shape }, { basis, offset }, file, path, charge);
    const op = { ...base, id: key, shape };
    bytes += JSON.stringify(op).length;
    if (bytes > 2097152) invalid(file, path, "detached pattern exceeds 2 MiB");
    expanded.push(op);
  }
  ops.splice(index, 1, ...expanded);
}
export function rotation(axis: VoxelAxis, turns: number, pivot: VoxelPoint): Transform {
  const a = axisIndex[axis],
    u = (a + 1) % 3,
    v = (a + 2) % 3;
  const basis: Vector = [...identity];
  for (let n = 0; n < ((turns % 4) + 4) % 4; n++) {
    const prev = basis[u]!;
    basis[u] = -basis[v]!;
    basis[v] = prev;
  }
  return { basis, offset: subtract(pivot, transform({ basis, offset: zero }, pivot)) };
}
export function reflection(axis: VoxelAxis, plane: number): Transform {
  const a = axisIndex[axis];
  return {
    basis: vector((i) => (i === a ? -1 : 1) * (i + 1)),
    offset: vector((i) => (i === a ? 2 * plane : 0)),
  };
}
function partBounds(doc: VoxelDocument, file: string) {
  const boxes = new Map<string, VoxelBox>();
  for (const { part, bounds } of plan(doc, file).steps)
    boxes.set(part, union(boxes.get(part), bounds));
  for (const id of [...doc.order].reverse()) {
    const parent = doc.parts[id]!.parent,
      box = boxes.get(id);
    if (parent && box) boxes.set(parent, union(boxes.get(parent), box));
  }
  return boxes;
}
export function trim(doc: VoxelDocument, margin: number, file: string, path: string) {
  if (margin < 0) invalid(file, path, "expected a nonnegative margin");
  let extents: VoxelBox = {
    min: vector((i) => Math.floor(doc.pivot[i])),
    max: vector((i) => Math.ceil(doc.pivot[i])),
  };
  for (const box of [
    ...partBounds(doc, file).values(),
    ...(doc.delivery.clearances ?? []),
    ...(doc.delivery.fitRegions ?? []),
  ])
    extents = union(extents, box);
  const by = vector((i) => margin - extents.min[i]);
  const size = vector((i) => Math.max(1, extents.max[i] + by[i] + margin));
  const parts = { ...doc.parts };
  for (const id of doc.order) {
    const part = parts[id]!;
    if (!part.parent) parts[id] = { ...part, offset: add(part.offset ?? zero, by) };
  }
  const shift = (box: VoxelBox) => ({ min: add(box.min, by), max: add(box.max, by) });
  const { clearances, fitRegions } = doc.delivery;
  const document = {
    ...doc,
    size,
    parts,
    pivot: add(doc.pivot, by),
    delivery: {
      ...doc.delivery,
      ...(clearances && { clearances: clearances.map(shift) }),
      ...(fitRegions && { fitRegions: fitRegions.map(shift) }),
    },
  };
  return { document, by };
}
type PartChange = Extract<
  VoxelChange,
  {
    kind:
      | "insertPart"
      | "insert"
      | "replace"
      | "remove"
      | "reorder"
      | "rename"
      | "reparent"
      | "duplicate"
      | "detach"
      | "move"
      | "rotate"
      | "reflect"
      | "align"
      | "distribute"
      | "lock";
  }
>;
export function changePart(
  doc: VoxelDocument,
  c: PartChange,
  file: string,
  path: string,
  charge: (n: number) => void,
): VoxelDocument {
  const order = [...doc.order],
    parts = { ...doc.parts };
  let frames: ReturnType<typeof transforms> | undefined;
  function position(keys: readonly string[], id?: string) {
    if (id === undefined) return keys.length;
    const n = keys.indexOf(id);
    if (n < 0) invalid(file, path, `unknown ID ${id}, choose ${keys.join(", ")}`);
    return n;
  }
  function insert(id: string, value: VoxelPart, before?: string) {
    if (own(parts, id)) invalid(file, path, `duplicate part ${id}`);
    order.splice(position(order, before), 0, id);
    parts[id] = value;
  }
  function place(id: string, change: Transform, parent = parts[id]!.parent) {
    frames ??= transforms(doc, file);
    const basis = parent ? frames.get(parent) : root;
    if (!basis) invalid(file, path, `unknown parent ${parent}`);
    const local = compose(inverse(basis), compose(change, frames.get(id)!));
    if (local.offset.some((n) => !Number.isInteger(n)))
      invalid(file, path, `fractional transform ${local.offset}`);
    parts[id] = { ...parts[id]!, ...local };
  }
  if (c.kind === "distribute" || c.kind === "align") {
    const a = axisIndex[c.axis],
      boxes = partBounds(doc, file);
    function bounds(id: string) {
      const box = boxes.get(id);
      if (!box) invalid(file, path, `unknown or empty part ${id}`);
      return box;
    }
    function translate(id: string, delta: number) {
      place(id, { basis: identity, offset: vector((i) => (i === a ? delta : 0)) });
    }
    if (c.kind === "align") {
      function anchor(id: string, which: "min" | "max" | "center") {
        const box = bounds(id);
        return which === "center" ? (box.min[a] + box.max[a]) / 2 : box[which][a];
      }
      const target =
        typeof c.target === "number" ? c.target : anchor(c.target.part, c.target.anchor);
      translate(c.part, target + (c.gap ?? 0) - anchor(c.part, c.anchor));
    } else {
      const ids = [...c.parts].sort(
        (x, y) => bounds(x).min[a] - bounds(y).min[a] || compareKeys(x, y),
      );
      if (ids.length < 3 || ids.length > 512 || new Set(ids).size !== ids.length)
        invalid(file, path, "expected 3..512 distinct parts");
      const spans = ids.map(bounds);
      let free = 0;
      for (let i = 1; i < ids.length; i++) {
        const gap = spans[i]!.min[a] - spans[i - 1]!.max[a];
        if (gap < 0) invalid(file, path, `overlapping parts ${ids[i - 1]}, ${ids[i]}`);
        free += gap;
      }
      const gaps = ids.length - 1;
      let cursor = spans[0]!.max[a];
      for (let i = 1; i < gaps; i++) {
        cursor += Math.floor(free / gaps) + Number(i <= free % gaps);
        const box = spans[i]!;
        translate(ids[i]!, cursor - box.min[a]);
        cursor += box.max[a] - box.min[a];
      }
    }
    return { ...doc, parts };
  }
  const part = parts[c.part]!;
  switch (c.kind) {
    case "insertPart":
      insert(c.part, { ...c.value, ops: c.value?.ops ?? [] }, c.before);
      break;
    case "lock":
      parts[c.part] = { ...part, locked: c.locked };
      break;
    case "rename":
      parts[c.part] = { ...part, label: c.label };
      break;
    case "move":
      place(c.part, { basis: identity, offset: c.by });
      break;
    case "rotate":
      if (!c.pivot.every((n) => Number.isSafeInteger(n * 2)))
        invalid(file, path, "rotation pivot must use half cells");
      place(c.part, rotation(c.axis, c.turns, c.pivot));
      break;
    case "reflect":
      place(c.part, reflection(c.axis, c.plane));
      break;
    case "reparent": {
      place(c.part, root, c.parent ?? "");
      const value = { ...parts[c.part]! };
      if (c.parent) value.parent = c.parent;
      else delete value.parent;
      parts[c.part] = value;
      break;
    }
    case "duplicate": {
      const copies = new Map([[c.part, c.id]]);
      const nextCrease = creaseIds(doc);
      const creaseCopies = new Map<string, string>();
      for (const id of doc.order) {
        const src = doc.parts[id]!;
        if (src.parent && copies.has(src.parent)) copies.set(id, c.id + "." + id);
        const key = copies.get(id);
        if (!key) continue;
        const ops = src.ops.map((op) =>
          op.target && copies.has(op.target) ? { ...op, target: copies.get(op.target)! } : op,
        );
        const creases = src.creases?.map((crease) => {
          const id = creaseCopies.get(crease.id) ?? nextCrease();
          creaseCopies.set(crease.id, id);
          return { ...crease, id };
        });
        insert(key, {
          ...src,
          ...(creases && { creases }),
          ops,
          ...(src.parent && { parent: copies.get(src.parent) ?? src.parent }),
        });
      }
      if (c.by) {
        const frames = transforms(doc, file);
        const parent = part.parent ? frames.get(part.parent)! : root;
        const delta = transform({ ...inverse(parent), offset: zero }, c.by);
        parts[c.id] = { ...parts[c.id]!, offset: add(part.offset ?? zero, delta) };
      }
      break;
    }
    default: {
      if ((c.kind === "remove" || c.kind === "reorder") && !c.op) {
        order.splice(position(order, c.part), 1);
        if (c.kind === "remove") delete parts[c.part];
        else order.splice(position(order, c.before), 0, c.part);
        break;
      }
      const ops = [...part.ops],
        keys = () => ops.map((o) => o.id);
      if (c.kind === "insert") ops.splice(position(keys(), c.before), 0, c.op);
      else if (c.kind === "replace") ops[position(keys(), c.op.id)] = c.op;
      else if (c.kind === "detach")
        detach(ops, position(keys(), c.op), c.index, c.id, file, path, charge);
      else {
        const [op] = ops.splice(position(keys(), c.op), 1);
        if (c.kind === "reorder") ops.splice(position(keys(), c.before), 0, op!);
      }
      parts[c.part] = { ...part, ops };
    }
  }
  return { ...doc, parts, order };
}
