import type { EntityId } from "@takten/ecs";
import type { Rect } from "@takten/math";

import type { QueryShape2D } from "./shapes";
import type { GroundPart2D } from "./staticGround";

export interface QueryFilter2D {
  /** Only colliders whose `layer` shares a bit with this. Default: all. */
  readonly layers?: number;
  /** Only colliders whose `mask` shares a bit with this. Default: all. */
  readonly mask?: number;
  /** Also report sensors. Default: false. */
  readonly sensors?: boolean;
  /**
   * `false` ignores one-way colliders. By default overlaps include them, and casts hit them from their up side only. A cast that
   * starts inside of one hits it if that side is the nearest one and at most `oneWayMargin` away.
   */
  readonly oneWay?: boolean;
  /** Ignores this collider, or every collider of this body. */
  readonly exclude?: EntityId | readonly EntityId[];
}

export interface CastFilter2D extends QueryFilter2D {
  /** Stop this far from the surface instead of touching it. Default: 0. */
  readonly margin?: number;
}

/** An entity query with its own circle squashed along world y. Child colliders keep their original shapes. */
export interface CharacterFootprint2D {
  readonly entity: EntityId;
  /** Positive vertical radius multiplier, keeping the bottom of the circle in place. */
  readonly yRatio: number;
}

export interface CastHit2D {
  /** The entity with the `Collider2D`, or the owner of the static ground. */
  readonly entity: EntityId;
  /** The body it belongs to, see `bodyOf`; the same as `entity` for a static collider. */
  readonly body: EntityId;
  /** Point on the surface that was hit. */
  readonly x: number;
  readonly y: number;
  /** Unit surface normal, pointing back at the caster. */
  readonly nx: number;
  readonly ny: number;
  /** How much of the motion was travelled before the hit, 0 to 1. */
  readonly fraction: number;
  /** Set if it was static ground, whose owner is `entity`. */
  readonly part?: GroundPart2D;
}

export interface Penetration2D {
  readonly entity: EntityId;
  readonly body: EntityId;
  /** Moving the shape by `depth` along this unit vector separates the two. */
  readonly nx: number;
  readonly ny: number;
  readonly depth: number;
  /** As in `CastHit2D`. */
  readonly part?: GroundPart2D;
}

export interface SlideResult2D {
  readonly x: number;
  readonly y: number;
  readonly hit: boolean;
  /** Unit normal of the last surface that blocked or pushed out the shape, or (0, 0) when `hit` is false. */
  readonly nx: number;
  readonly ny: number;
}

export interface MassData2D {
  readonly mass: number;
  /** About the centre of mass; `Infinity` with fixed rotation or without a collider. */
  readonly inertia: number;
  /** Centre of mass in the world. */
  readonly x: number;
  readonly y: number;
}

/** An outline in world coordinates; feed it to the renderer's debug draw. */
export type DebugShape2D = {
  readonly entity: EntityId;
  readonly type: "static" | "kinematic" | "dynamic";
  readonly isSensor: boolean;
} & (
  | { readonly kind: "circle"; readonly x: number; readonly y: number; readonly radius: number }
  /** x0, y0, x1, y1, ... */
  | { readonly kind: "path"; readonly points: readonly number[]; readonly closed: boolean }
);

/**
 * Queries see the current `Transform2D` and `Collider2D` values, including ones written a moment ago, and static ground.
 * Results depend only on the Arena: hits are ordered by fraction, then entity slot; overlaps by entity slot.
 *
 * Where a query takes a shape, an entity id stands for the collider on that entity and, if it has a `RigidBody2D`, the
 * solid ones on its children, placed as if the entity were at the given position. It then never reports colliders of
 * the same body and follows `layer` / `mask`.
 *
 * Chains are hit from their open side only. They are lines: a shape entirely behind one does not overlap it.
 */
export interface Physics2DApi {
  /** First hit on the segment. A collider containing the start is hit at fraction 0. */
  raycast(x0: number, y0: number, x1: number, y1: number, filter?: QueryFilter2D): CastHit2D | null;
  /** The first hit on every collider, and on every tag of the static ground of an owner. */
  raycastAll(x0: number, y0: number, x1: number, y1: number, filter?: QueryFilter2D): CastHit2D[];

  /**
   * Sweeps a shape by (dx, dy) without rotating it and returns the first hit. A collider already touching (or within
   * `margin`) at the start is hit at fraction 0 only if the motion goes into it, so sliding along it or leaving it works.
   * A motion that only grazes a collider, or ends just as it touches, is not a hit.
   */
  castShape(
    shape: QueryShape2D | EntityId | CharacterFootprint2D,
    x: number,
    y: number,
    rotation: number,
    dx: number,
    dy: number,
    filter?: CastFilter2D,
  ): CastHit2D | null;
  /** The first hit on every collider in the way. */
  castShapeAll(
    shape: QueryShape2D | EntityId,
    x: number,
    y: number,
    rotation: number,
    dx: number,
    dy: number,
    filter?: CastFilter2D,
  ): CastHit2D[];

  overlapPoint(x: number, y: number, filter?: QueryFilter2D): EntityId[];
  overlapCircle(x: number, y: number, radius: number, filter?: QueryFilter2D): EntityId[];
  overlapAabb(
    minX: number,
    minY: number,
    maxX: number,
    maxY: number,
    filter?: QueryFilter2D,
  ): EntityId[];
  overlapShape(
    shape: QueryShape2D | EntityId,
    x: number,
    y: number,
    rotation: number,
    filter?: QueryFilter2D,
  ): EntityId[];
  /** Fast boolean counterpart to `overlapShape` without allocating an entity list. */
  overlaps(
    shape: QueryShape2D | EntityId,
    x: number,
    y: number,
    rotation?: number,
    filter?: QueryFilter2D,
  ): boolean;
  /** Like `overlapShape`, with the way out of each overlap; a chain can appear once per edge. */
  penetrations(
    shape: QueryShape2D | EntityId | CharacterFootprint2D,
    x: number,
    y: number,
    rotation: number,
    filter?: QueryFilter2D,
  ): Penetration2D[];
  /**
   * Pushes a non-rotating shape out of any existing penetrations and sweeps it by `(dx, dy)`, sliding along blocking
   * surfaces. With `(dx, dy) = (0, 0)` it only unsticks. `filter.margin` sets the skin gap (default `2e-5 * unitsPerMeter`).
   */
  slide(
    shape: QueryShape2D | EntityId,
    x: number,
    y: number,
    dx: number,
    dy: number,
    filter?: CastFilter2D,
  ): SlideResult2D;

  /**
   * Runs many queries faster: changes to transforms and colliders are looked up once, when the batch starts.
   * Do not move, add or remove colliders inside `fn`.
   */
  batch<T>(fn: () => T): T;

  /** Changes the velocity of a dynamic body at once; no effect on other bodies. Default point: the centre of mass. */
  applyImpulse(entity: EntityId, ix: number, iy: number, atX?: number, atY?: number): void;
  applyAngularImpulse(entity: EntityId, impulse: number): void;
  /** A force acting for one simulation step: call it every step for as long as it lasts. */
  applyForce(entity: EntityId, fx: number, fy: number, atX?: number, atY?: number): void;

  /** Of a dynamic body. */
  massOf(body: EntityId): MassData2D;

  /**
   * What a moving body can reach in the next step at its velocity, and a quarter of a metre more: there static ground has to
   * be loaded. A body that is hit or pulled gets farther. Where that happens, load as much more around it as the fastest
   * body moves in a step.
   */
  sweptBounds(body: EntityId): Rect;

  debugShapes(): DebugShape2D[];
}

/** What `backend.create` returns: the API plus the step the plugin runs in the `physics` phase. */
export interface Physics2DDevice extends Physics2DApi {
  /** Velocity driven kinematics. Omit a limit when the solver has no such clamp. */
  readonly kinematicLimits?: {
    readonly metersPerSecond?: number;
    readonly radiansPerStep?: number;
  };
  /** Advances all bodies, writes `Transform2D` and `Velocity2D`, and emits the contact and sensor events. */
  step(dt: number): void;
}

export { Physics2D, type Physics2DBackend } from "./layer";
