import { entitySlot, type EntityId, type World } from "@takten/ecs";
import { affine3D, type Vec3, type Pose3D } from "@takten/math";
import {
  Velocity3D,
  validateRigidPose3D,
  validateVelocity3D,
  type CharacterMotion3D,
} from "@takten/physics3d";
import { prepareTransform3D, Transform3D } from "@takten/transform";
import type { Assembly } from "./assembly";
import { Action, type Input, type Load } from "./requests";
import { zero, type Native } from "./native";
import { vector } from "./queries";

function apply(n: Native, handle: number, load: Load) {
  const value = n.vector(load.value);
  try {
    switch (load.action) {
      case Action.Force:
        n.bodies.rbAddForce(handle, value, true);
        break;
      case Action.Torque:
        n.bodies.rbAddTorque(handle, value, true);
        break;
      case Action.Wake:
        n.bodies.rbWakeUp(handle);
        break;
      case Action.Impulse:
        n.bodies.rbApplyImpulse(handle, value, true);
        break;
      case Action.PointImpulse: {
        const point = n.vector(load.point!);
        try {
          n.bodies.rbApplyImpulseAtPoint(handle, value, point, true);
        } finally {
          point.free();
        }
        break;
      }
    }
  } finally {
    value.free();
  }
}

export function applyInputs(n: Native, assembly: Assembly, commands: Map<EntityId, Input>) {
  const { bodies } = n;
  for (const [id, p] of assembly.placements) {
    const handle = n.bodyHandles.get(id)!;
    bodies.rbSetTranslation(handle, p.x, p.y, p.z, true);
    bodies.rbSetRotation(handle, p.qx, p.qy, p.qz, p.qw, true);
    if (commands.get(id)?.teleport?.clear) {
      const stopped = n.vector(zero);
      try {
        bodies.rbSetLinvel(handle, stopped, true);
        bodies.rbSetAngvel(handle, stopped, true);
      } finally {
        stopped.free();
      }
    }
  }
  for (const [id, command] of commands) {
    const handle = n.bodyHandles.get(id)!;
    for (const load of command.loads) apply(n, handle, load);
  }
  for (const { plan } of assembly.controllers) {
    for (const push of plan.pushes) {
      if (assembly.retired.has(push.collider) || n.owners.get(push.collider) !== push.body)
        continue;
      apply(n, n.bodyHandles.get(push.body)!, {
        action: Action.PointImpulse,
        value: push.impulse,
        point: push.point,
      });
    }
  }
}
export function targets(n: Native, assembly: Assembly, t: number) {
  for (const [id, { from, to }] of assembly.motions) {
    const handle = n.bodyHandles.get(id)!;
    const p = t === 1 ? to : affine3D.interpolate({ ...from }, from, to, t);
    n.bodies.rbSetNextKinematicTranslation(handle, p.x, p.y, p.z);
    n.bodies.rbSetNextKinematicRotation(handle, p.qx, p.qy, p.qz, p.qw);
  }
}
export function clearLoads(n: Native, commands: Map<EntityId, Input>) {
  for (const [id, command] of commands) {
    if (!command.loads.length) continue;
    const handle = n.bodyHandles.get(id)!;
    n.bodies.rbResetForces(handle, false);
    n.bodies.rbResetTorques(handle, false);
  }
}

function readMotion(n: Native, handle: number, id: EntityId) {
  const pose = n.pose(handle);
  validateRigidPose3D(pose, id);
  affine3D.normalizeRotation(pose);
  n.bodies.rbLinvel(handle, n.scratch);
  const linear = vector(n.scratch);
  n.bodies.rbAngvel(handle, n.scratch);
  const velocity = {
    ...linear,
    wx: n.scratch[0]!,
    wy: n.scratch[1]!,
    wz: n.scratch[2]!,
    sleeping: n.bodies.rbIsSleeping(handle),
  };
  validateVelocity3D(velocity, id);
  return { id, pose, velocity };
}

export function stage(world: World, n: Native, assembly: Assembly, commands: Map<EntityId, Input>) {
  const results: ReturnType<typeof readMotion>[] = [];
  const snaps: (() => void)[] = [];
  for (const [id, row] of assembly.tables.bodies.rows) {
    const teleport = commands.get(id)?.teleport;
    if (row.data.type === "fixed") {
      if (teleport) snaps.push(prepareTransform3D(world, id, teleport.pose));
      continue;
    }
    const result = readMotion(n, n.bodyHandles.get(id)!, id);
    if (teleport) snaps.push(prepareTransform3D(world, id, result.pose));
    results.push(result);
  }
  return { results, snaps };
}

export function publish(world: World, { results, snaps }: ReturnType<typeof stage>) {
  const poses = world.columns(Transform3D);
  const velocities = world.columns(Velocity3D);
  function poseAt(id: EntityId, p: Pose3D) {
    const slot = entitySlot(id);
    poses.x[slot] = p.x;
    poses.y[slot] = p.y;
    poses.z[slot] = p.z;
    poses.qx[slot] = p.qx;
    poses.qy[slot] = p.qy;
    poses.qz[slot] = p.qz;
    poses.qw[slot] = p.qw;
  }
  for (const { id, pose, velocity: v } of results) {
    poseAt(id, pose);
    const slot = entitySlot(id);
    velocities.x[slot] = v.x;
    velocities.y[slot] = v.y;
    velocities.z[slot] = v.z;
    velocities.wx[slot] = v.wx;
    velocities.wy[slot] = v.wy;
    velocities.wz[slot] = v.wz;
    velocities.sleeping[slot] = Number(v.sleeping);
  }
  for (const snap of snaps) snap();
}

function round(v: Vec3) {
  const x = Math.fround(v.x),
    y = Math.fround(v.y),
    z = Math.fround(v.z);
  if (!Number.isFinite(x + y + z)) throw new Error("[physics3d] nonfinite character motion");
  return Object.freeze({ x, y, z });
}
/** The published values and the next step's support frame have the exact image precision. */
export function motion(c: CharacterMotion3D): CharacterMotion3D {
  return Object.freeze({
    ...c,
    pending: round(c.pending),
    velocityDelta: round(c.velocityDelta),
    displacement: round(c.displacement),
    requestedCarry: round(c.requestedCarry),
    carry: round(c.carry),
    achieved: round(c.achieved),
    normals: Object.freeze(c.normals.map(round)),
    supportPoint: round(c.supportPoint),
  });
}
