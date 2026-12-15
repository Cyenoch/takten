import { createRng, type Vec2 } from "@takten/math";

import { check, MAX_SIDE } from "./result";
import { createPace, finish, type Steps } from "./steps";

/** Cells row by row. The same form as `Pattern` of `@takten/tilemap`. */
export interface Grid {
  readonly width: number;
  readonly height: number;
  readonly cells: Uint8Array;
}

/** A grid to read, whatever its cells are stored in. */
export interface GridView {
  readonly width: number;
  readonly height: number;
  readonly cells: ArrayLike<number>;
}

export type CellAt = Readonly<Vec2>;

export const WALL = 0;
export const FLOOR = 1;
/** In dungeons: dug between rooms. */
export const CORRIDOR = 2;
/** The only cells through which a room is entered. */
export const DOOR = 3;

/** Cells of a simple pass over a grid between two pauses. */
const PIECE = 16_384;

/** Every cell but `WALL`. */
const isOpen = (cell: number): boolean => cell !== WALL;

export function createGrid(width: number, height: number, fill = WALL): Grid {
  check("width", width, 1, MAX_SIDE);
  check("height", height, 1, MAX_SIDE);
  return { width, height, cells: new Uint8Array(width * height).fill(fill) };
}

export const cellAt = (grid: { readonly width: number }, index: number): CellAt => ({
  x: index % grid.width,
  y: Math.floor(index / grid.width),
});

export function indexOf(grid: GridView, { x, y }: CellAt): number {
  check("x of a cell", x, 0, grid.width - 1);
  check("y of a cell", y, 0, grid.height - 1);
  return y * grid.width + x;
}

/** A grid from a function of the cell, such as a threshold on noise: `fillGrid(w, h, (x, y) => noise(x, y) > 0 ? 1 : 0)`. */
export const fillGrid = (
  width: number,
  height: number,
  cell: (x: number, y: number) => number,
): Grid => finish(fillGridSteps(width, height, cell));

export function* fillGridSteps(
  width: number,
  height: number,
  cell: (x: number, y: number) => number,
): Steps<Grid> {
  const grid = createGrid(width, height);
  const { cells } = grid;
  const fillRow = (y: number, from: number, to: number) => {
    for (let x = from; x < to; x++) cells[y * width + x] = cell(x, y);
  };
  // The function may be slow (layers of noise), so the pieces are small.
  const pace = createPace(1024);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x += 1024) {
      const to = Math.min(width, x + 1024);
      fillRow(y, x, to);
      if (pace(to - x)) yield;
    }
  }
  return grid;
}

/** Every cell becomes a block of `factor` x `factor` cells: corridors and doors get that wide. */
export function scaleGrid({ width, height, cells }: GridView, factor: number): Grid {
  check("factor", factor, 1, 64);
  const out = createGrid(width * factor, height * factor);
  for (let y = 0; y < out.height; y++) {
    const row = Math.floor(y / factor) * width;
    for (let x = 0; x < width; x++) {
      const start = y * out.width + x * factor;
      out.cells.fill(cells[row + x] as number, start, start + factor);
    }
  }
  return out;
}

export interface Regions {
  /** Region of every cell, from 1 in the order of their first cells; 0 for cells that are not open. */
  readonly labels: Int32Array;
  /** Cells of each region; index 0 is region 1. */
  readonly sizes: readonly number[];
  /** A cell index of each region, its first one. */
  readonly first: readonly number[];
}

/** Finds the areas that are connected up, down, left and right. By default every cell but 0 is open. */
export const findRegions = (grid: GridView, open?: (cell: number) => boolean): Regions =>
  finish(findRegionsSteps(grid, open));

export function* findRegionsSteps(
  grid: GridView,
  open: (cell: number) => boolean = isOpen,
): Steps<Regions> {
  const { width, height, cells } = grid;
  const labels = new Int32Array(width * height);
  const queue = new Int32Array(width * height);
  const sizes: number[] = [];
  const first: number[] = [];
  let tail = 0;
  const visit = (i: number, label: number) => {
    if (labels[i] !== 0 || !open(cells[i] as number)) return;
    labels[i] = label;
    queue[tail++] = i;
  };
  const spread = (from: number, to: number, label: number) => {
    for (let head = from; head < to; head++) {
      const i = queue[head] as number;
      const x = i % width;
      if (x > 0) visit(i - 1, label);
      if (x < width - 1) visit(i + 1, label);
      if (i >= width) visit(i - width, label);
      if (i < labels.length - width) visit(i + width, label);
    }
  };
  const nextStart = (from: number, to: number): number => {
    for (let i = from; i < to; i++) if (labels[i] === 0 && open(cells[i] as number)) return i;
    return -1;
  };
  const pace = createPace();
  for (let at = 0; at < labels.length;) {
    const to = Math.min(labels.length, at + 4096);
    const start = nextStart(at, to);
    if (pace((start < 0 ? to : start) - at + 1)) yield;
    at = start < 0 ? to : start + 1;
    if (start < 0) continue;
    const label = sizes.length + 1;
    tail = 0;
    visit(start, label);
    for (let head = 0; head < tail;) {
      const end = Math.min(tail, head + 2048);
      spread(head, end, label);
      if (pace(2 * (end - head))) yield;
      head = end;
    }
    sizes.push(tail);
    first.push(start);
  }
  return { labels, sizes, first };
}

/** Whether every open cell can be reached from every other one. A grid without open cells is not connected. */
export const isConnected = (grid: GridView, open?: (cell: number) => boolean): boolean =>
  findRegions(grid, open).sizes.length === 1;

/** Steps from the closest of `starts` to every cell, up, down, left and right; -1 where there is no way. */
export const distances = (
  grid: GridView,
  starts: readonly CellAt[],
  open?: (cell: number) => boolean,
): Int32Array => finish(distancesSteps(grid, starts, open));

export function* distancesSteps(
  grid: GridView,
  starts: readonly CellAt[],
  open: (cell: number) => boolean = isOpen,
): Steps<Int32Array> {
  const { width, height, cells } = grid;
  const out = new Int32Array(width * height).fill(-1);
  const queue = new Int32Array(width * height);
  let tail = 0;
  const visit = (i: number, distance: number) => {
    if (out[i] !== -1 || !open(cells[i] as number)) return;
    out[i] = distance;
    queue[tail++] = i;
  };
  for (const start of starts) visit(indexOf(grid, start), 0);
  const spread = (from: number, to: number) => {
    for (let head = from; head < to; head++) {
      const i = queue[head] as number;
      const x = i % width;
      const next = (out[i] as number) + 1;
      if (x > 0) visit(i - 1, next);
      if (x < width - 1) visit(i + 1, next);
      if (i >= width) visit(i - width, next);
      if (i < out.length - width) visit(i + width, next);
    }
  };
  for (let head = 0; head < tail;) {
    const end = Math.min(tail, head + 4096);
    spread(head, end);
    head = end;
    yield;
  }
  return out;
}

/** The cell with the largest distance, the first one if there are several; undefined if nothing can be reached. */
export function farthest(
  grid: { readonly width: number },
  distance: Int32Array,
): CellAt | undefined {
  let best = -1;
  distance.forEach((d, i) => {
    if (d >= 0 && (best < 0 || d > (distance[best] as number))) best = i;
  });
  return best < 0 ? undefined : cellAt(grid, best);
}

/** Fills every open cell that cannot be reached from `starts`. Returns how many there were. */
export function removeUnreachable(
  grid: Grid,
  starts: readonly CellAt[],
  open: (cell: number) => boolean = isOpen,
  fill = WALL,
): number {
  const { cells } = grid;
  const reached = distances(grid, starts, open);
  let removed = 0;
  for (let i = 0; i < cells.length; i++) {
    if (reached[i] !== -1 || !open(cells[i] as number)) continue;
    cells[i] = fill;
    removed++;
  }
  return removed;
}

/** Fills areas that are smaller than `minSize` cells. Returns how many areas there were. */
export function removeSmallRegions(grid: Grid, minSize: number): number {
  const { labels, sizes } = findRegions(grid);
  finish(fillRegionsSteps(grid, labels, (region) => (sizes[region - 1] as number) < minSize));
  return sizes.filter((size) => size < minSize).length;
}

export function* fillRegionsSteps(
  { cells }: Grid,
  labels: Int32Array,
  remove: (region: number) => boolean,
): Steps<void> {
  for (let start = 0; start < cells.length; start += PIECE) {
    const end = Math.min(cells.length, start + PIECE);
    for (let i = start; i < end; i++) {
      const region = labels[i] as number;
      if (region !== 0 && remove(region)) cells[i] = WALL;
    }
    yield;
  }
}

export interface ConnectOptions {
  readonly seed: number;
  /** What the tunnels are filled with. Default `FLOOR`. */
  readonly cell?: number;
}

/**
 * Digs short winding tunnels until all areas are one. Outermost cells are only dug to reach an area that has no others.
 * Returns how many tunnels it dug.
 */
export const connectRegions = (grid: Grid, options: ConnectOptions): number =>
  finish(connectRegionsSteps(grid, options));

export function* connectRegionsSteps(
  grid: Grid,
  { seed, cell = FLOOR }: ConnectOptions,
): Steps<number> {
  const { width, cells } = grid;
  const { labels, sizes } = yield* findRegionsSteps(grid);
  if (sizes.length < 2) return 0;
  // Grows from the largest area through the rock. Whenever it meets another area it digs the way there, and goes on
  // from both.
  const random = createRng(seed);
  // Some rock is harder, which makes the tunnels wind.
  const hardness = new Uint8Array(cells.length);
  const pace = createPace();
  for (let i = 0; i < cells.length; i++) {
    const x = i % width;
    const outermost = x === 0 || x === width - 1 || i < width || i >= cells.length - width;
    hardness[i] = outermost ? 100 : 1 + Math.floor(random() * 3);
    if (pace(1)) yield;
  }
  const cost = new Int32Array(cells.length).fill(0x7fffffff);
  const from = new Int32Array(cells.length).fill(-1);
  const joined = new Uint8Array(sizes.length + 1);
  const buckets: number[][] = [];
  const reach = (i: number, c: number, via: number) => {
    if (c >= (cost[i] as number)) return;
    cost[i] = c;
    from[i] = via;
    (buckets[c] ??= []).push(i);
  };
  /** Cells of every region, found once: `order` from `starts[r - 1]` on. */
  const starts: number[] = [];
  let total = 0;
  for (const size of sizes) {
    starts.push(total);
    total += size;
  }
  const order = new Int32Array(total);
  const filled = starts.slice();
  for (let i = 0; i < cells.length; i++) {
    const r = labels[i] as number;
    if (r !== 0) order[(filled[r - 1] as number)++] = i;
    if (pace(1)) yield;
  }
  const steps = [-1, 1, -width, width];
  const reachEdge = (from: number, to: number) => {
    for (let k = from; k < to; k++) {
      const i = order[k] as number;
      // Only cells beside rock lead on. Those on the sides of the grid are few, so they need no care.
      if (steps.some((step) => cells[i + step] === WALL)) reach(i, 0, -1);
    }
  };
  function* join(region: number): Steps<void> {
    joined[region] = 1;
    const start = starts[region - 1] as number;
    const end = start + (sizes[region - 1] as number);
    for (let k = start; k < end; k += 4096) {
      reachEdge(k, Math.min(end, k + 4096));
      if (pace(Math.min(end, k + 4096) - k)) yield;
    }
  }
  let largest = 0;
  sizes.forEach((size, r) => {
    if (size > (sizes[largest] as number)) largest = r;
  });
  yield* join(largest + 1);
  /** The region that was met, or 0. */
  const look = (i: number, c: number): number => {
    const x = i % width;
    for (const step of steps) {
      if ((step === -1 && x === 0) || (step === 1 && x === width - 1)) continue;
      const j = i + step;
      if (j < 0 || j >= cells.length) continue;
      const region = labels[j] as number;
      if (region !== 0) {
        if (joined[region]) continue;
        for (let k = i; from[k] !== -1; k = from[k] as number) {
          cells[k] = cell;
          // Later tunnels may start here.
          buckets[0]?.push(k);
        }
        for (let k = i; k !== -1;) {
          const before = from[k] as number;
          cost[k] = 0;
          from[k] = -1;
          k = before;
        }
        return region;
      }
      reach(j, c + (hardness[j] as number), i);
    }
    return 0;
  };
  let tunnels = 0;
  for (let c = 0; c < buckets.length && tunnels < sizes.length - 1;) {
    const bucket = buckets[c];
    const i = bucket?.pop();
    if (i === undefined) {
      c++;
      continue;
    }
    if (pace(4)) yield;
    if (cost[i] !== c) continue;
    const met = look(i, c);
    if (met === 0) continue;
    tunnels++;
    (buckets[0] as number[]).push(i);
    yield* join(met);
    c = 0;
  }
  return tunnels;
}
