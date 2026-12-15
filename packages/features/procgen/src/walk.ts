import { createRng } from "@takten/math";

import { cellAt, createGrid, FLOOR, indexOf, type CellAt, type Grid } from "./grid";
import { check, failure, MAX_SIDE, type Failure } from "./result";
import { createPace, finish, type Steps } from "./steps";

export interface RandomWalkOptions {
  readonly seed: number;
  readonly width: number;
  readonly height: number;
  /** Share of the cells to dig. Default 0.35. */
  readonly floor?: number;
  /** Default: the middle. */
  readonly start?: CellAt;
  /** Chance to go straight on, 0 to 1. High values dig long passages, low ones wide halls. Default 0.5. */
  readonly straight?: number;
  /** A walker starts at a random dug cell after this many steps. Default 400. */
  readonly length?: number;
  /** Default: 200 per cell of the grid. */
  readonly maxSteps?: number;
}

export type RandomWalk =
  { readonly ok: true; readonly grid: Grid; readonly start: CellAt } | Failure<"too-many-steps">;

/** Passages dug by walkers that turn at random. All floor is connected, and the outermost cells are walls. */
export const randomWalk = (options: RandomWalkOptions): RandomWalk =>
  finish(randomWalkSteps(options));

export function* randomWalkSteps(options: RandomWalkOptions): Steps<RandomWalk> {
  const { seed, width, height, floor = 0.35, straight = 0.5, length = 400 } = options;
  const { maxSteps = 200 * width * height } = options;
  check("width", width, 3, MAX_SIDE);
  check("height", height, 3, MAX_SIDE);
  const wanted = Math.ceil(floor * width * height);
  check("floor", floor, 0, ((width - 2) * (height - 2)) / (width * height), false);
  check("straight", straight, 0, 0.99, false);
  check("length", length, 1, 1e9);
  check("maxSteps", maxSteps, 1, 1e12);
  const start = options.start ?? { x: Math.floor(width / 2), y: Math.floor(height / 2) };
  check("start.x", start.x, 1, width - 2);
  check("start.y", start.y, 1, height - 2);
  const random = createRng(seed);
  const grid = createGrid(width, height);
  const dug: number[] = [];
  const dig = (i: number) => {
    if (grid.cells[i] === FLOOR) return;
    grid.cells[i] = FLOOR;
    dug.push(i);
  };
  const directions = [1, width, -1, -width];
  let at = indexOf(grid, start);
  let direction = Math.floor(random() * 4);
  dig(at);
  const pace = createPace(1024);
  for (let step = 1; dug.length < wanted; step++) {
    if (step > maxSteps) {
      return failure(
        "too-many-steps",
        seed,
        `randomWalk: ${dug.length} of ${wanted} cells (\`floor\` ${floor}) after ${maxSteps} steps`,
      );
    }
    if (step % length === 0) at = dug[Math.floor(random() * dug.length)] as number;
    if (random() >= straight) direction = Math.floor(random() * 4);
    const next = at + (directions[direction] as number);
    const { x, y } = cellAt(grid, next);
    if (x > 0 && y > 0 && x < width - 1 && y < height - 1) {
      at = next;
      dig(at);
    } else direction = Math.floor(random() * 4);
    if (pace(1)) yield;
  }
  return { ok: true, grid, start };
}
