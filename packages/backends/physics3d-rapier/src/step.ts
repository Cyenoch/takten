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
import { matrix, vector } from "./queries";
import { constrainedVelocity } from "./create";

function apply(n: Native, handle: number, load: Load) {
  const value = n.vecScratch;
  value.x = load.value.x;
  value.y = load.value.y;
  value.z = load.value.z;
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
}

export function applyInputs(n: Native, assembly: Assembly, commands: Map<EntityId, Input>) {
  const { bodies, vecScratch } = n;
  for (const [id, p] of assembly.placements) {
    const handle = n.bodyHandles.get(id)!;
    bodies.rbSetTranslation(handle, p.x, p.y, p.z, true);
    bodies.rbSetRotation(handle, p.qx, p.qy, p.qz, p.qw, true);
    if (commands.get(id)?.teleport?.clear) {
      vecScratch.x = 0;
      vecScratch.y = 0;
      vecScratch.z = 0;
      bodies.rbSetLinvel(handle, vecScratch, true);
      bodies.rbSetAngvel(handle, vecScratch, true);
    }
  }
  for (const [id, command] of commands) {
    const handle = n.bodyHandles.get(id)!;
    for (const load of command.loads) apply(n, handle, load);
  }
  for (const { input, plan } of assembly.controllers) {
    if (plan.heightDelta) {
      const { from } = assembly.motions.get(input.entity)!;
      bodies.rbSetTranslation(n.bodyHandles.get(input.entity)!, from.x, from.y, from.z, false);
    }
    // Reconciliation may have rebuilt the capsule at its authored height after
    // the controller checked headroom, even when the character stayed crouched.
    if (input.halfHeight !== undefined) {
      const handle = n.colliderHandles.get(input.collider)!;
      if (n.colliders.coHalfHeight(handle) !== plan.motion.halfHeight)
        n.colliders.coSetHalfHeight(handle, plan.motion.halfHeight);
    }
    for (const push of plan.pushes) {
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
// Rapier 0.21 masks impulses, but gyroscopic integration of an asymmetric
// body can generate spin about a locked axis. Project the world-space
// increment, never the absolute orientation, before the next subdivision.
export function solveSubdivision(n: Native, locks: Assembly["rotationLocks"]) {
  if (!locks.length) return n.solve();
  const { bodies, scratch } = n;
  for (const { id, before } of locks) bodies.rbRotation(n.bodyHandles.get(id)!, before);
  n.solve();
  let moved = false;
  for (const { id, mask, before } of locks) {
    const handle = n.bodyHandles.get(id)!;
    bodies.rbAngvel(handle, scratch);
    const wx = scratch[0]!,
      wy = scratch[1]!,
      wz = scratch[2]!;
    if ((mask & 1 && wx) || (mask & 2 && wy) || (mask & 4 && wz)) {
      const angular = constrainedVelocity(n, mask, wx, wy, wz);
      try {
        bodies.rbSetAngvel(handle, angular, false);
      } finally {
        angular.free();
      }
    }
    bodies.rbRotation(handle, scratch);
    const x = before[0]!,
      y = before[1]!,
      z = before[2]!,
      w = before[3]!;
    const qx = scratch[0]!,
      qy = scratch[1]!,
      qz = scratch[2]!,
      qw = scratch[3]!;
    if (x === qx && y === qy && z === qz && w === qw) continue;
    // Vector components of after * inverse(before) along forbidden world axes.
    const dx = mask & 1 ? qx * w - qw * x - qy * z + qz * y : 0;
    const dy = mask & 2 ? qy * w - qw * y - qz * x + qx * z : 0;
    const dz = mask & 4 ? qz * w - qw * z - qx * y + qy * x : 0;
    if (dx === 0 && dy === 0 && dz === 0) continue;
    // Subtract (dx, dy, dz, 0) * before and preserve the solved centre of mass.
    const rotation = affine3D.normalizeRotation({
      qx: qx - dx * w - dy * z + dz * y,
      qy: qy - dy * w - dz * x + dx * z,
      qz: qz - dz * w - dx * y + dy * x,
      qw: qw + dx * x + dy * y + dz * z,
    });
    bodies.rbLocalCom(handle, scratch);
    const local = vector(scratch);
    if (local.x || local.y || local.z) {
      bodies.rbWorldCom(handle, scratch);
      const offset = affine3D.transformPoint(local, matrix({ ...zero, ...rotation }), local);
      bodies.rbSetTranslation(
        handle,
        scratch[0]! - offset.x,
        scratch[1]! - offset.y,
        scratch[2]! - offset.z,
        false,
      );
    }
    bodies.rbSetRotation(handle, rotation.qx, rotation.qy, rotation.qz, rotation.qw, false);
    moved = true;
  }
  if (moved) bodies.propagateModifiedBodyPositionsToColliders(n.colliders);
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

const stationary = { ...zero, wx: 0, wy: 0, wz: 0, sleeping: false };

export function stage(world: World, n: Native, assembly: Assembly, commands: Map<EntityId, Input>) {
  const results: { id: EntityId; pose?: Pose3D; velocity: typeof stationary }[] = [];
  const snaps: (() => void)[] = [];
  const poses = world.readColumns(Transform3D);
  const velocities = world.readColumns(Velocity3D);
  const v = n.scratch;
  function unchangedSleepingDynamic(handle: number, id: EntityId) {
    if (!n.bodies.rbIsSleeping(handle) || !world.has(id, Velocity3D)) return false;
    const slot = entitySlot(id);
    if (velocities.sleeping[slot] !== 1) return false;
    n.bodies.rbTranslation(handle, v);
    if (poses.x[slot] !== v[0] || poses.y[slot] !== v[1] || poses.z[slot] !== v[2]) return false;
    n.bodies.rbRotation(handle, v);
    let qx = v[0]!;
    let qy = v[1]!;
    let qz = v[2]!;
    let qw = v[3]!;
    const norm = Math.sqrt(qx * qx + qy * qy + qz * qz + qw * qw);
    if (!(Math.abs(norm * norm - 1) <= 1e-5)) return false;
    if (norm > 0) {
      qx /= norm;
      qy /= norm;
      qz /= norm;
      qw /= norm;
    }
    if (
      poses.qx[slot] !== qx ||
      poses.qy[slot] !== qy ||
      poses.qz[slot] !== qz ||
      poses.qw[slot] !== qw
    )
      return false;
    n.bodies.rbLinvel(handle, v);
    if (velocities.x[slot] !== v[0] || velocities.y[slot] !== v[1] || velocities.z[slot] !== v[2])
      return false;
    n.bodies.rbAngvel(handle, v);
    return (
      velocities.wx[slot] === v[0] && velocities.wy[slot] === v[1] && velocities.wz[slot] === v[2]
    );
  }
  for (const [id, row] of assembly.tables.bodies.rows) {
    const command = commands.get(id);
    const teleport = command?.teleport;
    if (row.data.type === "fixed") {
      if (teleport) snaps.push(prepareTransform3D(world, id, teleport.pose));
      if (world.has(id, Velocity3D)) {
        const slot = entitySlot(id);
        if (
          velocities.x[slot] !== 0 ||
          velocities.y[slot] !== 0 ||
          velocities.z[slot] !== 0 ||
          velocities.wx[slot] !== 0 ||
          velocities.wy[slot] !== 0 ||
          velocities.wz[slot] !== 0 ||
          velocities.sleeping[slot] !== 0
        ) {
          results.push({ id, velocity: stationary });
        }
      }
      continue;
    }
    const handle = n.bodyHandles.get(id)!;
    if (row.data.type === "dynamic" && !command && unchangedSleepingDynamic(handle, id)) {
      continue;
    }
    const result = readMotion(n, handle, id);
    if (teleport) snaps.push(prepareTransform3D(world, id, result.pose));
    results.push(result);
  }
  return { results, snaps };
}

export function publish(world: World, { results, snaps }: ReturnType<typeof stage>) {
  if (!results.length && !snaps.length) return;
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
    if (pose) poseAt(id, pose);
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

const zeroMotion = Object.freeze({ x: 0, y: 0, z: 0 });
const noNormals: readonly Vec3[] = Object.freeze([]);

function round(v: Vec3) {
  const x = Math.fround(v.x),
    y = Math.fround(v.y),
    z = Math.fround(v.z);
  if (!Number.isFinite(x + y + z)) throw new Error("[physics3d] nonfinite character motion");
  if (Object.is(x, 0) && Object.is(y, 0) && Object.is(z, 0)) return zeroMotion;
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
    normals: c.normals.length ? Object.freeze(c.normals.map(round)) : noNormals,
    supportPoint: round(c.supportPoint),
    supportNormal: round(c.supportNormal),
  });
}
