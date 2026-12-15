import { check } from "./result";
import type { WfcPatterns, WfcRule, WfcTiles } from "./wfcModel";

/** Tiles row by row; undefined where a row is shorter. */
export interface Example<T> {
  readonly width: number;
  readonly height: number;
  readonly tiles: readonly (T | undefined)[];
}

export interface VariantOptions {
  /** Also every quarter turn of the example. Default false. */
  readonly turn?: boolean;
  /** Also the example mirrored. Default false. */
  readonly mirror?: boolean;
}

const exampleFrom = <T>(
  width: number,
  height: number,
  at: (x: number, y: number) => T | undefined,
): Example<T> => ({
  width,
  height,
  tiles: Array.from({ length: width * height }, (_, i) => at(i % width, Math.floor(i / width))),
});

/** The example in every way asked for. `turnTile` turns a tile clockwise and `mirrorTile` swaps its left and right. */
export function variantsOf<T>(
  example: Example<T>,
  { turn = false, mirror = false }: VariantOptions,
  turnTile: (tile: T) => T = (tile) => tile,
  mirrorTile: (tile: T) => T = (tile) => tile,
): Example<T>[] {
  const out: Example<T>[] = [];
  let current = example;
  for (let t = 0; t < (turn ? 4 : 1); t++) {
    const { width, height, tiles } = current;
    const moved = (change: (tile: T) => T, x: number, y: number) => {
      const tile = tiles[y * width + x];
      return tile === undefined ? undefined : change(tile);
    };
    out.push(current);
    if (mirror) {
      out.push(exampleFrom(width, height, (x, y) => moved(mirrorTile, width - 1 - x, y)));
    }
    current = exampleFrom(height, width, (x, y) => moved(turnTile, y, height - 1 - x));
  }
  return out;
}

function readExample<T extends string>(
  who: string,
  rows: readonly string[],
  legend: Readonly<Record<string, T>>,
): Example<T> {
  return exampleFrom(Math.max(0, ...rows.map((row) => row.length)), rows.length, (x, y) => {
    const char = rows[y]?.[x];
    if (char === undefined) return undefined;
    if (!Object.hasOwn(legend, char)) {
      throw new Error(`[procgen] ${who}: "${char}" at (${x}, ${y}) is not in the legend`);
    }
    return legend[char];
  });
}

/** Tiles by how often they are there, and every pair of neighbours as a rule. */
export function tilesOf<T extends string>(examples: readonly Example<T>[]): WfcTiles<T> {
  const tiles: Partial<Record<T, number>> = {};
  const rules = new Map<string, WfcRule<T>>();
  for (const { width, height, tiles: cells } of examples) {
    cells.forEach((tile, i) => {
      if (tile === undefined) return;
      tiles[tile] = (tiles[tile] ?? 0) + 1;
      const pairs = [
        ["right", (i + 1) % width === 0 ? undefined : cells[i + 1]],
        ["below", i + width < width * height ? cells[i + width] : undefined],
      ] as const;
      for (const [side, other] of pairs) {
        if (other !== undefined)
          rules.set(JSON.stringify([tile, side, other]), [tile, side, other]);
      }
    });
  }
  return { tiles: tiles as Record<T, number>, rules: [...rules.values()] };
}

/**
 * Tiles and rules from an example: what is next to each other there may be next to each other, and what is frequent there
 * is frequent.
 *
 * ```ts
 * const island = learnTiles(["~~~~~", "~..~~", "~.T.~", "~~~~~"], { "~": "water", ".": "sand", T: "palm" });
 * waveFunctionCollapse({ ...island, seed, width: 40, height: 30 });
 * ```
 */
export const learnTiles = <const T extends string>(
  rows: readonly string[],
  legend: Readonly<Record<string, T>>,
): WfcTiles<T> => tilesOf([readExample("learnTiles", rows, legend)]);

export interface PatternOptions extends VariantOptions {
  /** Cells along a side of a pattern, 2 to 5. Larger ones copy more of the example. Default 3. */
  readonly size?: number;
  /** The example continues at the opposite edge, so patterns across its edges count too. Default false. */
  readonly periodic?: boolean;
}

/** Most patterns an example may give. */
const MAX_PATTERNS = 65_535;

/** Every square of `size` cells in the examples, by how often it is there. */
export function patternsOf<T extends string>(
  who: string,
  examples: readonly Example<T>[],
  { size = 3, periodic = false }: PatternOptions,
): { readonly patterns: WfcPatterns<T> } {
  check("size", size, 2, 5);
  const used = new Set<T>();
  for (const { width, height, tiles } of examples) {
    if (width === 0 || height === 0 || (!periodic && (width < size || height < size))) {
      throw new Error(
        `[procgen] ${who}: an example of ${width}x${height} has no square of ${size}x${size}`,
      );
    }
    tiles.forEach((tile, i) => {
      if (tile !== undefined) return void used.add(tile);
      throw new Error(
        `[procgen] ${who}: row ${Math.floor(i / width)} has only ${i % width} of ${width} cells`,
      );
    });
  }
  const tiles = [...used].sort();
  const indexOf = new Map(tiles.map((tile, i) => [tile, i]));
  const found = new Map<string, { readonly cells: readonly number[]; weight: number }>();
  for (const { width, height, tiles: cells } of examples) {
    const numbers = cells.map((tile) => indexOf.get(tile as T) as number);
    const [lastX, lastY] = periodic ? [width, height] : [width - size + 1, height - size + 1];
    for (let y = 0; y < lastY; y++) {
      for (let x = 0; x < lastX; x++) {
        const square = Array.from({ length: size * size }, (_, i) => {
          const [cx, cy] = [(x + (i % size)) % width, (y + Math.floor(i / size)) % height];
          return numbers[cy * width + cx] as number;
        });
        const key = square.join(",");
        const known = found.get(key);
        if (known) known.weight++;
        else found.set(key, { cells: square, weight: 1 });
      }
    }
  }
  if (found.size > MAX_PATTERNS) {
    throw new Error(
      `[procgen] ${who}: the example gives ${found.size} patterns, at most ${MAX_PATTERNS}; use a smaller size or example`,
    );
  }
  const patterns = [...found.values()];
  return {
    patterns: {
      size,
      tiles,
      cells: Uint8Array.from(patterns.flatMap((p) => p.cells)),
      weights: patterns.map((p) => p.weight),
    },
  };
}

/**
 * Patterns for the overlapping model: every square of `size` cells in the example. In a result of
 * `waveFunctionCollapse`, every such square is one of them, and frequent ones are frequent.
 *
 * ```ts
 * const rooms = learnPatterns(rows, { "#": "wall", ".": "floor" }, { size: 3, turn: true, mirror: true });
 * waveFunctionCollapse({ ...rooms, seed, width: 64, height: 48 });
 * ```
 */
export const learnPatterns = <const T extends string>(
  rows: readonly string[],
  legend: Readonly<Record<string, T>>,
  options: PatternOptions = {},
): { readonly patterns: WfcPatterns<T> } =>
  patternsOf(
    "learnPatterns",
    variantsOf(readExample("learnPatterns", rows, legend), options),
    options,
  );

export interface SidesDef {
  /**
   * What is on the right, at the bottom, on the left and at the top, each read clockwise around the tile. Two tiles fit if
   * the sides that meet mirror each other: `"grass"` and `"ssarg"`, so use symmetric names such as `"a"`, or pairs such as
   * `"gw"` and `"wg"` for a side that is half grass and half water.
   */
  readonly sides: readonly [right: string, bottom: string, left: string, top: string];
  /** Default 1. Shared by the turned ones. */
  readonly weight?: number;
  /** Also in quarter turns, as `"name/1"` to `"name/3"`. Turned tiles that are equal are left out. Default false. */
  readonly turn?: boolean;
}

type Turned<T extends string, D> = D extends { readonly turn: true } ? T | `${T}/${1 | 2 | 3}` : T;

/** Tiles and rules from what is on the sides of each tile, as for roads, pipes and cliffs. */
export function tilesFromSides<const D extends Readonly<Record<string, SidesDef>>>(
  defs: D,
): WfcTiles<{ [K in keyof D & string]: Turned<K, D[K]> }[keyof D & string]> {
  const tiles: Record<string, number> = {};
  const sidesOf = new Map<string, readonly string[]>();
  for (const [name, { sides, weight = 1, turn = false }] of Object.entries(defs)) {
    check(`the weight of tile "${name}"`, weight, 1e-9, 1e9, false);
    const own = new Map<string, string>();
    for (let t = 0; t < (turn ? 4 : 1); t++) {
      // A quarter turn clockwise brings the top to the right.
      const turned = sides.map((_, side) => sides[(side + 4 - t) % 4] as string);
      const key = JSON.stringify(turned);
      if (own.has(key)) continue;
      const id = t === 0 ? name : `${name}/${t}`;
      if (sidesOf.has(id))
        throw new Error(`[procgen] tilesFromSides: two tiles are called "${id}"`);
      own.set(key, id);
      sidesOf.set(id, turned);
    }
    for (const id of own.values()) tiles[id] = weight / own.size;
  }
  const mirrored = (side: string) => [...side].reverse().join("");
  const rules: WfcRule[] = [];
  for (const [a, p] of sidesOf) {
    for (const [b, q] of sidesOf) {
      if (p[0] === mirrored(q[2] as string)) rules.push([a, "right", b]);
      if (p[1] === mirrored(q[3] as string)) rules.push([a, "below", b]);
    }
  }
  return { tiles, rules } as unknown as ReturnType<typeof tilesFromSides<D>>;
}

/** The name and the quarter turns of a tile of `tilesFromSides`. */
export function turnsOf(tile: string): { readonly name: string; readonly turns: number } {
  const match = /^(.*)\/([123])$/.exec(tile);
  return match ? { name: match[1] as string, turns: Number(match[2]) } : { name: tile, turns: 0 };
}
