import type { RawKinematicCharacterController } from "@dimforge/rapier3d-deterministic/rapier_wasm3d";
import { NULL_ENTITY, type EntityId, type ReadonlyCursor } from "@takten/ecs";
import { affine3D, detCos, type Quaternion, type Vec3 } from "@takten/math";
import {
  createHitBuffer3D,
  type CharacterController3D,
  type CharacterMotion3D,
  type QueryFilter3D,
} from "@takten/physics3d";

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
  /** Omit during placement, including a replacement capsule. */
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
const downward = Object.freeze({ x: 0, y: -1, z: 0 });
const airborne = {
  grounded: false,
  support: NULL_ENTITY,
  supportBody: NULL_ENTITY,
  supportPoint: stationary,
};
const excludeSensors = 0b1000; // Rapier QueryFilterFlags.EXCLUDE_SENSORS

const scratchHit = createHitBuffer3D();
const scratchShape = { shape: "capsule" as const, radius: 0, halfHeight: 0 };
const scratchPose = { x: 0, y: 0, z: 0, qx: 0, qy: 0, qz: 0, qw: 1 };
const scratchDir = { x: 0, y: 0, z: 0 };
const scratchFilterSingle = { layers: 0xffff, mask: 0xffff, exclude: NULL_ENTITY as EntityId };
const scratchExcludePair: [EntityId, EntityId] = [NULL_ENTITY, NULL_ENTITY];
const scratchFilterPair = { layers: 0xffff, mask: 0xffff, exclude: scratchExcludePair };

let deckHandles = new Float64Array(16);
let deckCount = 0;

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

const basePose = { x: 0, y: 0, z: 0, qx: 0, qy: 0, qz: 0, qw: 1 };

function fillCapsule(native: Native, input: CharacterInput) {
  const handle = native.colliderHandles.get(input.collider)!;
  const { colliders, scratch } = native;
  const groups = colliders.coCollisionGroups(handle);
  scratchFilterSingle.layers = groups & 0xffff;
  scratchFilterSingle.mask = groups >>> 16;
  scratchFilterSingle.exclude = input.entity;
  scratchShape.radius = colliders.coRadius(handle)!;
  scratchShape.halfHeight = colliders.coHalfHeight(handle)!;
  colliders.coTranslation(handle, scratch);
  basePose.x = scratchPose.x = scratch[0]!;
  basePose.y = scratchPose.y = scratch[1]!;
  basePose.z = scratchPose.z = scratch[2]!;
  colliders.coRotation(handle, scratch);
  basePose.qx = scratchPose.qx = scratch[0]!;
  basePose.qy = scratchPose.qy = scratch[1]!;
  basePose.qz = scratchPose.qz = scratch[2]!;
  basePose.qw = scratchPose.qw = scratch[3]!;
}

// Rapier adds a 0.1 mm normal nudge. Include float32 cast error when testing contact at the skin.
const groundTolerance = 0.001;

function groundBelow(
  queries: Queries,
  input: CharacterInput,
  offsetX: number,
  offsetY: number,
  offsetZ: number,
  reach: number,
) {
  scratchPose.x = basePose.x + offsetX;
  scratchPose.y = basePose.y + offsetY;
  scratchPose.z = basePose.z + offsetZ;
  scratchPose.qx = basePose.qx;
  scratchPose.qy = basePose.qy;
  scratchPose.qz = basePose.qz;
  scratchPose.qw = basePose.qw;
  const minimumY = detCos(input.settings.maxSlope);
  const found = queries.sweepFirstInternal(
    scratchShape,
    scratchPose,
    downward,
    reach,
    scratchHit,
    scratchFilterSingle,
    input.settings.skin,
    0,
    false,
  );
  return found && scratchHit.normal.y + 1e-6 >= minimumY ? scratchHit : undefined;
}

// Rapier can repeatedly collide with two coplanar decks at their common edge.
// Treat level box tops at the feet as support in the downward cast, so they
// cannot also block tangential locomotion. Dynamic contacts still need witnesses.
function collectLevelDecks(native: Native, queries: Queries, input: CharacterInput, delta: Vec3) {
  deckCount = 0;
  const length = Math.sqrt(delta.x * delta.x + delta.z * delta.z);
  if (!input.previous?.grounded || input.jump || !length) return 0;
  const axisY = 1 - 2 * (basePose.qx * basePose.qx + basePose.qz * basePose.qz);
  const sole = basePose.y - scratchShape.halfHeight * Math.abs(axisY) - scratchShape.radius;
  scratchPose.x = basePose.x;
  scratchPose.y = sole;
  scratchPose.z = basePose.z;
  scratchDir.x = delta.x / length;
  scratchDir.y = 0;
  scratchDir.z = delta.z / length;
  const skin = input.settings.skin;
  queries.forEachCandidate(
    scratchPose,
    scratchDir,
    length,
    scratchShape.radius + skin,
    scratchFilterSingle,
    (handle, _collider, body) => {
      if (
        !native.colliders.coHalfExtents(handle, native.scratch) ||
        native.bodies.rbIsDynamic(native.bodyHandles.get(body)!)
      )
        return;
      const height = native.scratch[1]!;
      native.colliders.coRotation(handle, native.scratch);
      if (native.scratch[0] !== 0 || native.scratch[2] !== 0) return;
      native.colliders.coTranslation(handle, native.scratch);
      if (Math.abs(sole - native.scratch[1]! - height - skin) <= groundTolerance) {
        if (deckCount === deckHandles.length) {
          const grown = new Float64Array(deckHandles.length * 2);
          grown.set(deckHandles);
          deckHandles = grown;
        }
        deckHandles[deckCount++] = handle;
      }
    },
    false,
  );
  return deckCount > 1 ? deckCount : 0;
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
  queries: Queries,
  input: CharacterInput,
  relative: Vec3,
  requested: Vec3,
  normals: Vec3[],
) {
  const length = Math.sqrt(dot(requested, requested));
  if (!length) return stationary;
  scratchPose.x = basePose.x + relative.x;
  scratchPose.y = basePose.y + relative.y;
  scratchPose.z = basePose.z + relative.z;
  scratchPose.qx = basePose.qx;
  scratchPose.qy = basePose.qy;
  scratchPose.qz = basePose.qz;
  scratchPose.qw = basePose.qw;
  scratchExcludePair[0] = input.entity;
  scratchExcludePair[1] = input.previous!.support;
  scratchFilterPair.layers = scratchFilterSingle.layers;
  scratchFilterPair.mask = scratchFilterSingle.mask;
  const blocked = queries.sweepFirstInternal(
    scratchShape,
    scratchPose,
    requested,
    length,
    scratchHit,
    scratchFilterPair as QueryFilter3D,
    input.settings.skin,
    -2,
    false,
  );
  if (!blocked) return requested;
  normals.push({ x: scratchHit.normal.x, y: scratchHit.normal.y, z: scratchHit.normal.z });
  return scale(requested, Math.min(1, scratchHit.distance / length));
}

function collectPushes(
  native: Native,
  controller: RawKinematicCharacterController,
  input: CharacterInput,
  normals: Vec3[],
) {
  const { bodies, scratch, characterCollision: collision, vecScratch: at } = native;
  const count = controller.numComputedCollisions();
  if (!count) return [];
  let pushes: Map<EntityId, { applied: Vec3; push: CharacterPush }> | undefined;
  for (let index = 0; index < count; index++) {
    controller.computedCollision(index, collision);
    collision.worldNormal1(scratch);
    const normal = vector(scratch);
    normals.push(normal);
    const collider = native.colliderIds.get(collision.handle())!;
    const body = native.owners.get(collider)!;
    const handle = native.bodyHandles.get(body)!;
    if (!bodies.rbIsDynamic(handle)) continue;
    pushes ??= new Map();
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
    at.x = point.x;
    at.y = point.y;
    at.z = point.z;
    bodies.rbVelocityAtPoint(handle, at, scratch);
    const closing = dot(vector(scratch), normal) - dot(remaining, normal) / input.dt;
    if (closing <= 0) continue;
    const reducedMass = 1 / (1 / input.settings.mass + 1 / bodies.rbMass(handle));
    pushes.set(body, {
      applied,
      push: { body, collider, point, impulse: scale(normal, -closing * reducedMass) },
    });
  }
  if (!pushes) return [];
  return Array.from(pushes.values(), (entry) => entry.push).sort((a, b) => a.body - b.body);
}

let activeNative: Native | undefined;
let activeEntity = NULL_ENTITY;
let activeDeckCount = 0;

function movementFilter(other: number): boolean {
  for (let i = 0; i < activeDeckCount; i++) {
    if (deckHandles[i] === other) return false;
  }
  return activeNative!.owners.get(activeNative!.colliderIds.get(other)!) !== activeEntity;
}

/** Stage motion against the previous commit, without writing either the solver or the Arena. */
export function planCharacter(
  native: Native,
  queries: Queries,
  input: CharacterInput,
): CharacterPlan {
  const { settings, entity, displacement, previous } = input;
  if (!previous) {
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
  if (
    !Number.isFinite(Math.fround(delta.x)) ||
    !Number.isFinite(Math.fround(delta.y)) ||
    !Number.isFinite(Math.fround(delta.z))
  ) {
    throw new Error(`[physics3d] ${entity} character displacement exceeds float32`);
  }
  fillCapsule(native, input);
  const decks = collectLevelDecks(native, queries, input, delta);
  const desired = native.vecScratch;
  desired.x = delta.x;
  desired.y = delta.y;
  desired.z = delta.z;
  const handle = native.colliderHandles.get(input.collider)!;
  const controller = native.characterController;
  controller.setOffset(settings.skin);
  controller.setMaxSlopeClimbAngle(settings.maxSlope);
  controller.setMinSlopeSlideAngle(settings.minSlide);
  if (settings.stepHeight > 0)
    controller.enableAutostep(settings.stepHeight, settings.stepWidth, false);
  else controller.disableAutostep();
  if (settings.snap > 0 && !input.jump) controller.enableSnapToGround(settings.snap);
  else controller.disableSnapToGround();
  activeNative = native;
  activeEntity = entity;
  activeDeckCount = decks;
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
    movementFilter,
  );
  activeNative = undefined;
  activeDeckCount = 0;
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
    const ground = groundBelow(queries, input, relative.x, 0, relative.z, reach);
    if (ground) {
      if (relative.y < -ground.distance - groundTolerance) {
        normals.push({ x: ground.normal.x, y: ground.normal.y, z: ground.normal.z });
      }
      relative.y = -ground.distance;
    }
  }
  const requested = requestedCarry(native, input);
  const carry = clipCarry(queries, input, relative, requested, normals);
  const achieved = plus(relative, carry);
  native.bodies.rbTranslation(native.bodyHandles.get(entity)!, native.scratch);
  const target = {
    x: native.scratch[0]! + achieved.x,
    y: native.scratch[1]! + achieved.y,
    z: native.scratch[2]! + achieved.z,
  };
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
}

/** Resolve the next anchor on the solved scene, including placement steps and changes of support. */
export function finishCharacter(
  native: Native,
  queries: Queries,
  input: CharacterInput,
  plan: CharacterPlan,
): CharacterMotion3D {
  const { motion } = plan;
  fillCapsule(native, input);
  const hit = groundBelow(queries, input, 0, 0, 0, groundTolerance);
  if (!hit) return motion;
  const bodyHandle = native.bodyHandles.get(hit.body)!;
  const v = native.scratch;
  native.bodies.rbTranslation(bodyHandle, v);
  const dx = hit.point.x - v[0]!;
  const dy = hit.point.y - v[1]!;
  const dz = hit.point.z - v[2]!;
  native.bodies.rbRotation(bodyHandle, v);
  const qx = v[0]!;
  const qy = v[1]!;
  const qz = v[2]!;
  const qw = v[3]!;
  let supportPoint: Vec3;
  if (qx === 0 && qy === 0 && qz === 0 && qw === 1) {
    supportPoint = { x: dx, y: dy, z: dz };
  } else {
    // Inverse unit quaternion (-qx, -qy, -qz, qw) rotates world offset into body-local frame.
    const ix = -qx;
    const iy = -qy;
    const iz = -qz;
    const tx = 2 * (iy * dz - iz * dy);
    const ty = 2 * (iz * dx - ix * dz);
    const tz = 2 * (ix * dy - iy * dx);
    supportPoint = {
      x: dx + qw * tx + (iy * tz - iz * ty),
      y: dy + qw * ty + (iz * tx - ix * tz),
      z: dz + qw * tz + (ix * ty - iy * tx),
    };
  }
  return { ...motion, grounded: true, support: hit.collider, supportBody: hit.body, supportPoint };
}
