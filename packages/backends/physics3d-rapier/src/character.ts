import type { RawKinematicCharacterController } from "@dimforge/rapier3d-deterministic/rapier_wasm3d";
import { NULL_ENTITY, type EntityId, type ReadonlyCursor } from "@takten/ecs";
import { affine3D, detCos, type Quaternion, type Vec3 } from "@takten/math";
import type { CharacterController3D, CharacterMotion3D, QueryFilter3D } from "@takten/physics3d";

import type { Native } from "./native";
import { matrix, type Queries, vector } from "./queries";

export interface CharacterInput {
  readonly entity: EntityId;
  /** The single solid capsule, which may be a child. */
  readonly collider: EntityId;
  readonly settings: ReadonlyCursor<typeof CharacterController3D.schema>;
  readonly dt: number;
  readonly velocity: Vec3;
  readonly displacement: Vec3;
  readonly jump: boolean;
  /** Omit on spawn and teleport. */
  readonly previous?: CharacterMotion3D;
  /** Pass only for a surviving, continuously attached kinematic support with a regular target. */
  readonly platformTarget?: Vec3 & Quaternion;
}

export interface CharacterPush {
  readonly body: EntityId;
  readonly collider: EntityId;
  readonly impulse: Vec3;
  readonly point: Vec3;
}

/** planCharacter(native, queries, input) before reconciliation, finishCharacter(native, queries, input, plan) after the last subdivision. */
export interface CharacterPlan {
  /** World body position. Undefined during placement. */
  readonly target: Vec3 | undefined;
  readonly pushes: readonly CharacterPush[];
  readonly motion: CharacterMotion3D;
}

const stationary = Object.freeze({ x: 0, y: 0, z: 0 });
const airborne = {
  grounded: false,
  support: NULL_ENTITY,
  supportBody: NULL_ENTITY,
  supportPoint: stationary,
};
const excludeSensors = 0b1000; // Rapier QueryFilterFlags.EXCLUDE_SENSORS

function plus(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x + b.x, y: a.y + b.y, z: a.z + b.z };
}

function minus(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z };
}

function scale(a: Vec3, k: number): Vec3 {
  return { x: a.x * k, y: a.y * k, z: a.z * k };
}

function dot(a: Vec3, b: Vec3) {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

function capsule(native: Native, queries: Queries, input: CharacterInput) {
  const handle = native.colliderHandles.get(input.collider)!;
  const groups = native.colliders.coCollisionGroups(handle);
  const filter: QueryFilter3D = {
    layers: groups & 0xffff,
    mask: groups >>> 16,
    exclude: input.entity,
  };
  const shape = {
    shape: "capsule" as const,
    radius: native.colliders.coRadius(handle)!,
    halfHeight: native.colliders.coHalfHeight(handle)!,
  };
  return { pose: queries.colliderPose(handle), filter, shape };
}

// Rapier adds a 0.1 mm normal nudge. Include float32 cast error when testing contact at the skin.
const groundTolerance = 0.001;

function groundBelow(
  native: Native,
  queries: Queries,
  input: CharacterInput,
  offset: Vec3,
  reach: number,
) {
  const { shape, pose, filter } = capsule(native, queries, input);
  const minimumY = detCos(input.settings.maxSlope);
  const ground = queries
    .sweep(
      shape,
      { ...pose, ...plus(pose, offset) },
      { x: 0, y: -1, z: 0 },
      reach,
      filter,
      input.settings.skin,
    )
    .find((hit) => hit.normal!.y > 0);
  return ground && ground.normal!.y + 1e-6 >= minimumY ? ground : undefined;
}

// Rapier can repeatedly collide with two coplanar decks at their common edge.
// Treat level box tops at the feet as support in the downward cast, so they
// cannot also block tangential locomotion. Dynamic contacts still need witnesses.
function levelDecks(native: Native, queries: Queries, input: CharacterInput, delta: Vec3) {
  const length = Math.sqrt(delta.x * delta.x + delta.z * delta.z);
  if (!input.previous?.grounded || input.jump || !length) return undefined;
  const { shape, pose, filter } = capsule(native, queries, input);
  const axisY = 1 - 2 * (pose.qx * pose.qx + pose.qz * pose.qz);
  const sole = pose.y - shape.halfHeight * Math.abs(axisY) - shape.radius;
  const decks = new Set<number>();
  queries.candidates(
    { ...pose, y: sole },
    { x: delta.x / length, y: 0, z: delta.z / length },
    length,
    shape.radius + input.settings.skin,
    filter,
    (handle, hit) => {
      if (
        !native.colliders.coHalfExtents(handle, native.scratch) ||
        native.bodies.rbIsDynamic(native.bodyHandles.get(hit.body)!)
      )
        return;
      const height = native.scratch[1]!;
      const box = queries.colliderPose(handle);
      if (
        box.qx === 0 &&
        box.qz === 0 &&
        Math.abs(sole - box.y - height - input.settings.skin) <= groundTolerance
      )
        decks.add(handle);
    },
  );
  return decks.size > 1 ? decks : undefined;
}

function requestedCarry(native: Native, { previous, platformTarget, jump }: CharacterInput) {
  if (
    jump ||
    !previous?.grounded ||
    !platformTarget ||
    native.owners.get(previous.support) !== previous.supportBody
  )
    return stationary;
  const handle = native.bodyHandles.get(previous.supportBody)!;
  const old = native.pose(handle);
  const from = affine3D.transformPoint({ ...stationary }, matrix(old), previous.supportPoint);
  const to = affine3D.transformPoint(
    { ...stationary },
    matrix(platformTarget),
    previous.supportPoint,
  );
  return minus(to, from);
}

function clipCarry(
  native: Native,
  queries: Queries,
  input: CharacterInput,
  relative: Vec3,
  requested: Vec3,
  normals: Vec3[],
) {
  const length = Math.sqrt(dot(requested, requested));
  if (!length) return stationary;
  const { pose, filter, shape } = capsule(native, queries, input);
  const start = { ...pose, ...plus(pose, relative) };
  const [blocker] = queries.sweep(
    shape,
    start,
    requested,
    length,
    { ...filter, exclude: [input.entity, input.previous!.support] },
    input.settings.skin,
  );
  if (!blocker) return requested;
  normals.push(blocker.normal!);
  return scale(requested, Math.min(1, blocker.distance / length));
}

function collectPushes(
  native: Native,
  controller: RawKinematicCharacterController,
  input: CharacterInput,
  normals: Vec3[],
) {
  const { bodies, scratch } = native;
  const pushes = new Map<EntityId, { applied: Vec3; push: CharacterPush }>();
  const collision = new native.raw.RawCharacterCollision();
  try {
    const count = controller.numComputedCollisions();
    for (let index = 0; index < count; index++) {
      controller.computedCollision(index, collision);
      collision.worldNormal1(scratch);
      const normal = vector(scratch);
      normals.push(normal);
      const collider = native.colliderIds.get(collision.handle())!;
      const body = native.owners.get(collider)!;
      const handle = native.bodyHandles.get(body)!;
      if (!bodies.rbIsDynamic(handle)) continue;
      const previous = pushes.get(body);
      if (previous && previous.push.collider <= collider) continue;
      // Controller contacts are in travel order. Only co-located hits can tie.
      collision.translationDeltaApplied(scratch);
      const applied = vector(scratch);
      if (
        previous &&
        (previous.applied.x !== applied.x ||
          previous.applied.y !== applied.y ||
          previous.applied.z !== applied.z)
      )
        continue;
      collision.translationDeltaRemaining(scratch);
      const remaining = vector(scratch);
      collision.worldWitness1(scratch);
      const point = vector(scratch);
      const at = native.vector(point);
      try {
        bodies.rbVelocityAtPoint(handle, at, scratch);
      } finally {
        at.free();
      }
      const closing = dot(vector(scratch), normal) - dot(remaining, normal) / input.dt;
      if (closing <= 0) continue;
      const reducedMass = 1 / (1 / input.settings.mass + 1 / bodies.rbMass(handle));
      pushes.set(body, {
        applied,
        push: { body, collider, point, impulse: scale(normal, -closing * reducedMass) },
      });
    }
  } finally {
    collision.free();
  }
  return Array.from(pushes.values(), (entry) => entry.push).sort((a, b) => a.body - b.body);
}

/** Stage motion against the previous commit, without writing either the solver or the Arena. */
export function planCharacter(
  native: Native,
  queries: Queries,
  input: CharacterInput,
): CharacterPlan {
  const { settings, entity, displacement, previous } = input;
  if (!previous || !native.colliderHandles.has(input.collider)) {
    return {
      target: undefined,
      pushes: [],
      motion: {
        ...airborne,
        pending: displacement,
        velocityDelta: stationary,
        displacement: stationary,
        requestedCarry: stationary,
        carry: stationary,
        achieved: stationary,
        normals: [],
      },
    };
  }

  const velocityDelta = scale(input.velocity, input.dt);
  const delta = plus(velocityDelta, displacement);
  if (![delta.x, delta.y, delta.z].every((value) => Number.isFinite(Math.fround(value)))) {
    throw new Error(`[physics3d] ${entity} character displacement exceeds float32`);
  }
  const decks = levelDecks(native, queries, input, delta);
  const desired = native.vector(delta);
  const handle = native.colliderHandles.get(input.collider)!;
  const controller = new native.raw.RawKinematicCharacterController(settings.skin);
  try {
    controller.setMaxSlopeClimbAngle(settings.maxSlope);
    controller.setMinSlopeSlideAngle(settings.minSlide);
    if (settings.stepHeight > 0)
      controller.enableAutostep(settings.stepHeight, settings.stepWidth, false);
    if (settings.snap > 0 && !input.jump) controller.enableSnapToGround(settings.snap);
    else controller.disableSnapToGround();
    // Zero isolates relative movement from the previous platform velocity. Pushes use the real dt below.
    controller.computeColliderMovement(
      0,
      native.broadPhase,
      native.narrowPhase,
      native.bodies,
      native.colliders,
      handle,
      desired,
      false,
      undefined,
      excludeSensors,
      native.colliders.coCollisionGroups(handle),
      (other: number) =>
        !decks?.has(other) && native.owners.get(native.colliderIds.get(other)!) !== entity,
    );
    controller.computedMovement(native.scratch);
    const relative = vector(native.scratch);
    const normals: Vec3[] = [];
    const pushes = collectPushes(native, controller, input, normals);
    // A grazing cast starting exactly at the skin can miss the floor, or nudge the
    // capsule upward enough to suppress native snap. Bound descent at the final XZ.
    if (
      previous.grounded &&
      !input.jump &&
      delta.y <= 0 &&
      relative.y <= groundTolerance &&
      (relative.y < 0 || settings.snap > 0)
    ) {
      const reach = Math.max(-relative.y, settings.snap);
      const ground = groundBelow(native, queries, input, { ...relative, y: 0 }, reach);
      if (ground) {
        if (relative.y < -ground.distance - groundTolerance) normals.push(ground.normal!);
        relative.y = -ground.distance;
      }
    }
    const requested = requestedCarry(native, input);
    const carry = clipCarry(native, queries, input, relative, requested, normals);
    const achieved = plus(relative, carry);
    const target = plus(native.pose(native.bodyHandles.get(entity)!), achieved);
    return {
      target,
      pushes,
      motion: {
        ...airborne,
        pending: stationary,
        velocityDelta,
        displacement,
        requestedCarry: requested,
        carry,
        achieved,
        normals,
      },
    };
  } finally {
    controller.free();
    desired.free();
  }
}

/** Resolve the next anchor on the solved scene, including placement steps and changes of support. */
export function finishCharacter(
  native: Native,
  queries: Queries,
  input: CharacterInput,
  plan: CharacterPlan,
): CharacterMotion3D {
  const { motion } = plan;
  const hit = groundBelow(native, queries, input, stationary, groundTolerance);
  if (!hit) return motion;
  const frame = matrix(native.pose(native.bodyHandles.get(hit.body)!));
  const supportPoint = affine3D.transformPoint(
    { ...stationary },
    affine3D.invert(frame, frame),
    hit.point!,
  );
  return { ...motion, grounded: true, support: hit.collider, supportBody: hit.body, supportPoint };
}
