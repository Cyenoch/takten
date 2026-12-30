import {
  defineBinaryResource,
  defineComponent,
  defineRuntimeResource,
  i16,
  u32,
  u8,
  type EntityId,
} from "@takten/ecs";
import type { App, Plugin } from "@takten/core";
import { mat2d, xxHash32Words, type Mat2d, type Rect, type Vec2 } from "@takten/math";
import {
  AREA_BLOCKED,
  AREA_GROUND,
  Navigation,
  NavigationGrid,
  NavigationMesh,
  type NavArea,
  type NavigationGridApi,
  type NavMeshFeed,
  type NavMeshSource,
} from "@takten/navigation";

import { focusReader } from "./chunkEntities";
import { DirtyChunks, TileLayer } from "./components";
import { grownRange, isInRange, type ChunkRange, type LiveLayer } from "./layer";
import { boxOf, CHUNK_SIZE, chunkKey, unionBox } from "./map";
import { areaOf, createGroundReader, type GroundCells, type GroundLayer } from "./navigationMesh";
import { TILEMAP_PHASE } from "./plugin";
import { Tilemaps } from "./tilemaps";
import type { TileSet } from "./tileset";

/**
 * Put it on a `TileLayer`: one can walk where it has tiles, except where they are solid or their area is "blocked". With
 * `gridNavigation` the grid covers all layers that have it, and they must not move. With `meshNavigation` they may.
 */
export const TileNavigation = defineComponent(
  "TileNavigation",
  {
    /** In every cell, the layer with the highest one that has an area or is solid decides; then the later layer of a map. */
    order: u8(0),
    /** Area of cells without a tile in any layer. 0 is blocked, 1 is normal ground. */
    empty: u8(AREA_BLOCKED),
  },
  { storage: "sparse", capacity: 256 },
);

/** In the Arena, so that a restore to before a layer came sets it up again. */
const NavigationSetup = defineBinaryResource("TileNavigationSetup", {
  /** Hash of the layers that areas and grid were set up for; 0 for none. */
  layers: u32(0),
  /** The chunks that the grid covers, of the first layer without an end. Nothing while `maxX` is below `minX`. */
  minX: i16(0),
  minY: i16(0),
  maxX: i16(-1),
  maxY: i16(-1),
});

/** Work recorded for the last step. Diagnostic only, cleared on restore. */
export const TileGridWork = defineRuntimeResource("TileGridWork", {
  create: () => ({ chunks: 0, rebuilds: 0 }),
  onRestore(work) {
    work.chunks = 0;
    work.rebuilds = 0;
  },
});

/** World box around the cells of some layers, for layers that do not move. */
function worldBounds(layer: LiveLayer, local: Rect): Rect {
  const { offsetX, offsetY } = layer.source;
  return boxAround(layer.matrixNow(), { ...local, x: local.x + offsetX, y: local.y + offsetY });
}

/** The box around another box after a transform. */
export function boxAround(m: Readonly<Mat2d>, box: Rect): Rect {
  const p: Vec2 = { x: 0, y: 0 };
  let [minX, minY, maxX, maxY] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const x of [box.x, box.x + box.width]) {
    for (const y of [box.y, box.y + box.height]) {
      mat2d.transformPoint(p, m, x, y);
      minX = Math.min(minX, p.x);
      minY = Math.min(minY, p.y);
      maxX = Math.max(maxX, p.x);
      maxY = Math.max(maxY, p.y);
    }
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

interface Source extends GroundLayer<LiveLayer> {
  readonly order: number;
}

/** Adds `TileNavigation` to layers, given from back to front. */
export function feedNavigation(
  { world }: App,
  layers: readonly EntityId[],
  { empty = AREA_BLOCKED }: { readonly empty?: number } = {},
): void {
  layers.forEach((e, order) => {
    if (world.has(e, TileNavigation)) world.set(e, TileNavigation, { order, empty });
    else world.add(e, TileNavigation, { order, empty });
  });
}

export interface TilemapGroundOptions {
  readonly map: number;
  /** Where `spawnTilemap` will put it. */
  readonly x?: number;
  readonly y?: number;
  /** Numbers of the layers that will be ground, from back to front. Default: all. */
  readonly layers?: readonly number[];
  /** As for `feedNavigation`. */
  readonly empty?: number;
}

/**
 * The ground that a map will be once it is spawned and given to `feedNavigation`, for `NavigationMesh.bakeAhead`. Not
 * for maps without an end.
 */
export function tilemapGround(
  app: App,
  { map: handle, x = 0, y = 0, layers, empty = AREA_BLOCKED }: TilemapGroundOptions,
): readonly NavMeshSource[] {
  const tilemaps = app.get(Tilemaps);
  const map = tilemaps.map(handle);
  if (!map || "generator" in map) {
    throw new Error(
      `[tilemap] tilemapGround needs a map that is loaded and has an end; await app.get(Assets).whenLoaded()`,
    );
  }
  const matrix = { ...mat2d.identity(), tx: x, ty: y };
  const numbers = layers ?? map.layers.map((_, i) => i);
  const sources = numbers.map((i): GroundLayer => {
    const source = map.layers[i];
    if (!source)
      throw new Error(`[tilemap] there is no layer ${i} in a map of ${map.layers.length}`);
    const tileset = tilemaps.tileset(source.tileset) as TileSet;
    const keys = [...source.chunks.keys()].sort((a, b) => a - b);
    const layer: GroundCells = {
      source,
      tileset,
      grid: tileset.grid,
      endless: false,
      authoredBox: boxOf(source.chunks),
      matrixNow: () => matrix,
      chunks: () => keys.map((key) => ({ key })),
      chunk(cx, cy) {
        const cells = source.chunks.get(chunkKey(cx, cy));
        return cells && { cells };
      },
    };
    return { layer, empty };
  });
  return createGroundReader(() => [])(sources);
}

/** The smallest range with all others in it; undefined without any. */
const unionRange = (ranges: readonly ChunkRange[]): ChunkRange | undefined =>
  ranges.length === 0
    ? undefined
    : {
        minX: Math.min(...ranges.map((r) => r.minX)),
        minY: Math.min(...ranges.map((r) => r.minY)),
        maxX: Math.max(...ranges.map((r) => r.maxX)),
        maxY: Math.max(...ranges.map((r) => r.maxY)),
      };

/** A walkable empty area reserves the original floor, even after its outer walls are removed. */
function finiteBounds(layers: readonly LiveLayer[], empty: number): Rect | undefined {
  let box: Rect | undefined;
  for (const layer of layers) {
    const used =
      empty === AREA_BLOCKED ? layer.drawnBox : unionBox(layer.authoredBox, layer.drawnBox);
    if (used) {
      const bounds = layer.grid.boundsOf(used.x, used.y, used.width, used.height);
      box = unionBox(box, worldBounds(layer, bounds));
    }
  }
  return box;
}

/** A changed origin or stride invalidates every cell index. Otherwise keep the dirty-chunk path. */
function setUpGrid(
  { grid }: NavigationGridApi,
  layers: readonly LiveLayer[],
  empty: number,
  part: ChunkRange,
  refresh: "all" | "resized",
  work: { rebuilds: number },
): boolean {
  const { cellSize } = grid;
  const endless = layers.find((l) => l.endless);
  let box: Rect | undefined;
  if (!endless) {
    box = finiteBounds(layers, empty);
  } else if (part.maxX >= part.minX) {
    if (refresh === "resized") return false;
    box = worldBounds(
      endless,
      endless.grid.boundsOf(
        part.minX * CHUNK_SIZE,
        part.minY * CHUNK_SIZE,
        (part.maxX - part.minX + 1) * CHUNK_SIZE,
        (part.maxY - part.minY + 1) * CHUNK_SIZE,
      ),
    );
  }
  // NavGrid requires positive dimensions. An empty map has a single blocked cell.
  const cols = box ? Math.ceil(box.width / cellSize) : 1;
  const rows = box ? Math.ceil(box.height / cellSize) : 1;
  const originX = box?.x ?? 0;
  const originY = box?.y ?? 0;
  if (
    cols !== grid.cols ||
    rows !== grid.rows ||
    originX !== grid.originX ||
    originY !== grid.originY ||
    grid.floors !== 1
  ) {
    grid.reset({ cols, rows, cellSize, originX, originY });
  } else if (refresh === "resized" && box) {
    return false;
  }
  work.rebuilds++;
  if (!box) {
    grid.setArea(0, 0, AREA_BLOCKED);
    return true;
  }
  const sample = sampler(layers, empty);
  grid.fill((col, row) =>
    sample(originX + (col + 0.5) * cellSize, originY + (row + 0.5) * cellSize),
  );
  return true;
}

/** Whether a convex polygon, clockwise on screen, has a point inside or on its edge. */
function touches(polygon: readonly number[], x: number, y: number): boolean {
  const n = polygon.length;
  for (let i = 0; i < n; i += 2) {
    const [ax, ay] = [polygon[i] as number, polygon[i + 1] as number];
    const [bx, by] = [polygon[(i + 2) % n] as number, polygon[(i + 3) % n] as number];
    // Rounding must not decide about half tiles, whose edge is at the centre of the cell.
    if ((bx - ax) * (y - ay) - (by - ay) * (x - ax) < -1e-6) return false;
  }
  return true;
}

/** Area at a world position. `layers` from back to front. */
function sampler(layers: readonly LiveLayer[], empty: number): (x: number, y: number) => number {
  const inverses = layers.map((layer) => mat2d.invert(mat2d.identity(), layer.matrixNow()));
  /** The position, and the centre of the cell that it is in. Relative to the layer. */
  const p: Vec2 = { x: 0, y: 0 };
  const centre: Vec2 = { x: 0, y: 0 };
  return (x, y) =>
    areaOf(
      layers,
      (k) => {
        const layer = layers[k] as LiveLayer;
        mat2d.transformPoint(p, inverses[k] as Mat2d, x, y);
        p.x -= layer.source.offsetX;
        p.y -= layer.source.offsetY;
        const cell = layer.grid.localToCell(centre, p.x, p.y);
        const value = layer.get(cell.x, cell.y);
        layer.grid.cellToLocal(centre, cell.x, cell.y);
        return value;
      },
      (solids) => solids.some((s) => s.full || touches(s.polygon, p.x - centre.x, p.y - centre.y)),
      (hasTile) => (hasTile ? AREA_GROUND : empty),
    );
}

/** The layers with `TileNavigation`, from back to front, whatever order the query has. */
function sourceReader(app: App): () => Source[] {
  const { world } = app;
  const tilemaps = app.get(Tilemaps);
  const query = world.query(TileNavigation, TileLayer);
  return () => {
    const sources: (Source & { readonly index: number })[] = [];
    for (let i = 0, n = query.count(); i < n; i++) {
      const e = query.seek(i);
      const index = world.getField(e, TileLayer, "index");
      const map = world.getField(e, TileLayer, "map");
      if (map === 0 || tilemaps.isRemoved(map)) continue;
      sources.push({
        layer: tilemaps.layer(e),
        index,
        order: world.getField(e, TileNavigation, "order"),
        empty: world.getField(e, TileNavigation, "empty"),
      });
    }
    return sources.sort(
      (a, b) => a.order - b.order || a.index - b.index || a.layer.entity - b.layer.entity,
    );
  };
}

/** Makes layers with `TileNavigation` ground, and follows their cells. Add it after `navigationPlugin`. */
export const tilemapNavigationPlugin: Plugin = {
  name: "tilemap.navigation",
  requires: ["tilemap", "navigation"],
  build(b) {
    b.component(TileNavigation).resource(NavigationSetup, TileGridWork);

    // Agents steer during update. Recheck after its deferred commands have been applied.
    b.system("first", "tilemap.navigationSetup", (app) => navigationSync(app, "first"));
    b.system(TILEMAP_PHASE, "tilemap.navigation", (app) => navigationSync(app, TILEMAP_PHASE));
  },
};

function navigationSync(app: App, phase: "first" | typeof TILEMAP_PHASE) {
  const { world } = app;
  const { areas } = app.get(Navigation);
  const work = world.getResource(TileGridWork);
  const setup = world.resource(NavigationSetup);
  const readSources = sourceReader(app);
  const focusRanges = focusReader(world);
  /** Moves the part of an endless layer that the grid covers, when a focus is about to leave it. */
  const follow = (layer: LiveLayer | undefined): boolean => {
    const wanted = layer && unionRange(focusRanges(layer));
    if (!wanted) {
      if (setup.maxX < setup.minX) return false;
      Object.assign(setup, { minX: 0, minY: 0, maxX: -1, maxY: -1 });
      return true;
    }
    const covered =
      isInRange(setup, wanted.minX, wanted.minY) && isInRange(setup, wanted.maxX, wanted.maxY);
    if (covered) return false;
    // One chunk more on every side, so that it does not move with every border that is crossed.
    Object.assign(setup, grownRange(wanted, 1));
    return true;
  };
  const api = app.tryGet(NavigationGrid);
  const dirty = world.resource(DirtyChunks);
  if (phase === TILEMAP_PHASE) {
    app.tryGet(NavigationMesh)?.addFeed(meshFeed(readSources, focusRanges));
  }
  return () => {
    if (phase === "first") {
      work.rebuilds = 0;
      work.chunks = 0;
    }
    const sources = readSources();
    const words = sources.flatMap(({ layer, order, empty }) => [
      layer.entity,
      layer.map,
      layer.index,
      order,
      empty,
    ]);
    const hash = words.length === 0 ? 0 : xxHash32Words(Uint32Array.from(words)) || 1;
    const changed = hash !== setup.layers;
    const moved = api && follow(sources.find((s) => s.layer.endless)?.layer);
    const replaced = phase === TILEMAP_PHASE && dirty.all;
    if (changed || replaced) {
      setup.layers = hash;
      const definitions = new Map<number, NavArea>();
      for (const { layer } of sources) {
        for (const { area, cost = 1, layers = 1 } of layer.tileset.areas) {
          definitions.set(area, { cost, layers });
        }
      }
      areas.replaceTerrain(definitions);
    }
    if (!api || (!changed && sources.length === 0)) return;
    const full = changed || moved || replaced;
    if (!full && (phase === "first" || dirty.count === 0)) return;
    const layers = sources.map((s) => s.layer);
    const empty = sources[0]?.empty ?? AREA_BLOCKED;
    if (setUpGrid(api, layers, empty, setup, full ? "all" : "resized", work)) return;
    const sample = sampler(layers, empty);
    const { grid } = api;
    const update = ({ x, y, width, height }: Rect) => {
      const { cols, rows, cellSize, originX, originY } = grid;
      const toCol = (v: number) => Math.floor((v - originX) / cellSize);
      const toRow = (v: number) => Math.floor((v - originY) / cellSize);
      for (let row = Math.max(0, toRow(y)); row <= Math.min(rows - 1, toRow(y + height)); row++) {
        for (let col = Math.max(0, toCol(x)); col <= Math.min(cols - 1, toCol(x + width)); col++) {
          const cell = row * cols + col;
          grid.setArea(col, row, sample(grid.centerX(cell), grid.centerY(cell)));
        }
      }
    };
    for (let i = 0; i < dirty.count; i++) {
      const layer = layers.find((l) => l.entity === dirty.layer.get(i));
      const chunk = layer?.chunk(dirty.cx.get(i), dirty.cy.get(i));
      if (layer && chunk) {
        update(worldBounds(layer, chunk.bounds));
        work.chunks++;
      }
    }
  };
}

function meshFeed(
  readSources: () => readonly Source[],
  focusRanges: (layer: LiveLayer) => readonly ChunkRange[],
): NavMeshFeed {
  const readGround = createGroundReader(focusRanges);
  return {
    watch(out) {
      for (const { layer, order, empty } of readSources()) {
        const { a, b, c, d, tx, ty } = layer.matrixNow();
        out.push(layer.entity, layer.version, order, empty, a, b, c, d, tx, ty);
        if (!layer.endless) continue;
        for (const r of focusRanges(layer)) out.push(r.minX, r.minY, r.maxX, r.maxY);
      }
    },
    read: () => readGround(readSources()),
  };
}
