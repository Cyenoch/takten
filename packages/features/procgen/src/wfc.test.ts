import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

import { createRng } from "@takten/math";

import { ISLAND } from "../bench/outputs";
import {
  learnPatterns,
  orThrow,
  regenerateRegion,
  waveFunctionCollapse,
  wfcChunks,
  type Grid,
  type WfcOrder,
} from "./index";

/** Rooms with doors: walls are straight, and a door is one cell wide. */
const ROOMS = [
  "############",
  "#....#.....#",
  "#....#.....#",
  "#..........#",
  "#....#.....#",
  "###.####.###",
  "#......#...#",
  "#......#...#",
  "#..........#",
  "############",
];
const LEGEND = { "#": "wall", ".": "floor" } as const;

/**
 * Every square of `size` cells in a grid, as text, also across the edges where it repeats. Squares are read with a
 * transform: (x, y) of the square comes from `transform(x, y)`.
 */
function squares(
  at: (x: number, y: number) => string,
  width: number,
  height: number,
  size: number,
  wraps: boolean,
  transforms: readonly ((x: number, y: number) => readonly [number, number])[] = [(x, y) => [x, y]],
): Set<string> {
  const found = new Set<string>();
  const [lastX, lastY] = wraps ? [width, height] : [width - size + 1, height - size + 1];
  for (let y = 0; y < lastY; y++) {
    for (let x = 0; x < lastX; x++) {
      for (const transform of transforms) {
        let text = "";
        for (let dy = 0; dy < size; dy++) {
          for (let dx = 0; dx < size; dx++) {
            const [sx, sy] = transform(dx, dy);
            text += at((x + sx) % width, (y + sy) % height);
          }
          text += "/";
        }
        found.add(text);
      }
    }
  }
  return found;
}

const last = 2;
/** The 8 ways to turn and mirror a square of 3x3. */
const ALL_WAYS = [
  (x: number, y: number) => [x, y] as const,
  (x: number, y: number) => [last - y, x] as const,
  (x: number, y: number) => [last - x, last - y] as const,
  (x: number, y: number) => [y, last - x] as const,
  (x: number, y: number) => [last - x, y] as const,
  (x: number, y: number) => [x, last - y] as const,
  (x: number, y: number) => [y, x] as const,
  (x: number, y: number) => [last - y, last - x] as const,
];

const exampleSquares = (ways = ALL_WAYS.slice(0, 1), wraps = false) =>
  squares((x, y) => ROOMS[y]?.[x] as string, ROOMS[0]?.length ?? 0, ROOMS.length, 3, wraps, ways);

const textOf = (grid: Grid, tiles: readonly string[]) => (x: number, y: number) =>
  tiles[grid.cells[y * grid.width + x] as number] === "wall" ? "#" : ".";

function expectOnlyExampleSquares(
  grid: Grid,
  tiles: readonly string[],
  allowed: Set<string>,
  wraps: boolean,
): void {
  const made = squares(textOf(grid, tiles), grid.width, grid.height, 3, wraps);
  const foreign = [...made].filter((square) => !allowed.has(square));
  expect(foreign).toEqual([]);
}

test("every 3x3 square of an overlapping result is one of the example, also across the edges", () => {
  const plain = learnPatterns(ROOMS, LEGEND);
  const turned = learnPatterns(ROOMS, LEGEND, { turn: true, mirror: true });
  for (const seed of [1, 2, 3, 4]) {
    for (const periodic of [false, true]) {
      const result = orThrow(
        waveFunctionCollapse({ ...plain, seed, width: 30, height: 24, periodic }),
      );
      expectOnlyExampleSquares(result.grid, result.tiles, exampleSquares(), periodic);
      const any = orThrow(
        waveFunctionCollapse({ ...turned, seed, width: 30, height: 24, periodic }),
      );
      expectOnlyExampleSquares(any.grid, any.tiles, exampleSquares(ALL_WAYS), periodic);
    }
  }
});

test("patterns across the edges of a repeating example are learned only when asked for", () => {
  // Floor on the left edge meets wall on the right edge only where the example repeats.
  const rows = ["#....", "#....", "#....", "#...."];
  const across = squares((x, y) => rows[y]?.[x] as string, 5, 4, 3, true);
  const inside = squares((x, y) => rows[y]?.[x] as string, 5, 4, 3, false);
  for (const periodic of [false, true]) {
    const learned = learnPatterns(rows, LEGEND, { periodic });
    const result = orThrow(waveFunctionCollapse({ ...learned, seed: 1, width: 20, height: 12 }));
    expectOnlyExampleSquares(result.grid, result.tiles, periodic ? across : inside, false);
  }
});

test("every order of deciding cells gives a result that follows the example", () => {
  const learned = learnPatterns(ROOMS, LEGEND, { turn: true, mirror: true });
  for (const order of ["entropy", "scanline", "growing"] satisfies WfcOrder[]) {
    const result = orThrow(
      waveFunctionCollapse({ ...learned, seed: 9, width: 32, height: 32, order }),
    );
    expectOnlyExampleSquares(result.grid, result.tiles, exampleSquares(ALL_WAYS), false);
  }
});

test("a region is made again to fit what is around it, which stays as it was", () => {
  const learned = learnPatterns(ROOMS, LEGEND, { turn: true, mirror: true });
  const allowed = exampleSquares(ALL_WAYS);
  for (const periodic of [false, true]) {
    const before = orThrow(
      waveFunctionCollapse({ ...learned, seed: 3, width: 36, height: 28, periodic }),
    );
    let changed = 0;
    // In the middle, at an edge of the map, and in a corner, where a repeating map continues on the other side.
    for (const region of [
      { x: 10, y: 8, width: 12, height: 9 },
      { x: 0, y: 5, width: 7, height: 10 },
      { x: 26, y: 20, width: 10, height: 8 },
    ]) {
      for (const seed of [11, 12, 13]) {
        const grid = { ...before.grid, cells: before.grid.cells.slice() };
        const after = orThrow(regenerateRegion({ ...learned, seed, grid, region, periodic }));
        expect([...grid.cells]).toEqual([...before.grid.cells]);
        expectOnlyExampleSquares(after.grid, after.tiles, allowed, periodic);
        after.grid.cells.forEach((cell, i) => {
          const [x, y] = [i % 36, Math.floor(i / 36)];
          const inside =
            x >= region.x &&
            y >= region.y &&
            x < region.x + region.width &&
            y < region.y + region.height;
          if (!inside) expect(cell).toBe(before.grid.cells[i] as number);
          else if (cell !== before.grid.cells[i]) changed++;
        });
      }
    }
    expect(changed).toBeGreaterThan(30);
  }
});

test("a region of the simple tiled model follows the rules with its neighbours", () => {
  const before = orThrow(waveFunctionCollapse({ ...ISLAND, seed: 4, width: 30, height: 20 }));
  const region = { x: 5, y: 4, width: 10, height: 8 };
  const after = orThrow(regenerateRegion({ ...ISLAND, seed: 8, grid: before.grid, region }));
  const allowed = new Set(ISLAND.rules.flatMap(([a, , b]) => [`${a} ${b}`, `${b} ${a}`]));
  const at = (x: number, y: number) => after.tiles[after.grid.cells[y * 30 + x] as number];
  for (let y = 0; y < 20; y++) {
    for (let x = 0; x < 30; x++) {
      if (x + 1 < 30) expect(allowed).toContain(`${at(x, y)} ${at(x + 1, y)}`);
      if (y + 1 < 20) expect(allowed).toContain(`${at(x, y)} ${at(x, y + 1)}`);
    }
  }
});

test("a region that cannot fit its surroundings fails without changing the grid, and says why", () => {
  const chess = { tiles: { a: 1, b: 1 }, rules: [["a", "beside", "b"]] } as const;
  // a ? ? a: the two cells between need b next to each a, and b may not touch b.
  const grid = { width: 4, height: 1, cells: Uint8Array.from([0, 1, 0, 0]) };
  const region = { x: 1, y: 0, width: 2, height: 1 };
  const impossible = regenerateRegion({ ...chess, seed: 2, grid, region });
  expect(impossible).toMatchObject({ ok: false, reason: "impossible" });
  expect((impossible as { message: string }).message).toMatch(/seed 2: .*\([12], 0\)/);
  expect([...grid.cells]).toEqual([0, 1, 0, 0]);

  const open = { width: 5, height: 1, cells: Uint8Array.from([0, 1, 0, 1, 0]) };
  const never = regenerateRegion({
    ...chess,
    seed: 2,
    grid: open,
    region: { x: 1, y: 0, width: 3, height: 1 },
    accept: () => false,
    attempts: 2,
  });
  expect(never).toMatchObject({ ok: false, reason: "limit" });
  expect([...open.cells]).toEqual([0, 1, 0, 1, 0]);
});

test("endless chunks follow the example across their borders, in whatever order they are made", () => {
  const learned = learnPatterns(ROOMS, LEGEND, { turn: true, mirror: true });
  const [size, from, count] = [16, -2, 4];
  const places = Array.from({ length: count * count }, (_, i) => ({
    cx: from + (i % count),
    cy: from + Math.floor(i / count),
  }));
  const make = (keep: number) => wfcChunks({ ...learned, seed: 5, size, keep });
  const world = make(64);
  const side = size * count;
  const cells = new Uint8Array(side * side);
  for (const { cx, cy } of places) {
    const chunk = world.get(cx, cy);
    for (let y = 0; y < size; y++) {
      const row = ((cy - from) * size + y) * side + (cx - from) * size;
      cells.set(chunk.cells.subarray(y * size, (y + 1) * size), row);
    }
  }
  const whole = { width: side, height: side, cells };
  expectOnlyExampleSquares(whole, world.tiles, exampleSquares(ALL_WAYS), false);

  // It is not the small map it starts from, which repeats every 24 cells.
  const repeated = cells.filter((cell, i) => i % side >= 24 && cell === cells[i - 24]).length;
  expect(repeated / (side * (side - 24))).toBeLessThan(0.8);

  // Backwards, and with chunks dropped and made again.
  const forgetful = make(1);
  for (const { cx, cy } of places.toReversed()) {
    expect([...forgetful.get(cx, cy).cells]).toEqual([...world.get(cx, cy).cells]);
  }
  // A little per frame.
  const sliced = make(64);
  const area = { x: from * size, y: from * size, width: side, height: side };
  let time = 0;
  let frames = 1;
  while (sliced.prepare(area, 50, () => time++) > 0) frames++;
  expect(frames).toBeGreaterThan(places.length);
  for (const { cx, cy } of places) {
    expect([...(sliced.peek(cx, cy) as Grid).cells]).toEqual([...world.get(cx, cy).cells]);
  }
});

test("rules that allow no repeating map cannot make an endless one, and the error says so", () => {
  // Each tile has another one to its right, and nothing follows c.
  const line = {
    tiles: { a: 1, b: 1, c: 1 },
    rules: [
      ["a", "right", "b"],
      ["b", "right", "c"],
    ],
  } as const;
  expect(() => wfcChunks({ ...line, seed: 1 })).toThrow(/24x24 cells that repeats/);
});

test("an endless map refuses what only a whole map can keep", () => {
  const constraints = [{ count: ["sand"], max: 5 }];
  expect(() => wfcChunks({ ...ISLAND, seed: 1, constraints } as never)).toThrow(/`constraints`/);
});

const TWO_TILES_RULES = [
  ["a", "beside", "a"],
  ["a", "beside", "b"],
  ["b", "beside", "b"],
] as const;

const ORTHOGONAL_NEIGHBOURS = [
  [2, 1],
  [1, 2],
  [0, 1],
  [1, 0],
] as const;

function shiftUlps(x: number, ulps: bigint): number {
  const f64 = new Float64Array([x]);
  const u64 = new BigUint64Array(f64.buffer);
  u64[0] = (u64[0] as bigint) + ulps;
  return f64[0] as number;
}

function secondSample(seed: number): number {
  const rng = createRng(seed);
  rng();
  return rng();
}

function centreTile(result: { readonly grid: Grid; readonly tiles: readonly string[] }): string {
  return result.tiles[result.grid.cells[4] as number] as string;
}

test("cohesion flips the centre cell both ways and matches step-by-step multiplication for k = 0..4", () => {
  // Fixture 1A: seed 5 has 2nd RNG sample u ≈ 0.772743, inside the multiplicative split (13/23, 81/91).
  // Omitting cohesion (1/11), inverting it (1/811), or adding instead of multiplying (13/23) all stay < u ("b").
  const seed = 5;
  const u = secondSample(seed);
  expect(u).toBeGreaterThan(27 / 37);
  expect(u).toBeLessThan(81 / 91);

  const allowWithK =
    (k: number, diagonal: "a" | "b" = "b") =>
    (x: number, y: number): readonly ("a" | "b")[] | undefined => {
      if (x === 1 && y === 1) return undefined;
      const side = ORTHOGONAL_NEIGHBOURS.findIndex(([nx, ny]) => nx === x && ny === y);
      if (side < 0) return [diagonal];
      return [side < k ? "a" : "b"];
    };

  const base = { tiles: { a: 1, b: 10 }, rules: TWO_TILES_RULES, seed, width: 3, height: 3 };
  expect(
    centreTile(
      orThrow(waveFunctionCollapse({ ...base, allow: allowWithK(4), cohesion: { a: 3 } })),
    ),
  ).toBe("a");
  expect(centreTile(orThrow(waveFunctionCollapse({ ...base, allow: allowWithK(4) })))).toBe("b");
  expect(
    centreTile(
      orThrow(waveFunctionCollapse({ ...base, allow: allowWithK(0), cohesion: { a: 3 } })),
    ),
  ).toBe("b");
  expect(
    centreTile(
      orThrow(waveFunctionCollapse({ ...base, allow: allowWithK(3), cohesion: { a: 3 } })),
    ),
  ).toBe("b");

  // Repulsive direction (cohesion < 1): seed 2 has u ≈ 0.324998 in (0.016 / 1.016, 10 / 11).
  const repel = { tiles: { a: 10, b: 1 }, rules: TWO_TILES_RULES, seed: 2, width: 3, height: 3 };
  expect(
    centreTile(
      orThrow(waveFunctionCollapse({ ...repel, allow: allowWithK(4), cohesion: { a: 0.2 } })),
    ),
  ).toBe("b");
  expect(centreTile(orThrow(waveFunctionCollapse({ ...repel, allow: allowWithK(4) })))).toBe("a");
  expect(
    centreTile(
      orThrow(waveFunctionCollapse({ ...repel, allow: allowWithK(0), cohesion: { a: 0.2 } })),
    ),
  ).toBe("a");

  // Fixture 1B: 1-ULP bracket around w0 * (((1 * coh) * ...)) for every k = 0..4, ignoring diagonals.
  const uCal = secondSample(2);
  const w0 = 0.7;
  for (const coh of [1 / 3, 7 / 3]) {
    for (let k = 0; k <= 4; k++) {
      let pull = 1;
      for (let i = 0; i < k; i++) pull *= coh;
      const w0Eff = w0 * pull;
      const approx = (w0Eff * (1 - uCal)) / uCal;
      let w1Win: number | undefined;
      for (let d = -16n; d <= 16n; d++) {
        const cand = shiftUlps(approx, d);
        const next = shiftUlps(cand, 1n);
        if (uCal * (w0Eff + cand) - w0Eff < 0 && uCal * (w0Eff + next) - w0Eff >= 0) {
          w1Win = cand;
          break;
        }
      }
      expect(w1Win).toBeDefined();
      const w1Lose = shiftUlps(w1Win as number, 1n);
      for (const diagonal of ["a", "b"] as const) {
        const allow = allowWithK(k, diagonal);
        expect(
          centreTile(
            orThrow(
              waveFunctionCollapse({
                tiles: { a: w0, b: w1Win as number },
                rules: TWO_TILES_RULES,
                seed: 2,
                width: 3,
                height: 3,
                allow,
                cohesion: { a: coh },
              }),
            ),
          ),
        ).toBe("a");
        expect(
          centreTile(
            orThrow(
              waveFunctionCollapse({
                tiles: { a: w0, b: w1Lose },
                rules: TWO_TILES_RULES,
                seed: 2,
                width: 3,
                height: 3,
                allow,
                cohesion: { a: coh },
              }),
            ),
          ),
        ).toBe("b");
      }
    }
  }

  // Trust-boundary checks on cohesion options.
  // @ts-expect-error unknown tile in cohesion
  expect(() => waveFunctionCollapse({ ...base, cohesion: { c: 2 } })).toThrow('"c"');
  expect(() => waveFunctionCollapse({ ...base, cohesion: { a: 0 } })).toThrow(/cohesion.*"a"/);
  expect(() => waveFunctionCollapse({ ...base, cohesion: { a: -1 } })).toThrow(/cohesion.*"a"/);
  expect(() => waveFunctionCollapse({ ...base, cohesion: { a: Number.NaN } })).toThrow(
    /cohesion.*"a"/,
  );
});

test("cohesion re-reads neighbours collapsed earlier in the same solve and undoes them on backtrack", () => {
  // Fixture 2: both (0, 1) and (1, 1) start uncollapsed (`sizes === 2`), all other 7 cells fixed to "b".
  // An initial-snapshot implementation sees 0 collapsed "a" neighbours around (1, 1) and picks "b".
  const twoOpen = (x: number, y: number): readonly ("a" | "b")[] | undefined =>
    (x === 0 || x === 1) && y === 1 ? undefined : ["b"];

  // Seed 3: bias[3] < bias[4], u2 ≈ 0.038662 < 1/10 (collapses (0, 1) -> "a"), u3 ≈ 0.456192 in (1/10, 20/29).
  const withCohesion = orThrow(
    waveFunctionCollapse({
      tiles: { a: 1, b: 9 },
      rules: TWO_TILES_RULES,
      seed: 3,
      width: 3,
      height: 3,
      allow: twoOpen,
      cohesion: { a: 20 },
    }),
  );
  expect(withCohesion.tiles[withCohesion.grid.cells[3] as number]).toBe("a");
  expect(centreTile(withCohesion)).toBe("a");

  const withoutCohesion = orThrow(
    waveFunctionCollapse({
      tiles: { a: 1, b: 9 },
      rules: TWO_TILES_RULES,
      seed: 3,
      width: 3,
      height: 3,
      allow: twoOpen,
    }),
  );
  expect(withoutCohesion.tiles[withoutCohesion.grid.cells[3] as number]).toBe("a");
  expect(centreTile(withoutCohesion)).toBe("b");

  // Seed 8: bias[3] < bias[4], u2 ≈ 0.625192, u3 ≈ 0.300665 in (1/10, 20/29).
  // Flipping only what Step 1 decides at uncollapsed (0, 1) (preserving equal entropy [1, 9] vs [9, 1]) flips Step 2 at (1, 1).
  const step1B = orThrow(
    waveFunctionCollapse({
      tiles: { a: 1, b: 9 },
      rules: TWO_TILES_RULES,
      seed: 8,
      width: 3,
      height: 3,
      allow: twoOpen,
      cohesion: { a: 20 },
    }),
  );
  expect(step1B.tiles[step1B.grid.cells[3] as number]).toBe("b");
  expect(centreTile(step1B)).toBe("b");

  const step1A = orThrow(
    waveFunctionCollapse({
      tiles: { a: 1, b: 9 },
      rules: TWO_TILES_RULES,
      seed: 8,
      width: 3,
      height: 3,
      allow: twoOpen,
      weightAt: (tile, x, y) => (x === 0 && y === 1 ? (tile === "a" ? 9 : 1 / 9) : 1),
      cohesion: { a: 20 },
    }),
  );
  expect(step1A.tiles[step1A.grid.cells[3] as number]).toBe("a");
  expect(centreTile(step1A)).toBe("a");

  // Real backtrack: (1, 0) = "a" pulls A = (1, 1) into choosing "a" on Step 1 (u2 ≈ 0.603399),
  // which contradicts the alternating x/y 2x2 loop at (2, 2). Backtracking undoes A -> "b", and Step 2
  // at C = (0, 1) (u3 ≈ 0.526276) re-reads A = "b" to pick "b" instead of phantom-cohesive "a".
  const backtrackAllow = (x: number, y: number): readonly ("a" | "b" | "x" | "y")[] | undefined => {
    if (x === 1 && y === 0) return ["a"];
    if ((x === 0 && y === 0) || (x === 2 && y === 0) || (x === 0 && y === 2)) return ["b"];
    if ((x === 0 && y === 1) || (x === 1 && y === 1)) return ["a", "b"];
    return ["x", "y"];
  };
  const conflictRules = [
    ["a", "beside", "a"],
    ["a", "beside", "b"],
    ["b", "beside", "b"],
    ["x", "beside", "y"],
    ["b", "beside", "x"],
    ["b", "beside", "y"],
    ["a", "right", "x"],
    ["a", "below", "y"],
  ] as const;
  const backtrackBase = {
    tiles: { a: 1, b: 9, x: 5, y: 5 },
    rules: conflictRules,
    seed: 18,
    width: 3,
    height: 3,
    allow: backtrackAllow,
    attempts: 1,
  } as const;

  // Without cohesion, A picks "b" directly on Step 1 (0 contradictions, succeeds with maxBacktracks: 0).
  expect(waveFunctionCollapse({ ...backtrackBase, maxBacktracks: 0 }).ok).toBe(true);

  // (a) With cohesion, A is pulled to "a" and contradicts at (2, 2), so maxBacktracks: 0 must fail.
  const withoutBacktrackBudget = waveFunctionCollapse({
    ...backtrackBase,
    cohesion: { a: 50 },
    maxBacktracks: 0,
  });
  expect(withoutBacktrackBudget).toMatchObject({ ok: false, reason: "limit" });

  // (b) Allowing 1 backtrack undoes A to "b"; C = (0, 1) re-reads A = "b" and collapses to "b",
  // whereas when A = "a" is compatible (no backtrack, same u2/u3 draws), C collapses to "a".
  const backtracked = orThrow(
    waveFunctionCollapse({ ...backtrackBase, cohesion: { a: 50 }, maxBacktracks: 1 }),
  );
  expect(centreTile(backtracked)).toBe("b");
  expect(backtracked.tiles[backtracked.grid.cells[3] as number]).toBe("b");

  const unbacktracked = orThrow(
    waveFunctionCollapse({
      ...backtrackBase,
      rules: [...conflictRules, ["a", "below", "x"]],
      cohesion: { a: 50 },
      maxBacktracks: 0,
    }),
  );
  expect(centreTile(unbacktracked)).toBe("a");
  expect(unbacktracked.tiles[unbacktracked.grid.cells[3] as number]).toBe("a");
});

test("cohesion c = 1/3 at k = 3 avoids Math.pow/** ULP drift across Bun/JSC and Node/V8", async () => {
  // Fixture 3: seed 2 (u = 0.32499843230471015), w0 = 1, c = 1/3, k = 3, w1 = 0.07692362663260202.
  const seed = 2;
  const w0 = 1;
  const c = 1 / 3;
  const w1 = 0.07692362663260202;
  const u = secondSample(seed);

  const w0Eff = w0 * (1 * c * c * c);
  const w0V8Pow = shiftUlps(w0Eff, -1n);
  expect(w0Eff).toBe(0.037037037037037035);
  expect(w0V8Pow).toBe(0.03703703703703703);
  expect(u * (w0Eff + w1) - w0Eff).toBeLessThan(0);
  expect(u * (w0V8Pow + w1) - w0V8Pow).toBeGreaterThanOrEqual(0);

  const allowThreeSame = (x: number, y: number): readonly ("a" | "b")[] | undefined => {
    if (x === 1 && y === 1) return undefined;
    if ((x === 2 && y === 1) || (x === 1 && y === 2) || (x === 0 && y === 1)) return ["a"];
    return ["b"];
  };

  const bunResult = orThrow(
    waveFunctionCollapse({
      tiles: { a: w0, b: w1 },
      rules: TWO_TILES_RULES,
      seed,
      width: 3,
      height: 3,
      allow: allowThreeSame,
      cohesion: { a: c },
    }),
  );
  expect(centreTile(bunResult)).toBe("a");
  // Stepping w1 up past the 1-ULP boundary flips sequential multiplication to "b" (whereas omitted cohesion stays "a").
  const w1Above = shiftUlps(w1, 2n);
  expect(u * (w0Eff + w1Above) - w0Eff).toBeGreaterThan(0);
  expect(
    centreTile(
      orThrow(
        waveFunctionCollapse({
          tiles: { a: w0, b: w1Above },
          rules: TWO_TILES_RULES,
          seed,
          width: 3,
          height: 3,
          allow: allowThreeSame,
          cohesion: { a: c },
        }),
      ),
    ),
  ).toBe("b");

  const nodeBin = Bun.which("node");
  if (!nodeBin) return;

  const entryPath = fileURLToPath(new URL("./index.ts", import.meta.url));
  const built = await Bun.build({ entrypoints: [entryPath], target: "node", format: "esm" });
  expect(built.success).toBe(true);
  const bundleCode = await built.outputs[0]!.text();
  const dataUrl = `data:text/javascript;base64,${Buffer.from(bundleCode).toString("base64")}`;
  const runner = `
    import { orThrow, waveFunctionCollapse } from ${JSON.stringify(dataUrl)};
    const seed = 2;
    const w0 = 1;
    const c = 1 / 3;
    const w1 = 0.07692362663260202;
    const u = ${u};
    const w0Seq = w0 * (((1 * c) * c) * c);
    const w0Pow = Math.pow(c, 3);
    const w0Exp = c ** 3;
    const res = orThrow(waveFunctionCollapse({
      tiles: { a: w0, b: w1 },
      rules: [["a", "beside", "a"], ["a", "beside", "b"], ["b", "beside", "b"]],
      seed,
      width: 3,
      height: 3,
      allow: (x, y) => {
        if (x === 1 && y === 1) return undefined;
        if ((x === 2 && y === 1) || (x === 1 && y === 2) || (x === 0 && y === 1)) return ["a"];
        return ["b"];
      },
      cohesion: { a: c },
    }));
    console.log(JSON.stringify({
      w0Seq,
      w0Pow,
      w0Exp,
      rollSeq: u * (w0Seq + w1) - w0Seq,
      rollPow: u * (w0Pow + w1) - w0Pow,
      rollExp: u * (w0Exp + w1) - w0Exp,
      centre: res.tiles[res.grid.cells[4]],
      cells: [...res.grid.cells],
    }));
  `;

  for (const extraArgs of [[], ["--jitless"]]) {
    const proc = Bun.spawnSync([nodeBin, ...extraArgs, "--input-type=module"], {
      stdin: Buffer.from(runner),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(0);
    const nodeOut = JSON.parse(proc.stdout.toString().trim()) as {
      w0Seq: number;
      w0Pow: number;
      w0Exp: number;
      rollSeq: number;
      rollPow: number;
      rollExp: number;
      centre: string;
      cells: number[];
    };
    // In V8, Math.pow(1/3, 3) and (1/3) ** 3 drift 1 ULP lower and cross >= 0 (would pick "b").
    expect(nodeOut.w0Pow).toBe(w0V8Pow);
    expect(nodeOut.w0Exp).toBe(w0V8Pow);
    expect(nodeOut.rollSeq).toBeLessThan(0);
    expect(nodeOut.rollPow).toBeGreaterThanOrEqual(0);
    expect(nodeOut.rollExp).toBeGreaterThanOrEqual(0);
    // With step-by-step multiplication, both V8 (JIT and --jitless) and JSC collapse identically to "a".
    expect(nodeOut.centre).toBe("a");
    expect(nodeOut.cells).toEqual([...bunResult.grid.cells]);
  }
});
