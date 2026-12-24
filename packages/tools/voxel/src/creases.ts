import { axes, axisIndex, maxVoxelAxis, root, transforms, type Transform } from "./geometry";
import type { VoxelAxis, VoxelCrease, VoxelDocument, VoxelGrid } from "./schema";

/** A cut has one ID shared by the two pieces. Copies allocate a fresh set of IDs. */
export function creaseIds(doc: VoxelDocument) {
  const used = new Set<string>();
  for (const part of doc.order) for (const { id } of doc.parts[part]!.creases ?? []) used.add(id);
  let n = 0;
  return () => {
    let id: string;
    do id = "cut." + ++n;
    while (used.has(id));
    return id;
  };
}

/** Store the boundary on each band in its local frame, including reflected frames. */
export function bandCreases(
  axis: VoxelAxis,
  cuts: readonly number[],
  id: (index: number) => string,
  frame: Transform = root,
) {
  const a = axisIndex[axis];
  const basis = frame.basis[a];
  const local = (["x", "y", "z"] as const)[Math.abs(basis) - 1]!;
  const bands: VoxelCrease[][] = Array.from({ length: cuts.length + 1 }, () => []);
  for (const [i, cut] of cuts.entries()) {
    const crease = { id: id(i), axis: local, plane: (cut - frame.offset[a]) * Math.sign(basis) };
    bands[i]!.push({ ...crease, normal: basis > 0 ? 1 : -1 });
    bands[i + 1]!.push({ ...crease, normal: basis > 0 ? -1 : 1 });
  }
  return bands;
}

/** One texel on each side of a contact. The cell center keeps its authored color. */
export const voxelCrease = { resolution: 7, shade: 0.52 } as const;

/** Each axis uses two bits, positive then negative, as in faceMask. */
export function voxelCreases(grid: VoxelGrid) {
  const { doc, operations, cells, owners } = grid;
  if (!doc.order.some((id) => doc.parts[id]!.creases)) return;
  const frames = transforms(doc, "voxel");
  const planes = new Map<string, Map<number, VoxelCrease>>();
  for (const part of doc.order) {
    const creases = doc.parts[part]!.creases;
    if (!creases) continue;
    const { basis, offset } = frames.get(part)!;
    const keys = new Map<number, VoxelCrease>();
    for (const crease of creases) {
      const { axis, plane, normal } = crease;
      const a = axes.find((a) => Math.abs(basis[a]) === axisIndex[axis] + 1)!;
      const at = offset[a] + Math.sign(basis[a]) * plane;
      // A signed key encodes the outward face in model space. Preserve the
      // local normal as well, since a reflected sibling can face its own side.
      const direction = Math.sign(basis[a]) * normal;
      if (at > 0 && at < doc.size[a]) keys.set(direction * (a * maxVoxelAxis + at), crease);
    }
    planes.set(part, keys);
  }
  const tags = operations.map(({ part }) => planes.get(part));
  const strides = [1, doc.size[0], doc.size[0] * doc.size[1]] as const;
  const mask = new Uint8Array(cells.length);
  for (let i = 0; i < cells.length; i++) {
    if (!cells[i]) continue;
    const here = tags[owners[i]! - 1];
    if (!here) continue;
    for (const a of axes) {
      const stride = strides[a];
      const j = i + stride;
      if (!cells[j]) continue;
      const other = tags[owners[j]! - 1];
      if (!other || other === here) continue;
      const plane = (Math.floor(i / stride) % doc.size[a]) + 1;
      if (plane === doc.size[a]) continue;
      const key = a * maxVoxelAxis + plane;
      const left = here.get(key);
      const right = other.get(-key);
      if (left && right && left.id === right.id && left.normal !== right.normal) {
        mask[i]! |= 1 << (a * 2);
        mask[j]! |= 2 << (a * 2);
      }
    }
  }
  return mask;
}
