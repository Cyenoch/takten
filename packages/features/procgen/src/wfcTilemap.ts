import type { Rect } from "@takten/math";
import {
  composeTransforms,
  EMPTY,
  FLIP_X,
  FLIP_Y,
  formatCell,
  packCell,
  parseCell,
  ROTATE_90,
  transformCell,
  TRANSPOSE,
  unpackCell,
  type CellReader,
  type Pattern,
  type TileSet,
} from "@takten/tilemap";

import type { Grid, GridView } from "./grid";
import { check } from "./result";
import { DX, DY, type WfcPatterns, type WfcRule, type WfcTiles } from "./wfcModel";
import {
  patternsOf,
  tilesOf,
  variantsOf,
  type Example,
  type PatternOptions,
  type VariantOptions,
} from "./wfcTiles";

// Tiles are called as maps write them: `"1:4,2"`, turned `"1:4,2tx"`, and `"."` for an empty cell. So `allow`, `weightAt`
// and messages use the names that the map file has, and `wfcCells` needs no list of tiles.

/**
 * Changes that leave a picture as it is. `both` is mirrored either way, as a straight road; `falling` and `rising` are
 * mirrored at the diagonal from the top left or from the bottom left, as a bend.
 */
export const SYMMETRIES = {
  leftRight: [0, FLIP_X],
  topBottom: [0, FLIP_Y],
  both: [0, FLIP_X, FLIP_Y, FLIP_X | FLIP_Y],
  falling: [0, TRANSPOSE],
  rising: [0, TRANSPOSE | FLIP_X | FLIP_Y],
  all: [0, 1, 2, 3, 4, 5, 6, 7],
} as const;

export type TileSymmetry = keyof typeof SYMMETRIES;

export interface LayerTilesOptions {
  /**
   * Tiles that look the same when they are turned or mirrored, by their name without flips: `{ "1:0,0": "all" }` for
   * plain ground. Without it, ground of a turned example is another tile and never meets the ground it looks like.
   */
  readonly symmetric?: Readonly<Record<string, TileSymmetry>>;
}

/** Names of cells; the same one for all that look the same. */
export function namesOf({ symmetric = {} }: LayerTilesOptions): (cell: number) => string {
  const same = new Map(
    Object.entries(symmetric).map(([name, symmetry]) => {
      const cell = parseCell(name);
      if (cell === EMPTY || unpackCell(cell).transform !== 0) {
        throw new Error(`[procgen] symmetric: "${name}" must be a tile without flips`);
      }
      return [cell, SYMMETRIES[symmetry]] as const;
    }),
  );
  return (cell) => {
    if (cell === EMPTY) return formatCell(EMPTY);
    const ref = unpackCell(cell);
    const plain = packCell({ ...ref, transform: 0 });
    const alike = (same.get(plain) ?? [0]).map((s) => composeTransforms(ref.transform, s));
    return formatCell(packCell({ ...ref, transform: Math.min(...alike) }));
  };
}

function exampleOf(
  cells: CellReader,
  { x, y, width, height }: Rect,
  nameOf: (cell: number) => string,
): Example<string> {
  check("area.width", width, 1, 1024);
  check("area.height", height, 1, 1024);
  return {
    width,
    height,
    tiles: Array.from({ length: width * height }, (_, i) =>
      nameOf(cells.get(x + (i % width), y + Math.floor(i / width))),
    ),
  };
}

const variants = (cells: CellReader, area: Rect, options: VariantOptions & LayerTilesOptions) => {
  const nameOf = namesOf(options);
  const changed = (transform: number) => (tile: string) =>
    nameOf(transformCell(parseCell(tile), transform));
  return variantsOf(exampleOf(cells, area, nameOf), options, changed(ROTATE_90), changed(FLIP_X));
};

/**
 * As `learnTiles`, from a painted part of a map: pairs of neighbours. With `turn` and `mirror` the tiles are turned and
 * mirrored too. Empty cells count as a tile.
 */
export const learnLayerTiles = (
  cells: CellReader,
  area: Rect,
  options: VariantOptions & LayerTilesOptions = {},
): WfcTiles<string> => tilesOf(variants(cells, area, options));

/** As `learnPatterns`, from a painted part of a map. */
export const learnLayerPatterns = (
  cells: CellReader,
  area: Rect,
  options: PatternOptions & LayerTilesOptions = {},
): { readonly patterns: WfcPatterns<string> } =>
  patternsOf("learnLayerPatterns", variants(cells, area, options), options);

const sampleVariants = (
  samples: readonly Pattern[],
  options: VariantOptions & LayerTilesOptions,
): Example<string>[] =>
  samples.flatMap(({ width, height, cells }) =>
    variants(
      { get: (x, y) => cells[y * width + x] as number },
      { x: 0, y: 0, width, height },
      options,
    ),
  );

/** As `learnLayerTiles`, from several blocks of cells. */
export const sampleTiles = (
  samples: readonly Pattern[],
  options: VariantOptions & LayerTilesOptions,
): WfcTiles<string> => tilesOf(sampleVariants(samples, options));

/** As `learnLayerPatterns`, from several blocks of cells. */
export const samplePatterns = (
  samples: readonly Pattern[],
  options: PatternOptions & LayerTilesOptions,
): { readonly patterns: WfcPatterns<string> } =>
  patternsOf("the samples", sampleVariants(samples, options), options);

export interface TerrainRulesOptions extends VariantOptions {
  /** A terrain set of the tile set. */
  readonly set: string;
  /** How often cells are empty, for sets whose tiles end in nothing. Default 0: none are. */
  readonly empty?: number;
}

interface Shown {
  readonly terrain: string;
  readonly sides: readonly string[];
  /** Corner i is between sides i and i + 1. */
  readonly corners: readonly string[];
}

const next = (i: number) => (i + 1) & 3;
const opposite = (i: number) => (i + 2) & 3;

/** Where side i is after a transform. */
export function turnedSide(i: number, transform: number): number {
  let [x, y] = [DX[i] as number, DY[i] as number];
  if (transform & TRANSPOSE) [x, y] = [y, x];
  if (transform & FLIP_X) x = -x;
  if (transform & FLIP_Y) y = -y;
  return DX.findIndex((dx, side) => dx === x && DY[side] === y);
}

function turnedTile({ terrain, sides, corners }: Shown, transform: number): Shown {
  const [toSides, toCorners] = [[...sides], [...corners]];
  for (let i = 0; i < 4; i++) {
    const [a, b] = [turnedSide(i, transform), turnedSide(next(i), transform)];
    toSides[a] = sides[i] as string;
    // Mirrored, the two sides of a corner come in the other order.
    toCorners[next(a) === b ? a : b] = corners[i] as string;
  }
  return { terrain, sides: toSides, corners: toCorners };
}

/**
 * Rules from the terrains of a tile set: two tiles may be next to each other if each has on that side, and at its two
 * corners there, what the other one is. A terrain without tiles towards another leaves the transition to that one, and
 * terrains of which neither has any never touch.
 */
export function terrainRules(
  tileset: TileSet,
  { set, turn = false, mirror = false, empty = 0 }: TerrainRulesOptions,
): WfcTiles<string> {
  const { shape } = tileset.def.grid;
  if (shape !== "square") {
    throw new Error(`[procgen] terrainRules needs a square grid, and this tile set is ${shape}`);
  }
  check("empty", empty, 0, 1e9, false);
  const { match } = tileset.terrains.set(set);
  const { sideNames, cornerNames } = tileset.grid;
  const transforms: number[] = [];
  for (let t = 0, quarter = 0; t < (turn ? 4 : 1); t++) {
    transforms.push(quarter);
    if (mirror) transforms.push(composeTransforms(quarter, FLIP_X));
    quarter = composeTransforms(ROTATE_90, quarter);
  }
  const tiles: Record<string, number> = {};
  const shown = new Map<string, Shown>();
  for (const [source, { tiles: defs = {} }] of Object.entries(tileset.def.sources)) {
    for (const [key, def] of Object.entries(defs)) {
      const [column, row] = key.split(",").map(Number) as [number, number];
      for (const alternative of [0, ...Object.keys(def.alternatives ?? {}).map(Number)]) {
        const cell = packCell({ source: Number(source), column, row, alternative });
        const { terrain, weight } = tileset.tile(cell);
        if (terrain?.set !== set) continue;
        const { sides = {}, corners = {} } = terrain;
        const base: Shown = {
          terrain: terrain.terrain,
          sides: sideNames.map((s) => (match === "corners" ? "" : (sides[s] ?? ""))),
          corners: cornerNames.map((c) => (match === "sides" ? "" : (corners[c] ?? ""))),
        };
        const own = new Map<string, string>();
        for (const transform of transforms) {
          const tile = turnedTile(base, transform);
          const signature = JSON.stringify(tile);
          if (own.has(signature)) continue;
          const name = formatCell(transformCell(cell, transform));
          own.set(signature, name);
          shown.set(name, tile);
        }
        for (const name of own.values()) tiles[name] = weight / own.size;
      }
    }
  }
  if (shown.size === 0) throw new Error(`[procgen] terrain set "${set}" has no tiles`);
  if (empty > 0) {
    const nothing = ["", "", "", ""];
    tiles[formatCell(EMPTY)] = empty;
    shown.set(formatCell(EMPTY), { terrain: "", sides: nothing, corners: nothing });
  }

  const drawn = new Set<string>();
  for (const { terrain, sides, corners } of shown.values()) {
    for (const other of match === "corners" ? corners : sides) drawn.add(`${terrain}>${other}`);
  }
  const draws = (a: Shown, b: Shown) => drawn.has(`${a.terrain}>${b.terrain}`);
  /** Whether a looks right on side i, where b is. */
  const suits = (a: Shown, i: number, b: Shown): boolean => {
    const towards = draws(a, b) ? b.terrain : a.terrain;
    if (match !== "corners" && a.sides[i] !== towards) return false;
    if (match === "sides" || a.terrain === b.terrain || !draws(a, b)) return true;
    return a.corners[i] !== a.terrain && a.corners[(i + 3) & 3] !== a.terrain;
  };
  const fits = (a: Shown, i: number, b: Shown): boolean => {
    if (a.terrain !== b.terrain) {
      return (draws(a, b) || draws(b, a)) && suits(a, i, b) && suits(b, opposite(i), a);
    }
    return (
      suits(a, i, b) &&
      suits(b, opposite(i), a) &&
      a.corners[i] === b.corners[next(i)] &&
      a.corners[(i + 3) & 3] === b.corners[opposite(i)]
    );
  };
  const rules: WfcRule[] = [];
  for (const [a, p] of shown) {
    for (const [b, q] of shown) {
      if (fits(p, 0, q)) rules.push([a, "right", b]);
      if (fits(p, 1, q)) rules.push([a, "below", b]);
    }
  }
  return { tiles, rules };
}

/** Cells of a map from a result or a chunk whose tiles are called as maps write them. Also a `Pattern` to stamp. */
export function wfcCells({
  grid,
  tiles,
}: {
  readonly grid: GridView;
  readonly tiles: readonly string[];
}): { readonly width: number; readonly height: number; readonly cells: Uint32Array } {
  const values = tiles.map(parseCell);
  const cells = Uint32Array.from(grid.cells, (tile) => values[tile] as number);
  return { width: grid.width, height: grid.height, cells };
}

/** The opposite of `wfcCells`: a part of a map as a grid, for `regenerateRegion`. `symmetric` as when it was learned. */
export function layerGrid(
  cells: CellReader,
  area: Rect,
  source: WfcTiles<string> | { readonly patterns: WfcPatterns<string> },
  options: LayerTilesOptions = {},
): Grid {
  const names = "patterns" in source ? source.patterns.tiles : Object.keys(source.tiles).sort();
  const numbers = new Map(names.map((name, i) => [name, i]));
  const { width, height, tiles } = exampleOf(cells, area, namesOf(options));
  return {
    width,
    height,
    cells: Uint8Array.from(tiles, (tile, i) => {
      const number = numbers.get(tile as string);
      if (number !== undefined) return number;
      const [x, y] = [area.x + (i % width), area.y + Math.floor(i / width)];
      throw new Error(
        `[procgen] layerGrid: the rules have no tile "${tile}", which is at (${x}, ${y})`,
      );
    }),
  };
}
