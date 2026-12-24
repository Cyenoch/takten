import type { RawKinematicCharacterController } from "@dimforge/rapier3d-deterministic/rapier_wasm3d";
import { NULL_ENTITY, type EntityId, type ReadonlyCursor } from "@takten/ecs";
import { affine3D, detCos, detHypot, type Quaternion, type Vec3 } from "@takten/math";
import type { CharacterController3D, CharacterMotion3D, QueryFilter3D } from "@takten/physics3d";

import type { Native } from "./native";
import { matrix, type Queries, vector } from "./queries";
import { groundTolerance } from "./queryScratch";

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
  readonly previous?: Pick<CharacterMotion3D, "grounded">;
  /** Pass only for a surviving, continuously attached kinematic support with a regular target. */
  readonly platform?: { readonly motion: CharacterMotion3D; readonly target: Vec3 & Quaternion };
}

export interface CharacterPush {
  readonly body: EntityId;
  readonly collider: EntityId;
  readonly impulse: Vec3;
  readonly point: Vec3;
}

const stationary: Vec3 = Object.freeze({ x: 0, y: 0, z: 0 });
const downward = Object.freeze({ x: 0, y: -1, z: 0 });
const noPushes: readonly CharacterPush[] = Object.freeze([]);
const excludeSensors = 0b1000; // Rapier QueryFilterFlags.EXCLUDE_SENSORS

/** Authority keeps each plan through publication. A predictor owns one reusable plan. */
export class CharacterPlan {
  readonly target: Vec3 | undefined;
  pushes = noPushes;
  readonly motion = {
    grounded: false,
    support: NULL_ENTITY,
    supportBody: NULL_ENTITY,
    supportPoint: { ...stationary },
    pending: stationary,
    velocityDelta: { ...stationary },
    displacement: stationary,
    requestedCarry: stationary,
    carry: stationary,
    achieved: { ...stationary },
    normals: [] as Vec3[],
  };
  private readonly normalPool: Vec3[] = [];

  constructor(placement = false) {
    this.target = placement ? undefined : { ...stationary };
  }

  addNormal(x: number, y: number, z: number) {
    const { normals } = this.motion;
    const normal = (this.normalPool[normals.length] ??= { x, y, z });
    normal.x = x;
    normal.y = y;
    normal.z = z;
    normals.push(normal);
    return normal;
  }
}

function plus(out: Vec3, a: Vec3, b: Vec3) {
  out.x = a.x + b.x;
  out.y = a.y + b.y;
  out.z = a.z + b.z;
  return out;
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

function fillCapsule(native: Native, queries: Queries, input: CharacterInput) {
  const { scratchFilterSingle, scratchShape, scratchPose, basePose } = queries.character;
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

function groundBelow(
  queries: Queries,
  input: CharacterInput,
  offsetX: number,
  offsetY: number,
  offsetZ: number,
  reach: number,
) {
  const { scratchFilterSingle, scratchShape, scratchPose, scratchHit, basePose } =
    queries.character;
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
function collectLevelDecks(queries: Queries, input: CharacterInput, delta: Vec3) {
  const scratch = queries.character;
  const { scratchFilterSingle, scratchShape, scratchPose, scratchDir, basePose } = scratch;
  scratch.deckCount = 0;
  const length = detHypot(delta.x, delta.z);
  if (!input.previous?.grounded || input.jump || !length) return;
  const axisY = 1 - 2 * (basePose.qx * basePose.qx + basePose.qz * basePose.qz);
  const sole = basePose.y - scratchShape.halfHeight * Math.abs(axisY) - scratchShape.radius;
  scratchPose.x = basePose.x;
  scratchPose.y = sole;
  scratchPose.z = basePose.z;
  scratchDir.x = delta.x / length;
  scratchDir.y = 0;
  scratchDir.z = delta.z / length;
  scratch.deckSkin = input.settings.skin;
  queries.forEachCandidate(
    scratchPose,
    scratchDir,
    length,
    scratchShape.radius + scratch.deckSkin,
    scratchFilterSingle,
    scratch.collectDeck,
    false,
  );
  if (scratch.deckCount === 1) scratch.deckCount = 0;
}

function requestedCarry(native: Native, { platform, jump }: CharacterInput) {
  if (jump || !platform) return stationary;
  const { motion: previous, target } = platform;
  if (native.owners.get(previous.support) !== previous.supportBody) return stationary;
  const handle = native.bodyHandles.get(previous.supportBody)!;
  const old = native.pose(handle);
  const from = affine3D.transformPoint({ ...stationary }, matrix(old), previous.supportPoint);
  const to = affine3D.transformPoint({ ...stationary }, matrix(target), previous.supportPoint);
  return minus(to, from);
}

function clipCarry(
  queries: Queries,
  input: CharacterInput,
  relative: Vec3,
  requested: Vec3,
  plan: CharacterPlan,
) {
  const length = Math.sqrt(dot(requested, requested));
  if (!length) return stationary;
  const {
    scratchFilterSingle,
    scratchFilterPair,
    scratchExcludePair,
    scratchShape,
    scratchPose,
    scratchHit,
    basePose,
  } = queries.character;
  scratchPose.x = basePose.x + relative.x;
  scratchPose.y = basePose.y + relative.y;
  scratchPose.z = basePose.z + relative.z;
  scratchPose.qx = basePose.qx;
  scratchPose.qy = basePose.qy;
  scratchPose.qz = basePose.qz;
  scratchPose.qw = basePose.qw;
  scratchExcludePair[0] = input.entity;
  scratchExcludePair[1] = input.platform!.motion.support;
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
  plan.addNormal(scratchHit.normal.x, scratchHit.normal.y, scratchHit.normal.z);
  return scale(requested, Math.min(1, scratchHit.distance / length));
}

function collectPushes(
  native: Native,
  controller: RawKinematicCharacterController,
  input: CharacterInput,
  plan: CharacterPlan,
) {
  const { bodies, scratch, characterCollision: collision, vecScratch: at } = native;
  const count = controller.numComputedCollisions();
  if (!count) return noPushes;
  let pushes: Map<EntityId, { applied: Vec3; push: CharacterPush }> | undefined;
  for (let index = 0; index < count; index++) {
    controller.computedCollision(index, collision);
    collision.worldNormal1(scratch);
    const normal = plan.addNormal(scratch[0]!, scratch[1]!, scratch[2]!);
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
  if (!pushes) return noPushes;
  return Array.from(pushes.values(), (entry) => entry.push).sort((a, b) => a.body - b.body);
}

/** Stage motion against the previous commit, without writing either the solver or the Arena. */
export function planCharacter(
  native: Native,
  queries: Queries,
  input: CharacterInput,
  plan = new CharacterPlan(!input.previous),
): CharacterPlan {
  const { settings, entity, displacement, previous } = input;
  const { motion, target } = plan;
  if (!previous) {
    motion.pending = displacement;
    return plan;
  }

  motion.normals.length = 0;
  motion.displacement = displacement;
  const { velocityDelta, achieved } = motion;
  velocityDelta.x = input.velocity.x * input.dt;
  velocityDelta.y = input.velocity.y * input.dt;
  velocityDelta.z = input.velocity.z * input.dt;
  const delta = plus(queries.character.delta, velocityDelta, displacement);
  if (
    !Number.isFinite(Math.fround(delta.x)) ||
    !Number.isFinite(Math.fround(delta.y)) ||
    !Number.isFinite(Math.fround(delta.z))
  ) {
    throw new Error(`[physics3d] ${entity} character displacement exceeds float32`);
  }
  fillCapsule(native, queries, input);
  collectLevelDecks(queries, input, delta);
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
    // Only fixed solids enter the static broad phase. Deck seams still need filtering.
    // @ts-expect-error Rapier 0.21 accepts undefined here despite the generated Function type.
    queries.source === "static" && !queries.character.deckCount
      ? undefined
      : queries.character.movementFilter,
  );
  controller.computedMovement(native.scratch);
  const relative = queries.character.relative;
  relative.x = native.scratch[0]!;
  relative.y = native.scratch[1]!;
  relative.z = native.scratch[2]!;
  plan.pushes = collectPushes(native, controller, input, plan);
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
        plan.addNormal(ground.normal.x, ground.normal.y, ground.normal.z);
      }
      relative.y = -ground.distance;
    }
  }
  motion.requestedCarry = requestedCarry(native, input);
  motion.carry = clipCarry(queries, input, relative, motion.requestedCarry, plan);
  plus(achieved, relative, motion.carry);
  native.bodies.rbTranslation(native.bodyHandles.get(entity)!, native.scratch);
  target!.x = native.scratch[0]! + achieved.x;
  target!.y = native.scratch[1]! + achieved.y;
  target!.z = native.scratch[2]! + achieved.z;
  return plan;
}

/** Resolve the next anchor on the solved scene, including placement steps and changes of support. */
export function finishCharacter(
  native: Native,
  queries: Queries,
  input: CharacterInput,
  plan: CharacterPlan,
): CharacterMotion3D {
  const { motion } = plan;
  fillCapsule(native, queries, input);
  const hit = groundBelow(queries, input, 0, 0, 0, groundTolerance);
  const { supportPoint } = motion;
  if (!hit) {
    motion.grounded = false;
    motion.support = motion.supportBody = NULL_ENTITY;
    supportPoint.x = supportPoint.y = supportPoint.z = 0;
    return motion;
  }
  motion.grounded = true;
  motion.support = hit.collider;
  motion.supportBody = hit.body;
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
  if (qx === 0 && qy === 0 && qz === 0 && qw === 1) {
    supportPoint.x = dx;
    supportPoint.y = dy;
    supportPoint.z = dz;
  } else {
    // Inverse unit quaternion (-qx, -qy, -qz, qw) rotates world offset into body-local frame.
    const ix = -qx;
    const iy = -qy;
    const iz = -qz;
    const tx = 2 * (iy * dz - iz * dy);
    const ty = 2 * (iz * dx - ix * dz);
    const tz = 2 * (ix * dy - iy * dx);
    supportPoint.x = dx + qw * tx + (iy * tz - iz * ty);
    supportPoint.y = dy + qw * ty + (iz * tx - ix * tz);
    supportPoint.z = dz + qw * tz + (ix * ty - iy * tx);
  }
  return motion;
}
