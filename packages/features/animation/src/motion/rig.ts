import { mapImported } from "./mapping";
import { motionOrder } from "./pose";
import type { MotionChange } from "./editing/changes";
import type {
  MotionDocument,
  MotionGrid,
  MotionRotation,
  MotionVector,
  VoxelMotionRig,
} from "./types";

export function get<T>(record: Record<string, T>, key: string): T {
  if (!Object.hasOwn(record, key)) throw new Error("Unknown ID " + key);
  return record[key]!;
}
export function insert<T>(record: Record<string, T>, key: string, value: T) {
  if (Object.hasOwn(record, key) || Object.hasOwn(Object.prototype, key))
    throw new Error("Duplicate or reserved ID " + key);
  record[key] = value;
}

export function reflectRotation(value: readonly number[], axis: number): MotionRotation {
  const [x, y, z, w] = value as MotionRotation;
  return [axis === 0 ? x : -x, axis === 1 ? y : -y, axis === 2 ? z : -z, w];
}

function subtree(rig: VoxelMotionRig, root: string) {
  const descendants = new Set([root]);
  for (const id of motionOrder(rig)) {
    const parent = rig.joints[id]!.parent;
    if (parent && descendants.has(parent)) descendants.add(id);
  }
  return descendants;
}

/** A half-cell snapped bilateral template. The caller supplies part assignments. */
export function bipedMotionRig(grid: MotionGrid & { size: readonly number[] }): VoxelMotionRig {
  const [width, height, depth] = grid.size;
  const center = width! / 2;
  const pivot = (x: number, y: number): MotionVector => [
    center + (Math.sign(x) * Math.round(Math.abs(x) * width! * 2)) / 2,
    Math.round(height! * y * 2) / 2,
    depth! / 2,
  ];
  const joints: VoxelMotionRig["joints"] = {
    hips: { pivot: pivot(0, 0.45) },
    body: { parent: "hips", pivot: pivot(0, 0.55) },
    head: { parent: "body", pivot: pivot(0, 0.8) },
  };
  for (const side of ["left", "right"]) {
    const sign = side === "left" ? 1 : -1;
    joints["shoulder." + side] = { parent: "body", pivot: pivot(sign * 0.2, 0.75) };
    joints["elbow." + side] = { parent: "shoulder." + side, pivot: pivot(sign * 0.3, 0.55) };
    joints["wrist." + side] = { parent: "elbow." + side, pivot: pivot(sign * 0.35, 0.35) };
    joints["hip." + side] = { parent: "hips", pivot: pivot(sign * 0.1, 0.45) };
    joints["knee." + side] = { parent: "hip." + side, pivot: pivot(sign * 0.1, 0.25) };
    joints["ankle." + side] = { parent: "knee." + side, pivot: pivot(sign * 0.1, 0.05) };
  }
  return { kind: "skeleton", joints, bindings: {} };
}

export function changeRig(doc: MotionDocument, change: Exclude<MotionChange, { clip: string }>) {
  const { rig, sockets } = doc;
  switch (change.kind) {
    case "setSocket": {
      const { kind: _, socket, ...data } = change;
      if (Object.hasOwn(Object.prototype, socket)) throw new Error("Reserved socket ID " + socket);
      sockets[socket] = data;
      return;
    }
    case "deleteSocket":
      get(sockets, change.socket);
      delete sockets[change.socket];
      return;
    case "rebind": {
      if (rig.kind !== "imported") throw new Error("Rebind requires an imported model");
      const sameSource = rig.digest === change.rig.digest;
      const supplied = change.rig.supplied;
      if (rig.supplied && !supplied)
        throw new Error("Reinspect the GLB to refresh supplied selectors");
      if (
        sameSource &&
        rig.supplied &&
        supplied &&
        (rig.supplied.length !== supplied.length ||
          rig.supplied.some((name, i) => name !== supplied[i]))
      )
        throw new Error("Supplied selectors changed for the same GLB digest");
      const required = [
        ...Object.keys(change.mapping),
        ...Object.values(sockets).map((socket) => socket.target),
        ...Object.values(doc.clips).flatMap((clip) => clip.tracks.map((track) => track.target)),
      ];
      const resolved = mapImported(rig, change.rig, {
        // A metadata refresh must also preserve authored IDs on presently unkeyed nodes.
        ...(sameSource && !Object.keys(change.mapping).length ? {} : { required }),
        mapping: change.mapping,
        rebind: true,
      });
      const map = new Map(Object.entries(resolved).map(([old, current]) => [current, old]));
      const targets: typeof rig.targets = Object.create(null);
      for (const [key, node] of Object.entries(change.rig.targets)) {
        insert(targets, map.get(key) ?? key, {
          ...node,
          ...(node.parent && { parent: map.get(node.parent) ?? node.parent }),
        });
      }
      doc.rig = { ...change.rig, targets };
      return;
    }
  }
  if (rig.kind === "imported") throw new Error("Imported rest transforms are read-only");
  const { joints, bindings } = rig;
  switch (change.kind) {
    case "setRig":
      doc.rig = change.rig;
      return;
    case "addJoint": {
      const { kind: _, joint, ...data } = change;
      insert(joints, joint, data);
      return;
    }
    case "bind":
      get(joints, change.joint);
      insert(bindings, change.part, change.joint);
      return;
    case "unbind":
      get(bindings, change.part);
      delete bindings[change.part];
      return;
    case "reassign":
      get(joints, change.joint);
      get(bindings, change.part);
      bindings[change.part] = change.joint;
      return;
  }
  const joint = get(joints, change.joint);
  switch (change.kind) {
    case "renameJoint":
      joint.label = change.label;
      break;
    case "deleteJoint":
      delete joints[change.joint];
      break;
    case "setPivot":
      joint.pivot = change.pivot;
      if (change.rotation) joint.rotation = change.rotation;
      break;
    case "reparent": {
      const affected = subtree(rig, change.joint);
      if (change.parent && affected.has(change.parent))
        throw new Error(change.joint + ": parent cycle");
      if (change.parent) get(joints, change.parent);
      if (
        !change.acceptKeyChanges &&
        Object.values(doc.clips).some((c) => c.tracks.some((t) => affected.has(t.target)))
      ) {
        throw new Error(change.joint + ": reparent affects keyed poses, review acceptKeyChanges");
      }
      // Pivots and axes are absolute. restMotion derives the new local from the parent inverse.
      if (change.parent) joint.parent = change.parent;
      else delete joint.parent;
      break;
    }
    case "mirrorSubtree": {
      const axis = ["x", "y", "z"].indexOf(change.axis);
      const selected = subtree(rig, change.joint);
      for (const id of selected) {
        const src = joints[id]!;
        const pivot: MotionVector = [...src.pivot];
        pivot[axis] = 2 * change.plane - pivot[axis]!;
        const parent = src.parent;
        insert(joints, get(change.pairs, id), {
          pivot,
          ...(parent && { parent: change.pairs[parent] ?? parent }),
          ...(src.rotation && { rotation: reflectRotation(src.rotation, axis) }),
        });
      }
      for (const [part, copy] of Object.entries(change.parts ?? {})) {
        const owner = get(bindings, part);
        if (!selected.has(owner)) throw new Error(part + ": outside mirrored subtree");
        insert(bindings, copy, get(change.pairs, owner));
      }
      break;
    }
  }
}
