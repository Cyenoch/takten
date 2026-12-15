import {
  defineComponent,
  defineRelation,
  f64,
  isNullEntity,
  type ComponentSnapshot,
  type EntityId,
  type World,
} from "@takten/ecs";
import type { App, Plugin } from "@takten/core";
import { detAtan2, detCos, detSin, type Mat2d } from "@takten/math";
import {
  bodyOf,
  Collider2D,
  frame,
  Frames,
  RigidBody2D,
  StaticGround2D,
  SurfaceVelocity2D,
  type Frame2D,
  type Shape2D,
  type StaticShape2D,
} from "@takten/physics2d";
import { addTransform, ChildOf, Transform2D } from "@takten/transform";

import { EMPTY } from "./cell";
import {
  cachePerCells,
  CHUNK_SCHEMA,
  chunkEntities,
  chunkSystem,
  focusFilter,
  removeAll,
  type ChunkStore,
} from "./chunkEntities";
import { chunkColliders, type ChunkCollider } from "./colliders";
import { TileLayer } from "./components";
import type { LayerContent, LiveLayer } from "./layer";
import { TILEMAP_PHASE } from "./plugin";
import { Tilemaps, type TilemapsService } from "./tilemaps";

/** Of layers that belong to a body: one per chunk with colliders. They belong to it, and it to the layer. */
const Chunk = defineComponent("TileColliderChunk", CHUNK_SCHEMA);
const ChunkOf = defineRelation("TileColliderChunkOf", { acyclic: true, onDeleteTarget: "cascade" });
const TileColliderOf = defineRelation("TileColliderOf", {
  acyclic: true,
  onDeleteTarget: "cascade",
});

/** The scale of a layer when its shapes were made. They do not follow it, so it is in them. */
const TileCollidersBuilt = defineComponent(
  "TileCollidersBuilt",
  { scaleX: f64(1), scaleY: f64(1) },
  { storage: "sparse", capacity: 256 },
);

type Scale = ComponentSnapshot<(typeof TileCollidersBuilt)["schema"]>;

/** The layer whose tiles a hit or an event is about, or undefined for other colliders. */
export function tileLayerOf(world: World, entity: EntityId): EntityId | undefined {
  // Who owns static ground has no collider of its own.
  if (world.has(entity, TileLayer) && !world.has(entity, Collider2D)) return entity;
  const chunk = world.getTarget(entity, TileColliderOf);
  return isNullEntity(chunk) ? undefined : world.getTarget(chunk, ChunkOf);
}

const cachedColliders = cachePerCells(({ tileset }, chunk) => chunkColliders(tileset, chunk));

/**
 * Makes the tiles of every `TileLayer` with `collision` on solid, and follows when its cells change: as static ground, or
 * as colliders on entities if the layer belongs to a `RigidBody2D`. Add it after `physics2dPlugin`, whose backend must
 * have static ground.
 */
export const tilemapPhysics2dPlugin: Plugin = {
  name: "tilemap.physics2d",
  requires: ["tilemap", "physics2d"],
  build(b) {
    b.component(Chunk, TileCollidersBuilt).relation(ChunkOf, TileColliderOf);
    b.system(TILEMAP_PHASE, "tilemap.colliders", colliderSystem);
  },
};

const isInBody = (world: World, layer: EntityId) => world.has(bodyOf(world, layer), RigidBody2D);

/**
 * Returns what notes the scale of a layer, and calls `changed` if the shapes were made with another one. Throws if the layer
 * is not drawn where physics has it.
 */
function scaleWatcher(world: World, changed: (layer: EntityId) => void) {
  const frames = new Frames(world);
  const now = frame();
  return (layer: LiveLayer): void => {
    const { entity } = layer;
    frames.of(entity, now);
    requireNoSkew(entity, now, layer.matrixNow());
    const { scaleX, scaleY } = now;
    if (!world.has(entity, TileCollidersBuilt)) {
      world.add(entity, TileCollidersBuilt, { scaleX, scaleY });
      return;
    }
    const was = world.get(entity, TileCollidersBuilt);
    if (was.scaleX === scaleX && was.scaleY === scaleY) return;
    world.set(entity, TileCollidersBuilt, { scaleX, scaleY });
    changed(entity);
  };
}

function requireNoSkew(
  entity: EntityId,
  { x, y, rotation, scaleX, scaleY }: Readonly<Frame2D>,
  { a, b, c, d, tx, ty }: Readonly<Mat2d>,
): void {
  const [cos, sin] = [detCos(rotation), detSin(rotation)];
  const size = Math.abs(scaleX) + Math.abs(scaleY);
  const off = Math.max(
    Math.abs(a - cos * scaleX) + Math.abs(b - sin * scaleX),
    Math.abs(c + sin * scaleY) + Math.abs(d - cos * scaleY),
  );
  const distance = Math.abs(x - tx) + Math.abs(y - ty);
  if (!(off > 1e-6 * size || distance > 1e-6 * (size + Math.abs(x) + Math.abs(y)))) return;
  throw new Error(
    `[tilemap] entity ${entity}: this tile layer is turned inside of a parent whose scaleX and scaleY differ, which physics cannot follow; scale the layer itself instead`,
  );
}

function colliderSystem(app: App): () => void {
  const { world } = app;
  const tilemaps = app.get(Tilemaps) as TilemapsService;
  const ground = app.get(StaticGround2D).addSource({
    shapesOf(owner, cx, cy) {
      if (tilemaps.isRemoved(world.getField(owner, TileLayer, "map"))) return [];
      const { layer, chunk } = tilemaps.settledChunk(owner, cx, cy);
      if (!chunk) return [];
      return shapesOf(layer, cachedColliders(layer, chunk), world.get(owner, TileCollidersBuilt));
    },
  });
  const still: ChunkStore<ChunkCollider> = {
    eachBuilt: ground.eachLoaded,
    remove: ground.remove,
    put: ({ entity }, { cx, cy }) => ground.put(entity, cx, cy),
  };
  const inBody = chunkEntities<ChunkCollider>(world, {
    Chunk,
    ChunkOf,
    build(layer, chunk, colliders) {
      const scale = world.get(layer.entity, TileCollidersBuilt);
      const isMirrored = scale.scaleX * scale.scaleY < 0;
      build(world, layer.entity, chunk, shapesOf(layer, colliders, scale), isMirrored);
    },
  });
  const store: ChunkStore<ChunkCollider> = {
    eachBuilt(layer, visit) {
      still.eachBuilt(layer, visit);
      inBody.eachBuilt(layer, visit);
    },
    remove(layer, cx, cy) {
      still.remove(layer, cx, cy);
      inBody.remove(layer, cx, cy);
    },
    put: (layer, chunk, parts) =>
      (isInBody(world, layer.entity) ? inBody : still).put(layer, chunk, parts),
  };

  const isNear = focusFilter(world);
  const followCell = (entity: EntityId, x: number, y: number): void => {
    const layer = tilemaps.layer(entity);
    const [cx, cy] = [x >> 5, y >> 5];
    const isSolid = (cell: number) => cell !== EMPTY && layer.tileset.collidersOf(cell).length > 0;
    const makesSolid = isSolid(layer.get(x, y));
    if (ground.isLoaded(entity, cx, cy)) {
      // An empty chunk would take the room of another one.
      if (makesSolid || layer.chunk(cx, cy)?.cells.some(isSolid)) ground.put(entity, cx, cy);
      else ground.remove(entity, cx, cy);
    } else if (
      makesSolid &&
      world.has(entity, TileCollidersBuilt) &&
      world.getField(entity, TileLayer, "collision") &&
      !isInBody(world, entity) &&
      isNear(layer, cx, cy)
    ) {
      ground.put(entity, cx, cy);
    }
  };
  // At once, and not in the next `tilemap` phase: whoever restores the state before it sees the new shapes as well.
  tilemaps.onChange = (layer, x, y) => {
    if (x === undefined || y === undefined) {
      if (tilemaps.isRemoved(world.getField(layer, TileLayer, "map"))) {
        removeAll(store, layer);
      } else {
        ground.eachLoaded(layer, (cx, cy) => ground.put(layer, cx, cy));
      }
    } else followCell(layer, x, y);
  };
  const layers = world.query(TileLayer);
  // Physics refuses static ground in a body, also before the next `tilemap` phase.
  world.onAdd(RigidBody2D, (_world, body) => {
    for (let i = 0, n = layers.count(); i < n; i++) {
      const layer = layers.seek(i);
      if (bodyOf(world, layer) === body) removeAll(still, layer);
    }
  });

  const watchScale = scaleWatcher(world, (layer) => removeAll(store, layer));
  return chunkSystem<ChunkCollider>(app, {
    store,
    prepare(layer) {
      const { entity } = layer;
      if (!world.getField(entity, TileLayer, "collision")) return false;
      if (layer.tileset.collision.length === 0) return false;
      // Where it was before it got a body, or lost it.
      removeAll(isInBody(world, entity) ? still : inBody, entity);
      watchScale(layer);
      return true;
    },
    partsOf: cachedColliders,
  });
}

/** The tag is the index of the collision layer. */
function shapesOf(
  { source, tileset }: LayerContent,
  colliders: readonly ChunkCollider[],
  { scaleX, scaleY }: Scale,
): StaticShape2D[] {
  return colliders.map(({ shape, layer: tag, oneWay, oneWayMargin, upX, upY, x, y }) => {
    const { name: _, sensor, velocity, ...rest } = tileset.collision[tag] as TileCollisionLayer;
    const [velocityX, velocityY] = velocity ?? [0, 0];
    return {
      ...rest,
      ...scaled(shape, scaleX, scaleY),
      offsetX: (x + source.offsetX) * scaleX,
      offsetY: (y + source.offsetY) * scaleY,
      oneWay,
      oneWayMargin: oneWayMargin * Math.abs(upX === 0 ? scaleY : scaleX),
      upX: upX === 0 ? 0 : Math.sign(upX * scaleX),
      upY: upY === 0 ? 0 : Math.sign(upY * scaleY),
      isSensor: sensor ?? false,
      velocityX: velocityX * scaleX,
      velocityY: velocityY * scaleY,
      tag,
    };
  });
}

type TileCollisionLayer = LayerContent["tileset"]["collision"][number];

function scaled(shape: Shape2D, scaleX: number, scaleY: number): Shape2D {
  if (scaleX === 1 && scaleY === 1) return shape;
  const { halfWidth = 0, halfHeight = 0, vertices } = shape;
  const points = Array.from((vertices ?? []) as readonly number[], (v, i) =>
    i % 2 === 0 ? v * scaleX : v * scaleY,
  );
  const n = points.length / 2;
  // A mirrored chain would be solid on the wrong side.
  const turned =
    scaleX * scaleY < 0
      ? Array.from({ length: n }, (_, i) => points.slice(2 * (n - 1 - i), 2 * (n - i))).flat()
      : points;
  return {
    ...shape,
    halfWidth: halfWidth * Math.abs(scaleX),
    halfHeight: halfHeight * Math.abs(scaleY),
    vertices: turned,
  };
}

type ColliderData = ComponentSnapshot<(typeof Collider2D)["schema"]>;

const DEFAULTS = Object.fromEntries(
  Object.entries(Collider2D.schema).map(([key, def]) => [
    key,
    def.isFixedArray ? [] : def.defaultValue,
  ]),
) as unknown as ColliderData;

interface BodyCollider {
  readonly collider: ColliderData;
  /** Of the entity in the layer. */
  readonly rotation: number;
  readonly vx: number;
  readonly vy: number;
}

/** A collider is solid from its own up side. If that is another one than the layer's, it is turned and its shape turned back. */
function bodyCollider(part: StaticShape2D, isMirrored: boolean): BodyCollider {
  const { tag: _, velocityX = 0, velocityY = 0, upX = 0, upY = -1, ...shape } = part;
  const collider = { ...DEFAULTS, ...shape } as ColliderData;
  if (!collider.oneWay || upY === -1)
    return { collider, rotation: 0, vx: velocityX, vy: velocityY };
  const back = (x: number, y: number) => [upX * y - upY * x, -upX * x - upY * y] as const;
  const { halfHeight, halfWidth, offsetX, offsetY, vertices } = collider;
  const [x, y] = back(offsetX, offsetY);
  const [vx, vy] = back(velocityX, velocityY);
  const angle = detAtan2(upX, -upY);
  return {
    collider: {
      ...collider,
      offsetX: x,
      offsetY: y,
      ...(upX !== 0 && { halfWidth: halfHeight, halfHeight: halfWidth }),
      vertices: Array.from(
        vertices,
        (_, i) => back(vertices[i & ~1] as number, vertices[i | 1] as number)[i & 1] as number,
      ),
    },
    rotation: isMirrored ? -angle : angle,
    vx,
    vy,
  };
}

/** Numbers that tell two colliders apart, as the components store them. */
function signature({ collider: c, rotation, vx, vy }: BodyCollider): string {
  return [
    `${rotation},${vx},${vy}`,
    `${c.shape},${c.radius},${c.halfWidth},${c.halfHeight},${c.offsetX},${c.offsetY}`,
    `${c.friction},${c.restitution},${c.layer},${c.mask},${c.isSensor},${c.oneWay},${c.oneWayMargin}`,
    ...Array.from({ length: c.vertexCount * 2 }, (_, i) => Math.fround(c.vertices[i] as number)),
  ].join();
}

const STILL = { vx: 0, vy: 0 };

/** Colliders that stay the same are kept, so bodies resting on them do not lose their contacts. */
function build(
  world: World,
  layer: EntityId,
  chunk: EntityId,
  shapes: readonly StaticShape2D[],
  isMirrored: boolean,
): void {
  const old = new Map<string, EntityId[]>();
  world.eachSource(chunk, TileColliderOf, (e) => {
    const { vx, vy } = world.has(e, SurfaceVelocity2D) ? world.get(e, SurfaceVelocity2D) : STILL;
    const rotation = world.getField(e, Transform2D, "rotation");
    const id = signature({ collider: world.get(e, Collider2D), rotation, vx, vy });
    const same = old.get(id);
    if (same) same.push(e);
    else old.set(id, [e]);
  });
  const added = shapes
    .map((part) => bodyCollider(part, isMirrored))
    .filter((made) => old.size === 0 || !old.get(signature(made))?.pop());
  for (const gone of old.values()) for (const e of gone) world.destroyImmediate(e);
  for (const { collider, rotation, vx, vy } of added) {
    const e = world.spawn();
    addTransform(world, e, { rotation });
    world.relate(e, ChildOf, layer);
    world.add(e, Collider2D, collider);
    if (vx !== 0 || vy !== 0) world.add(e, SurfaceVelocity2D, { vx, vy });
    world.relate(e, TileColliderOf, chunk);
  }
}
