import { affine3D, type Vec3 } from "@takten/math";
import { localPose } from "../modelCurves";
import { solveModelControls, type ModelControl3D } from "../modelIk";
import type { MotionChange } from "./editing/changes";
import { matrixOf, motionOrder, restMotion, sampleMotion, transformOf } from "./pose";
import { get, reflectRotation } from "./rig";
import { setKey } from "./tracks";
import type { MotionDocument, MotionGrid, MotionVector } from "./types";

const vec = ([x, y, z]: MotionVector): Vec3 => ({ x, y, z });

export function solvePose(
  doc: MotionDocument,
  change: Extract<MotionChange, { kind: "reach" | "aim" }>,
  grid?: MotionGrid,
) {
  const clip = get(doc.clips, change.clip);
  const { rig } = doc;
  const order = motionOrder(rig).filter(
    (id) => rig.kind !== "imported" || rig.targets[id]!.scenes.includes(clip.scene),
  );
  const targets = rig.kind === "imported" ? rig.targets : rig.joints;
  const rest = restMotion(rig, grid);
  const pose = sampleMotion(doc, change.clip, change.time, grid);
  const nodes = order.map((id, index) => {
    const parent = targets[id]!.parent;
    return { id, index, parent: parent ? order.indexOf(parent) : -1, ...rest.local[id]! };
  });
  const control: ModelControl3D =
    change.kind === "reach"
      ? {
          ...change,
          target: vec(change.target),
          pole: vec(change.pole),
          offset: change.offset && vec(change.offset),
        }
      : { ...change, target: vec(change.target), forward: vec(change.forward), up: vec(change.up) };
  const locals = order.map((id) => localPose(pose.local[id]!));
  const result = solveModelControls({ name: clip.scene, nodes }, locals, [control])[0]!;
  const ids = change.kind === "reach" ? [change.start, change.middle] : [change.node];
  if (change.kind === "aim" && !result.reachable && result.residual === 0) {
    throw new Error(change.node + ": aim target coincides with its pivot at " + change.time);
  }
  if (!Number.isFinite(result.residual) || result.residual > change.maxResidual) {
    throw new Error(
      ids.join(", ") +
        ": " +
        change.kind +
        " residual " +
        result.residual +
        " at " +
        change.time +
        " exceeds target tolerance " +
        change.maxResidual,
    );
  }
  const rotations = ids.map((target) => {
    const { qx, qy, qz, qw } = locals[order.indexOf(target)]!;
    const value = [qx, qy, qz, qw];
    setKey(clip, target, "rotation", { time: change.time, value });
    return { target, value };
  });
  return { ...result, rotations, clip: change.clip, time: change.time };
}

export function keyPose(
  doc: MotionDocument,
  change: Extract<MotionChange, { kind: "setKey" | "copyPose" | "mirrorPose" | "resetPose" }>,
  grid?: MotionGrid,
) {
  const clip = get(doc.clips, change.clip);
  const { time } = change;
  if (change.kind === "setKey") {
    const { target, path, inTangent, outTangent } = change;
    let value = change.value;
    if (change.space === "model") {
      if (path === "weights" || inTangent || outTangent)
        throw new Error(target + ": use local space for morphs and tangents");
      if (value.length !== (path === "rotation" ? 4 : 3))
        throw new Error(target + "." + path + ": incorrect dimensions");
      const pose = sampleMotion(doc, change.clip, time, grid);
      const parent = get<{ parent?: string }>(
        doc.rig.kind === "imported" ? doc.rig.targets : doc.rig.joints,
        target,
      ).parent;
      if (parent) {
        const inverse = affine3D.invert(affine3D.identity(), pose.world[parent]!);
        if (path === "translation") {
          const point = affine3D.transformPoint(
            { x: 0, y: 0, z: 0 },
            inverse,
            vec(value as MotionVector),
          );
          value = [point.x, point.y, point.z];
        } else {
          const desired = matrixOf({ ...transformOf(pose.world[target]!), [path]: value });
          value = transformOf(affine3D.multiply(desired, inverse, desired))[path];
        }
      }
    }
    setKey(
      clip,
      target,
      path,
      { time, value, ...(inTangent && { inTangent }), ...(outTangent && { outTangent }) },
      change.interpolation,
    );
    return;
  }
  const source =
    change.kind === "resetPose"
      ? restMotion(doc.rig, grid)
      : change.kind === "copyPose"
        ? sampleMotion(doc, change.fromClip, change.fromTime, grid)
        : sampleMotion(doc, change.clip, time, grid);
  for (const id of change.targets) {
    const target =
      change.kind === "mirrorPose"
        ? get(change.pairs, id)
        : change.kind === "copyPose"
          ? (change.mapping?.[id] ?? id)
          : id;
    const local = get(source.local, id);
    for (const path of change.paths ?? (["translation", "rotation", "scale"] as const)) {
      const property = local[path];
      if (!property) throw new Error(id + ": missing " + path);
      let value = [...property];
      if (change.kind === "mirrorPose") {
        const axis = ["x", "y", "z"].indexOf(change.axis);
        if (path === "rotation") value = reflectRotation(value, axis);
        if (path === "translation") value[axis] = -value[axis]!;
      }
      setKey(clip, target, path, { time, value });
    }
  }
}
