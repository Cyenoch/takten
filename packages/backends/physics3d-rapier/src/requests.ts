import { defineRawResource, entitySlot, type World, type EntityId } from "@takten/ecs";
import type { Vec3, Pose3D } from "@takten/math";
import {
  CharacterController3D,
  CharacterMotor3D,
  RigidBody3D,
  validateRigidPose3D,
  type QueryPose3D,
} from "@takten/physics3d";
import { zero } from "./native";

// Variable-length Arena log. A point impulse keeps its own lever arm and submission order.
const stride = 64;
export const requests = defineRawResource("Physics3DRequests:v1", stride * 16384, {
  resizable: true,
});
export enum Action {
  Force,
  Torque,
  Impulse,
  PointImpulse,
  Wake,
  Keep,
  Clear,
  Target,
  Move,
  Jump,
  Displace,
}

export interface Load {
  readonly action: Action;
  readonly value: Vec3;
  readonly point?: Vec3;
}

export class Input {
  velocity?: Vec3;
  displacement = zero;
  jump = false;
  target?: Pose3D;
  teleport?: { pose: Pose3D; clear: boolean };
  readonly loads: Load[] = [];
}

// Pending work may refer to a retired lifetime. Validate the wire representation only.
export function validateRequests(bytes: Uint8Array, max: number) {
  if (bytes.length % stride) throw new Error("[physics3d] truncated request log");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  for (let at = 0; at < bytes.length; at += stride) {
    const id = view.getUint32(at, true) as EntityId;
    const action = view.getUint32(at + 4, true);
    if (!entitySlot(id) || entitySlot(id) > max || action > Action.Displace)
      throw new Error(`[physics3d] invalid request at byte ${at}`);
    for (let i = 8; i < stride; i += 8) {
      if (!Number.isFinite(Math.fround(view.getFloat64(at + i, true))))
        throw new Error(`[physics3d] non-finite request at byte ${at + i}`);
    }
    if (action >= Action.Keep && action <= Action.Target) {
      validateRigidPose3D(
        {
          ...zero,
          qx: view.getFloat64(at + 32, true),
          qy: view.getFloat64(at + 40, true),
          qz: view.getFloat64(at + 48, true),
          qw: view.getFloat64(at + 56, true),
          scaleX: 1,
          scaleY: 1,
          scaleZ: 1,
        },
        id,
      );
    }
  }
  return { publish() {}, discard() {} };
}

function validateTarget(world: World, id: EntityId) {
  if (world.has(id, CharacterController3D))
    throw new Error(`[physics3d] ${id} target conflicts with CharacterController3D`);
}

export function validateDirectMove(world: World, id: EntityId) {
  if (world.has(id, CharacterMotor3D))
    throw new Error(
      `[physics3d] ${id} direct move conflicts with CharacterMotor3D owner ${world.getField(id, CharacterMotor3D, "owner")}`,
    );
}

export function submit(
  world: World,
  id: EntityId,
  action: Action,
  value: QueryPose3D = zero,
  point?: Vec3,
) {
  if (!world.has(id, RigidBody3D)) throw new Error(`[physics3d] ${id} missing RigidBody3D`);
  const kind = world.getField(id, RigidBody3D, "type");
  if (action === Action.Target) validateTarget(world, id);
  if (
    (action < Action.Wake && kind !== "dynamic") ||
    (action === Action.Target && kind !== "kinematic") ||
    (action >= Action.Move && !world.has(id, CharacterController3D))
  ) {
    throw new Error(`[physics3d] ${id} invalid ${Action[action]} request for ${kind} body`);
  }
  const pose = action >= Action.Keep && action <= Action.Target;
  const { qx = 0, qy = 0, qz = 0, qw = 1 } = value;
  if (pose) validateRigidPose3D({ ...value, qx, qy, qz, qw, scaleX: 1, scaleY: 1, scaleZ: 1 }, id);
  const fields = [value.x, value.y, value.z, point?.x ?? qx, point?.y ?? qy, point?.z ?? qz, qw];
  if (fields.some((x) => !Number.isFinite(Math.fround(x))))
    throw new Error(`[physics3d] ${id} non-finite ${Action[action]} request`);
  const offset = world.readRawResource(requests).length;
  const bytes = world.resizeRawResource(requests, offset + stride);
  const view = new DataView(bytes.buffer, bytes.byteOffset + offset, stride);
  view.setUint32(0, id, true);
  view.setUint32(4, action, true);
  for (let i = 0; i < fields.length; i++) view.setFloat64(8 + i * 8, fields[i]!, true);
}

/** Prediction depends only on this motor's net one-shot displacement. */
export function hasDisplacement(world: World, id: EntityId) {
  const bytes = world.readRawResource(requests);
  if (!bytes.length) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  let x = 0,
    y = 0,
    z = 0;
  for (let at = 0; at < bytes.length; at += stride) {
    if (view.getUint32(at, true) !== id || view.getUint32(at + 4, true) !== Action.Displace)
      continue;
    x += view.getFloat64(at + 8, true);
    y += view.getFloat64(at + 16, true);
    z += view.getFloat64(at + 24, true);
  }
  return x !== 0 || y !== 0 || z !== 0;
}

export function inputs(world: World, motorsEnabled: boolean) {
  const bytes = world.readRawResource(requests);
  const result = new Map<EntityId, Input>();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  for (let offset = 0; offset < bytes.length; offset += stride) {
    const id = view.getUint32(offset, true) as EntityId;
    if (!world.has(id, RigidBody3D)) continue;
    const action: Action = view.getUint32(offset + 4, true);
    const number = (index: number) => view.getFloat64(offset + 8 + index * 8, true);
    const value = { x: number(0), y: number(1), z: number(2) };
    const input = result.get(id) ?? new Input();
    result.set(id, input);
    switch (action) {
      case Action.Move:
      case Action.Jump:
        if (motorsEnabled) validateDirectMove(world, id);
        input.velocity = value;
        input.jump = action === Action.Jump;
        break;
      case Action.Displace: {
        const d = input.displacement;
        input.displacement = { x: d.x + value.x, y: d.y + value.y, z: d.z + value.z };
        break;
      }
      case Action.Clear:
      case Action.Keep:
      case Action.Target: {
        const pose = {
          ...value,
          qx: number(3),
          qy: number(4),
          qz: number(5),
          qw: number(6),
          scaleX: 1,
          scaleY: 1,
          scaleZ: 1,
        };
        if (action === Action.Target) {
          validateTarget(world, id);
          input.target = pose;
        } else input.teleport = { pose, clear: action === Action.Clear };
        break;
      }
      case Action.PointImpulse:
        input.loads.push({ action, value, point: { x: number(3), y: number(4), z: number(5) } });
        break;
      case Action.Impulse:
      case Action.Force:
      case Action.Torque:
      case Action.Wake:
        input.loads.push({ action, value });
        break;
      default:
        throw new Error(`[physics3d] invalid request at byte ${offset}`);
    }
  }
  return result;
}
