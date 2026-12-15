import { expect, test } from "bun:test";

import { createRng } from "@takten/math";

import { ROOM_PATTERNS } from "../bench/outputs";
import {
  learnPatterns,
  learnTiles,
  orThrow,
  regenerateRegion,
  tilesFromSides,
  waveFunctionCollapse,
  type Grid,
  type WfcConstraint,
  type WfcSide,
} from "./index";

const SIDES: readonly WfcSide[] = ["right", "below", "left", "above"];
const STEP = { right: [1, 0], below: [0, 1], left: [-1, 0], above: [0, -1] } as const;
const other = (side: WfcSide) => SIDES[(SIDES.indexOf(side) + 2) % 4] as WfcSide;

/** Whether a finished map keeps a constraint. Written apart from the solver, the slow and plain way. */
function keeps(
  tileAt: (x: number, y: number) => string,
  width: number,
  height: number,
  constraint: WfcConstraint,
  periodic = false,
): boolean {
  const all = Array.from({ length: width * height }, (_, i) => [i % width, Math.floor(i / width)]);
  if ("count" in constraint) {
    const n = all.filter(([x, y]) => constraint.count.includes(tileAt(x as number, y as number)));
    return n.length >= (constraint.min ?? 0) && n.length <= (constraint.max ?? Infinity);
  }
  const { path, through } = constraint;
  const openOf = (x: number, y: number): readonly WfcSide[] | undefined => {
    const tile = tileAt(x, y);
    if (Array.isArray(path)) return path.includes(tile) ? SIDES : undefined;
    return (path as Readonly<Record<string, readonly WfcSide[]>>)[tile];
  };
  const needed = through
    ? through.map(({ x, y }) => [x, y])
    : all.filter(([x, y]) => openOf(x as number, y as number));
  const [first] = needed as [number, number][];
  if (!first) return true;
  if (!openOf(...first)) return false;
  const reached = new Set([first.join()]);
  const waiting = [first];
  for (let at = waiting.pop(); at; at = waiting.pop()) {
    for (const side of openOf(...at) as readonly WfcSide[]) {
      let [x, y] = [at[0] + STEP[side][0], at[1] + STEP[side][1]];
      if (periodic) [x, y] = [(x + width) % width, (y + height) % height];
      if (x < 0 || y < 0 || x >= width || y >= height || reached.has(`${x},${y}`)) continue;
      if (!openOf(x, y)?.includes(other(side))) continue;
      reached.add(`${x},${y}`);
      waiting.push([x, y]);
    }
  }
  return needed.every((cell) => reached.has(cell.join()));
}

const textOf =
  ({ cells, width }: Grid, tiles: readonly string[]) =>
  (x: number, y: number) =>
    tiles[cells[y * width + x] as number] as string;

const PIPES = tilesFromSides({
  none: { sides: ["g", "g", "g", "g"] },
  line: { sides: ["r", "g", "r", "g"], turn: true },
  bend: { sides: ["r", "r", "g", "g"], turn: true },
  end: { sides: ["r", "g", "g", "g"], turn: true },
});
type Pipe = keyof typeof PIPES.tiles;
const PIPE_SIDES: Readonly<Record<string, readonly WfcSide[]>> = {
  line: ["right", "left"],
  "line/1": ["below", "above"],
  bend: ["right", "below"],
  "bend/1": ["below", "left"],
  "bend/2": ["left", "above"],
  "bend/3": ["above", "right"],
  end: ["right"],
  "end/1": ["below"],
  "end/2": ["left"],
  "end/3": ["above"],
};

test("a constrained map is found exactly when there is one, as trying everything shows", () => {
  const [width, height] = [3, 3];
  const names = Object.keys(PIPES.tiles).sort();
  const fits = new Set(PIPES.rules.map((rule) => rule.join()));
  // Pipes do not lead out of the map.
  const allowed = Array.from({ length: width * height }, (_, i) =>
    names.filter((tile) =>
      (PIPE_SIDES[tile] ?? []).every((side) => {
        const [x, y] = [(i % width) + STEP[side][0], Math.floor(i / width) + STEP[side][1]];
        return x >= 0 && y >= 0 && x < width && y < height;
      }),
    ),
  );
  const maps: string[][] = [];
  const fill = (map: string[]) => {
    const i = map.length;
    if (i === width * height) return void maps.push(map);
    for (const tile of allowed[i] as string[]) {
      if (i % width > 0 && !fits.has(`${map[i - 1]},right,${tile}`)) continue;
      if (i >= width && !fits.has(`${map[i - width]},below,${tile}`)) continue;
      fill([...map, tile]);
    }
  };
  fill([]);
  const random = createRng(7);
  const below = (n: number) => Math.floor(random() * n);
  const found = { some: 0, none: 0 };
  for (let round = 0; round < 250; round++) {
    const cell = () => ({ x: below(width), y: below(height) });
    const fixed = new Map(
      [0, 1].map(() => {
        const i = below(width * height);
        const tiles = allowed[i] as string[];
        return [i, tiles[below(tiles.length)] as string];
      }),
    );
    const some = names.filter(() => random() < 0.3).concat("bend");
    const min = below(8);
    const constraints: WfcConstraint[] = [
      { count: [...new Set(some)], min, max: min + below(3) },
      round % 3 === 0
        ? { path: PIPE_SIDES }
        : round % 3 === 1
          ? { path: PIPE_SIDES, through: [cell(), cell(), cell()] }
          : { path: ["none", "end", "end/1"], through: [cell(), cell()] },
    ].slice(round % 2);
    const exists = maps.some(
      (map) =>
        [...fixed].every(([i, tile]) => map[i] === tile) &&
        constraints.every((c) => keeps((x, y) => map[y * width + x] as string, width, height, c)),
    );
    const result = waveFunctionCollapse({
      ...PIPES,
      width,
      height,
      seed: round,
      constraints: constraints as readonly WfcConstraint<Pipe>[],
      allow: (x, y) => {
        const tile = fixed.get(y * width + x);
        return (tile === undefined ? allowed[y * width + x] : [tile]) as never;
      },
      maxBacktracks: 1e6,
      attempts: 1,
    });
    expect([round, result.ok]).toEqual([round, exists]);
    if (result.ok) {
      const at = textOf(result.grid, result.tiles);
      for (const c of constraints) expect(keeps(at, width, height, c)).toBe(true);
      found.some++;
    } else {
      expect(result.reason).toBe("impossible");
      found.none++;
    }
  }
  expect(Math.min(found.some, found.none)).toBeGreaterThan(40);
});

test("constraints hold with patterns, in maps that repeat, and for a region within its map", () => {
  const floor: WfcConstraint<"floor" | "wall"> = { path: ["floor"] };
  const walls: WfcConstraint<"floor" | "wall"> = { count: ["wall"], min: 120, max: 200 };
  for (const periodic of [false, true]) {
    const size = { width: 28, height: 24 };
    const options = { ...ROOM_PATTERNS, constraints: [floor, walls], periodic };
    const made = orThrow(waveFunctionCollapse({ ...options, ...size, seed: 3 }));
    const region = { x: 18, y: 15, width: 10, height: 9 };
    const again = orThrow(regenerateRegion({ ...options, grid: made.grid, region, seed: 4 }));
    expect([...again.grid.cells]).not.toEqual([...made.grid.cells]);
    for (const { grid, tiles } of [made, again]) {
      for (const constraint of [floor, walls]) {
        expect(keeps(textOf(grid, tiles), 28, 24, constraint, periodic)).toBe(true);
      }
    }
  }
});

test("a failure names the constraint and the cells that show it", () => {
  const free = { tiles: { rock: 1, way: 1 }, rules: [] as never[] };
  const any = {
    ...free,
    rules: [
      ["rock", "beside", "rock"],
      ["rock", "beside", "way"],
      ["way", "beside", "way"],
    ],
  } as const;
  const through = [
    { x: 0, y: 1 },
    { x: 6, y: 2 },
  ];
  // A wall from top to bottom.
  const cut = waveFunctionCollapse({
    ...any,
    width: 7,
    height: 4,
    seed: 1,
    allow: (x) => (x === 3 ? ["rock"] : undefined),
    constraints: [{ name: "to the exit", path: ["way"], through }],
  });
  expect(cut).toMatchObject({
    ok: false,
    reason: "impossible",
    constraint: "to the exit",
    cells: through,
  });
  expect((cut as { message: string }).message).toContain('"to the exit"');
  expect((cut as { message: string }).message).toContain("(0, 1), (6, 2)");

  // Outside of the region it is already too much.
  const grid = { width: 4, height: 1, cells: Uint8Array.from([1, 1, 0, 0]) };
  const tooMany = regenerateRegion({
    ...any,
    grid,
    region: { x: 2, y: 0, width: 2, height: 1 },
    seed: 1,
    constraints: [{ count: ["way"], max: 1 }],
  });
  expect(tooMany).toMatchObject({
    ok: false,
    reason: "impossible",
    constraint: 'count of "way"',
    cells: [
      { x: 0, y: 0 },
      { x: 1, y: 0 },
    ],
  });
});

test("cells around a region that have none of the tiles are neither fitted nor counted", () => {
  const { tiles, rules } = tilesFromSides({
    water: { sides: ["w", "w", "w", "w"] },
    land: { sides: ["l", "l", "l", "l"] },
  });
  // Water on the left, and on the right something else that the grid calls land.
  const grid = { width: 5, height: 1, cells: [1, 0, 0, 0, 0] };
  const region = { x: 1, y: 0, width: 3, height: 1 };
  const options = { tiles, rules, grid, region, seed: 1 };
  expect(regenerateRegion(options)).toMatchObject({ ok: false, reason: "impossible" });
  const ignore = (x: number) => x === 4;
  const constraints = [{ count: ["water"], min: 4, max: 4 }] as const;
  const made = orThrow(regenerateRegion({ ...options, ignore, constraints }));
  expect([...made.grid.cells]).toEqual([1, 1, 1, 1, 0]);
  // With the ignored cell there would be five of them.
  const five = [{ count: ["water", "land"], min: 5 }] as const;
  expect(regenerateRegion({ ...options, ignore, constraints: five })).toMatchObject({ ok: false });
});

test("exact counts hold with patterns, also after taking back choices that did not touch the counted cells", () => {
  const crypt = learnPatterns(
    [
      "################",
      "#.....#........#",
      "#.....#..o..o..#",
      "#.....+........#",
      "#.....#..o..o..#",
      "###+###........#",
      "###.#####+######",
      "###.....#.######",
      "###.###.+.....##",
      "###+###.#.###.##",
      "#.....###.###+##",
      "#.~~~.###.#....#",
      "#.~~~.+...#....#",
      "#.....#####....#",
      "################",
    ],
    { "#": "wall", ".": "floor", "+": "door", o: "pillar", "~": "water" },
    { size: 3, turn: true, mirror: true },
  );
  const constraints = [
    { count: ["pillar"], min: 1, max: 1 },
    { count: ["water"], min: 4, max: 4 },
  ] as const;
  for (let seed = 1; seed <= 12; seed++) {
    const { grid, tiles } = orThrow(
      waveFunctionCollapse({ ...crypt, width: 24, height: 18, seed, constraints }),
    );
    const n = (tile: string) => grid.cells.filter((cell) => tiles[cell] === tile).length;
    expect([seed, n("pillar"), n("water")]).toEqual([seed, 1, 4]);
  }
});

/** The sample turned and mirrored, as rows. */
function turnedRows(rows: readonly string[], turn: boolean, mirror: boolean): string[][] {
  const all: string[][] = [];
  let rowsNow = [...rows];
  for (let t = 0; t < (turn ? 4 : 1); t++) {
    all.push(rowsNow);
    if (mirror) all.push(rowsNow.map((row) => [...row].reverse().join("")));
    const before = rowsNow;
    rowsNow = Array.from({ length: (before[0] as string).length }, (_, y) =>
      Array.from(
        { length: before.length },
        (_, x) => (before[before.length - 1 - x] as string)[y],
      ).join(""),
    );
  }
  return all;
}

test("with all tiles only at edges, there are maps without other cells, and no larger ones", () => {
  const source = learnTiles(["aaaa", "aaaa"], { a: "wall" });
  const make = (width: number) =>
    waveFunctionCollapse({ ...source, onlyAtEdges: ["wall"], width, height: 3, seed: 1 });
  expect(make(2).ok).toBe(true);
  expect(make(3)).toMatchObject({ ok: false, reason: "impossible" });
});

test("results of random rules keep the sample, edges, allow and every constraint, also for regions", () => {
  const random = createRng(11);
  const below = (n: number) => Math.floor(random() * n);
  const tileOf: Readonly<Record<string, string>> = { a: "ground", b: "room", c: "pond", d: "rock" };
  let checked = 0;
  for (let round = 0; round < 50; round++) {
    // Rooms and a few rocks on the ground.
    const [sw, sh] = [6 + below(4), 6 + below(4)];
    const cells = Array.from({ length: sh }, () => Array<string>(sw).fill("a"));
    for (let i = 0; i <= below(3); i++) {
      const [x, y, fill] = [below(sw - 2), below(sh - 2), random() < 0.7 ? "b" : "c"];
      for (let dy = 0; dy < 2 + below(3); dy++) {
        for (let dx = 0; dx < 2 + below(3); dx++) {
          if (y + dy < sh && x + dx < sw) (cells[y + dy] as string[])[x + dx] = fill;
        }
      }
    }
    for (let i = 0; i <= below(3); i++) (cells[below(sh)] as string[])[below(sw)] = "d";
    const rows = cells.map((row) => row.join(""));
    const letters = [...new Set(rows.join(""))];
    const legend = Object.fromEntries(letters.map((l) => [l, tileOf[l] as string]));
    const [patterns, size, turn, mirror] = [
      random() < 0.6,
      2 + below(2),
      random() < 0.4,
      random() < 0.4,
    ];
    const variants = turnedRows(rows, turn, mirror);
    const source = patterns
      ? learnPatterns(rows, legend, { size, turn, mirror })
      : learnTiles(
          variants.flatMap((v) => [...v, ""]),
          legend,
        );
    // What the sample allows, read from it here and not from the solver.
    const squares = new Set<string>();
    const span = patterns ? size : 2;
    for (const v of variants) {
      for (let y = 0; y + span <= v.length; y++) {
        for (let x = 0; x + span <= (v[0] as string).length; x++) {
          if (patterns)
            squares.add(
              v
                .slice(y, y + span)
                .map((row) => row.slice(x, x + span))
                .join("/"),
            );
        }
      }
      v.forEach((row, y) =>
        [...row].forEach((l, x) => {
          if (x + 1 < row.length) squares.add(`${l}>${row[x + 1]}`);
          if (y + 1 < v.length) squares.add(`${l}v${(v[y + 1] as string)[x]}`);
        }),
      );
    }
    const [width, height, periodic] = [10 + below(7), 10 + below(7), random() < 0.2];
    const names = letters.map((l) => tileOf[l] as string);
    const some = () => {
      const picked = names.filter(() => random() < 0.4);
      return picked.length > 0 ? picked : [names[0] as string];
    };
    const free = waveFunctionCollapse({
      ...(source as object),
      width,
      height,
      periodic,
      seed: round,
    } as never) as ReturnType<typeof waveFunctionCollapse<string>>;
    // Some samples have no larger map.
    if (!free.ok) continue;
    const constraints: WfcConstraint[] = Array.from({ length: below(4) }, () => {
      if (random() < 0.5)
        return {
          path: some(),
          ...(random() < 0.4 && {
            through: [
              { x: below(width), y: below(height) },
              { x: below(width), y: below(height) },
            ],
          }),
        };
      // Near what a map without constraints has, so that most can be met.
      const count = some();
      const near = free.grid.cells.filter((cell) =>
        count.includes(free.tiles[cell] as string),
      ).length;
      const min = Math.max(0, near - 4 + below(9));
      return { count, min, max: min + below(3) };
    });
    const edges = !periodic && random() < 0.35 ? some() : undefined;
    const onlyAtEdges =
      !periodic && round % 3 === 0 && names.length > 1 ? [names[1] as string] : [];
    const fixed = new Map(
      Array.from({ length: below(4) }, () => [below(width * height), some()] as const),
    );
    const allow = (x: number, y: number) => fixed.get(y * width + x);
    const options = {
      ...source,
      constraints,
      periodic,
      allow,
      ...(edges && { edges }),
      onlyAtEdges,
      maxBacktracks: 3000,
    } as never;
    const keepsAll = (
      { grid, tiles }: { grid: Grid; tiles: readonly string[] },
      where: (x: number, y: number) => boolean,
    ) => {
      const at = textOf(grid, tiles);
      const letterAt = (x: number, y: number) =>
        letters[names.indexOf(at((x + width) % width, (y + height) % height))];
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          if (patterns && (periodic || (x + size <= width && y + size <= height))) {
            const square = Array.from({ length: size }, (_, dy) =>
              Array.from({ length: size }, (_, dx) => letterAt(x + dx, y + dy)).join(""),
            ).join("/");
            expect([round, x, y, squares.has(square)]).toEqual([round, x, y, true]);
          }
          if (!patterns && (periodic || x + 1 < width))
            expect(squares.has(`${letterAt(x, y)}>${letterAt(x + 1, y)}`)).toBe(true);
          if (!patterns && (periodic || y + 1 < height))
            expect(squares.has(`${letterAt(x, y)}v${letterAt(x, y + 1)}`)).toBe(true);
          if (!where(x, y)) continue;
          expect(allow(x, y) ?? [at(x, y)]).toContain(at(x, y));
          const onEdge = x === 0 || y === 0 || x === width - 1 || y === height - 1;
          if (edges && onEdge) expect(edges).toContain(at(x, y));
          if (!onEdge) expect(onlyAtEdges).not.toContain(at(x, y));
        }
      }
      for (const c of constraints)
        expect([round, c, keeps(at, width, height, c, periodic)]).toEqual([round, c, true]);
      checked++;
    };
    const made = waveFunctionCollapse({
      ...(options as object),
      width,
      height,
      seed: round,
    } as never);
    if (!made.ok) continue;
    keepsAll(made, () => true);
    const halo = patterns ? size - 1 : 1;
    const [rw, rh] = [3 + below(width - 2 * halo - 3), 3 + below(height - 2 * halo - 3)];
    const region = {
      x: halo + below(width - rw - 2 * halo + 1),
      y: halo + below(height - rh - 2 * halo + 1),
      width: rw,
      height: rh,
    };
    const inside = (x: number, y: number) =>
      x >= region.x && y >= region.y && x < region.x + rw && y < region.y + rh;
    const again = regenerateRegion({
      ...(options as object),
      grid: made.grid,
      region,
      seed: round,
    } as never);
    if (!again.ok) continue;
    keepsAll(again, inside);
    made.grid.cells.forEach((cell, i) => {
      if (!inside(i % width, Math.floor(i / width))) expect(again.grid.cells[i]).toBe(cell);
    });
  }
  expect(checked).toBeGreaterThan(50);
}, 30_000);
