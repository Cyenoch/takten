import type { Rect } from "@takten/math";
import {
  CHUNK_SIZE,
  createLayer,
  EMPTY,
  paintTerrain,
  ROTATE_90,
  transformCell,
  withChunks,
  type CellPosition,
  type Pattern,
  type TilemapLayer,
  type TileSet,
} from "@takten/tilemap";

import type { GridView } from "./grid";
import type { WfcResult } from "./wfc";
import { turnsOf } from "./wfcTiles";
import { finish, type Steps } from "./steps";

export {
  compileWfc,
  readWfc,
  type WfcCountDef,
  type WfcDef,
  type WfcModelName,
  type WfcPathDef,
  type WfcRules,
  type WfcRulesOptions,
} from "./wfcDef";
export {
  blockOfSteps,
  explainLayerSteps,
  fillLayer,
  fillLayerSteps,
  neighboursIn,
  type LayerBlock,
  type LayerFill,
  type LayerFillResult,
  type LayerSeam,
} from "./wfcLayer";
export { WfcFiles, wfcPlugin, type WfcFilesApi, type WfcNameMap } from "./wfcPlugin";
export {
  layerGrid,
  learnLayerPatterns,
  learnLayerTiles,
  SYMMETRIES,
  terrainRules,
  wfcCells,
  type LayerTilesOptions,
  type TerrainRulesOptions,
  type TileSymmetry,
} from "./wfcTilemap";

/** The terrain of a cell of the world; undefined leaves it empty. */
export type TerrainAt = (x: number, y: number) => string | undefined;

export interface TerrainOptions {
  /** A terrain set of the tile set. */
  readonly set: string;
  /** Decides between tiles that fit equally well. */
  readonly seed: number;
}

/**
 * Tiles of a block of the world, connected to each other and to what is around the block. Blocks next to each other fit,
 * in whatever order they are made.
 */
export function terrainTiles(
  tileset: TileSet,
  { x, y, width, height }: Rect,
  terrainAt: TerrainAt,
  { set, seed }: TerrainOptions,
): Uint32Array {
  // One cell more on every side: what a tile looks like depends on its neighbours' terrains.
  const columns = width + 2;
  const all = new Uint32Array(columns * (height + 2));
  const at = (cx: number, cy: number): number =>
    cx < x - 1 || cy < y - 1 || cx > x + width || cy > y + height
      ? -1
      : (cy - y + 1) * columns + cx - x + 1;
  const cells = {
    get: (cx: number, cy: number) => {
      const i = at(cx, cy);
      return i < 0 ? EMPTY : (all[i] as number);
    },
  };
  const places = new Map<string, CellPosition[]>();
  for (let cy = y - 1; cy <= y + height; cy++) {
    for (let cx = x - 1; cx <= x + width; cx++) {
      const terrain = terrainAt(cx, cy);
      if (terrain === undefined) continue;
      const list = places.get(terrain);
      if (list) list.push({ x: cx, y: cy });
      else places.set(terrain, [{ x: cx, y: cy }]);
    }
  }
  for (const terrain of [...places.keys()].sort()) {
    const positions = places.get(terrain) as CellPosition[];
    for (const change of paintTerrain(cells, tileset, positions, { set, terrain, seed })) {
      all[at(change.x, change.y)] = change.after;
    }
  }
  const out = new Uint32Array(width * height);
  for (let row = 0; row < height; row++) {
    const from = (row + 1) * columns + 1;
    out.set(all.subarray(from, from + width), row * width);
  }
  return out;
}

const QUARTERS = [
  [0, 0],
  [1, 0],
  [0, 1],
  [1, 1],
] as const;

export interface TerrainLayerOptions extends TerrainOptions {
  readonly name: string;
  /** Path of the tile set, as maps write it. */
  readonly path: string;
  readonly tileset: TileSet;
  /** The cells to fill. */
  readonly area: Rect;
  readonly terrainAt: TerrainAt;
  readonly layer?: Parameters<typeof createLayer>[2];
}

/** A layer of a map from terrains: `tilemaps.define(writeTilemap({ layers: [terrainLayer(...)] }))`. */
export const terrainLayer = (options: TerrainLayerOptions): TilemapLayer =>
  finish(terrainLayerSteps(options));

export function* terrainLayerSteps(options: TerrainLayerOptions): Steps<TilemapLayer> {
  const { name, path, tileset, area, terrainAt } = options;
  const inside: TerrainAt = (x, y) =>
    x < area.x || y < area.y || x >= area.x + area.width || y >= area.y + area.height
      ? undefined
      : terrainAt(x, y);
  const chunks: (readonly [number, number, Uint32Array])[] = [];
  const last = (start: number, size: number) => Math.floor((start + size - 1) / CHUNK_SIZE);
  for (let cy = Math.floor(area.y / CHUNK_SIZE); cy <= last(area.y, area.height); cy++) {
    for (let cx = Math.floor(area.x / CHUNK_SIZE); cx <= last(area.x, area.width); cx++) {
      const cells = new Uint32Array(CHUNK_SIZE * CHUNK_SIZE);
      // In quarters, for shorter pieces.
      const half = CHUNK_SIZE / 2;
      for (const [dx, dy] of QUARTERS) {
        const [x, y] = [cx * CHUNK_SIZE + dx * half, cy * CHUNK_SIZE + dy * half];
        const block = { x, y, width: half, height: half };
        const part = terrainTiles(tileset, block, inside, options);
        for (let row = 0; row < half; row++) {
          const to = (dy * half + row) * CHUNK_SIZE + dx * half;
          cells.set(part.subarray(row * half, (row + 1) * half), to);
        }
        yield;
      }
      chunks.push([cx, cy, cells]);
    }
  }
  return withChunks(createLayer(name, path, options.layer), chunks);
}

/** The terrain of each kind of cell of a grid whose first cell is at (x, y): `{ [WALL]: "rock", [FLOOR]: "sand" }`. */
export function gridTerrains(
  { width, height, cells }: GridView,
  terrains: Readonly<Record<number, string | undefined>>,
  x = 0,
  y = 0,
): TerrainAt {
  return (cx, cy) => {
    const [gx, gy] = [cx - x, cy - y];
    if (gx < 0 || gy < 0 || gx >= width || gy >= height) return undefined;
    return terrains[cells[gy * width + gx] as number];
  };
}

/** Tiles for `stampPattern`: one per kind of cell; `EMPTY` or none leaves what is there. */
export const gridPattern = (
  { width, height, cells }: GridView,
  tiles: Readonly<Record<number, number | undefined>>,
): Pattern => ({
  width,
  height,
  cells: Uint32Array.from(cells, (cell) => tiles[cell] ?? EMPTY),
});

type Unturned<T extends string> = T extends `${infer Name}/${1 | 2 | 3}` ? Name : T;

/**
 * Tiles for `stampPattern` from a result of `waveFunctionCollapse`. Those that `tilesFromSides` turned are turned here, so
 * each needs one tile.
 */
export function wfcPattern<T extends string>(
  { grid, tiles }: Extract<WfcResult<T>, { readonly ok: true }>,
  cells: Readonly<Record<Unturned<T>, number>>,
): Pattern {
  return gridPattern(
    grid,
    tiles.map((tile) => {
      const { name, turns } = turnsOf(tile);
      let cell = cells[name as Unturned<T>];
      for (let i = 0; i < turns; i++) cell = transformCell(cell, ROTATE_90);
      return cell;
    }),
  );
}
