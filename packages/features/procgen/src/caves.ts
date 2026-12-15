import { createRng } from "@takten/math";

import {
  connectRegionsSteps,
  createGrid,
  fillRegionsSteps,
  findRegionsSteps,
  FLOOR,
  WALL,
  type Grid,
} from "./grid";
import { check, failure, MAX_SIDE, type Failure } from "./result";
import { subSeed } from "./seed";
import { createPace, finish, type Steps } from "./steps";

export interface CavesOptions {
  readonly seed: number;
  readonly width: number;
  readonly height: number;
  /** Share of walls before smoothing. More than about 0.5 closes the cave. Default 0.45. */
  readonly walls?: number;
  /** Rounds of smoothing. Default 5. */
  readonly rounds?: number;
  /** Neighbours out of 8 that turn floor into wall, and that a wall needs to stay. Default 5 and 4. */
  readonly birth?: number;
  readonly survive?: number;
  /** Open areas with fewer cells are filled up. Default 16. */
  readonly minRegion?: number;
  /** What is left apart: `join` digs tunnels, `largest` keeps only the largest area. Default `join`. */
  readonly connect?: "join" | "largest";
  /** Least share of floor in the result. Default 0.2. */
  readonly minFloor?: number;
}

export type Caves = { readonly ok: true; readonly grid: Grid } | Failure<"too-little-floor">;

/** Natural caves by cellular automata. All floor is connected, and the outermost cells are walls. */
export const caves = (options: CavesOptions): Caves => finish(cavesSteps(options));

export function* cavesSteps(options: CavesOptions): Steps<Caves> {
  const { seed, width, height, walls = 0.45, rounds = 5, birth = 5, survive = 4 } = options;
  const { minRegion = 16, connect = "join", minFloor = 0.2 } = options;
  check("width", width, 3, MAX_SIDE);
  check("height", height, 3, MAX_SIDE);
  check("walls", walls, 0, 1, false);
  check("rounds", rounds, 0, 100);
  check("birth", birth, 0, 9);
  check("survive", survive, 0, 9);
  check("minRegion", minRegion, 0, width * height);
  check("minFloor", minFloor, 0, 1, false);
  const random = createRng(seed);
  const grid = createGrid(width, height, WALL);
  const { cells } = grid;
  const pace = createPace();
  const scatterRow = (y: number) => {
    for (let x = 1; x < width - 1; x++) cells[y * width + x] = random() < walls ? WALL : FLOOR;
  };
  for (let y = 1; y < height - 1; y++) {
    scatterRow(y);
    if (pace(width)) yield;
  }
  const before = new Uint8Array(cells.length);
  const smoothRow = (y: number) => {
    for (let x = 1; x < width - 1; x++) {
      const i = y * width + x;
      let solid = 0;
      for (let row = i - width; row <= i + width; row += width) {
        for (let j = row - 1; j <= row + 1; j++) if (before[j] === WALL && j !== i) solid++;
      }
      cells[i] = solid >= (before[i] === WALL ? survive : birth) ? WALL : FLOOR;
    }
  };
  for (let round = 0; round < rounds; round++) {
    before.set(cells);
    for (let y = 1; y < height - 1; y++) {
      smoothRow(y);
      if (pace(4 * width)) yield;
    }
  }

  const { labels, sizes } = yield* findRegionsSteps(grid);
  const largest = sizes.reduce((best, size, r) => (size > (sizes[best] ?? 0) ? r : best), 0) + 1;
  yield* fillRegionsSteps(
    grid,
    labels,
    (r) => r !== largest && (connect === "largest" || (sizes[r - 1] as number) < minRegion),
  );
  if (connect === "join") yield* connectRegionsSteps(grid, { seed: subSeed(seed, "tunnels") });

  let floor = 0;
  for (let y = 0; y < height; y++) {
    floor += countFloor(cells, y * width, (y + 1) * width);
    if (pace(width)) yield;
  }
  if (floor === 0 || floor < minFloor * cells.length) {
    const share = (floor / cells.length).toFixed(2);
    return failure(
      "too-little-floor",
      seed,
      `caves: only ${share} of ${width}x${height} is floor, but \`minFloor\` is ${minFloor}; lower \`walls\``,
    );
  }
  return { ok: true, grid };
}

function countFloor(cells: Uint8Array, from: number, to: number): number {
  let count = 0;
  for (let i = from; i < to; i++) if (cells[i] === FLOOR) count++;
  return count;
}
