import type { Grid } from "./grid";
import { pickWeighted } from "./random";
import type { TerrainMatch, TerrainSetDef } from "./tilesetDef";
import type { Tile } from "./tileset";

/** What is around a cell, by side and by corner. "" is nothing, or a tile of another terrain set. */
export interface TerrainNeed {
  readonly terrain: string;
  readonly sides: readonly string[];
  readonly corners: readonly string[];
}

export interface TerrainTile extends TerrainNeed {
  readonly cell: number;
  readonly weight: number;
}

/** Offsets of the cells around one, as x, y, x, y, by `((y & 1) << 1) | (x & 1)`: every second line may be shifted. */
type Surroundings = readonly Int8Array[];

export interface TerrainSet {
  readonly name: string;
  readonly match: TerrainMatch;
  readonly terrains: readonly string[];
  /** The terrain of a cell: "" when it is empty or not in this set. */
  terrainOf(cell: number): string;
  /** Whether a cell's tile continues its own terrain across side `side`. */
  connects(cell: number, side: number): boolean;
  /** Terrains as numbers: 0 is "", the others count from 1. */
  numberOf(cell: number): number;
  /** Throws for an unknown name. */
  numberOfName(terrain: string): number;
  /** All cells that share a side or a corner with one, and those of them whose terrains decide about its tile. */
  readonly around: { readonly all: Surroundings; readonly compared: Surroundings };
  /** The tiles that fit equally well and better than all others. */
  fitting(need: TerrainNeed): readonly TerrainTile[];
  /** The same for the numbers of a cell's terrain and of those in `around.compared`. */
  fittingPattern(pattern: readonly number[]): readonly TerrainTile[];
  /** `current` if it is one of them; otherwise the cell and the seed decide, by weight. */
  pick(
    fitting: readonly TerrainTile[],
    current: number,
    x: number,
    y: number,
    seed: number,
  ): number;
}

/** By the next number of a pattern. The last one has the tiles. */
interface PatternNode {
  readonly next: PatternNode[];
  tiles?: readonly TerrainTile[];
}

export interface Terrains {
  /** Throws for an unknown name. */
  set(name: string): TerrainSet;
  readonly names: readonly string[];
}

// A side that does not match is more visible than a corner, so incomplete sets give up corners first.
const WRONG_SIDE = 10_000;
const WRONG_CORNER = 100;
const OTHER_TERRAIN = 10;
const UNSPECIFIED = 1;

function mismatch(
  has: readonly string[],
  needs: readonly string[],
  own: string,
  wrong: number,
): number {
  let sum = 0;
  for (let i = 0; i < needs.length; i++) {
    const [p, n] = [has[i] as string, needs[i] as string];
    if (p === n) continue;
    if (p === own || n === own) sum += wrong;
    else sum += p === "" ? UNSPECIFIED : OTHER_TERRAIN;
  }
  return sum;
}

/** Side 0, the cell behind corner 0 where four cells meet, side 1, and so on. */
function surroundings(grid: Grid, diagonals: boolean): Surroundings {
  return [0, 1, 2, 3].map((parity) => {
    const [x, y] = [parity & 1, parity >> 1];
    const offsets = grid.sideNames.flatMap((_, i) => {
      const side = grid.neighbor({ x: 0, y: 0 }, x, y, i);
      const [, behind, third] = grid.aroundCorner(x, y, i);
      const near = diagonals && behind && third ? [side, behind] : [side];
      return near.flatMap((p) => [p.x - x, p.y - y]);
    });
    return Int8Array.from(offsets);
  });
}

function createTerrainSet(
  name: string,
  def: TerrainSetDef,
  grid: Grid,
  tiles: readonly Tile[],
): TerrainSet {
  const own = new Map<number, TerrainTile>();
  for (const { cell, terrain, weight } of tiles) {
    if (terrain?.set !== name) continue;
    const { sides = {}, corners = {} } = terrain;
    own.set(cell, {
      cell,
      weight,
      terrain: terrain.terrain,
      sides: grid.sideNames.map((s) => sides[s] ?? ""),
      corners: grid.cornerNames.map((c) => corners[c] ?? ""),
    });
  }
  // Lower cell values first, whatever the order in the file.
  const candidates = [...own.values()].sort((a, b) => a.cell - b.cell);
  const fitting = new Map<string, readonly TerrainTile[]>();

  const fittingNeed = (need: TerrainNeed): readonly TerrainTile[] => {
    const key = JSON.stringify([need.terrain, need.sides, need.corners]);
    let list = fitting.get(key);
    if (list) return list;
    let least = Infinity;
    let found: TerrainTile[] = [];
    for (const tile of candidates) {
      if (tile.terrain !== need.terrain) continue;
      const score =
        (def.match === "corners" ? 0 : mismatch(tile.sides, need.sides, need.terrain, WRONG_SIDE)) +
        (def.match === "sides"
          ? 0
          : mismatch(tile.corners, need.corners, need.terrain, WRONG_CORNER));
      if (score < least) [least, found] = [score, []];
      if (score === least) found.push(tile);
    }
    if (found.length === 0) {
      throw new Error(`[tilemap] terrain "${need.terrain}" of set "${name}" has no tiles`);
    }
    list = found;
    fitting.set(key, list);
    return list;
  };

  const names = ["", ...Object.keys(def.terrains)];
  const numbers = new Map(names.map((terrain, number) => [terrain, number]));
  const numberOfCell = new Map([...own].map(([c, t]) => [c, numbers.get(t.terrain) as number]));
  const sideCount = grid.sideNames.length;
  const comparesCorners = def.match !== "sides";
  const patterns: PatternNode = { next: [] };

  const needOf = (pattern: readonly number[]): TerrainNeed => {
    const around = pattern.map((number) => names[number] as string);
    const [terrain = ""] = around;
    const step = (around.length - 1) / sideCount;
    const at = (i: number) => around[1 + (i % sideCount) * step] as string;
    const corner = (_: string, i: number) => {
      // A corner belongs to a terrain only if every cell that meets there does.
      const behind = step === 2 ? [around[2 + i * step] as string] : [];
      const others = [at(i), ...behind, at(i + 1)].filter((t) => t !== terrain);
      return others.length === 0 ? terrain : (others.sort()[0] as string);
    };
    return {
      terrain,
      sides: grid.sideNames.map((_, i) => at(i)),
      corners: comparesCorners ? grid.cornerNames.map(corner) : [],
    };
  };

  return {
    name,
    match: def.match,
    terrains: names.slice(1),
    numberOf: (cell) => numberOfCell.get(cell) ?? 0,
    numberOfName(terrain) {
      const number = numbers.get(terrain);
      if (number) return number;
      throw new Error(
        `[tilemap] terrain set "${name}" has no terrain "${terrain}"; defined: ${names.slice(1).join(", ")}`,
      );
    },
    around: {
      all: surroundings(grid, true),
      compared: surroundings(grid, comparesCorners),
    },
    fitting: fittingNeed,
    fittingPattern(pattern) {
      let node = patterns;
      for (let i = 0; i < pattern.length; i++) {
        node = node.next[pattern[i] as number] ??= { next: [] };
      }
      return (node.tiles ??= fittingNeed(needOf(pattern)));
    },
    terrainOf: (cell) => own.get(cell)?.terrain ?? "",
    connects(cell, side) {
      const tile = own.get(cell);
      return tile !== undefined && tile.sides[side] === tile.terrain;
    },
    pick(fits, current, x, y, seed) {
      for (let i = 0; i < fits.length; i++) if (fits[i]?.cell === current) return current;
      const first = fits[0] as TerrainTile;
      if (fits.length === 1) return first.cell;
      return (pickWeighted(fits, (t) => t.weight, seed, x, y) ?? first).cell;
    },
  };
}

export function createTerrains(
  grid: Grid,
  defs: Readonly<Record<string, TerrainSetDef>>,
  tiles: readonly Tile[],
): Terrains {
  const sets = new Map(
    Object.entries(defs).map(([name, def]) => [name, createTerrainSet(name, def, grid, tiles)]),
  );
  const names = [...sets.keys()];
  return {
    names,
    set(name) {
      const set = sets.get(name);
      if (!set) {
        throw new Error(
          `[tilemap] no terrain set "${name}"; defined: ${names.join(", ") || "none"}`,
        );
      }
      return set;
    },
  };
}
