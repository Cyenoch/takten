import type { RawKinematicCharacterController } from "@dimforge/rapier3d-deterministic/rapier_wasm3d";
import { NULL_ENTITY, type EntityId } from "@takten/ecs";
import { affine3D, detCos, detHypot, type Quaternion, type Vec3 } from "@takten/math";
import {
  Physics3DValidationError,
  type MotorProfile3D,
  type CharacterMotion3D,
  type QueryFilter3D,
} from "@takten/physics3d";

import type { Native } from "./native";
import { type GroundProbe, matrix, type Queries, vector } from "./queries";
import { groundTolerance } from "./queryScratch";

export interface CharacterInput {
  readonly entity: EntityId;
  /** The single solid capsule, which may be a child. */
  readonly collider: EntityId;
  readonly settings: MotorProfile3D["settings"];
  readonly dt: number;
  readonly velocity: Vec3;
  readonly displacement: Vec3;
  readonly jump: boolean;
  readonly halfHeight?: number;
  readonly previousCenter?: Readonly<Vec3>;
  /** Omit during placement, including a replacement capsule. */
  readonly previous?: Pick<CharacterMotion3D, "grounded" | "halfHeight">;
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
const upward = Object.freeze({ x: 0, y: 1, z: 0 });
const downward = Object.freeze({ x: 0, y: -1, z: 0 });
const noPushes: readonly CharacterPush[] = Object.freeze([]);
const excludeSensors = 0b1000; // Rapier QueryFilterFlags.EXCLUDE_SENSORS

/** Authority keeps each plan through publication. A predictor owns one reusable plan. */
export class CharacterPlan {
  readonly target: Vec3 | undefined;
  pushes = noPushes;
  heightDelta = 0;
  readonly motion = {
    grounded: false,
    groundSurface: 0,
    support: NULL_ENTITY,
    supportBody: NULL_ENTITY,
    supportPoint: { ...stationary },
    supportNormal: { ...stationary },
    firstContact: NULL_ENTITY,
    halfHeight: 0,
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

  addNormal(collider: EntityId, x: number, y: number, z: number) {
    if (!this.motion.normals.length) this.motion.firstContact = collider;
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

export function checkHeight(id: EntityId, height: number, maximum: number) {
  if (height > maximum)
    throw new Physics3DValidationError(
      "Collider3D",
      "halfHeight",
      `exceeds authored maximum ${maximum}`,
      id,
    );
}

// Growing an upright capsule sweeps just its upper hemisphere. Testing the whole
// enlarged capsule against the ground would reject legal changes on a slope.
function resizeCapsule(native: Native, queries: Queries, input: CharacterInput) {
  const { scratchShape, scratchPose, cap, scratchFilterSingle, scratchHit } = queries.character;
  const height = input.halfHeight;
  if (height === undefined || height === scratchShape.halfHeight) return 0;
  if (scratchPose.qx || scratchPose.qz)
    throw new Physics3DValidationError(
      "Collider3D",
      "rotation",
      "resizing requires an upright capsule",
      input.collider,
    );
  const delta = height - scratchShape.halfHeight;
  if (delta > 0) {
    cap.radius = scratchShape.radius;
    scratchPose.y += scratchShape.halfHeight;
    if (
      queries.sweepFirstInternal(
        cap,
        scratchPose,
        upward,
        2 * delta,
        scratchHit,
        scratchFilterSingle,
        input.settings.skin,
      )
    )
      return 0;
  }
  const handle = native.colliderHandles.get(input.collider)!;
  native.colliders.coSetHalfHeight(handle, height);
  const body = native.bodyHandles.get(input.entity)!;
  native.bodies.rbTranslation(body, native.scratch);
  native.bodies.rbSetTranslation(
    body,
    native.scratch[0]!,
    native.scratch[1]! + delta,
    native.scratch[2]!,
    false,
  );
  native.bodies.propagateModifiedBodyPositionsToColliders(native.colliders);
  fillCapsule(native, queries, input);
  return delta;
}

function groundBelow(
  queries: Queries,
  input: CharacterInput,
  offsetX: number,
  offsetY: number,
  offsetZ: number,
  reach: number,
  probe: GroundProbe,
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
  // Along the upright axis the lower cap sweeps the full newly occupied volume.
  // A sphere cast also avoids unstable endcap selection at the skin of large boxes.
  const upright = !basePose.qx && !basePose.qz;
  const cap = queries.character.cap;
  cap.radius = scratchShape.radius;
  if (upright) scratchPose.y -= scratchShape.halfHeight;
  const minimumY = detCos(input.settings.maxSlope);
  const found = queries.sweepFirstInternal(
    upright ? cap : scratchShape,
    scratchPose,
    downward,
    reach,
    scratchHit,
    scratchFilterSingle,
    input.settings.skin,
    probe,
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
  );
  if (!blocked) return requested;
  plan.addNormal(
    scratchHit.collider,
    scratchHit.normal.x,
    scratchHit.normal.y,
    scratchHit.normal.z,
  );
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
    const collider = native.colliderIds.get(collision.handle())!;
    const normal = plan.addNormal(collider, scratch[0]!, scratch[1]!, scratch[2]!);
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
  motion.firstContact = NULL_ENTITY;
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
  const originalHeight = queries.character.scratchShape.halfHeight;
  plan.heightDelta = resizeCapsule(native, queries, input);
  motion.halfHeight = queries.character.scratchShape.halfHeight;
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
  if (settings.snap > 0 && !input.jump && (delta.x || delta.y || delta.z))
    controller.enableSnapToGround(settings.snap);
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
  // A grazing box contact can report a sideways normal from the floor.
  // Keep the requested travel only if the entire horizontal path is clear.
  if (
    previous.grounded &&
    !input.jump &&
    delta.y === 0 &&
    (delta.x || delta.z) &&
    !plan.pushes.length &&
    motion.firstContact !== NULL_ENTITY &&
    queries.clearHorizontalPath(motion.firstContact, handle, settings, excludeSensors)
  ) {
    relative.x = Math.fround(delta.x);
    relative.y = 0;
    relative.z = Math.fround(delta.z);
    motion.normals.length = 0;
    motion.firstContact = NULL_ENTITY;
  }
  // A grazing cast starting exactly at the skin can miss the floor, or nudge the
  // capsule upward enough to suppress native snap. Bound descent at the final XZ.
  if (
    previous.grounded &&
    !input.jump &&
    delta.y <= 0 &&
    relative.y <= settings.skin &&
    (relative.y !== 0 || settings.snap > 0)
  ) {
    const rise = Math.max(0, relative.y);
    const reach = rise + Math.max(-relative.y, settings.snap, groundTolerance);
    const ground = groundBelow(queries, input, relative.x, rise, relative.z, reach, "snap");
    if (ground) {
      if (relative.y < rise - ground.distance - groundTolerance) {
        plan.addNormal(ground.collider, ground.normal.x, ground.normal.y, ground.normal.z);
      }
      if (delta.x || delta.y || delta.z || ground.distance > groundTolerance)
        relative.y = rise - ground.distance;
    }
  }
  motion.requestedCarry = requestedCarry(native, input);
  motion.carry = clipCarry(queries, input, relative, motion.requestedCarry, plan);
  plus(achieved, relative, motion.carry);
  native.bodies.rbTranslation(native.bodyHandles.get(entity)!, native.scratch);
  target!.x = native.scratch[0]! + achieved.x;
  target!.y = native.scratch[1]! + achieved.y;
  target!.z = native.scratch[2]! + achieved.z;
  if (plan.heightDelta && queries.source === "committed") {
    // Other controllers still plan against the preceding committed scene.
    native.colliders.coSetHalfHeight(handle, originalHeight);
    native.bodies.rbSetTranslation(
      native.bodyHandles.get(entity)!,
      input.previousCenter!.x,
      input.previousCenter!.y,
      input.previousCenter!.z,
      false,
    );
    native.bodies.propagateModifiedBodyPositionsToColliders(native.colliders);
  }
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
  // Start just above the previous contact margin so tangential travel cannot
  // make a resting support look like a separating initial overlap.
  const lift = input.previous?.grounded ? groundTolerance : 0;
  const hit = groundBelow(queries, input, 0, lift, 0, groundTolerance + lift, motion);
  const { supportPoint, supportNormal } = motion;
  motion.halfHeight = queries.character.scratchShape.halfHeight;
  motion.groundSurface = hit?.surface ?? 0;
  if (!hit) {
    motion.grounded = false;
    motion.support = motion.supportBody = NULL_ENTITY;
    supportNormal.x = supportNormal.y = supportNormal.z = 0;
    supportPoint.x = supportPoint.y = supportPoint.z = 0;
    return motion;
  }
  motion.grounded = true;
  supportNormal.x = hit.normal.x;
  supportNormal.y = hit.normal.y;
  supportNormal.z = hit.normal.z;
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
