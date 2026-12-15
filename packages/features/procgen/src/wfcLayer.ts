import type { Rect, Vec2 } from "@takten/math";
import type { CellChange, CellReader } from "@takten/tilemap";
import { EMPTY, formatCell, parseCell } from "@takten/tilemap";

import type { GridView } from "./grid";
import { finish, type Steps } from "./steps";
import { regenerateRegionSteps, type WfcFailure, type WfcRegionOptions, type WfcSide } from "./wfc";
import { constraintName, type WfcConstraint } from "./wfcConstraints";
import type { WfcRules } from "./wfcDef";
import { explainWfcSteps, type WfcExplanation } from "./wfcExplain";
import { DX, DY, modelOf, pairsOf } from "./wfcModel";
import { namesOf } from "./wfcTilemap";

/** A part of a layer to fill. All places are cells of the layer. */
export interface LayerFill {
  readonly rules: WfcRules;
  readonly cells: CellReader;
  /** The map, which `edges` and constraints are about. Nothing outside of it is looked at. */
  readonly area: Rect;
  /**
   * The cells to make, within `area`. Those around it stay, and the new ones fit them as far as the rules know the tiles
   * and what they stand next to.
   */
  readonly region: Rect;
  readonly seed: number;
  /** Cells of the region that stay as they are. */
  readonly keep?: readonly Readonly<Vec2>[];
}

/** A new tile that the rules don't put next to the one that is there, e.g. where a road ends. */
export interface LayerSeam {
  /** The new tile. */
  readonly cell: Vec2;
  /** Where the other one is from there, outside of the region. */
  readonly side: WfcSide;
  /** The rules don't have the other one, so nothing is known about what fits it. */
  readonly isUnknown: boolean;
}

export type LayerFillResult =
  | {
      readonly ok: true;
      readonly changes: readonly CellChange[];
      /** Empty when everything fits what is around the region. */
      readonly seams: readonly LayerSeam[];
    }
  | Pick<WfcFailure, "ok" | "reason" | "cells" | "constraint">;

function optionsOf({ rules, cells, area, region, seed, keep = [] }: LayerFill) {
  const { options, symmetric } = rules;
  const tiles = "patterns" in options ? options.patterns.tiles : Object.keys(options.tiles).sort();
  const numbers = new Map(tiles.map((tile, i) => [tile, i]));
  const nameOf = namesOf({ symmetric });
  const known = new Map<number, number>();
  const numberOf = (cell: number): number => {
    let number = known.get(cell);
    if (number === undefined) {
      number = numbers.get(nameOf(cell)) ?? -1;
      known.set(cell, number);
    }
    return number;
  };
  const { x: left, y: top, width, height } = area;
  const grid = Int16Array.from({ length: width * height }, (_, i) =>
    numberOf(cells.get(left + (i % width), top + Math.floor(i / width))),
  );
  const at = (x: number, y: number) => (y - top) * width + x - left;
  const kept = new Map<number, readonly string[]>();
  for (const { x, y } of keep) {
    if (!isIn(region, x, y)) continue;
    const tile = tiles[grid[at(x, y)] as number];
    if (tile === undefined) {
      const has = formatCell(cells.get(x, y));
      throw new Error(`(${x}, ${y}) cannot stay: the rules have no tile "${has}"`);
    }
    kept.set(at(x, y), [tile]);
  }
  const local = { ...region, x: region.x - left, y: region.y - top };
  const search: WfcRegionOptions<string> = {
    ...options,
    seed,
    grid: { width, height, cells: grid },
    region: local,
    ignore: (x, y) => grid[y * width + x] === -1,
    loose: true,
    allow: (x, y) => kept.get(y * width + x),
  };
  return { search, grid, isKept: (x: number, y: number) => kept.has(at(x, y)) };
}

const SIDES: readonly WfcSide[] = ["right", "below", "left", "above"];

/** The squares of a model as text, to look them up. */
const squaresOf = (model: ReturnType<typeof modelOf>): ReadonlySet<string> => {
  const area = model.size * model.size;
  return new Set(
    Array.from({ length: model.count }, (_, p) =>
      model.values.subarray(p * area, (p + 1) * area).join(),
    ),
  );
};

/**
 * Where the new tiles don't fit those around the region: two neighbours that the rules never put side by side, or a
 * square of the patterns across the border that no sample has, such as a road that ends there.
 */
function seamsOf(
  { cells, area, region }: LayerFill,
  { search, grid, isKept }: ReturnType<typeof optionsOf>,
  made: GridView,
): LayerSeam[] {
  const model = modelOf(search);
  const fits = pairsOf(model);
  const n = model.names.length;
  const { size } = model;
  const squares = size > 1 ? squaresOf(model) : null;
  const at = (cx: number, cy: number) => (cy - area.y) * area.width + cx - area.x;
  const hasBrokenPair = (tiles: readonly number[]): boolean =>
    tiles.some(
      (tile, i) =>
        (i % size < size - 1 && !fits[tile * n + (tiles[i + 1] as number)]) ||
        (i < size * (size - 1) && !fits[(n + tile) * n + (tiles[i + size] as number)]),
    );
  /**
   * Whether every square with both cells is one of the patterns, as far as all of its cells are known. Those with two
   * neighbours that don't fit are left out: the seam is between these two.
   */
  const isSquare = (x: number, y: number, ox: number, oy: number): boolean => {
    if (!squares) return true;
    const tiles: number[] = [];
    for (let top = Math.max(y, oy) - size + 1; top <= Math.min(y, oy); top++) {
      for (let left = Math.max(x, ox) - size + 1; left <= Math.min(x, ox); left++) {
        tiles.length = 0;
        for (let i = 0; i < size * size; i++) {
          const [cx, cy] = [left + (i % size), top + Math.floor(i / size)];
          const tile = isIn(area, cx, cy) ? (made.cells[at(cx, cy)] as number) : -1;
          // Where something is not known, nothing has to fit.
          if (tile === -1 || (!isIn(region, cx, cy) && grid[at(cx, cy)] === -1)) break;
          tiles.push(tile);
        }
        if (tiles.length < size * size || squares.has(tiles.join()) || hasBrokenPair(tiles))
          continue;
        return false;
      }
    }
    return true;
  };
  const seams: LayerSeam[] = [];
  const look = (x: number, y: number, side: number) => {
    const [ox, oy] = [x + (DX[side] as number), y + (DY[side] as number)];
    if (!isIn(area, ox, oy) || isKept(x, y)) return;
    const other = grid[at(ox, oy)] as number;
    // Where nothing is painted, nothing has to fit.
    if (other === -1 && cells.get(ox, oy) === EMPTY) return;
    const tile = made.cells[at(x, y)] as number;
    if (other !== -1 && fits[(side * n + tile) * n + other] && isSquare(x, y, ox, oy)) return;
    seams.push({ cell: { x, y }, side: SIDES[side] as WfcSide, isUnknown: other === -1 });
  };
  const [right, bottom] = [region.x + region.width - 1, region.y + region.height - 1];
  for (let x = region.x; x <= right; x++) {
    look(x, region.y, 3);
    look(x, bottom, 1);
  }
  for (let y = region.y; y <= bottom; y++) {
    look(region.x, y, 2);
    look(right, y, 0);
  }
  return seams;
}

/** The tiles that the rules put on each side of one, which is written as `rules.tiles` has it. */
export function neighboursIn(
  { options }: WfcRules,
  tile: string,
): Readonly<Record<WfcSide, readonly string[]>> {
  const model = modelOf(options);
  const fits = pairsOf(model);
  const n = model.names.length;
  const at = model.names.indexOf(tile);
  if (at < 0) throw new Error(`[procgen] the rules have no tile "${tile}"`);
  const on = (side: WfcSide) =>
    model.names.filter((_, other) => fits[(SIDES.indexOf(side) * n + at) * n + other]);
  return { right: on("right"), below: on("below"), left: on("left"), above: on("above") };
}

const isIn = ({ x, y, width, height }: Rect, cx: number, cy: number): boolean =>
  cx >= x && cy >= y && cx < x + width && cy < y + height;

/**
 * Fills a part of a layer, also of a running game: `tilemaps.apply(entity, result.changes)`. Throws if a cell of `keep` has a
 * tile that the rules do not have.
 */
export const fillLayer = (fill: LayerFill): LayerFillResult => finish(fillLayerSteps(fill));

/** The cells that get another tile. Throws if a cell of `keep` has a tile that the rules do not have. */
export function* fillLayerSteps(fill: LayerFill): Steps<LayerFillResult> {
  const { cells, area, region } = fill;
  const options = optionsOf(fill);
  const { search, isKept } = options;
  const result = yield* regenerateRegionSteps(search);
  const move = movedBy(area);
  if (!result.ok) {
    const { ok, reason, constraint } = result;
    return {
      ok,
      reason,
      cells: result.cells.map(move),
      ...(constraint !== undefined && { constraint }),
    };
  }
  const { grid, tiles } = result;
  const values = tiles.map(parseCell);
  const changes: CellChange[] = [];
  for (let y = region.y; y < region.y + region.height; y++) {
    for (let x = region.x; x < region.x + region.width; x++) {
      if (isKept(x, y)) continue;
      const tile = grid.cells[(y - area.y) * area.width + x - area.x] as number;
      const [before, after] = [cells.get(x, y), values[tile] as number];
      if (before !== after) changes.push({ x, y, before, after });
    }
  }
  return { ok: true, changes, seams: seamsOf(fill, options, grid) };
}

/** As `explainWfc`, for a cell of the layer or for why nothing was found. */
export function* explainLayerSteps(
  fill: LayerFill,
  cell?: Readonly<Vec2>,
): Steps<WfcExplanation<string>> {
  const { x, y } = fill.area;
  const { search } = optionsOf(fill);
  const found = yield* explainWfcSteps(search, cell && { x: cell.x - x, y: cell.y - y });
  const move = movedBy(fill.area);
  const { contradiction, cell: shown } = found;
  const moved = <R extends { readonly cell: Readonly<Vec2> }>(reason: R): R => ({
    ...reason,
    cell: move(reason.cell),
  });
  return {
    outcome: found.outcome,
    ...(shown && {
      cell: {
        ...moved(shown),
        removed: shown.removed.map((one) => ({ ...one, reason: moved(one.reason) })),
        roots: shown.roots.map(moved),
        together: shown.together.map(moved),
      },
    }),
    ...(contradiction && {
      contradiction: { ...contradiction, cells: contradiction.cells.map(move) },
    }),
  };
}

/** What is in the way of a fill that fails. Tried out: without it there is a result. */
export type LayerBlock =
  /** Cells of `keep`. One of them is enough, or it takes all of them. */
  | { readonly kind: "keep"; readonly cells: readonly Vec2[]; readonly takesAll: boolean }
  /** Names of constraints. One of them is enough, or it takes all of them. */
  | { readonly kind: "constraints"; readonly names: readonly string[]; readonly takesAll: boolean }
  | { readonly kind: "edges" }
  /** Nothing of these alone: the samples or rules themselves have too little that fits together. */
  | { readonly kind: "rules" };

/** Most cells that are tried one at a time. */
const MOST_TRIED = 8;

/** Finds out what to change so that the region can be filled. `suspects` are the cells of `keep` to look at first. */
export function* blockOfSteps(
  fill: LayerFill,
  suspects: readonly Readonly<Vec2>[] = [],
): Steps<LayerBlock> {
  const { rules, region, keep = [] } = fill;
  const works = function* (change: Partial<LayerFill>): Steps<boolean> {
    return (yield* fillLayerSteps({ ...fill, ...change })).ok;
  };
  const withOptions = (options: Partial<WfcRules["options"]>): Partial<LayerFill> => ({
    rules: { ...rules, options: { ...rules.options, ...options } },
  });
  const isSame = (a: Readonly<Vec2>) => (b: Readonly<Vec2>) => a.x === b.x && a.y === b.y;
  const kept = keep.filter(({ x, y }) => isIn(region, x, y));
  const first = kept.filter((cell) => suspects.some(isSame(cell)));
  const others = kept.filter((cell) => !first.includes(cell));
  const enough: Vec2[] = [];
  for (const cell of [...first, ...others].slice(0, MOST_TRIED)) {
    if (yield* works({ keep: kept.filter((other) => other !== cell) })) enough.push(cell);
  }
  if (enough.length > 0) return { kind: "keep", cells: enough, takesAll: false };
  for (const cells of [first, kept]) {
    if (cells.length < 2) continue;
    if (yield* works({ keep: kept.filter((cell) => !cells.includes(cell)) })) {
      return { kind: "keep", cells, takesAll: true };
    }
  }
  const { constraints, edges, onlyAtEdges } = rules.options;
  const without = (gone: readonly WfcConstraint[]) =>
    works(withOptions({ constraints: constraints.filter((one) => !gone.includes(one)) }));
  const each: WfcConstraint[] = [];
  for (const constraint of constraints) if (yield* without([constraint])) each.push(constraint);
  if (each.length > 0) {
    return { kind: "constraints", names: each.map(constraintName), takesAll: false };
  }
  if (constraints.length > 1 && (yield* without(constraints))) {
    let all = constraints;
    for (const constraint of constraints) {
      const others = all.filter((one) => one !== constraint);
      if (others.length > 0 && (yield* without(others))) all = others;
    }
    return { kind: "constraints", names: all.map(constraintName), takesAll: true };
  }
  if ((edges || onlyAtEdges) && (yield* works(withOptions({ edges: {}, onlyAtEdges: [] })))) {
    return { kind: "edges" };
  }
  return { kind: "rules" };
}

const movedBy =
  ({ x, y }: Readonly<Vec2>) =>
  (cell: Readonly<Vec2>): Vec2 => ({ x: cell.x + x, y: cell.y + y });
