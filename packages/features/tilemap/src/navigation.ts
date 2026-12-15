import { defineBinaryResource, defineComponent, i16, u32, u8, type EntityId } from "@takten/ecs";
import type { App, Plugin } from "@takten/core";
import { mat2d, xxHash32Words, type Mat2d, type Rect, type Vec2 } from "@takten/math";
import {
  AREA_BLOCKED,
  AREA_GROUND,
  Navigation,
  NavigationGrid,
  NavigationMesh,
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

/** Makes the grid cover the layers, or a part of an endless one, with cells as large as the backend was given. */
function setUpGrid(
  { grid }: NavigationGridApi,
  layers: readonly LiveLayer[],
  empty: number,
  part: ChunkRange,
): void {
  const { cellSize } = grid;
  const cellsOf = (layer: LiveLayer): Rect | undefined => {
    if (!layer.endless) return layer.drawnBox;
    if (part.maxX < part.minX) return undefined;
    return {
      x: part.minX * CHUNK_SIZE,
      y: part.minY * CHUNK_SIZE,
      width: (part.maxX - part.minX + 1) * CHUNK_SIZE,
      height: (part.maxY - part.minY + 1) * CHUNK_SIZE,
    };
  };
  const endless = layers.find((l) => l.endless);
  const box = (endless ? [endless] : layers)
    .map((layer) => {
      const used = cellsOf(layer);
      return (
        used && worldBounds(layer, layer.grid.boundsOf(used.x, used.y, used.width, used.height))
      );
    })
    .reduce(unionBox, undefined);
  // Without a focus there is nothing to read of a layer without an end.
  if (endless && !box) return;
  // Without any tiles, the grid stays where it is.
  if (box) {
    grid.reset({
      cols: Math.ceil(box.width / cellSize),
      rows: Math.ceil(box.height / cellSize),
      cellSize,
      originX: box.x,
      originY: box.y,
    });
  }
  const { originX, originY } = grid;
  const sample = sampler(layers, empty);
  grid.fill((col, row) =>
    sample(originX + (col + 0.5) * cellSize, originY + (row + 0.5) * cellSize),
  );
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
      sources.push({ layer: tilemaps.layer(e), index, ...world.get(e, TileNavigation) });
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
    b.component(TileNavigation).resource(NavigationSetup);

    // Before the first agent walks. Changes to areas made later in the game stay, until other layers come.
    b.system("first", "tilemap.navigationSetup", (app) => {
      const { world } = app;
      const { areas } = app.get(Navigation);
      const setup = world.resource(NavigationSetup);
      const readSources = sourceReader(app);
      const focusRanges = focusReader(world);
      /** Moves the part of an endless layer that the grid covers, when a focus is about to leave it. */
      const follow = (layer: LiveLayer | undefined): boolean => {
        const wanted = layer && unionRange(focusRanges(layer));
        if (!wanted) return false;
        const covered =
          isInRange(setup, wanted.minX, wanted.minY) && isInRange(setup, wanted.maxX, wanted.maxY);
        if (covered) return false;
        // One chunk more on every side, so that it does not move with every border that is crossed.
        Object.assign(setup, grownRange(wanted, 1));
        return true;
      };
      return () => {
        const sources = readSources();
        const words = sources.flatMap(({ layer, order, empty }) => [
          layer.entity,
          layer.map,
          layer.index,
          order,
          empty,
        ]);
        const hash = words.length === 0 ? 0 : xxHash32Words(Uint32Array.from(words)) || 1;
        const onGrid = app.tryGet(NavigationGrid) !== undefined;
        const moved = onGrid && follow(sources.find((s) => s.layer.endless)?.layer);
        if (hash === setup.layers && !moved) return;
        const hadSources = setup.layers !== 0;
        setup.layers = hash;
        for (const { layer } of sources) {
          for (const { area, cost = 1, layers = 1 } of layer.tileset.areas) {
            areas.set(area, { cost, layers });
          }
        }
        const grid = app.tryGet(NavigationGrid);
        if (grid) {
          if (sources.length > 0) {
            setUpGrid(
              grid,
              sources.map((s) => s.layer),
              sources[0]?.empty ?? AREA_BLOCKED,
              setup,
            );
          } else if (hadSources) {
            grid.grid.fill(() => AREA_BLOCKED);
          }
        }
      };
    });

    b.system(TILEMAP_PHASE, "tilemap.navigation", (app) => {
      const readSources = sourceReader(app);
      const mesh = app.tryGet(NavigationMesh);
      if (mesh) {
        mesh.addFeed(meshFeed(readSources, focusReader(app.world)));
        return () => {};
      }

      const dirty = app.world.resource(DirtyChunks);
      const setup = app.world.resource(NavigationSetup);
      return () => {
        if (dirty.count === 0 && !dirty.all) return;
        const sources = readSources();
        if (sources.length === 0) {
          if (setup.layers !== 0) {
            setup.layers = 0;
            app.get(NavigationGrid).grid.fill(() => AREA_BLOCKED);
          }
          return;
        }
        const layers = sources.map((s) => s.layer);
        const sample = sampler(layers, sources[0]?.empty ?? AREA_BLOCKED);
        const { grid } = app.get(NavigationGrid);
        const update = ({ x, y, width, height }: Rect) => {
          const { cols, rows, cellSize, originX, originY } = grid;
          const toCol = (v: number) => Math.floor((v - originX) / cellSize);
          const toRow = (v: number) => Math.floor((v - originY) / cellSize);
          for (
            let row = Math.max(0, toRow(y));
            row <= Math.min(rows - 1, toRow(y + height));
            row++
          ) {
            for (
              let col = Math.max(0, toCol(x));
              col <= Math.min(cols - 1, toCol(x + width));
              col++
            ) {
              const cell = row * cols + col;
              grid.setArea(col, row, sample(grid.centerX(cell), grid.centerY(cell)));
            }
          }
        };
        if (dirty.all) {
          update({ x: -1e9, y: -1e9, width: 2e9, height: 2e9 });
          return;
        }
        for (let i = 0; i < dirty.count; i++) {
          const layer = layers.find((l) => l.entity === dirty.layer.get(i));
          const chunk = layer?.chunk(dirty.cx.get(i), dirty.cy.get(i));
          if (layer && chunk) update(worldBounds(layer, chunk.bounds));
        }
      };
    });
  },
};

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
