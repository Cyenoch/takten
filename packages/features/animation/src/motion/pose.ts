import { affine3D, type Affine3D } from "@takten/math";
import { stripRoot } from "../modelRoot";
import type { ModelBindingDoc } from "../modelData";
import { localPose } from "../modelCurves";
import { sampleMotionTrack } from "./curves";
import type {
  MotionDocument,
  MotionGrid,
  MotionPose,
  MotionRig,
  MotionTransform,
  MotionVector,
} from "./types";

export function matrixOf(t: MotionTransform): Affine3D {
  return affine3D.fromTRS(affine3D.identity(), localPose(t));
}

export function transformOf(m: Affine3D): MotionTransform {
  const { x, y, z, qx, qy, qz, qw, scaleX, scaleY, scaleZ } = affine3D.decompose(m);
  return { translation: [x, y, z], rotation: [qx, qy, qz, qw], scale: [scaleX, scaleY, scaleZ] };
}

export function motionOrder(rig: MotionRig): string[] {
  const nodes = rig.kind === "imported" ? rig.targets : rig.joints;
  const ordered = new Set<string>();
  for (const start of Object.keys(nodes).sort()) {
    const chain: string[] = [];
    let id: string | undefined = start;
    while (id !== undefined && !ordered.has(id)) {
      if (!Object.hasOwn(nodes, id)) throw new Error(start + ".parent: missing " + id);
      if (chain.includes(id)) throw new Error(start + ".parent: cycle at " + id);
      chain.push(id);
      id = nodes[id]!.parent;
    }
    for (const key of chain.reverse()) ordered.add(key);
  }
  return [...ordered];
}

function restPose(rig: MotionRig, order: string[], grid?: MotionGrid): MotionPose {
  const local: MotionPose["local"] = Object.create(null);
  const world: MotionPose["world"] = Object.create(null);
  for (const id of order) {
    if (rig.kind === "imported") {
      const { restLocal, parent } = rig.targets[id]!;
      local[id] = {
        translation: [...restLocal.translation],
        rotation: [...restLocal.rotation],
        scale: [...restLocal.scale],
        ...(restLocal.weights && { weights: [...restLocal.weights] }),
      };
      const m = matrixOf(restLocal);
      world[id] = parent ? affine3D.multiply(m, world[parent]!, m) : m;
    } else {
      if (!grid) throw new Error("Voxel poses require the model pivot and cellSize");
      const joint = rig.joints[id]!;
      const translation = joint.pivot.map(
        (v, i) => (v - grid.pivot[i]!) * grid.cellSize,
      ) as MotionVector;
      const m = matrixOf({
        translation,
        rotation: joint.rotation ?? [0, 0, 0, 1],
        scale: [1, 1, 1],
      });
      world[id] = m;
      if (joint.parent) {
        const inverse = affine3D.invert(affine3D.identity(), world[joint.parent]!);
        local[id] = transformOf(affine3D.multiply(inverse, inverse, m));
      } else local[id] = transformOf(m);
    }
  }
  return { local, world, sockets: Object.create(null) };
}

export function restMotion(
  rig: MotionRig,
  grid?: MotionGrid,
  sockets?: MotionDocument["sockets"],
): MotionPose {
  const pose = restPose(rig, motionOrder(rig), grid);
  return sockets ? placeSockets(pose, sockets) : pose;
}

export function sampleMotion(
  doc: MotionDocument,
  clipId: string,
  time: number,
  grid?: MotionGrid,
  extraction?: { policy: NonNullable<ModelBindingDoc["rootMotion"]>; initial: Affine3D },
  blend?: { pose: MotionPose; weight: number },
): MotionPose {
  if (!Object.hasOwn(doc.clips, clipId)) throw new Error("Missing clip " + clipId);
  const clip = doc.clips[clipId]!;
  if (!(time >= 0 && time <= clip.duration))
    throw new Error(clipId + ": time " + time + " outside clip");
  const order = motionOrder(doc.rig);
  const pose = restPose(doc.rig, order, grid);
  const nodes = doc.rig.kind === "imported" ? doc.rig.targets : doc.rig.joints;
  for (const track of clip.tracks) {
    Object.assign(pose.local[track.target]!, { [track.path]: sampleMotionTrack(track, time) });
  }
  for (const id of order) {
    const { parent } = nodes[id]!;
    const transform = pose.local[id]!;
    if (blend) {
      const next = blend.pose.local[id]!;
      const local = localPose(transform);
      const { x, y, z, qx, qy, qz, qw, scaleX, scaleY, scaleZ } = affine3D.interpolate(
        local,
        local,
        localPose(next),
        blend.weight,
      );
      transform.translation = [x, y, z];
      transform.rotation = [qx, qy, qz, qw];
      transform.scale = [scaleX, scaleY, scaleZ];
      if (transform.weights)
        transform.weights = transform.weights.map(
          (w, i) => w + (next.weights![i]! - w) * blend.weight,
        );
    }
    const m = matrixOf(transform);
    pose.world[id] = parent ? affine3D.multiply(m, pose.world[parent]!, m) : m;
    if (extraction?.policy.node === id) {
      stripRoot(m, extraction.initial, extraction.policy, clipId + "." + id);
      const local = parent
        ? affine3D.multiply(
            affine3D.identity(),
            affine3D.invert(affine3D.identity(), pose.world[parent]!),
            m,
          )
        : m;
      Object.assign(pose.local[id]!, transformOf(local));
    }
  }
  return placeSockets(pose, doc.sockets);
}

function placeSockets(pose: MotionPose, sockets: MotionDocument["sockets"]) {
  for (const [id, socket] of Object.entries(sockets)) {
    const offset = matrixOf({
      translation: socket.translation,
      rotation: socket.rotation ?? [0, 0, 0, 1],
      scale: [1, 1, 1],
    });
    pose.sockets[id] = affine3D.multiply(offset, pose.world[socket.target]!, offset);
  }
  return pose;
}
