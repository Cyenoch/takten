import {
  defineComponent,
  i16,
  u8,
  type DenseComponentDef,
  type EntityId,
  type ExclusiveRelationDef,
  type World,
} from "@takten/ecs";
import type { App } from "@takten/core";
import { Transform2D, worldPositionNow } from "@takten/transform";

import { DirtyChunks, TileLayer, TileLayerState } from "./components";
import {
  grownRange,
  isInRange,
  type ChunkContent,
  type ChunkRange,
  type LayerContent,
  type LiveLayer,
  type TileChunk,
} from "./layer";
import { CHUNK_SIZE, chunkKey, chunkX, chunkY } from "./map";
import { Tilemaps } from "./tilemaps";

/**
 * Put it on players and whatever else has to collide far from them: as soon as one entity has it, only chunks near
 * such an entity are solid and have occluders. Everything else out there falls through floors, and rays pass.
 * Layers of generated maps have none at all without it, and no ground for navigation either.
 */
export const TileFocus = defineComponent(
  "TileFocus",
  {
    /** How many chunks of 32x32 cells around the entity's own, in each direction. They go one chunk later than they come. */
    chunks: u8(2),
  },
  { storage: "sparse", capacity: 256 },
);

/** The schema of the component that says which chunk an entity stands for. */
export const CHUNK_SCHEMA = { cx: i16(0), cy: i16(0) };

/** Returns the chunks around every `TileFocus`, in the cells of a layer. */
export function focusReader(world: World): (layer: LiveLayer) => ChunkRange[] {
  const focuses = world.query(TileFocus, Transform2D);
  return (layer) =>
    Array.from({ length: focuses.count() }, (_, i) => {
      const entity = focuses.seek(i);
      const at = worldPositionNow(world, entity, { x: 0, y: 0 });
      const cell = layer.worldToCell(at.x, at.y);
      const [x, y] = [Math.floor(cell.x / CHUNK_SIZE), Math.floor(cell.y / CHUNK_SIZE)];
      const reach = world.getField(entity, TileFocus, "chunks");
      return grownRange({ minX: x, minY: y, maxX: x, maxY: y }, reach);
    });
}

/** Whether a chunk of a layer is near enough to a `TileFocus` to have parts, if that matters. */
export function focusFilter(world: World): (layer: LiveLayer, cx: number, cy: number) => boolean {
  const focusRanges = focusReader(world);
  return (layer, cx, cy) => {
    const ranges = focusRanges(layer);
    if (ranges.length === 0) return !layer.endless;
    return ranges.some((range) => isInRange(range, cx, cy));
  };
}

/** Where the parts are that a system makes from the chunks of a layer. */
export interface ChunkStore<P> {
  /** Visits the chunks that have parts. */
  eachBuilt(layer: EntityId, visit: (cx: number, cy: number) => void): void;
  /** Does nothing for a chunk without parts. `eachBuilt` was called for the layer before. */
  remove(layer: EntityId, cx: number, cy: number): void;
  /** Replaces the parts of a chunk by others. */
  put(layer: LiveLayer, chunk: TileChunk, parts: readonly P[]): void;
}

export function removeAll(
  { eachBuilt, remove }: Pick<ChunkStore<never>, "eachBuilt" | "remove">,
  layer: EntityId,
): void {
  const chunks: (readonly [number, number])[] = [];
  eachBuilt(layer, (cx, cy) => chunks.push([cx, cy]));
  for (const [cx, cy] of chunks) remove(layer, cx, cy);
}

interface ChunkBuilder<P> {
  readonly store: ChunkStore<P>;
  /** Runs before the parts are made. False: this layer has none. */
  prepare(layer: LiveLayer): boolean;
  /** What a chunk should have. Asked every step for chunks without any, so it has to be cached. */
  partsOf(layer: LiveLayer, chunk: TileChunk): readonly P[];
  /** Which chunks of an endless layer have parts. Default: those around every `TileFocus`. */
  rangesOf?(layer: LiveLayer): readonly ChunkRange[];
}

interface ChunkEntityOptions<P> {
  /** Component of the entity that each chunk has, and its relation to the layer. */
  readonly Chunk: DenseComponentDef<string, typeof CHUNK_SCHEMA>;
  readonly ChunkOf: ExclusiveRelationDef;
  /** Replaces the entities of one chunk by others. */
  build(layer: LiveLayer, chunkEntity: EntityId, parts: readonly P[]): void;
}

/** Parts that are entities. */
export function chunkEntities<P>(
  world: World,
  { Chunk, ChunkOf, build }: ChunkEntityOptions<P>,
): ChunkStore<P> {
  /** Per layer those of its chunks, as `eachBuilt` saw them last. */
  const entities = new Map<EntityId, Map<number, EntityId>>();
  return {
    eachBuilt(layer, visit) {
      const chunks = new Map<number, EntityId>();
      world.eachSource(layer, ChunkOf, (e) => {
        const { cx, cy } = world.get(e, Chunk);
        chunks.set(chunkKey(cx, cy), e);
      });
      if (chunks.size > 0) entities.set(layer, chunks);
      else entities.delete(layer);
      for (const key of chunks.keys()) visit(chunkX(key), chunkY(key));
    },
    remove(layer, cx, cy) {
      const chunks = entities.get(layer);
      const key = chunkKey(cx, cy);
      const chunk = chunks?.get(key);
      if (chunks === undefined || chunk === undefined) return;
      world.destroyImmediate(chunk);
      chunks.delete(key);
      if (chunks.size === 0) entities.delete(layer);
    },
    put(layer, { key, cx, cy }, parts) {
      let chunk = entities.get(layer.entity)?.get(key);
      if (chunk === undefined) {
        chunk = world.spawn();
        world.add(chunk, Chunk, { cx, cy });
        world.relate(chunk, ChunkOf, layer.entity);
      }
      build(layer, chunk, parts);
    },
  };
}

/** A system that keeps the parts of every layer in step with its cells and with `TileFocus`. */
export function chunkSystem<P>(
  app: App,
  { store, prepare, partsOf, rangesOf }: ChunkBuilder<P>,
): () => void {
  const { world } = app;
  const tilemaps = app.get(Tilemaps);
  const dirty = world.resource(DirtyChunks);
  const layers = world.query(TileLayer, TileLayerState);
  const focusRanges = focusReader(world);

  /** Chunks in the ranges; those that have parts already may be one further away. */
  const chunksNear = (
    layer: LiveLayer,
    ranges: readonly ChunkRange[],
    existing: ReadonlySet<number>,
  ): TileChunk[] => {
    const near = new Map<number, TileChunk>();
    for (const range of ranges) {
      const outer = grownRange(range, 1);
      for (let cy = outer.minY; cy <= outer.maxY; cy++) {
        for (let cx = outer.minX; cx <= outer.maxX; cx++) {
          const key = chunkKey(cx, cy);
          if (near.has(key) || !(isInRange(range, cx, cy) || existing.has(key))) continue;
          const chunk = layer.chunk(cx, cy);
          if (chunk) near.set(key, chunk);
        }
      }
    }
    return [...near.values()].sort((a, b) => a.key - b.key);
  };

  const wantedChunks = (layer: LiveLayer, existing: ReadonlySet<number>) => {
    if (layer.endless) return chunksNear(layer, (rangesOf ?? focusRanges)(layer), existing);
    const ranges = focusRanges(layer);
    return ranges.length > 0 ? chunksNear(layer, ranges, existing) : layer.chunks();
  };

  /** Removes what should not be there. Returns what is missing. */
  const clear = (entity: EntityId): (readonly [LiveLayer, TileChunk, readonly P[]])[] => {
    const map = world.getField(entity, TileLayer, "map");
    const shows = map !== 0 && !tilemaps.isRemoved(map);
    const layer = shows ? tilemaps.layer(entity) : undefined;
    // First: it may remove parts.
    const isWanted = layer !== undefined && prepare(layer);
    const existing = new Set<number>();
    store.eachBuilt(entity, (cx, cy) => existing.add(chunkKey(cx, cy)));
    const gone = new Set(existing);
    const changed = new Set<number>();
    for (let i = 0; i < dirty.count; i++) {
      if (dirty.layer.get(i) === entity) changed.add(chunkKey(dirty.cx.get(i), dirty.cy.get(i)));
    }
    const missing: (readonly [LiveLayer, TileChunk, readonly P[]])[] = [];
    if (isWanted) {
      for (const chunk of wantedChunks(layer, existing)) {
        if (existing.has(chunk.key) && !dirty.all && !changed.has(chunk.key)) {
          gone.delete(chunk.key);
          continue;
        }
        const parts = partsOf(layer, chunk);
        // Which empty chunks a layer knows depends on its past, so they must not leave a trace in the World.
        if (parts.length === 0) continue;
        gone.delete(chunk.key);
        missing.push([layer, chunk, parts]);
      }
    }
    for (const key of gone) store.remove(entity, chunkX(key), chunkY(key));
    return missing;
  };

  world.onRemove(TileLayer, (_world, layer) => removeAll(store, layer));

  const ids: EntityId[] = [];
  return () => {
    ids.length = 0;
    for (let i = 0, n = layers.count(); i < n; i++) ids.push(layers.seek(i));
    // New entities get the next free slots, so the order must not depend on the query.
    ids.sort((a, b) => a - b);
    // Of all layers first: what goes makes room for what comes.
    const missing = ids.flatMap(clear);
    for (const [layer, chunk, parts] of missing) store.put(layer, chunk, parts);
  };
}

/** Remembers what was made from a chunk's cells, which are replaced whenever they change. */
export function cachePerCells<T>(
  make: (layer: LayerContent, chunk: ChunkContent) => T,
): (layer: LayerContent, chunk: ChunkContent) => T {
  type Entry = Pick<LiveLayer, "tileset"> & { offsetX: number; offsetY: number; made: T };
  const cache = new WeakMap<Uint32Array, Entry>();
  return (layer, chunk) => {
    const { tileset, source } = layer;
    const { offsetX, offsetY } = source;
    const known = cache.get(chunk.cells);
    if (known?.tileset === tileset && known.offsetX === offsetX && known.offsetY === offsetY) {
      return known.made;
    }
    const made = make(layer, chunk);
    cache.set(chunk.cells, { tileset, offsetX, offsetY, made });
    return made;
  };
}
