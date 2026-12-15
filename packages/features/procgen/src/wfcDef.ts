import type { DataReader } from "@takten/assets";
import type { Vec2 } from "@takten/math";
import {
  EMPTY,
  formatCell,
  packCell,
  parseCell,
  readPattern,
  unpackCell,
  type PatternDef,
  type TileSet,
} from "@takten/tilemap";

import type { WfcConstraint, WfcEdges, WfcOrder, WfcSide, WfcSource } from "./wfc";
import {
  samplePatterns,
  sampleTiles,
  SYMMETRIES,
  terrainRules,
  turnedSide,
  type TileSymmetry,
} from "./wfcTilemap";

/** `patterns`: every square of the samples. `neighbours`: pairs of them. `terrains`: what the tile set says. */
export type WfcModelName = "patterns" | "neighbours" | "terrains";

/** Tiles by a name of `names` or as maps write them without flips, `"1:4,2"`; always in all their turned forms. */
export type WfcCountDef = {
  readonly name?: string;
  readonly count: readonly string[];
  readonly min?: number;
  readonly max?: number;
};

export type WfcPathDef = {
  readonly name?: string;
  /** The open sides are those of the tile as it is drawn. They turn with it. */
  readonly path: readonly string[] | Readonly<Record<string, readonly WfcSide[]>>;
  readonly through?: readonly (readonly [x: number, y: number])[];
};

/** A `*.wfc.json` file: how to fill maps with the tiles of a tile set. */
export interface WfcDef {
  /** Path of a `*.tileset.json` file, as maps write it. */
  readonly tileset: string;
  readonly model: WfcModelName;
  /** Painted examples, for `patterns` and `neighbours`. Rows are written like those of a map. */
  readonly samples?: readonly PatternDef[];
  /** Cells along a side of a square, for `patterns`: 2 to 5, default 3. */
  readonly size?: number;
  /** The samples continue at the opposite edge, for `patterns`. */
  readonly periodic?: boolean;
  /** Also turned and mirrored. */
  readonly turn?: boolean;
  readonly mirror?: boolean;
  /** Tiles that look the same turned or mirrored, for `patterns` and `neighbours`. */
  readonly symmetric?: Readonly<Record<string, TileSymmetry>>;
  /** The terrain set, for `terrains`, and how often cells are empty. */
  readonly terrains?: string;
  readonly empty?: number;
  /** What people call the tiles. Code uses these names too. */
  readonly names?: Readonly<Record<string, string>>;
  /** How many times as often as otherwise. */
  readonly weights?: Readonly<Record<string, number>>;
  readonly constraints?: readonly (WfcCountDef | WfcPathDef)[];
  /** Tiles that may be at the edge of a map, for all four edges or for each. */
  readonly edges?: readonly string[] | Readonly<Partial<Record<WfcSide, readonly string[]>>>;
  /** Tiles that may be nowhere else than at the edge of a map. */
  readonly onlyAtEdges?: readonly string[];
  readonly order?: WfcOrder;
  readonly attempts?: number;
  readonly maxBacktracks?: number;
}

const MODELS = ["patterns", "neighbours", "terrains"] as const;
const ORDERS = ["entropy", "scanline", "growing"] as const;
const SIDES = ["right", "below", "left", "above"] as const;
const SAMPLE_SIDE = 256;
const COMMON = [
  "tileset",
  "model",
  "turn",
  "mirror",
  "names",
  "weights",
  "constraints",
  "edges",
  "onlyAtEdges",
] as const;
const SEARCH = ["order", "attempts", "maxBacktracks"] as const;
const FIELDS = {
  patterns: ["samples", "size", "periodic", "symmetric"],
  neighbours: ["samples", "symmetric"],
  terrains: ["terrains", "empty"],
} as const;

const CELL = /^(\d+:\d+,\d+(\/\d+)?|\.)$/;
const CELL_HINT = 'a tile without flips like "1:4,2"';

const entriesOf = (r: DataReader): (readonly [string, DataReader])[] => {
  // Fails unless it is an object.
  r.has("");
  return Object.keys(r.value as object).map((key) => [key, r.at(key)] as const);
};

const cellsOfRow = (text: string): number =>
  text.split(" ").reduce((n, token) => n + Number(/^(\d+)\*/.exec(token)?.[1] ?? 1), 0);

/** The same for all turned and mirrored forms of a tile. */
const plainCell = (cell: number): number =>
  cell === EMPTY ? EMPTY : packCell({ ...unpackCell(cell), transform: 0 });

const refCell = (ref: string, names: Readonly<Record<string, string>> = {}): number =>
  parseCell(Object.hasOwn(names, ref) ? (names[ref] as string) : ref);

/** Checks a file. Errors name the place in it. */
export function readWfc(r: DataReader): WfcDef {
  const model = r.at("model").oneOf(MODELS);
  r.only(...COMMON, ...FIELDS[model], ...SEARCH);
  if (r.at("tileset").string() === "") r.at("tileset").fail("expected the path of a tile set");
  r.optional("turn", (v) => v.boolean(), false);
  r.optional("mirror", (v) => v.boolean(), false);
  const periodic = r.optional("periodic", (v) => v.boolean(), false);
  const size = r.optional("size", (v) => v.integer(2, 5), 3);

  const names: Record<string, string> = {};
  for (const [name, at] of r.optional("names", entriesOf, [])) {
    const tile = at.string();
    if (name === "" || CELL.test(name)) at.fail(`"${name}" cannot be a name`);
    if (!CELL.test(tile)) at.fail(`expected ${CELL_HINT}, got "${tile}"`);
    at.parsed(parseCell);
    const other = Object.keys(names).find((known) => names[known] === tile);
    if (other !== undefined) at.fail(`"${tile}" is called "${other}" already`);
    names[name] = tile;
  }

  /** Tiles of the samples; only the tile set knows those of terrains. */
  let sampled: Set<number> | undefined;
  if (model === "terrains") {
    if (r.at("terrains").string() === "") r.at("terrains").fail("expected a terrain set");
    r.optional("empty", (v) => v.number(0, 1e6), 0);
  } else {
    sampled = new Set();
    const samples = r.at("samples").list();
    if (samples.length === 0) r.at("samples").fail("expected a painted sample");
    const least = model === "patterns" && !periodic ? size : 1;
    for (const sample of samples) {
      const rows = sample.only("rows").at("rows");
      if (rows.list().length > SAMPLE_SIDE) rows.fail(`expected at most ${SAMPLE_SIDE} rows`);
      for (const row of rows.list()) {
        // Before it is read, which writes out every cell of "999999999*1:0,0".
        if (cellsOfRow(row.string()) > SAMPLE_SIDE)
          row.fail(`expected at most ${SAMPLE_SIDE} cells`);
        row.parsed((text) => readPattern({ rows: [text] }));
      }
      const { width, height, cells } = readPattern(sample.value as PatternDef);
      if (Math.min(width, height) < least || Math.max(width, height) > SAMPLE_SIDE) {
        rows.fail(`expected ${least} to ${SAMPLE_SIDE} cells each way, got ${width}x${height}`);
      }
      for (const cell of Array.from(cells)) sampled.add(plainCell(cell));
    }
  }

  const checkRef = (ref: string, at: DataReader): void => {
    if (!Object.hasOwn(names, ref) && !CELL.test(ref)) {
      const known = Object.keys(names).join(", ") || "none";
      at.fail(`no tile is called "${ref}"; expected ${CELL_HINT} or one of the names: ${known}`);
    }
    if (sampled && !sampled.has(refCell(ref, names))) at.fail(`no sample has the tile "${ref}"`);
  };
  const refs = (at: DataReader) => {
    const list = at.list();
    if (list.length === 0) at.fail("expected at least one tile");
    for (const item of list) checkRef(item.string(), item);
  };
  for (const [ref, at] of r.optional("symmetric", entriesOf, [])) {
    checkRef(ref, at);
    if (refCell(ref, names) === EMPTY) at.fail("an empty cell has no picture to turn");
    at.oneOf(Object.keys(SYMMETRIES));
  }
  for (const [ref, at] of r.optional("weights", entriesOf, [])) {
    checkRef(ref, at);
    at.number(1e-6, 1e6);
  }
  for (const at of r.optional("constraints", (v) => v.list(), [])) {
    at.optional("name", (v) => v.string(), "");
    if (at.has("count")) {
      at.only("name", "count", "min", "max");
      refs(at.at("count"));
      const min = at.optional("min", (v) => v.integer(0), 0);
      const max = at.optional("max", (v) => v.integer(0), Infinity);
      if (min > max) at.at("max").fail(`expected at least min, which is ${min}`);
      continue;
    }
    at.only("name", "path", "through");
    const path = at.at("path");
    if (Array.isArray(path.value)) refs(path);
    else {
      for (const [ref, sides] of entriesOf(path)) {
        checkRef(ref, sides);
        for (const side of sides.list()) side.oneOf(SIDES);
      }
    }
    const through = at.optional("through", (v) => v.list(), undefined);
    if (through && through.length < 2) at.at("through").fail("expected at least two cells");
    for (const cell of through ?? []) {
      if (cell.list().length !== 2) cell.fail("expected [x, y]");
      for (const part of cell.list()) part.integer(0);
    }
  }
  if (r.has("edges")) {
    const edges = r.at("edges");
    if (Array.isArray(edges.value)) refs(edges);
    else {
      edges.only(...SIDES);
      for (const [, at] of entriesOf(edges)) refs(at);
      const cellsAt = (side: WfcSide) =>
        edges.optional(side, (v) => v.list().map((ref) => refCell(ref.string(), names)), undefined);
      for (const row of ["above", "below"] as const) {
        for (const column of ["left", "right"] as const) {
          const [a, b] = [cellsAt(row), cellsAt(column)];
          if (!a || !b || a.some((cell) => b.includes(cell))) continue;
          edges.fail(`no tile is in both "${row}" and "${column}", so their corner has none`);
        }
      }
    }
  }
  if (r.has("onlyAtEdges")) refs(r.at("onlyAtEdges"));
  r.optional("order", (v) => v.oneOf(ORDERS), "entropy");
  r.optional("attempts", (v) => v.integer(1, 1e5), 10);
  r.optional("maxBacktracks", (v) => v.integer(0, 1e7), 1000);
  return r.value as WfcDef;
}

/** What code passes to `waveFunctionCollapse`: the rules, the constraints and how to search. */
export type WfcRulesOptions = WfcSource<string> & {
  readonly constraints: readonly WfcConstraint[];
  readonly edges?: WfcEdges;
  readonly onlyAtEdges?: readonly string[];
  readonly order?: WfcOrder;
  readonly attempts?: number;
  readonly maxBacktracks?: number;
};

/** A file that is ready for use. `N` are its names. */
export interface WfcRules<N extends string = string> {
  readonly def: WfcDef;
  /** `waveFunctionCollapse({ ...rules.options, seed, width, height })`. */
  readonly options: WfcRulesOptions;
  /** For `layerGrid`. */
  readonly symmetric: Readonly<Record<string, TileSymmetry>>;
  /** All forms of the tile with this name, or of `"1:4,2"`, for `allow`. */
  tiles(ref: N | `${number}:${number},${number}`): readonly string[];
  /** The name of a tile in any form, or the tile without flips if it has none. */
  nameOf(tile: string): string;
}

const compiled = new WeakMap<
  WfcDef,
  { readonly tileset: TileSet | undefined; readonly rules: WfcRules }
>();

/** Makes the rules of a checked definition, once. Those of `terrains` need the tile set. */
export function compileWfc(def: WfcDef, tileset?: TileSet): WfcRules {
  const before = compiled.get(def);
  if (before && before.tileset === tileset) return before.rules;
  const { names, size = 3, periodic = false, turn = false, mirror = false } = def;
  const symmetric = Object.fromEntries(
    Object.entries(def.symmetric ?? {}).map(([ref, how]) => [formatCell(refCell(ref, names)), how]),
  );
  let source: WfcSource<string>;
  if (def.model === "terrains") {
    if (!tileset) throw new Error("[procgen] rules from terrains need their tile set");
    const { terrains: set = "", empty = 0 } = def;
    source = terrainRules(tileset, { set, empty, turn, mirror });
  } else {
    const samples = (def.samples ?? []).map(readPattern);
    const options = { symmetric, turn, mirror, size, periodic };
    source =
      def.model === "patterns" ? samplePatterns(samples, options) : sampleTiles(samples, options);
  }
  const tileNames = "patterns" in source ? source.patterns.tiles : Object.keys(source.tiles);
  const forms = new Map<number, string[]>();
  for (const tile of tileNames) {
    const plain = plainCell(parseCell(tile));
    const list = forms.get(plain);
    if (list) list.push(tile);
    else forms.set(plain, [tile]);
  }
  const tiles = (ref: string): readonly string[] => {
    const found = forms.get(refCell(ref, names));
    if (!found) throw new Error(`[procgen] the rules have no tile "${ref}"`);
    return found;
  };
  const called = new Map(
    Object.entries(names ?? {}).map(([name, tile]) => [parseCell(tile), name]),
  );

  const factors = new Map(
    Object.entries(def.weights ?? {}).flatMap(([ref, factor]) =>
      tiles(ref).map((tile) => [tile, factor] as const),
    ),
  );
  if (factors.size > 0) source = weighted(source, (tile) => factors.get(tile) ?? 1);
  const { edges, onlyAtEdges, order, attempts, maxBacktracks } = def;
  const rules: WfcRules = {
    def,
    symmetric,
    tiles,
    nameOf(tile) {
      const plain = plainCell(parseCell(tile));
      return called.get(plain) ?? formatCell(plain);
    },
    options: {
      ...source,
      constraints: (def.constraints ?? []).map((constraint) => constraintOf(constraint, tiles)),
      ...(edges && { edges: edgesOf(edges, tiles) }),
      ...(onlyAtEdges && { onlyAtEdges: onlyAtEdges.flatMap(tiles) }),
      ...(order !== undefined && { order }),
      ...(attempts !== undefined && { attempts }),
      ...(maxBacktracks !== undefined && { maxBacktracks }),
    },
  };
  compiled.set(def, { tileset, rules });
  return rules;
}

function weighted(
  source: WfcSource<string>,
  factorOf: (tile: string) => number,
): WfcSource<string> {
  if (!("patterns" in source)) {
    const tiles = Object.entries(source.tiles).map(([tile, w]) => [tile, w * factorOf(tile)]);
    return { rules: source.rules, tiles: Object.fromEntries(tiles) };
  }
  const { patterns } = source;
  const area = patterns.size * patterns.size;
  // As `weightAt` does: the first cell of a pattern stands for it.
  const weights = patterns.weights.map(
    (w, p) => w * factorOf(patterns.tiles[patterns.cells[p * area] as number] as string),
  );
  return { patterns: { ...patterns, weights } };
}

const edgesOf = (
  edges: NonNullable<WfcDef["edges"]>,
  tiles: (ref: string) => readonly string[],
): WfcEdges =>
  isList(edges)
    ? edges.flatMap(tiles)
    : Object.fromEntries(Object.entries(edges).map(([side, refs]) => [side, refs.flatMap(tiles)]));

function constraintOf(
  constraint: WfcCountDef | WfcPathDef,
  tiles: (ref: string) => readonly string[],
): WfcConstraint {
  // The names of the file, not the cells.
  const named = (refs: readonly string[], kind: string) =>
    constraint.name || `${kind} of ${refs.map((ref) => `"${ref}"`).join(", ")}`;
  if ("count" in constraint) {
    const { count, min, max } = constraint;
    return {
      name: named(count, "count"),
      count: count.flatMap(tiles),
      ...(min !== undefined && { min }),
      ...(max !== undefined && { max }),
    };
  }
  const { path } = constraint;
  const through = constraint.through?.map(([x, y]): Vec2 => ({ x, y }));
  const open = isList(path)
    ? path.flatMap(tiles)
    : Object.fromEntries(
        Object.entries(path).flatMap(([ref, sides]) =>
          tiles(ref).map((tile) => {
            const { transform } = unpackCell(parseCell(tile));
            const turned = sides.map((side) => SIDES[turnedSide(SIDES.indexOf(side), transform)]);
            return [tile, turned as WfcSide[]];
          }),
        ),
      );
  return {
    name: named(isList(path) ? path : Object.keys(path), "path"),
    path: open,
    ...(through && { through }),
  };
}

const isList = (
  value: readonly string[] | Readonly<Record<string, readonly string[]>>,
): value is readonly string[] => Array.isArray(value);
