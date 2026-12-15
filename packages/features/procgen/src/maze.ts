import { createRng } from "@takten/math";

import { createGrid, FLOOR, WALL, type Grid } from "./grid";
import { check, MAX_SIDE } from "./result";
import { between } from "./seed";
import { shuffle } from "./tables";
import { createPace, finish, type Steps } from "./steps";

export interface MazeOptions {
  readonly seed: number;
  /** Odd numbers: passages are on odd cells, with walls between and around them. */
  readonly width: number;
  readonly height: number;
  /** Chance to go straight on, 0 to 1. Default 0. */
  readonly straight?: number;
  /** 0: few long ways with deep dead ends. 1: many short branches. Default 0. */
  readonly branches?: number;
  /** Share of dead ends that are opened into loops, 0 to 1. With 0 there is exactly one way between two places. */
  readonly loops?: number;
}

/** A maze whose passages are one cell wide and all connected. */
export const maze = (options: MazeOptions): Grid => finish(mazeSteps(options));

export function* mazeSteps(options: MazeOptions): Steps<Grid> {
  const { seed, width, height, straight = 0, branches = 0, loops = 0 } = options;
  for (const [name, size] of [
    ["width", width],
    ["height", height],
  ] as const) {
    check(name, size, 3, MAX_SIDE);
    if (size % 2 === 0)
      throw new RangeError(`[procgen] ${name} of a maze must be odd, got ${size}`);
  }
  check("straight", straight, 0, 1, false);
  check("branches", branches, 0, 1, false);
  check("loops", loops, 0, 1, false);
  const random = createRng(seed);
  const grid = createGrid(width, height);
  const { cells } = grid;
  const inside = (i: number, step: number): boolean => {
    const x = (i % width) + (step === 1 ? 2 : step === -1 ? -2 : 0);
    const y = Math.floor(i / width) + (step === width ? 2 : step === -width ? -2 : 0);
    return x > 0 && y > 0 && x < width && y < height;
  };
  const steps = [1, width, -1, -width];
  const ways = (i: number, cell: number) =>
    steps.filter((s) => inside(i, s) && cells[i + 2 * s] === cell);

  // Growing tree: continue from the newest cell, or from a random one for branches.
  const start =
    (2 * between(random, 0, (height - 3) / 2) + 1) * width +
    2 * between(random, 0, (width - 3) / 2) +
    1;
  cells[start] = FLOOR;
  const active: { readonly at: number; readonly step: number }[] = [{ at: start, step: 0 }];
  const pace = createPace(512);
  while (active.length > 0) {
    if (pace(1)) yield;
    const k = random() < branches ? Math.floor(random() * active.length) : active.length - 1;
    const { at, step } = active[k] as { readonly at: number; readonly step: number };
    const free = ways(at, WALL);
    if (free.length === 0) {
      active[k] = active[active.length - 1] as { readonly at: number; readonly step: number };
      active.pop();
      continue;
    }
    const next =
      free.includes(step) && random() < straight
        ? step
        : (free[Math.floor(random() * free.length)] as number);
    cells[at + next] = FLOOR;
    cells[at + 2 * next] = FLOOR;
    active.push({ at: at + 2 * next, step: next });
  }

  if (loops === 0) return grid;
  const deadEnds: number[] = [];
  const closed = (i: number) => steps.filter((s) => inside(i, s) && cells[i + s] === WALL);
  const exits = (i: number) => steps.filter((s) => cells[i + s] !== WALL).length;
  for (let y = 1; y < height; y += 2) {
    for (let x = 1; x < width; x += 2) if (exits(y * width + x) === 1) deadEnds.push(y * width + x);
    if (pace(width / 8)) yield;
  }
  shuffle(deadEnds, random);
  for (const i of deadEnds.slice(0, Math.round(deadEnds.length * loops))) {
    if (exits(i) !== 1) continue;
    // Opening towards another dead end removes both.
    const walls = closed(i);
    const best = walls.filter((s) => exits(i + 2 * s) === 1);
    const from = best.length > 0 ? best : walls;
    if (from.length > 0) cells[i + (from[Math.floor(random() * from.length)] as number)] = FLOOR;
  }
  return grid;
}
