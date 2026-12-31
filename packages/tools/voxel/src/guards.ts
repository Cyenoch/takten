import { dataEqual as same } from "@takten/commands";
import { own } from "@takten/scene";
import { voxelCreases } from "./creases";
import { validateGuards } from "./document";
import {
  axes,
  inside,
  invalid,
  transforms,
  vector,
  voxelIndex,
  voxelPoint,
  zero,
  type Vector,
} from "./geometry";
import { evaluateVoxel } from "./grid";
import { faceMask, voxelFaces } from "./topology";
import type { VoxelBox, VoxelDocument, VoxelGrid, VoxelGuards, VoxelPoint } from "./schema";

function geometryChanged(a: VoxelDocument, b: VoxelDocument) {
  return !same(a.size, b.size) || !same(a.pivot, b.pivot) || a.cellSize !== b.cellSize;
}
function masks(grid: VoxelGrid, size: VoxelPoint, axis: number) {
  const u = (axis + 1) % 3,
    v = (axis + 2) % 3;
  const mask = new Uint8Array(size[u]! * size[v]!);
  for (let i = 0; i < grid.cells.length; i++)
    if (grid.cells[i]) {
      const p = voxelPoint(grid.doc.size, i);
      mask[p[u]! + size[u]! * p[v]!] = 1;
    }
  return mask;
}
const viewAxis = { front: 2, back: 2, side: 0, left: 0, top: 1, bottom: 1 };
function changedMask(a: VoxelGrid, b: VoxelGrid, size: VoxelPoint, axis: number) {
  const left = masks(a, size, axis),
    right = masks(b, size, axis);
  return left.reduce((count, value, i) => count + Number(value !== right[i]), 0);
}

/** A contact paints the adjacent exposed faces, never a face parallel to the cut. */
function visibleCreases(grid: VoxelGrid, i: number, contacts: Uint8Array | undefined) {
  const edges = contacts?.[i];
  if (!edges) return 0;
  const faces = faceMask(grid, i);
  let pattern = 0;
  for (const axis of axes) {
    const pair = 3 << (2 * axis);
    const exposed = faces & pair;
    const marks = edges & ~pair;
    if (exposed && marks) pattern |= (exposed << 6) | marks;
  }
  return pattern;
}

function diff(a: VoxelGrid, b: VoxelGrid, guards: VoxelGuards, protect: Set<string>) {
  const size = vector((i) => Math.max(a.doc.size[i], b.doc.size[i]));
  const equal = same(a.doc.size, b.doc.size);
  // A palette or operation insertion can renumber every subsequent reference.
  const refs = new Map(b.operations.map((op, i) => [op.part + "/" + op.id, i + 1]));
  const equivalentOp = [0, ...a.operations.map((op) => refs.get(op.part + "/" + op.id) ?? -1)];
  const equivalentColor = [
    0,
    ...a.swatches.map((id) =>
      same(a.doc.palette[id], b.doc.palette[id]) ? b.swatches.indexOf(id) + 1 : -1,
    ),
  ];
  const min: Vector = [...size],
    max: Vector = [...zero];
  const edits = {
    added: 0,
    removed: 0,
    recolored: 0,
    creaseChanged: 0,
    ownershipChanged: 0,
    writerChanged: 0,
    outsideAllowed: 0,
    protectedChanges: 0,
  };
  let firstOutside: VoxelPoint | undefined, firstProtected: VoxelPoint | undefined;
  const protectedRefs = (g: VoxelGrid) => [
    false,
    ...g.operations.map((op) => protect.has(op.part)),
  ];
  const pa = protectedRefs(a),
    pb = protectedRefs(b);
  const before = voxelCreases(a);
  const after = voxelCreases(b);
  for (let i = 0; i < size[0] * size[1] * size[2]; i++) {
    const p = equal ? undefined : voxelPoint(size, i);
    const x = p ? (inside(p, a.doc.size) ? voxelIndex(a.doc.size, p) : -1) : i;
    const y = p ? (inside(p, b.doc.size) ? voxelIndex(b.doc.size, p) : -1) : i;
    const ca = a.cells[x] ?? 0,
      cb = b.cells[y] ?? 0;
    if (!ca && !cb) continue;
    const oa = a.owners[x] ?? 0,
      ob = b.owners[y] ?? 0,
      wa = a.writers[x] ?? 0,
      wb = b.writers[y] ?? 0;
    const recolored = !!ca && !!cb && equivalentColor[ca] !== cb;
    const changedOwner = equivalentOp[oa] !== ob,
      changedWriter = equivalentOp[wa] !== wb;
    const creaseChanged =
      !!ca && !!cb && visibleCreases(a, x, before) !== visibleCreases(b, y, after);
    const changed = !ca || !cb || recolored || changedOwner || changedWriter || creaseChanged;
    if (protect.size && (pa[oa] || pa[wa] || pb[ob] || pb[wb])) {
      if (changed || faceMask(a, x) !== faceMask(b, y)) {
        edits.protectedChanges++;
        firstProtected ??= voxelPoint(size, i);
      }
    }
    if (!changed) continue;
    if (!ca) edits.added++;
    else if (!cb) edits.removed++;
    else {
      if (recolored) edits.recolored++;
      if (creaseChanged) edits.creaseChanged++;
      if (changedOwner) edits.ownershipChanged++;
      if (changedWriter) edits.writerChanged++;
    }
    const at = p ?? voxelPoint(size, i);
    for (const axis of axes) {
      min[axis] = Math.min(min[axis], at[axis]);
      max[axis] = Math.max(max[axis], at[axis] + 1);
    }
    if (guards.within && !inside(at, guards.within.max, guards.within.min)) {
      edits.outsideAllowed++;
      firstOutside ??= at;
    }
  }
  const silhouetteChangedPixels: Record<string, number> = {};
  const masksByAxis = new Map<number, number>();
  for (const view of guards.preserveSilhouette ?? []) {
    const axis = viewAxis[view];
    const count = masksByAxis.get(axis) ?? changedMask(a, b, size, axis);
    masksByAxis.set(axis, count);
    silhouetteChangedPixels[view] = count;
  }
  const parts = [...new Set([...a.doc.order, ...b.doc.order])].filter(
    (id) => !same(own(a.doc.parts, id), own(b.doc.parts, id)),
  );
  const changedBounds: VoxelBox | undefined = max[0] ? { min, max } : undefined;
  return {
    ...edits,
    parts,
    changedBounds,
    firstOutside,
    firstProtected,
    silhouetteChangedPixels,
  };
}
export function voxelDiff(
  a: VoxelGrid,
  b: VoxelGrid,
  guards: VoxelGuards = { preserveSilhouette: ["front", "side", "top"] },
) {
  return diff(a, b, guards, new Set(guards.protectParts));
}

export function checkTransition(
  a: VoxelDocument,
  b: VoxelDocument,
  guards: VoxelGuards,
  file: string,
) {
  validateGuards(guards, b, file, "/guards");
  for (const id of guards.protectParts ?? [])
    if (!Object.hasOwn(a.parts, id))
      invalid(file, "/guards/protectParts", `unknown original part ${id}`);
  const protect = new Set(guards.protectParts);
  let unlocked = false;
  for (const id of a.lockedSwatches ?? []) {
    if (!same(a.palette[id], own(b.palette, id)))
      invalid(file, "/palette/" + id, `locked swatch ${id}`);
    if (!b.lockedSwatches?.includes(id)) unlocked = true;
  }
  const adjusted = { ...b.parts };
  for (const id of a.order)
    if (a.parts[id]!.locked) {
      const part = own(b.parts, id);
      if (part && !part.locked) {
        unlocked = true;
        adjusted[id] = { ...part, locked: true };
      } else protect.add(id);
    }
  if (
    unlocked &&
    !same({ ...a, lockedSwatches: [] }, { ...b, parts: adjusted, lockedSwatches: [] })
  )
    invalid(file, "/guards", "unlock in a separate edit");
  const compare = !!(protect.size || guards.within || guards.preserveSilhouette?.length);
  if (!compare && !guards.contacts?.length && !guards.clearances?.length) return;
  if (geometryChanged(a, b))
    invalid(file, "/guards", "spatial protection requires the same grid, scale and pivot");
  if (protect.size) {
    const before = transforms(a, file),
      after = transforms(b, file);
    for (const id of protect) {
      const original = a.parts[id]!;
      const next = own(b.parts, id);
      if (
        !next ||
        !same({ ...original, locked: false }, { ...next, locked: false }) ||
        !same(before.get(id), after.get(id))
      )
        invalid(file, "/parts/" + id, `protected part ${id} changed recipe or resolved transform`);
      for (const op of original.ops)
        if (op.color && !same(a.palette[op.color], b.palette[op.color]))
          invalid(file, "/palette/" + op.color, `protected part ${id} uses ${op.color}`);
    }
  }
  const grid = evaluateVoxel(b);
  if (compare) {
    const result = diff(evaluateVoxel(a), grid, guards, protect);
    if (result.outsideAllowed)
      invalid(
        file,
        "/guards/within",
        `${result.outsideAllowed} changes outside allowed bounds, first at ${result.firstOutside}`,
      );
    if (result.protectedChanges)
      invalid(
        file,
        "/guards/protectParts",
        `${result.protectedChanges} protected cells or faces changed, first at ${result.firstProtected}`,
      );
    for (const [view, n] of Object.entries(result.silhouetteChangedPixels))
      if (n)
        invalid(file, "/guards/preserveSilhouette", `${view} silhouette changed by ${n} pixels`);
  }
  if (guards.contacts?.length) {
    const { contacts } = voxelFaces(grid);
    for (const { a, b, minFaces } of guards.contacts) {
      const actual =
        contacts.find((pair) => (pair.a === a && pair.b === b) || (pair.b === a && pair.a === b))
          ?.faces ?? 0;
      if (actual < minFaces)
        invalid(
          file,
          "/guards/contacts",
          `${a} and ${b} need ${minFaces} shared faces, found ${actual}`,
        );
    }
  }
  let visits =
    grid.cells.length *
    ((compare ? 1 : 0) +
      (guards.contacts?.length ? 3 : 0) +
      2 * new Set(guards.preserveSilhouette?.map((v) => viewAxis[v])).size);
  for (const { min, max } of guards.clearances ?? []) {
    visits += (max[0] - min[0]) * (max[1] - min[1]) * (max[2] - min[2]);
    if (visits > 2 ** 25) invalid(file, "/guards/clearances", "exceeds 33554432 cell visits");
    let first: VoxelPoint | undefined,
      count = 0;
    for (let z = min[2]; z < max[2]; z++)
      for (let y = min[1]; y < max[1]; y++)
        for (let x = min[0]; x < max[0]; x++) {
          if (grid.cells[voxelIndex(b.size, [x, y, z])]) {
            count++;
            first ??= [x, y, z];
          }
        }
    if (count)
      invalid(
        file,
        "/guards/clearances",
        `expected empty, found ${count} solid cells, first at ${first}`,
      );
  }
}
