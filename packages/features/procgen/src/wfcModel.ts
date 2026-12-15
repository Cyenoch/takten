import { detLog } from "@takten/math";

import { check } from "./result";

/** `[a, "right", b]`: b may be to the right of a. `beside` allows all four sides, both ways round. */
export type WfcRule<T extends string = string> = readonly [
  a: T,
  side: "right" | "below" | "beside",
  b: T,
];

/** Tiles and rules of the simple tiled model; `learnTiles` and `tilesFromSides` make them. */
export interface WfcTiles<T extends string> {
  /** Weights: how often a tile is chosen where several fit. At most 256 tiles. */
  readonly tiles: Readonly<Record<T, number>>;
  /** Everything that is not allowed here is forbidden. */
  readonly rules: readonly WfcRule<NoInfer<T>>[];
}

/** Patterns of the overlapping model; `learnPatterns` makes them. */
export interface WfcPatterns<T extends string> {
  /** Cells along a side of a pattern. */
  readonly size: number;
  /** Names in alphabetical order. At most 256. */
  readonly tiles: readonly T[];
  /** `size * size` cells per pattern, row by row, as indices into `tiles`. */
  readonly cells: Uint8Array;
  /** How often each pattern is chosen where several fit. */
  readonly weights: readonly number[];
}

export type WfcSource<T extends string> = WfcTiles<T> | { readonly patterns: WfcPatterns<T> };

/** Right, below, left, above. */
export const DX = [1, 0, -1, 0] as const;
export const DY = [0, 1, 0, -1] as const;

/** What the solver works with: patterns of `size * size` cells, and which may be next to which. */
export interface Model {
  readonly names: readonly string[];
  readonly size: number;
  readonly count: number;
  /** `size * size` name indices per pattern. */
  readonly values: Uint8Array;
  readonly weights: Float64Array;
  /** `weight * log(weight)`. */
  readonly logs: Float64Array;
  /** Per side: the patterns that may be on that side of pattern p are `lists[side][starts[side][p] ..]`. */
  readonly starts: readonly Int32Array[];
  readonly lists: readonly Int32Array[];
  /** The longest list. */
  readonly most: number;
}

function flatten(
  sides: readonly (readonly number[][])[],
): Pick<Model, "starts" | "lists" | "most"> {
  let most = 0;
  const starts = sides.map((perPattern) => {
    const offsets = new Int32Array(perPattern.length + 1);
    perPattern.forEach((list, p) => {
      offsets[p + 1] = (offsets[p] as number) + list.length;
      most = Math.max(most, list.length);
    });
    return offsets;
  });
  const lists = sides.map((perPattern) => Int32Array.from(perPattern.flat()));
  return { starts, lists, most };
}

function weighted(
  weights: readonly number[],
  name: (p: number) => string,
): Pick<Model, "weights" | "logs"> {
  weights.forEach((w, p) => check(`the weight of ${name(p)}`, w, 1e-9, 1e9, false));
  return {
    weights: Float64Array.from(weights),
    logs: Float64Array.from(weights, (w) => w * detLog(w)),
  };
}

const models = new WeakMap<object, { readonly rules: unknown; readonly model: Model }>();

/** Reads the model once per `tiles` record or `patterns` object. */
export function modelOf<T extends string>(source: WfcSource<T>): Model {
  const key = "patterns" in source ? source.patterns : source.tiles;
  const rules = "patterns" in source ? undefined : source.rules;
  const known = models.get(key);
  if (known && known.rules === rules) return known.model;
  const model = "patterns" in source ? patternModel(source.patterns) : tiledModel(source);
  models.set(key, { rules, model });
  return model;
}

function tiledModel<T extends string>({ tiles, rules }: WfcTiles<T>): Model {
  const names = (Object.keys(tiles) as T[]).sort();
  const count = names.length;
  check("the number of tiles", count, 1, 256);
  const indices = new Map(names.map((name, i) => [name, i]));
  const indexOf = (name: T): number => {
    const index = indices.get(name);
    if (index === undefined) throw new Error(`[procgen] there is no tile "${name}"`);
    return index;
  };
  const allowed = new Uint8Array(4 * count * count);
  for (const [a, side, b] of rules) {
    const i = indexOf(a);
    const j = indexOf(b);
    for (const s of side === "right" ? [0] : side === "below" ? [1] : [0, 1, 2, 3]) {
      allowed[(s * count + i) * count + j] = 1;
      allowed[(((s + 2) % 4) * count + j) * count + i] = 1;
    }
  }
  const sides = DX.map((_, s) =>
    names.map((_, a) => names.flatMap((_, b) => (allowed[(s * count + a) * count + b] ? [b] : []))),
  );
  return {
    names,
    size: 1,
    count,
    values: Uint8Array.from(names, (_, i) => i),
    ...weighted(
      names.map((name) => tiles[name]),
      (p) => `tile "${names[p]}"`,
    ),
    ...flatten(sides),
  };
}

function patternModel<T extends string>({ size, tiles, cells, weights }: WfcPatterns<T>): Model {
  check("the size of patterns", size, 2, 5);
  check("the number of tiles", tiles.length, 1, 256);
  const area = size * size;
  const count = weights.length;
  if (cells.length !== count * area) {
    throw new Error(
      `[procgen] patterns of ${size}x${size} need ${count * area} cells for ${count} weights, got ${cells.length}`,
    );
  }
  // Two patterns may be next to each other where they agree on the cells they share.
  const key = (p: number, x0: number, y0: number, w: number, h: number): string => {
    let text = "";
    for (let y = y0; y < y0 + h; y++) {
      for (let x = x0; x < x0 + w; x++) text += `${cells[p * area + y * size + x]},`;
    }
    return text;
  };
  const sides: number[][][] = DX.map(() => Array.from({ length: count }, () => []));
  for (const [side, w, h] of [
    [0, size - 1, size],
    [1, size, size - 1],
  ] as const) {
    const byStart = new Map<string, number[]>();
    for (let q = 0; q < count; q++) {
      const k = key(q, 0, 0, w, h);
      const list = byStart.get(k);
      if (list) list.push(q);
      else byStart.set(k, [q]);
    }
    const [forward, back] = [sides[side] as number[][], sides[side + 2] as number[][]];
    for (let p = 0; p < count; p++) {
      for (const q of byStart.get(key(p, size - w, size - h, w, h)) ?? []) {
        (forward[p] as number[]).push(q);
        (back[q] as number[]).push(p);
      }
    }
  }
  return {
    names: tiles,
    size,
    count,
    values: cells,
    ...weighted(weights, (p) => `pattern ${p}`),
    ...flatten(sides),
  };
}

const pairs = new WeakMap<Model, Uint8Array>();

/** Whether tile b may be on a side of tile a, at `(side * names + a) * names + b`: the rules, or what is in a pattern. */
export function pairsOf(model: Model): Uint8Array {
  let found = pairs.get(model);
  if (found) return found;
  const { names, size, count, values, starts, lists } = model;
  const n = names.length;
  found = new Uint8Array(4 * n * n);
  const add = (side: number, a: number, b: number) => {
    (found as Uint8Array)[(side * n + a) * n + b] = 1;
    (found as Uint8Array)[(((side + 2) % 4) * n + b) * n + a] = 1;
  };
  for (let p = 0; p < count; p++) {
    if (size === 1) {
      for (const side of [0, 1]) {
        const [from, to] = [starts[side]?.[p] as number, starts[side]?.[p + 1] as number];
        for (let k = from; k < to; k++) add(side, p, lists[side]?.[k] as number);
      }
      continue;
    }
    for (let i = 0; i < size * size; i++) {
      const at = p * size * size + i;
      if (i % size < size - 1) add(0, values[at] as number, values[at + 1] as number);
      if (i < size * (size - 1)) add(1, values[at] as number, values[at + size] as number);
    }
  }
  pairs.set(model, found);
  return found;
}
