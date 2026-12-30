import { entitySlot, type Cursor, type EntityId } from "@takten/ecs";
import {
  Assets,
  createDataAssets,
  DataReader,
  type AssetsApi,
  type DataFiles,
} from "@takten/assets";
import type { App } from "@takten/core";
import { logger } from "@takten/log";
import { hashString } from "@takten/math";
import { addTransform, ChildOf } from "@takten/transform";

import { EMPTY } from "./cell";
import {
  DirtyChunks,
  MAX_DIRTY_CHUNKS,
  TileDualGrid,
  TileLayer,
  TileLayerState,
} from "./components";
import { validateDualGridTileset, type DualGridEvaluator, type DualGridLink } from "./dualGrid";
import { positionKey, type CellChange } from "./edit";
import {
  checkGenerator,
  checkTiles,
  endlessLayers,
  type EndlessLayer,
  type TilemapGenerators,
} from "./generated";
import {
  LiveLayer,
  type ChunkContent,
  type LayerContent,
  type PresentationTileLayer,
} from "./layer";
import {
  CELL_LIMIT,
  CHUNK_CELLS,
  chunkKey,
  isCell,
  isGenerated,
  layerHash,
  readGeneratedMap,
  readTilemap,
  type GeneratedMap,
  type GeneratedMapDef,
  type Tilemap,
  type TilemapDef,
  type TilemapLayer,
} from "./map";
import type { NameLists } from "./names";
import type { Overrides } from "./overrides";
import { readTileSet, serializeTileSet } from "./readTileset";
import { Tilemaps } from "./serviceLayer";
import type { TileSetDef } from "./tilesetDef";
import { TileSet } from "./tileset";

export { Tilemaps };

const log = logger("tilemap");

type PresentationLayerSource =
  | { readonly kind: "map"; readonly map: number; readonly index: number }
  | { readonly kind: "dualGrid"; readonly source: TilemapLayer };

export interface TilemapsApi {
  /** Handle of a `*.tilemap.json` file. Await `app.get(Assets).whenLoaded()` before the first step that uses it. */
  file(path: string): number;
  /** Handle of a map made in code, usable at once if its tile sets are. Equal maps share a handle on every machine. */
  define(def: TilemapDef | GeneratedMapDef): number;
  /** Takes a tile set made in code and returns the path that maps name it by. */
  defineTileSet(def: TileSetDef): string;
  /** The map, or undefined while it or one of its tile sets is loading. */
  map(handle: number): Tilemap | GeneratedMap | undefined;
  /** The tile set with this path, as maps write it. */
  tileset(path: string): TileSet | undefined;
  /** The cells of a `TileLayer` entity. Throws while the map is loading. */
  layer(entity: EntityId): LiveLayer;
  /** For presentation: undefined while the map is loading. */
  tryLayer(entity: EntityId): LiveLayer | undefined;
  /** Read-only layer of a presentation entity. Pass only IDs from `app.presentation`. */
  tryPresentationLayer(entity: EntityId): PresentationTileLayer | undefined;
  /** Changes a cell for the rest of the game: a wall breaks, a door opens. It rolls back with the World. */
  setCell(entity: EntityId, x: number, y: number, cell: number): void;
  apply(entity: EntityId, changes: readonly CellChange[]): void;
  /** Takes back every change to a layer. */
  reset(entity: EntityId): void;
  /**
   * For editors: shows another version of a map file, such as one with unsaved changes. Only chunks that are other
   * arrays than before are made again. Snapshots taken before no longer fit.
   */
  replaceMap(path: string, map: Tilemap | GeneratedMap): void;
  /**
   * For editors: removes a previously loaded map file so `map(handle)` and `tryLayer(entity)` return `undefined`,
   * dependent `TileLayer` entities drop live chunks/colliders without index-out-of-bounds errors, and `replaceMap`
   * restores normal reads.
   */
  removeMap(path: string): void;
  /** True when `handle` belongs to a map removed via `removeMap`. */
  isRemoved(handle: number): boolean;
  /** The same for a tile set file. */
  replaceTileSet(path: string, def: TileSetDef): void;
  /** How many cells currently differ from their maps, out of `maxEdits`. */
  readonly editCount: number;
}

export class TilemapsService implements TilemapsApi {
  private readonly tilesets;
  private readonly maps;
  private readonly live = new Map<EntityId, LiveLayer>();
  private readonly visual = new Map<
    EntityId,
    {
      from: PresentationLayerSource;
      cached?: { source: TilemapLayer; tilesetHandle: number; layer?: PresentationTileLayer };
    }
  >();
  private readonly dualGrids = new Map<EntityId, DualGridLink>();
  private readonly dualGridConfigs = new Map<
    number,
    {
      readonly key: string;
      readonly evaluator: DualGridEvaluator;
      checkedTileset: TileSet | undefined;
    }
  >();
  private readonly removedMaps = new Set<string>();
  private readonly layerOf;
  private readonly dualGridOf;
  /** Of generated maps, with the tile sets they were made for. */
  private readonly endless = new Map<
    number,
    { readonly tilesets: readonly TileSet[]; readonly layers: readonly EndlessLayer[] }
  >();
  private readonly checked = new WeakMap<TilemapLayer, TileSet>();
  private readonly hashes = new WeakMap<
    TilemapLayer,
    { readonly tileset: TileSet; readonly hash: number }
  >();
  private stale = false;
  /** Called at once when a cell of a layer changed, or without one when all may have. @internal */
  onChange: ((entity: EntityId, x?: number, y?: number) => void) | undefined;

  constructor(
    private readonly app: App,
    private readonly assets: AssetsApi,
    private readonly overrides: Overrides,
    private readonly dirty: Cursor<(typeof DirtyChunks)["schema"]>,
    files: DataFiles | undefined,
    private readonly names: NameLists | undefined,
    private readonly generators: TilemapGenerators,
    private readonly maxChunks: number,
  ) {
    const { world } = app;
    this.tilesets = createDataAssets<TileSetDef, TileSet>(
      assets,
      "tileset",
      (r) => this.readTileSet(r),
      files,
      { readInSteps: true },
    );
    this.maps = createDataAssets<TilemapDef | GeneratedMapDef, Tilemap | GeneratedMap>(
      assets,
      "tilemap",
      (r) => this.prepare(r, isGenerated(r) ? readGeneratedMap(r) : readTilemap(r)),
      files,
      { readInSteps: true },
    );
    this.layerOf = world.query(TileLayer);
    this.dualGridOf = world.query(TileDualGrid);
    world.onRemove(TileLayer, (_world, entity) => {
      this.overrides.deleteLayer(entity);
      this.live.delete(entity);
      this.deleteDualGridFor(entity);
    });
    world.onRemove(TileDualGrid, (_world, entity) => {
      this.dualGrids.delete(entity);
    });
    if (app.hasPresentation) {
      app.presentation.onRemove(TileLayer, (_world, entity) => this.visual.delete(entity));
    }
  }

  tryPresentationLayer(entity: EntityId): PresentationTileLayer | undefined {
    const entry = this.visual.get(entity);
    if (!entry) return undefined;
    const { from } = entry;
    const source =
      from.kind === "dualGrid" ? from.source : this.explicitLayerAt(from.map, from.index);
    if (!source) {
      delete entry.cached;
      return undefined;
    }
    const cached =
      entry.cached?.source === source
        ? entry.cached
        : (entry.cached = {
            source,
            tilesetHandle: this.assets.byPath("tileset", source.tileset),
          });
    const tileset = this.tilesets.get(cached.tilesetHandle);
    if (!tileset) return undefined;
    if (cached.layer?.tileset === tileset) return cached.layer;
    let placed = source;
    if (from.kind === "dualGrid") {
      const { grid } = tileset;
      if (grid.def.shape !== "square" || grid.def.offset !== undefined) {
        throw new Error(
          `[tilemap] presentation layer ${entity}: dualGrid requires an unoffset square grid`,
        );
      }
      const known = new Set([EMPTY]);
      const where = `presentation layer ${entity} tileset "${source.tileset}"`;
      for (const cells of source.chunks.values()) checkTiles(cells, known, tileset, source, where);
      placed = { ...source, offsetX: -grid.width / 2, offsetY: -grid.height / 2 };
    } else {
      this.check(source, tileset, from.map);
    }
    const layer = new LiveLayer(this.app.presentation, entity, 0, 0, placed, tileset, {
      maxChunks: this.maxChunks,
      withChanges: (_cx, _cy, cells) => cells,
    });
    cached.layer = layer;
    return layer;
  }

  private explicitLayerAt(handle: number, index: number): TilemapLayer | undefined {
    if (this.isRemoved(handle)) return undefined;
    const map = this.maps.get(handle);
    return map && !("generator" in map) ? map.layers[index] : undefined;
  }

  /** @internal Registers the source of read-only display cells on a presentation entity. */
  registerPresentationLayer(entity: EntityId, from: PresentationLayerSource): void {
    this.visual.set(entity, { from });
  }

  get editCount(): number {
    return this.overrides.count;
  }

  file(path: string): number {
    return this.maps.file(path);
  }

  define(def: TilemapDef | GeneratedMapDef): number {
    return this.maps.inline(def);
  }

  defineTileSet(def: TileSetDef): string {
    return this.assets.nameOf(this.tilesets.inline(def));
  }

  isRemoved(handle: number): boolean {
    return handle !== 0 && this.removedMaps.has(this.assets.nameOf(handle));
  }

  map(handle: number): Tilemap | GeneratedMap | undefined {
    if (this.isRemoved(handle)) return undefined;
    const map = this.maps.get(handle);
    return map?.layers.every((l) => this.tileset(l.tileset)) ? map : undefined;
  }

  tileset(path: string): TileSet | undefined {
    return this.tilesets.get(this.assets.byPath("tileset", path));
  }

  layer(entity: EntityId): LiveLayer {
    const layer = this.tryLayer(entity);
    if (layer) return layer;
    const handle = this.app.world.getField(entity, TileLayer, "map");
    // Skipping a layer until its file arrives would make the simulation depend on loading times.
    throw this.notLoaded(entity, handle);
  }

  private notLoaded(entity: EntityId, handle: number): Error {
    if (this.isRemoved(handle)) {
      return new Error(`[tilemap] entity ${entity}: "${this.assets.nameOf(handle)}" was removed`);
    }
    return new Error(
      handle === 0
        ? `[tilemap] entity ${entity}: TileLayer.map is 0 (no map)`
        : `[tilemap] entity ${entity}: "${this.assets.nameOf(handle)}" or one of its tile sets is not loaded; await app.get(Assets).whenLoaded() before stepping`,
    );
  }

  tryLayer(entity: EntityId): LiveLayer | undefined {
    if (this.stale) this.resync();
    const { world } = this.app;
    const handle = world.getField(entity, TileLayer, "map");
    const index = world.getField(entity, TileLayer, "index");
    const known = this.live.get(entity);
    if (known?.map === handle && known.index === index) return known;
    const content = this.contentAt(entity, handle, index);
    if (!content) return undefined;
    const { source, tileset } = content;
    const layer = new LiveLayer(world, entity, handle, index, source, tileset, {
      maxChunks: this.maxChunks,
      // Until the next step, the changes are still those of the layer that the entity showed before.
      withChanges: (cx, cy, cells) =>
        this.isRetargeted(entity) ? cells : this.overrides.applyTo(entity, cx, cy, cells),
    });
    if (!this.isRetargeted(entity)) {
      this.checkContent(layer);
      layer.load(this.changesOf(entity));
    }
    this.live.set(entity, layer);
    return layer;
  }

  /** A layer of a map, or undefined while that is loading. */
  private contentAt(entity: EntityId, handle: number, index: number): LayerContent | undefined {
    const map = this.map(handle);
    if (!map) return undefined;
    const source = "generator" in map ? this.endlessOf(handle, map)[index] : map.layers[index];
    if (!source) {
      throw new Error(
        `[tilemap] entity ${entity}: TileLayer.index is ${index}, but "${this.assets.nameOf(handle)}" has ${map.layers.length} layers`,
      );
    }
    const tileset = this.tileset(source.tileset) as TileSet;
    if ("chunks" in source) this.check(source, tileset, handle);
    return { source, tileset };
  }

  /**
   * A chunk as the state has it. It follows from that alone, also after `TileLayer` was told to show another layer: until
   * the next step, or the next changed cell, this is the one from before with its changes. @internal
   */
  settledChunk(
    entity: EntityId,
    cx: number,
    cy: number,
  ): { readonly layer: LayerContent; readonly chunk: ChunkContent | undefined } {
    if (!this.isRetargeted(entity)) {
      const layer = this.layer(entity);
      return { layer, chunk: layer.chunk(cx, cy) };
    }
    const { map, index } = this.app.world.get(entity, TileLayerState);
    const layer = this.contentAt(entity, map, index);
    if (!layer) throw this.notLoaded(entity, map);
    const { source } = layer;
    const authored =
      "make" in source
        ? source.make(cx, cy)
        : (source.chunks.get(chunkKey(cx, cy)) ?? new Uint32Array(CHUNK_CELLS));
    const cells = this.overrides.applyTo(entity, cx, cy, authored);
    return { layer, chunk: { cx, cy, cells } };
  }

  setCell(entity: EntityId, x: number, y: number, cell: number): void {
    const layer = this.prepareWriteLayer(entity);
    if (!this.writeSingleCell(layer, x, y, cell)) return;
    const link = this.dualGrids.get(entity);
    if (link) this.syncDualGridCoords(link, layer, [[x, y]]);
  }

  apply(entity: EntityId, changes: readonly CellChange[]): void {
    if (changes.length === 0) return;
    const layer = this.prepareWriteLayer(entity);
    const link = this.dualGrids.get(entity);
    if (!link) {
      for (const { x, y, after } of changes) this.writeSingleCell(layer, x, y, after);
      return;
    }
    const edited: [number, number][] = [];
    for (const { x, y, after } of changes) {
      if (this.writeSingleCell(layer, x, y, after)) edited.push([x, y]);
    }
    if (edited.length > 0) this.syncDualGridCoords(link, layer, edited);
  }

  reset(entity: EntityId): void {
    const layer = this.layer(entity);
    const changes = this.changesOf(entity).map(([x, y]) => ({
      x,
      y,
      before: layer.get(x, y),
      after: layer.authored(x, y),
    }));
    this.apply(entity, changes);
  }

  /** @internal */
  registerDualGrid(
    logical: EntityId,
    visual: EntityId,
    evaluator: DualGridEvaluator,
    precheckedTileset: TileSet | undefined,
    syncNow: boolean,
  ): void {
    if (this.dualGrids.has(visual)) {
      throw new Error(
        `[tilemap] dualGrid visual entity ${visual} is already linked as a logical layer`,
      );
    }
    for (const existing of this.dualGrids.values()) {
      if (existing.visual === logical) {
        throw new Error(
          `[tilemap] dualGrid logical entity ${logical} is already linked as a visual layer`,
        );
      }
      if (existing.visual === visual && existing.logical !== logical) {
        throw new Error(
          `[tilemap] dualGrid visual entity ${visual} is already linked to logical entity ${existing.logical}`,
        );
      }
    }

    if (this.isRetargeted(visual)) {
      throw new Error(
        `[tilemap] dualGrid visual entity ${visual} has pending TileLayer target changes; step before linking`,
      );
    }

    const candidate: DualGridLink = {
      logical,
      visual,
      configId: 0,
      evaluator,
      checkedTileset: precheckedTileset,
      pendingFullSync: false,
    };
    let pendingSync = false;
    if (syncNow) {
      pendingSync = !this.syncDualGridFull(candidate);
    } else {
      const visualLayer = this.tryLayer(visual);
      if (visualLayer) this.ensureDualGridTileset(candidate, visualLayer);
    }

    const configId = this.dualGridConfigId(evaluator, candidate.checkedTileset);
    const committed: DualGridLink = { ...candidate, configId, pendingFullSync: pendingSync };
    const { world } = this.app;
    if (world.has(logical, TileDualGrid)) {
      world.set(logical, TileDualGrid, { visual, config: configId, pendingSync });
    } else {
      world.add(logical, TileDualGrid, { visual, config: configId, pendingSync });
    }
    this.dualGrids.set(logical, committed);
  }

  /** @internal */
  defineDualGridConfig(evaluator: DualGridEvaluator, checkedTileset: TileSet): number {
    return this.dualGridConfigId(evaluator, checkedTileset);
  }

  private dualGridConfigId(
    evaluator: DualGridEvaluator,
    checkedTileset: TileSet | undefined,
  ): number {
    let id = hashString(evaluator.key) || 1;
    for (;;) {
      const existing = this.dualGridConfigs.get(id);
      if (!existing) {
        this.dualGridConfigs.set(id, { key: evaluator.key, evaluator, checkedTileset });
        return id;
      }
      if (existing.key === evaluator.key && existing.evaluator.isFilled === evaluator.isFilled) {
        if (checkedTileset && !existing.checkedTileset) {
          existing.checkedTileset = checkedTileset;
        }
        return id;
      }
      id = ((id >>> 0) + 1) >>> 0 || 1;
    }
  }

  /** @internal */
  unregisterDualGrid(logical: EntityId): boolean {
    const { world } = this.app;
    const removedMap = this.dualGrids.delete(logical);
    const removedComp =
      world.isAlive(logical) && world.has(logical, TileDualGrid)
        ? world.remove(logical, TileDualGrid)
        : false;
    return removedMap || removedComp;
  }

  private deleteDualGridFor(entity: EntityId): void {
    this.unregisterDualGrid(entity);
    for (const [logical, link] of this.dualGrids) {
      if (link.visual === entity) this.unregisterDualGrid(logical);
    }
  }

  private setDualGridPending(link: DualGridLink, pending: boolean): void {
    link.pendingFullSync = pending;
    const { world } = this.app;
    if (world.isAlive(link.logical) && world.has(link.logical, TileDualGrid)) {
      world.set(link.logical, TileDualGrid, { pendingSync: pending });
    }
  }

  private ensureDualGridTileset(link: DualGridLink, visualLayer: LiveLayer): void {
    if (link.checkedTileset === visualLayer.tileset) return;
    validateDualGridTileset(visualLayer.tileset, visualLayer.source.tileset, link.evaluator);
    link.checkedTileset = visualLayer.tileset;
    const record = this.dualGridConfigs.get(link.configId);
    if (record) record.checkedTileset = visualLayer.tileset;
  }

  private prepareWriteLayer(entity: EntityId): LiveLayer {
    const layer = this.layer(entity);
    if (!this.isRetargeted(entity)) return layer;
    this.retarget(entity);
    return this.layer(entity);
  }

  private writeSingleCell(layer: LiveLayer, x: number, y: number, cell: number): boolean {
    const { entity } = layer;
    if (!isCell(x, y)) {
      throw new Error(
        `[tilemap] entity ${entity}: (${x}, ${y}) is not a cell; they go from ${-CELL_LIMIT} to ${CELL_LIMIT - 1}`,
      );
    }
    if (layer.get(x, y) === cell) return false;
    if (cell !== EMPTY) layer.tileset.tile(cell);
    if (layer.authored(x, y) === cell) this.overrides.delete(entity, x, y);
    else this.overrides.set(entity, x, y, cell);
    layer.write(x, y, cell);
    this.onChange?.(entity, x, y);
    this.markDirty(entity, x >> 5, y >> 5);
    return true;
  }

  private writeDualGridVisual(visualLayer: LiveLayer, changes: readonly CellChange[]): void {
    for (const { x, y, after } of changes) this.writeSingleCell(visualLayer, x, y, after);
  }

  private resolveDualGridVisual(link: DualGridLink): LiveLayer | undefined {
    const { world } = this.app;
    if (
      !world.isAlive(link.visual) ||
      !world.has(link.visual, TileLayer) ||
      !world.isAlive(link.logical) ||
      !world.has(link.logical, TileLayer) ||
      this.isRetargeted(link.visual)
    ) {
      if (link.configId !== 0) this.unregisterDualGrid(link.logical);
      return undefined;
    }
    const visualLayer = this.tryLayer(link.visual);
    if (!visualLayer) {
      if (link.configId !== 0) this.setDualGridPending(link, true);
      return undefined;
    }
    this.ensureDualGridTileset(link, visualLayer);
    return visualLayer;
  }

  private syncDualGridCoords(
    link: DualGridLink,
    logicalLayer: LiveLayer,
    coords: readonly (readonly [number, number])[],
  ): void {
    if (link.pendingFullSync) {
      this.syncDualGridFull(link);
      return;
    }
    const visualLayer = this.resolveDualGridVisual(link);
    if (!visualLayer) return;
    const { evaluator } = link;
    const { width, height } = evaluator;
    const seen = new Set<number>();
    const readLogical = (lx: number, ly: number) => logicalLayer.get(lx, ly);
    const visualChanges: CellChange[] = [];
    for (const [lx, ly] of coords) {
      if (lx < 0 || ly < 0 || lx >= width || ly >= height) continue;
      for (let dy = 0; dy <= 1; dy++) {
        for (let dx = 0; dx <= 1; dx++) {
          const vx = lx + dx;
          const vy = ly + dy;
          const key = positionKey(vx, vy);
          if (seen.has(key)) continue;
          seen.add(key);
          const before = visualLayer.get(vx, vy);
          const after = evaluator.visualTileAt(readLogical, vx, vy);
          if (before !== after) visualChanges.push({ x: vx, y: vy, before, after });
        }
      }
    }
    if (visualChanges.length > 0) this.writeDualGridVisual(visualLayer, visualChanges);
  }

  private syncDualGridFull(link: DualGridLink): boolean {
    const logicalLayer = this.tryLayer(link.logical);
    const visualLayer = this.resolveDualGridVisual(link);
    if (!logicalLayer || !visualLayer) return false;
    const { evaluator } = link;
    const readLogical = (lx: number, ly: number) => logicalLayer.get(lx, ly);
    const visualChanges: CellChange[] = [];
    for (let vy = 0; vy <= evaluator.height; vy++) {
      for (let vx = 0; vx <= evaluator.width; vx++) {
        const before = visualLayer.get(vx, vy);
        const after = evaluator.visualTileAt(readLogical, vx, vy);
        if (before !== after) visualChanges.push({ x: vx, y: vy, before, after });
      }
    }
    if (visualChanges.length > 0) this.writeDualGridVisual(visualLayer, visualChanges);
    if (link.configId !== 0) this.setDualGridPending(link, false);
    return true;
  }

  replaceMap(path: string, map: Tilemap | GeneratedMap): void {
    const { world } = this.app;
    const handle = this.maps.replace(path, () =>
      this.prepare(new DataReader(map, `"${path}"`), map),
    );
    this.removedMaps.delete(path);
    this.endless.delete(handle);
    const hidden = new Set<number>();
    for (const entry of this.visual.values()) {
      const { from } = entry;
      if (from.kind !== "map" || from.map !== handle) continue;
      if (!("generator" in map) && from.index < map.layers.length) continue;
      if (hidden.has(from.index)) continue;
      hidden.add(from.index);
      log.warn("Reload of {path} hides presentation layer {layer} at index {index}", {
        path,
        index: from.index,
        layer: entry.cached?.source.name ?? `#${from.index}`,
      });
    }
    for (let i = this.layerOf.count() - 1; i >= 0; i--) {
      const entity = this.layerOf.seek(i);
      if (world.getField(entity, TileLayer, "map") !== handle) continue;
      const layer = this.live.get(entity);
      if (layer) {
        const source =
          "generator" in map ? undefined : map.layers[world.getField(entity, TileLayer, "index")];
        const before = layer.source;
        if (source && "chunks" in before && propsOf(source) === propsOf(before)) {
          this.check(source, layer.tileset, handle, before.chunks);
          layer.load(this.changesOf(entity), source);
        } else this.live.delete(entity);
      }
      this.contentChanged(entity);
    }
  }

  removeMap(path: string): void {
    this.removedMaps.add(path);
    for (const handle of this.endless.keys()) {
      if (this.assets.nameOf(handle) === path) this.endless.delete(handle);
    }
    const { world } = this.app;
    for (let i = this.layerOf.count() - 1; i >= 0; i--) {
      const entity = this.layerOf.seek(i);
      const handle = world.getField(entity, TileLayer, "map");
      if (handle === 0 || this.assets.nameOf(handle) !== path) continue;
      this.live.delete(entity);
      this.contentChanged(entity);
    }
  }

  replaceTileSet(path: string, def: TileSetDef): void {
    this.tilesets.replace(path, () => this.readTileSet(new DataReader(def, `"${path}"`)));
    // A restored layer can own committed ground before its first live read.
    for (let i = this.layerOf.count() - 1; i >= 0; i--) {
      const entity = this.layerOf.seek(i);
      const { map, index } = this.app.world.get(entity, TileLayer);
      if (map === 0 || this.isRemoved(map) || this.maps.get(map)?.layers[index]?.tileset !== path)
        continue;
      this.live.delete(entity);
      this.contentChanged(entity);
    }
  }

  /** Gives new layers their state. Runs first in the `tilemap` phase. */
  attach(): void {
    const { world } = this.app;
    const { layerOf } = this;
    for (let i = layerOf.count() - 1; i >= 0; i--) {
      const entity = layerOf.seek(i);
      const { map, index } = world.get(entity, TileLayer);
      if (!world.has(entity, TileLayerState)) {
        if (map === 0 || this.isRemoved(map)) continue;
        world.add(entity, TileLayerState, { map, index });
      } else if (this.isRetargeted(entity)) this.retarget(entity);
      if (
        map === 0 ||
        this.isRemoved(map) ||
        world.getField(entity, TileLayerState, "content") !== 0
      ) {
        continue;
      }
      world.set(entity, TileLayerState, { content: this.contentOf(this.layer(entity)) });
    }
    for (const link of this.dualGrids.values()) {
      if (link.pendingFullSync) this.syncDualGridFull(link);
    }
  }

  /** Whether the entity shows another layer than its state and its changed cells are about. */
  private isRetargeted(entity: EntityId): boolean {
    const { world } = this.app;
    if (!world.has(entity, TileLayerState)) return false;
    const now = world.get(entity, TileLayer);
    const before = world.get(entity, TileLayerState);
    return now.map !== before.map || now.index !== before.index;
  }

  private retarget(entity: EntityId): void {
    const { world } = this.app;
    const { map, index } = world.get(entity, TileLayer);
    this.overrides.deleteLayer(entity);
    // It may have shown the same map before, with changes.
    this.live.delete(entity);
    this.deleteDualGridFor(entity);
    world.set(entity, TileLayerState, { content: 0, map, index });
    this.dirty.all = true;
    this.onChange?.(entity);
  }

  invalidate(): void {
    this.stale = true;
    this.resyncDualGrids();
  }

  release(): void {
    this.visual.clear();
    this.maps.release();
    this.tilesets.release();
  }

  private readTileSet(r: DataReader): TileSet {
    const tileset = new TileSet(readTileSet(r), (message) => r.fail(message), this.names);
    // `whenLoaded` of the tile set waits for what is asked for here. Without a renderer nothing needs or loads images.
    if (this.app.plugins.includes("render")) {
      for (const { texture, normal } of tileset.sources.values()) {
        if (texture !== "") this.assets.byPath("texture", texture);
        if (normal !== "") this.assets.byPath("texture", normal);
      }
    }
    return tileset;
  }

  /** Checks the generator and starts loading the tile sets; `whenLoaded` of the map waits for them as well. */
  private prepare<M extends Tilemap | GeneratedMap>(r: DataReader, map: M): M {
    if ("generator" in map) checkGenerator(r, map, this.generators);
    for (const layer of map.layers) this.assets.byPath("tileset", layer.tileset);
    return map;
  }

  /** The next step takes the layer as it is now, and makes its colliders and ground again. */
  private contentChanged(entity: EntityId): void {
    const { world } = this.app;
    for (const link of this.dualGrids.values()) {
      if (link.logical === entity || link.visual === entity) this.setDualGridPending(link, true);
    }
    if (!world.has(entity, TileLayerState)) return;
    world.set(entity, TileLayerState, { content: 0 });
    this.dirty.all = true;
    this.onChange?.(entity);
  }

  private endlessOf(handle: number, map: GeneratedMap): readonly EndlessLayer[] {
    const tilesets = map.layers.map((l) => this.tileset(l.tileset) as TileSet);
    const known = this.endless.get(handle);
    if (known?.tilesets.every((t, i) => t === tilesets[i])) return known.layers;
    const layers = endlessLayers(map, tilesets, this.generators, this.assets.nameOf(handle));
    this.endless.set(handle, { tilesets, layers });
    return layers;
  }

  private check(
    source: TilemapLayer,
    tileset: TileSet,
    handle: number,
    checked?: TilemapLayer["chunks"],
  ): void {
    if (this.checked.get(source) === tileset) return;
    const known = new Set([EMPTY]);
    const where = `"${this.assets.nameOf(handle)}" layer "${source.name}"`;
    for (const [key, cells] of source.chunks) {
      if (checked?.get(key) !== cells) checkTiles(cells, known, tileset, source, where);
    }
    this.checked.set(source, tileset);
  }

  /** Hash of everything the map says about a layer. */
  private contentOf({ source, tileset }: LiveLayer): number {
    if (!("chunks" in source)) return source.hash || 1;
    const known = this.hashes.get(source);
    if (known?.tileset === tileset) return known.hash;
    const hash = layerHash(source, serializeTileSet(tileset.def)) || 1;
    this.hashes.set(source, { tileset, hash });
    return hash;
  }

  private markDirty(entity: EntityId, cx: number, cy: number): void {
    const { dirty } = this;
    const { count } = dirty;
    for (let i = count - 1; i >= 0; i--) {
      if (dirty.layer.get(i) === entity && dirty.cx.get(i) === cx && dirty.cy.get(i) === cy) return;
    }
    if (count === MAX_DIRTY_CHUNKS) {
      dirty.all = true;
      return;
    }
    dirty.layer.set(count, entity);
    dirty.cx.set(count, cx);
    dirty.cy.set(count, cy);
    dirty.count = count + 1;
  }

  private changesOf(entity: EntityId): [number, number, number][] {
    const changes: [number, number, number][] = [];
    this.overrides.each((layer, x, y, cell) => {
      if (layer === entity) changes.push([x, y, cell]);
    });
    return changes;
  }

  private resync(): void {
    this.stale = false;
    const { world } = this.app;
    const changes = new Map<EntityId, [number, number, number][]>();
    this.overrides.each((layer, x, y, cell) => {
      const list = changes.get(layer);
      if (list) list.push([x, y, cell]);
      else changes.set(layer, [[x, y, cell]]);
    });
    for (const [entity, layer] of this.live) {
      const now = world.isAlive(entity) && world.has(entity, TileLayer);
      const shown = now ? world.get(entity, TileLayer) : undefined;
      if (
        this.isRemoved(layer.map) ||
        shown?.map !== layer.map ||
        shown.index !== layer.index ||
        this.isRetargeted(entity)
      ) {
        this.live.delete(entity);
        continue;
      }
      this.checkContent(layer);
      layer.load(changes.get(entity) ?? []);
    }
    this.resyncDualGrids();
  }

  private resyncDualGrids(): void {
    const { world } = this.app;
    this.dualGrids.clear();
    for (let i = 0, n = this.dualGridOf.count(); i < n; i++) {
      const logical = this.dualGridOf.seek(i);
      const { visual, config, pendingSync } = world.get(logical, TileDualGrid);
      const record = this.dualGridConfigs.get(config);
      if (!record) continue;
      this.dualGrids.set(logical, {
        logical,
        visual: visual as EntityId,
        configId: config,
        evaluator: record.evaluator,
        checkedTileset: record.checkedTileset,
        pendingFullSync: pendingSync,
      });
    }
  }

  private checkContent(layer: LiveLayer): void {
    const { world } = this.app;
    const { entity, source } = layer;
    if (!world.has(entity, TileLayerState)) return;
    const content = world.getField(entity, TileLayerState, "content");
    if (content === 0 || content === this.contentOf(layer)) return;
    throw new Error(
      `[tilemap] entity ${entity}: layer "${source.name}" or its tile set changed since this snapshot was taken`,
    );
  }
}

/** Everything but the cells. */
function propsOf(layer: TilemapLayer): string {
  const { chunks: _, ...props } = layer;
  return JSON.stringify(props);
}

export interface SpawnTilemapOptions {
  readonly map: number;
  readonly x?: number;
  readonly y?: number;
  /** `layers.index(name)` of the renderer, for all of the map's layers. */
  readonly layer?: number;
  /** Added to the z of every layer. */
  readonly zIndex?: number;
}

/** Spawns a map: one parent, and a `TileLayer` child per layer in the map's order. Destroying the parent removes all. */
export function spawnTilemap(app: App, options: SpawnTilemapOptions): SpawnedTilemap {
  return spawnLayers(app, options, "simulation");
}

/** Spawns a loaded or defined explicit-cell map as read-only layers under one presentation root. */
export function spawnPresentationTilemap(app: App, options: SpawnTilemapOptions): SpawnedTilemap {
  return spawnLayers(app, options, "presentation");
}

export interface SpawnedTilemap {
  readonly root: EntityId;
  readonly layers: readonly EntityId[];
}

function spawnLayers(
  app: App,
  { map: handle, x = 0, y = 0, layer = 0, zIndex = 0 }: SpawnTilemapOptions,
  target: "simulation" | "presentation",
): SpawnedTilemap {
  const world = target === "simulation" ? app.world : app.presentation;
  const tilemaps = app.get(Tilemaps) as TilemapsService;
  const map = tilemaps.map(handle);
  if (!map) {
    throw new Error(
      `[tilemap] cannot spawn "${app.get(Assets).nameOf(handle)}" before it is loaded; await app.get(Assets).whenLoaded()`,
    );
  }
  if (target === "presentation" && "generator" in map) {
    throw new Error(
      `[tilemap] presentation map "${app.get(Assets).nameOf(handle)}" requires explicit cells`,
    );
  }
  const root = world.spawn();
  addTransform(world, root, { x, y });
  // Renderers put the lower slot behind where the z is the same, and free slots come in any order.
  const layers = map.layers.map(() => world.spawn()).sort((a, b) => entitySlot(a) - entitySlot(b));
  layers.forEach((entity, index) => {
    // The first step computes world matrices; until then the child is drawn where its parent is.
    addTransform(world, entity);
    world.relate(entity, ChildOf, root);
    world.add(entity, TileLayer, {
      map: handle,
      index,
      layer,
      zIndex,
      collision: target === "simulation",
      occlusion: target === "simulation",
    });
    if (target === "presentation") {
      tilemaps.registerPresentationLayer(entity, { kind: "map", map: handle, index });
    }
  });
  return { root, layers };
}
