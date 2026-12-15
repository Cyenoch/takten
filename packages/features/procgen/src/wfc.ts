import type { Rect, Vec2 } from "@takten/math";

import type { Grid, GridView } from "./grid";
import { check, MAX_SIDE } from "./result";
import { finish, type Steps } from "./steps";
import type { WfcConstraint, WfcSide } from "./wfcConstraints";
import { DX, DY, modelOf, pairsOf, type Model, type WfcSource } from "./wfcModel";
import { solveSteps, type Problem, type WfcFailure, type WfcOrder } from "./wfcSolver";

export type { WfcConstraint, WfcCount, WfcPath, WfcSide } from "./wfcConstraints";
export type { WfcPatterns, WfcRule, WfcSource, WfcTiles } from "./wfcModel";
export type { WfcFailure, WfcOrder } from "./wfcSolver";

export type WfcEdges<T extends string = string> =
  readonly T[] | Readonly<Partial<Record<WfcSide, readonly T[]>>>;

interface WfcSettings<T extends string> {
  readonly seed: number;
  /** Tiles a cell may have; undefined for all. For borders, entrances and parts made by hand. */
  readonly allow?: (x: number, y: number) => readonly NoInfer<T>[] | undefined;
  /**
   * Tiles that may be at the edge of the map: walls around a crypt, sea around islands. A list is for all four edges. A
   * corner belongs to two of them and can have what both allow.
   */
  readonly edges?: WfcEdges<NoInfer<T>>;
  /** Tiles that may be nowhere else than at the edge of the map: gates, ways out. */
  readonly onlyAtEdges?: readonly NoInfer<T>[];
  /**
   * Multiplies the weight of a tile in a cell, above 0. Rules and weights alone mix tiles finely and leave large areas to
   * chance; with noise here the map has the areas you want, and the rules make the transitions between them.
   */
  readonly weightAt?: (tile: T, x: number, y: number) => number;
  /**
   * Multiplies a tile's weight once per decided orthogonal neighbour of the same tile, above 0: above 1 pulls same tiles
   * into patches, below 1 spreads them apart, 1 leaves weights as they are.
   */
  readonly cohesion?: Readonly<Partial<Record<NoInfer<T>, number>>>;
  /**
   * What must hold for the whole map: how many cells have a tile, and which cells a way connects. The solver keeps to them
   * from the start and takes choices back that break them.
   */
  readonly constraints?: readonly WfcConstraint<NoInfer<T>>[];
  /** A last look at the whole, e.g. `isConnected`. A grid it rejects costs an attempt. */
  readonly accept?: (grid: Grid, tiles: readonly T[]) => boolean;
  /** Default `entropy`. */
  readonly order?: WfcOrder;
  /** Choices taken back per attempt. Default 1000. */
  readonly maxBacktracks?: number;
  /** Fresh starts. Default 10. */
  readonly attempts?: number;
}

export type WfcOptions<T extends string> = WfcSource<T> &
  WfcSettings<T> & {
    readonly width: number;
    readonly height: number;
    /** The right edge continues at the left one and the bottom at the top, for maps that repeat. Default false. */
    readonly periodic?: boolean;
  };

export type WfcRegionOptions<T extends string> = WfcSource<T> &
  WfcSettings<T> & {
    /** A grid that follows the rules, as a result of `waveFunctionCollapse` has it. It is not changed. */
    readonly grid: GridView;
    /** The cells to make again. Those around it stay and the new ones fit them. */
    readonly region: Rect;
    /** Whether `grid` repeats, as one made with `periodic`. Default false. */
    readonly periodic?: boolean;
    /**
     * Cells around the region that have none of the tiles, whatever `grid` has there. The new cells need not fit them and
     * constraints do not see them. Default: none.
     */
    readonly ignore?: (x: number, y: number) => boolean;
    /**
     * For a grid that does not follow the rules: also ignores the cells around the region that the rules cannot continue
     * together with the others. Those that break the rules go first, then the farthest. Default false: there is no result.
     */
    readonly loose?: boolean;
  };

export type WfcResult<T extends string> =
  | {
      readonly ok: true;
      /** Cells are indices into `tiles`. */
      readonly grid: Grid;
      /** Names in alphabetical order, so that their order in the source does not matter. */
      readonly tiles: readonly T[];
    }
  | WfcFailure;

const ORDERS: readonly WfcOrder[] = ["entropy", "scanline", "growing"];

function settingsOf<T extends string>(options: WfcSettings<T>) {
  const {
    maxBacktracks = 1000,
    attempts = 10,
    order = "entropy",
    constraints = [],
    cohesion,
  } = options;
  check("maxBacktracks", maxBacktracks, 0, 1e7);
  check("attempts", attempts, 1, 1e5);
  if (!ORDERS.includes(order)) {
    throw new Error(`[procgen] order must be ${ORDERS.join(", ")}, got "${String(order)}"`);
  }
  return {
    maxBacktracks,
    attempts,
    order,
    constraints: constraints as readonly WfcConstraint[],
    cohesion: cohesion as Problem["cohesion"],
  };
}

/**
 * Fills a grid with tiles so that all neighbours follow the rules (wave function collapse). With `tiles` and `rules`
 * that is the simple tiled model; with `patterns` from `learnPatterns` the overlapping one, where every square of
 * `size` cells is one of the example. Takes choices back where they lead nowhere, so it also solves rules that leave
 * few ways.
 */
export const waveFunctionCollapse = <const T extends string>(
  options: WfcOptions<T>,
): WfcResult<T> => finish(waveFunctionCollapseSteps(options));

/** Which tiles `edges` and `onlyAtEdges` leave at a cell of a map. */
function edgesOf<T extends string>(
  {
    edges = {},
    onlyAtEdges = [],
    periodic,
  }: {
    readonly edges?: WfcEdges<T>;
    readonly onlyAtEdges?: readonly T[];
    readonly periodic?: boolean;
  },
  tiles: readonly T[],
  width: number,
  height: number,
): ((x: number, y: number) => readonly T[] | undefined) | undefined {
  if (onlyAtEdges.length === 0 && Object.keys(edges).length === 0) return undefined;
  if (periodic) {
    throw new Error(
      "[procgen] a map that repeats has no edges; leave out `edges` and `onlyAtEdges`",
    );
  }
  const inside =
    onlyAtEdges.length > 0 ? tiles.filter((tile) => !onlyAtEdges.includes(tile)) : undefined;
  const sides: Readonly<Partial<Record<WfcSide, readonly T[]>>> = isList(edges)
    ? { right: edges, below: edges, left: edges, above: edges }
    : edges;
  const both = (a: readonly T[] | undefined, b: readonly T[] | undefined) =>
    a && b && a !== b ? a.filter((tile) => b.includes(tile)) : (a ?? b);
  for (const row of ["above", "below"] as const) {
    for (const column of ["left", "right"] as const) {
      if (both(sides[row], sides[column])?.length !== 0) continue;
      throw new Error(`[procgen] \`edges\` leave no tile for the corner ${row} ${column}`);
    }
  }
  return (x, y) => {
    if (x > 0 && y > 0 && x < width - 1 && y < height - 1) return inside;
    const row = both(y === 0 ? sides.above : undefined, y === height - 1 ? sides.below : undefined);
    const column = both(
      x === 0 ? sides.left : undefined,
      x === width - 1 ? sides.right : undefined,
    );
    return both(row, column);
  };
}

const isList = <T extends string>(edges: WfcEdges<T>): edges is readonly T[] =>
  Array.isArray(edges);

/** What the solver is given, and the whole grid from what it solves. */
export interface Task {
  readonly problem: Problem;
  readonly whole: (solved: Grid) => Grid;
  /** Whether a cell of the problem belongs to the map around it and stays. */
  readonly isKept: (x: number, y: number) => boolean;
}

function* resultSteps<T extends string>({ problem, whole }: Task): Steps<WfcResult<T>> {
  const result = yield* solveSteps(problem);
  if (!result.ok) return result;
  return { ok: true, grid: whole(result.grid), tiles: problem.model.names as readonly T[] };
}

export const waveFunctionCollapseSteps = <const T extends string>(
  options: WfcOptions<T>,
): Steps<WfcResult<T>> => resultSteps(mapTask(options));

export function mapTask<T extends string>(options: WfcOptions<T>): Task {
  const { seed, width, height, periodic = false, allow, weightAt, accept } = options;
  check("width", width, 1, MAX_SIDE);
  check("height", height, 1, MAX_SIDE);
  const model = modelOf(options);
  const tiles = model.names as readonly T[];
  const problem: Problem = {
    model,
    seed,
    width,
    height,
    periodic,
    allow,
    edges: edgesOf(options, tiles, width, height),
    weightAt: weightAt as Problem["weightAt"],
    accept: accept && ((grid) => accept(grid, tiles)),
    ...settingsOf(options),
    what: `${width}x${height}`,
    where: (x, y) => ({ x, y }),
    frame: { width, height, periodic },
  };
  return { problem, whole: (grid) => grid, isKept: () => false };
}

/**
 * Makes a part of a grid again, so that it fits what is around it, which stays as it is. The grid is not changed: the
 * result is a new one, or a failure that says whether the surroundings allow nothing (`impossible`) or nothing was found
 * within the limits (`limit`).
 */
export const regenerateRegion = <const T extends string>(
  options: WfcRegionOptions<T>,
): WfcResult<T> => finish(regenerateRegionSteps(options));

export const regenerateRegionSteps = <const T extends string>(
  options: WfcRegionOptions<T>,
): Steps<WfcResult<T>> => resultSteps(regionTask(options));

export function regionTask<T extends string>(options: WfcRegionOptions<T>): Task {
  const { seed, grid, region, periodic = false, ignore, loose, allow, weightAt, accept } = options;
  const { width, height } = grid;
  const model = modelOf(options);
  const tiles = model.names as readonly T[];
  const { x, y } = region;
  check("region.x", x, 0, width - 1);
  check("region.y", y, 0, height - 1);
  check("region.width", region.width, 1, width - x);
  check("region.height", region.height, 1, height - y);
  // Every square of the model that touches the region lies within this many cells of it.
  const halo = Math.max(1, model.size - 1);
  if (periodic && (region.width + 2 * halo > width || region.height + 2 * halo > height)) {
    throw new RangeError(
      `[procgen] regenerateRegion: a region of ${region.width}x${region.height} in a repeating ${width}x${height} grid would meet itself; leave ${halo} cells on every side, or make the whole grid again`,
    );
  }
  const [left, top] = periodic
    ? [x - halo, y - halo]
    : [Math.max(0, x - halo), Math.max(0, y - halo)];
  const [right, bottom] = periodic
    ? [x + region.width + halo, y + region.height + halo]
    : [Math.min(width, x + region.width + halo), Math.min(height, y + region.height + halo)];
  const wrap = (v: number, size: number) => ((v % size) + size) % size;
  const globalX = (sx: number) => wrap(left + sx, width);
  const globalY = (sy: number) => wrap(top + sy, height);
  const inRegion = (gx: number, gy: number) =>
    gx >= x && gy >= y && gx < x + region.width && gy < y + region.height;
  const where = (sx: number, sy: number) => ({ x: globalX(sx), y: globalY(sy) });
  const isIgnored = (gx: number, gy: number) => !inRegion(gx, gy) && ignore?.(gx, gy) === true;
  const edges = edgesOf(options, tiles, width, height);
  const tileAt = (gx: number, gy: number): T => {
    const tile = tiles[grid.cells[gy * width + gx] as number];
    if (tile === undefined) {
      throw new Error(
        `[procgen] regenerateRegion: the grid has ${grid.cells[gy * width + gx]} at (${gx}, ${gy}), but there are ${tiles.length} tiles`,
      );
    }
    return tile;
  };
  const whole = (part: Grid): Grid => {
    const cells = Uint8Array.from(grid.cells);
    for (let gy = y; gy < y + region.height; gy++) {
      for (let gx = x; gx < x + region.width; gx++) {
        cells[gy * width + gx] = part.cells[(gy - top) * part.width + gx - left] as number;
      }
    }
    return { width, height, cells };
  };
  const away = ({ x: gx, y: gy }: Readonly<Vec2>) =>
    Math.max(x - gx, gx - x - region.width + 1, y - gy, gy - y - region.height + 1);
  /**
   * The cells around the region, those in the fewest squares that the rules don't have first, such as all around a road
   * painted to end where it may not, which is then what is left out. Of those the nearest first.
   */
  const around = (): Vec2[] => {
    const brokenIn = brokenSquares(model, grid, (gx, gy) => inRegion(gx, gy) || isIgnored(gx, gy));
    const cells: Vec2[] = [];
    for (let sy = 0; sy < bottom - top; sy++) {
      for (let sx = 0; sx < right - left; sx++) {
        const { x: gx, y: gy } = where(sx, sy);
        if (!inRegion(gx, gy) && !isIgnored(gx, gy)) cells.push({ x: sx, y: sy });
      }
    }
    const rank = ({ x: sx, y: sy }: Vec2) => {
      const at = where(sx, sy);
      return brokenIn(at.x, at.y) * width * height + away(at);
    };
    return cells.sort((a, b) => rank(a) - rank(b));
  };
  const problem: Problem = {
    model,
    seed,
    width: right - left,
    height: bottom - top,
    periodic: false,
    allow: (sx, sy) => {
      const [gx, gy] = [globalX(sx), globalY(sy)];
      if (inRegion(gx, gy)) return allow?.(gx, gy);
      return isIgnored(gx, gy) ? undefined : [tileAt(gx, gy)];
    },
    edges:
      edges &&
      ((sx, sy) => {
        const [gx, gy] = [globalX(sx), globalY(sy)];
        return inRegion(gx, gy) ? edges(gx, gy) : undefined;
      }),
    weightAt: weightAt && ((tile, sx, sy) => weightAt(tile as T, globalX(sx), globalY(sy))),
    accept: accept && ((part) => accept(whole(part), tiles)),
    ...settingsOf(options),
    ...(loose && { optional: around() }),
    what: `the region of ${region.width}x${region.height} at (${x}, ${y})`,
    where,
    frame: { width, height, periodic, grid, ...(ignore && { isIgnored }) },
  };
  return { problem, whole, isKept: (sx, sy) => !inRegion(globalX(sx), globalY(sy)) };
}

/**
 * In how many squares of the model a cell of a grid is, or for single tiles next to how many, that the rules don't have:
 * painted by hand, for example. Squares with cells that `isOut` are not looked at.
 */
function brokenSquares(
  model: Model,
  { width, height, cells }: GridView,
  isOut: (x: number, y: number) => boolean,
): (x: number, y: number) => number {
  const { size, count, values } = model;
  const tileAt = (x: number, y: number) =>
    x < 0 || y < 0 || x >= width || y >= height || isOut(x, y)
      ? -1
      : (cells[y * width + x] as number);
  if (size === 1) {
    const fits = pairsOf(model);
    const n = model.names.length;
    return (x, y) =>
      DX.filter((dx, side) => {
        const [a, b] = [tileAt(x, y), tileAt(x + dx, y + (DY[side] as number))];
        return a >= 0 && b >= 0 && !fits[(side * n + a) * n + b];
      }).length;
  }
  const area = size * size;
  const squares = new Set(
    Array.from({ length: count }, (_, p) => values.subarray(p * area, (p + 1) * area).join()),
  );
  const tiles: number[] = [];
  return (x, y) => {
    let broken = 0;
    for (let top = y - size + 1; top <= y; top++) {
      for (let left = x - size + 1; left <= x; left++) {
        tiles.length = 0;
        for (let i = 0; i < area; i++) {
          const tile = tileAt(left + (i % size), top + Math.floor(i / size));
          if (tile < 0) break;
          tiles.push(tile);
        }
        if (tiles.length === area && !squares.has(tiles.join())) broken++;
      }
    }
    return broken;
  };
}
