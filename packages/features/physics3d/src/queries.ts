import type { EntityId } from "@takten/ecs";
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
  /** Travel in metres along the normalized direction. */
  readonly distance: number;
  readonly initialOverlap: boolean;
  /** World-space surface witness and outward normal. Absent for initial overlap. */
  readonly point?: Vec3;
  readonly normal?: Vec3;
}

/** Physics3D reads the latest commit (throws before the first). Physics3D.preview reads the edit World. */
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
  /** Supporting collider and body, or NULL_ENTITY in the air. */
  readonly support: EntityId;
  readonly supportBody: EntityId;
  /** Witness in the support body's local frame. */
  readonly supportPoint: Vec3;
}
