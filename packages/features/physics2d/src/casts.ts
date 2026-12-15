import {
  Write,
  bool,
  defineComponent,
  eid,
  f32,
  f64,
  fixedArray,
  u32,
  u8,
  NULL_ENTITY,
  type ComponentInit,
  type EntityId,
  type World,
} from "@takten/ecs";
import type { App } from "@takten/core";
import { detCos, detSin } from "@takten/math";

import { MAX_POLYGON_VERTICES, ShapeKind } from "./components";
import { Physics2D, type CastHit2D, type Physics2DApi, type QueryFilter2D } from "./contract";
import { Frames, bodyOf, frame } from "./hierarchy";
import type { Shape2D } from "./shapes";

/** Hits that a `ShapeCast2D` keeps, the nearest first. */
export const MAX_CAST_HITS = 8;

const target = {
  /** While false the result stays as it is. */
  enabled: bool(true),
  /** End of the cast, relative to the entity, whose position is the start. It turns with the entity. */
  targetX: f64(0),
  targetY: f64(0),
  /** Only colliders whose `layer` shares a bit with this. */
  layers: u32(0xffffffff),
  /** Also hit sensors. */
  sensors: bool(false),
  /** Also hit the body that the entity belongs to. */
  hitOwnBody: bool(false),
};

/**
 * Casts a ray in every step, right after physics has moved the bodies, and keeps the first hit. Needs a `Transform2D`; as
 * a child of a body it moves with it. The entities of a result can be destroyed later on: check `world.isAlive`.
 */
export const RayCast2D = defineComponent(
  "RayCast2D",
  {
    ...target,
    // Written by physics.
    hit: bool(false),
    /** The collider and its body. */
    entity: eid(),
    body: eid(),
    /** Of static ground, whose owner is the entity. */
    tag: u8(0),
    x: f64(0),
    y: f64(0),
    nx: f64(0),
    ny: f64(0),
    /** How far along the ray, 1 without a hit. */
    fraction: f64(1),
  },
  { storage: "sparse", capacity: 64 },
);

/**
 * Like `RayCast2D` for a convex shape, which it sweeps to the target without turning it. Build the shape fields with
 * `circle`, `box`, `capsule`, `polygon` or `segment`. A target of (0, 0) does not find what already overlaps: use a
 * sensor for that.
 */
export const ShapeCast2D = defineComponent(
  "ShapeCast2D",
  {
    ...target,
    shape: u8(ShapeKind.Circle),
    radius: f64(8),
    halfWidth: f64(8),
    halfHeight: f64(8),
    vertexCount: u8(0),
    vertices: fixedArray(f32(0), MAX_POLYGON_VERTICES * 2),
    /** Distance to keep from what it hits. */
    margin: f64(0),
    // Written by physics.
    /** How far the shape can go before the first hit, 1 without one. */
    fraction: f64(1),
    /** Number of colliders hit, at most `MAX_CAST_HITS`; the arrays below hold that many, the nearest first. */
    hits: u8(0),
    entities: fixedArray(eid(), MAX_CAST_HITS),
    bodies: fixedArray(eid(), MAX_CAST_HITS),
    tags: fixedArray(u8(0), MAX_CAST_HITS),
    x: fixedArray(f64(0), MAX_CAST_HITS),
    y: fixedArray(f64(0), MAX_CAST_HITS),
    nx: fixedArray(f64(0), MAX_CAST_HITS),
    ny: fixedArray(f64(0), MAX_CAST_HITS),
    fractions: fixedArray(f64(0), MAX_CAST_HITS),
  },
  { storage: "sparse", capacity: 32 },
);

/** Updates a `RayCast2D` now, for example after moving it, instead of after the next physics step. */
export function updateRayCast(app: App, entity: EntityId): void {
  castRay(app.world, app.get(Physics2D), new Frames(app.world), entity);
}

/** Updates a `ShapeCast2D` now. */
export function updateShapeCast(app: App, entity: EntityId): void {
  sweepShape(app.world, app.get(Physics2D), new Frames(app.world), entity);
}

/** Updates all casts that are enabled. */
export function castSystem(app: App): () => void {
  const { world } = app;
  const rays = world.query(Write(RayCast2D));
  const shapes = world.query(Write(ShapeCast2D));
  const frames = new Frames(world);
  const physics = app.get(Physics2D);
  return () => {
    if (rays.isEmpty() && shapes.isEmpty()) return;
    physics.batch(() => {
      rays.each((e, cast) => {
        if (cast.enabled) castRay(world, physics, frames, e);
      });
      shapes.each((e, cast) => {
        if (cast.enabled) sweepShape(world, physics, frames, e);
      });
    });
  };
}

const place = frame();

interface Target {
  readonly targetX: number;
  readonly targetY: number;
  readonly layers: number;
  readonly sensors: boolean;
  readonly hitOwnBody: boolean;
}

/** Motion and filter of a cast; `place` becomes its start. */
function aim(world: World, frames: Frames, entity: EntityId, cast: Target) {
  frames.of(entity, place);
  const c = detCos(place.rotation);
  const s = detSin(place.rotation);
  const filter: QueryFilter2D = {
    layers: cast.layers,
    sensors: cast.sensors,
    ...(cast.hitOwnBody ? {} : { exclude: bodyOf(world, entity) }),
  };
  return {
    dx: c * cast.targetX - s * cast.targetY,
    dy: s * cast.targetX + c * cast.targetY,
    filter,
  };
}

function castRay(world: World, physics: Physics2DApi, frames: Frames, entity: EntityId): void {
  const { dx, dy, filter } = aim(world, frames, entity, world.get(entity, RayCast2D));
  const hit = physics.raycast(place.x, place.y, place.x + dx, place.y + dy, filter);
  world.set(entity, RayCast2D, {
    hit: hit !== null,
    entity: hit?.entity ?? NULL_ENTITY,
    body: hit?.body ?? NULL_ENTITY,
    tag: hit?.part?.tag ?? 0,
    x: hit?.x ?? 0,
    y: hit?.y ?? 0,
    nx: hit?.nx ?? 0,
    ny: hit?.ny ?? 0,
    fraction: hit?.fraction ?? 1,
  });
}

function sweepShape(world: World, physics: Physics2DApi, frames: Frames, entity: EntityId): void {
  const cast = world.get(entity, ShapeCast2D);
  const { dx, dy, filter } = aim(world, frames, entity, cast);
  const { x, y, rotation } = place;
  const hits = physics
    .castShapeAll(cast as Shape2D, x, y, rotation, dx, dy, { ...filter, margin: cast.margin })
    .slice(0, MAX_CAST_HITS);
  const each = (value: (hit: CastHit2D) => number) =>
    Array.from({ length: MAX_CAST_HITS }, (_, i) => (hits[i] ? value(hits[i]) : 0));
  const result: ComponentInit<(typeof ShapeCast2D)["schema"]> = {
    fraction: hits[0]?.fraction ?? 1,
    hits: hits.length,
    entities: each((h) => h.entity) as EntityId[],
    bodies: each((h) => h.body) as EntityId[],
    tags: each((h) => h.part?.tag ?? 0),
    x: each((h) => h.x),
    y: each((h) => h.y),
    nx: each((h) => h.nx),
    ny: each((h) => h.ny),
    fractions: each((h) => h.fraction),
  };
  world.set(entity, ShapeCast2D, result);
}
