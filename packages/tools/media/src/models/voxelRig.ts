import { motionOrder, restMotion, type MotionDocument } from "@takten/animation/motion";
import { affine3D } from "@takten/math";
import type { VoxelGrid } from "@takten/voxel";

export function bindVoxel(grid: VoxelGrid, { rig }: MotionDocument) {
  if (rig.kind === "imported") throw new Error("rig.kind: voxel motion requires parts or skeleton");
  const order = motionOrder(rig);
  if (
    rig.kind === "skeleton" &&
    (order.length > 128 || order.filter((id) => !rig.joints[id]!.parent).length !== 1)
  ) {
    throw new Error("rig.joints: expected one root and at most 128 joints");
  }
  const partitions = new Map<string, number>();
  for (const [part, target] of Object.entries(rig.bindings)) {
    if (!Object.hasOwn(grid.doc.parts, part)) throw new Error(`rig.bindings.${part}: unknown part`);
    const slot = order.indexOf(target);
    if (slot < 0) throw new Error(`rig.bindings.${part}: unknown target ${target}`);
    partitions.set(part, slot + 1);
  }
  if (rig.kind === "skeleton") {
    const used = new Set(grid.owners);
    for (const ref of used) {
      if (!ref) continue;
      const part = grid.operations[ref - 1]!.part;
      if (!partitions.has(part)) throw new Error(`rig.bindings.${part}: unbound geometric owner`);
    }
  }
  const rest = restMotion(rig, grid.doc);
  const joints = order.map((id) => ({
    id,
    parent: rig.joints[id]!.parent,
    local: rest.local[id]!,
    inverse: affine3D.invert(affine3D.identity(), rest.world[id]!),
  }));
  return { kind: rig.kind, partitions, joints };
}
export type VoxelBinding = ReturnType<typeof bindVoxel>;
