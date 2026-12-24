import { NULL_ENTITY, type EntityId } from "@takten/ecs";
import type { Quaternion, Vec3 } from "@takten/math";

export type QueryPose3D = Vec3 & Partial<Quaternion>;

export type QueryShape3D =
  | { readonly shape: "sphere"; readonly radius: number }
  | { readonly shape: "box"; readonly hx: number; readonly hy: number; readonly hz: number }
  | {
      readonly shape: "capsule" | "cylinder";
      readonly radius: number;
      readonly halfHeight: number;
    };

export interface QueryFilter3D {
  /** Match collider membership and filter respectively. Both default to all 16 bits. */
  readonly layers?: number;
  readonly mask?: number;
  /** Include sensors alongside solids. Defaults to false. */
  readonly sensors?: boolean;
  /** Ignore a collider or all colliders of a body, using complete entity ids. */
  readonly exclude?: EntityId | readonly EntityId[];
}

export interface OverlapHit3D {
  readonly collider: EntityId;
  readonly body: EntityId;
  readonly sensor: boolean;
}

export interface CastHit3D extends OverlapHit3D {
  readonly surface: number;
  /** Travel in metres along the normalized direction. */
  readonly distance: number;
  readonly initialOverlap: boolean;
  /** World-space surface witness and outward normal. Absent for initial overlap. */
  readonly point?: Vec3;
  readonly normal?: Vec3;
}

/**
 * Caller-owned reusable output for first-hit ray and shape-sweep queries.
 * On a miss, ids reset to NULL_ENTITY, flags to false, and all scalars and vectors to zero
 * while preserving `point` and `normal` object identity. On initial overlap, `distance` is zero,
 * `initialOverlap` is true, and both vectors are zeroed.
 */
export interface HitBuffer3D {
  collider: EntityId;
  body: EntityId;
  sensor: boolean;
  surface: number;
  distance: number;
  initialOverlap: boolean;
  point: Vec3;
  normal: Vec3;
}

/**
 * Caller-owned equal-length columns for bounded overlap queries.
 * Only the first `count` rows are valid, ordered by ascending full collider EntityId.
 * `required` reports the total eligible hit count even when capacity is zero or insufficient.
 */
export interface OverlapBuffer3D {
  colliders: Uint32Array;
  bodies: Uint32Array;
  sensors: Uint8Array;
  count: number;
  required: number;
}

/** Allocate a zeroed reusable first-hit buffer owned by the caller. */
export function createHitBuffer3D(): HitBuffer3D {
  return {
    collider: NULL_ENTITY,
    body: NULL_ENTITY,
    sensor: false,
    surface: 0,
    distance: 0,
    initialOverlap: false,
    point: { x: 0, y: 0, z: 0 },
    normal: { x: 0, y: 0, z: 0 },
  };
}

/** Allocate caller-owned equal-length overlap columns for the given capacity. */
export function createOverlapBuffer3D(capacity: number): OverlapBuffer3D {
  if (!Number.isSafeInteger(capacity) || capacity < 0) {
    throw new Error("[physics3d] overlap buffer capacity must be a nonnegative integer");
  }
  return {
    colliders: new Uint32Array(capacity),
    bodies: new Uint32Array(capacity),
    sensors: new Uint8Array(capacity),
    count: 0,
    required: 0,
  };
}

/**
 * Spatial queries against a 3D collision scene.
 * `Physics3D` reads the latest committed physics step (throws before the first commit).
 * `Physics3D.preview` reads the authored edit World immediately without waiting for a commit.
 * All queries are read-only, use full entity lifetimes, and break distance ties by ascending
 * full collider EntityId with initial overlap preceding a surface entry at distance zero.
 */
export interface PhysicsQueries3D {
  ray(
    origin: Vec3,
    direction: Vec3,
    distance: number,
    filter?: QueryFilter3D,
  ): readonly CastHit3D[];
  sweep(
    shape: QueryShape3D,
    pose: QueryPose3D,
    direction: Vec3,
    distance: number,
    filter?: QueryFilter3D,
  ): readonly CastHit3D[];
  overlap(shape: QueryShape3D, pose: QueryPose3D, filter?: QueryFilter3D): readonly OverlapHit3D[];
  rayFirst(
    origin: Vec3,
    direction: Vec3,
    metres: number,
    out: HitBuffer3D,
    filter?: QueryFilter3D,
  ): boolean;
  sweepFirst(
    shape: QueryShape3D,
    pose: QueryPose3D,
    direction: Vec3,
    metres: number,
    out: HitBuffer3D,
    filter?: QueryFilter3D,
  ): boolean;
  occluded(origin: Vec3, direction: Vec3, metres: number, filter?: QueryFilter3D): boolean;
  overlapInto(
    shape: QueryShape3D,
    pose: QueryPose3D,
    out: OverlapBuffer3D,
    filter?: QueryFilter3D,
  ): "complete" | "overflow";
}

export interface CharacterMotion3D {
  /** Retained one-shot displacement during placement. */
  readonly pending: Vec3;
  /** Contributions in metres consumed on this step, before collision correction. */
  readonly velocityDelta: Vec3;
  readonly displacement: Vec3;
  readonly requestedCarry: Vec3;
  readonly carry: Vec3;
  /** Total displacement including realized carry. */
  readonly achieved: Vec3;
  readonly normals: readonly Vec3[];
  readonly grounded: boolean;
  readonly groundSurface: number;
  /** Supporting collider and body, or NULL_ENTITY in the air. */
  readonly support: EntityId;
  readonly supportBody: EntityId;
  /** Witness in the support body's local frame. */
  readonly supportPoint: Vec3;
  /** World-space supporting plane normal, zero when unsupported. */
  readonly supportNormal: Vec3;
  /** First blocking collider in travel order, or NULL_ENTITY. */
  readonly firstContact: EntityId;
  /** Actual capsule half-height after clearance checks. */
  readonly halfHeight: number;
}
