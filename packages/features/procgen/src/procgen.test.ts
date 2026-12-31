import { expect, test } from "bun:test";

import { affine3D, createRng, heightfieldAt } from "@takten/math";

import { hashValue, ISLAND, outputHashes, ROADS, sliced, TEMPLATES } from "../bench/outputs";
import {
  areaGraph,
  assignRooms,
  bspDungeon,
  canReach,
  caves,
  connectRegions,
  createChunks,
  createJob,
  digPlan,
  distances,
  farthestRoom,
  fillGrid,
  finish,
  isConnected,
  joinTemplates,
  learnTiles,
  maze,
  orThrow,
  placeLocks,
  planRooms,
  poissonDisk,
  randomWalk,
  removeUnreachable,
  roomDistances,
  roomId,
  roomsAndCorridors,
  scatterPoints,
  scatterSurface,
  shuffleBag,
  waveFunctionCollapse,
  weightedTable,
  type CellAt,
  type Dungeon,
  type Grid,
  type Lock,
  type RoomGraph,
  type RoomId,
} from "./index";
import { createNoise } from "./noise";

const SEEDS = Array.from({ length: 60 }, (_, i) => i * 7919);

test("a seed always gives the same output, and another seed another one", () => {
  const first = outputHashes(5);
  expect(outputHashes(5)).toEqual(first);
  const other = outputHashes(6);
  for (const name of Object.keys(first)) expect(other[name], name).not.toBe(first[name] as number);
});

test("work in slices gives the same as work in one go, also with other work in between", () => {
  let time = 0;
  const now = () => time++;
  let frames = 0;
  for (const [name, steps] of Object.entries(sliced)) {
    const jobs = [11, 12].map((seed) => createJob(steps(seed), now));
    while (jobs.map((job) => job.advance(1)).includes(false)) frames++;
    const whole = [11, 12].map((seed) => hashValue(finish(steps(seed))));
    const inSlices = jobs.map((job) => hashValue(job.result));
    expect(inSlices, name).toEqual(whole);
  }
  expect(frames).toBeGreaterThan(200);
});

test("noise stays in [-1, 1], uses most of it and has no jumps", () => {
  for (const type of ["value", "simplex", "simplexSmooth", "perlin", "valueCubic"] as const) {
    const noise = createNoise({ seed: 3, type, frequency: 0.1 });
    let min = 1;
    let max = -1;
    let steepest = 0;
    for (let i = 0; i < 40_000; i++) {
      const x = (i % 200) * 0.7 - 70;
      const y = Math.floor(i / 200) * 0.7 - 70;
      const n = noise(x, y);
      min = Math.min(min, n);
      max = Math.max(max, n);
      steepest = Math.max(steepest, Math.abs(noise(x + 0.001, y) - n));
    }
    expect(min, type).toBeGreaterThanOrEqual(-1);
    expect(max, type).toBeLessThanOrEqual(1);
    expect(max - min, type).toBeGreaterThan(1);
    expect(steepest, type).toBeLessThan(0.002);
  }
});

const closestTo = (points: readonly CellAt[], x: number, y: number, self?: object) =>
  Math.min(...points.map((p) => (p === self ? Infinity : Math.hypot(p.x - x, p.y - y))));

test("points keep their distance and leave no large holes", () => {
  const { points } = orThrow(poissonDisk({ seed: 9, width: 100, height: 60, radius: 5 }));
  for (const p of points) expect(closestTo(points, p.x, p.y, p)).toBeGreaterThanOrEqual(5);
  for (let y = 0; y < 60; y += 3) {
    for (let x = 0; x < 100; x += 3) expect(closestTo(points, x, y)).toBeLessThan(10);
  }
  const few = poissonDisk({ seed: 9, width: 100, height: 60, radius: 1, maxPoints: 50 });
  expect(few).toMatchObject({ ok: false, reason: "too-many-points" });
});

test("scattered points of neighbouring areas fit together and keep their distance", () => {
  const scatter = scatterPoints({ seed: 4, spacing: 3, minDistance: 5 });
  const all = scatter({ x: -40, y: -40, width: 80, height: 80 });
  expect(all.length).toBeGreaterThan(50);
  for (const p of all) expect(closestTo(all, p.x, p.y, p)).toBeGreaterThanOrEqual(5);
  const parts = [10, -17, -40].flatMap((x, i) => {
    const width = [30, 27, 23][i] as number;
    return scatter({ x, y: -40, width, height: 80 });
  });
  const sorted = (points: readonly CellAt[]) => points.map((p) => `${p.x} ${p.y}`).sort();
  expect(sorted(parts)).toEqual(sorted(all));
});

test("surface density, world cells and exact triangle normals survive a rebake", () => {
  const surface = { columns: 1, rows: 1, width: 8, depth: 8, heights: [0, 0, 0, 4] };
  const area = { x: -6, y: -6, width: 12, height: 12 };
  const options = {
    surface,
    seed: 430,
    spacing: 0.4,
    minDistance: 0.24,
    scale: [0.5, 1.5] as const,
  };
  const scatter = scatterSurface(options);
  const whole = scatter(area);
  expect(whole.length).toBeGreaterThan(100);
  expect(whole).toEqual(scatterSurface(options)(area));
  const north = scatter({ ...area, height: 6 });
  const south = scatter({ ...area, y: 0, height: 6 });
  expect(whole).toEqual([...north, ...south]);
  const matrices = (rows: typeof whole) =>
    new Float32Array(
      rows.flatMap((pose) => Object.values(affine3D.fromTRS(affine3D.identity(), pose))),
    );
  const replay = scatterSurface(options);
  const southFirst = replay({ ...area, y: 0, height: 6 });
  const northSecond = replay({ ...area, height: 6 });
  expect(new Uint8Array(matrices([...northSecond, ...southFirst]).buffer)).toEqual(
    new Uint8Array(matrices(whole).buffer),
  );
  const raised = scatterSurface({
    ...options,
    density: (_x, y, _z, slope) => Number(y > 0 && slope > 0.1),
  })(area);
  expect(raised).toEqual(whole.filter(({ y }) => y > 0));
  const tilted = affine3D.fromTRS(affine3D.identity(), raised[0]!);
  expect(tilted.m01 / tilted.m11).toBeCloseTo(-0.5, 12);
  expect(tilted.m21 / tilted.m11).toBeCloseTo(-0.5, 12);
  expect(whole.every(({ x, y, z }) => heightfieldAt(surface, x, z) === y)).toBe(true);
  const sparse = scatterSurface({ ...options, density: () => 0.2 })(area);
  expect(sparse.length).toBeGreaterThan(0);
  expect(sparse.length).toBeLessThan(whole.length);
  expect(sparse).toEqual(whole.filter((p) => sparse.some((q) => p.x === q.x && p.z === q.z)));
});

test("a table follows its weights; a bag deals every item exactly as often as it holds it", () => {
  const table = weightedTable([
    ["never", 0],
    ["rare", 1],
    ["common", 3],
  ]);
  const random = createRng(1);
  const picks = Array.from({ length: 8000 }, () => table.pick(random));
  expect(picks).not.toContain("never");
  expect(picks.filter((p) => p === "rare").length / 8000).toBeCloseTo(table.chance("rare"), 1);
  const samples = Array.from({ length: 4000 }, () => table.sample(2, random));
  for (const sample of samples) expect([...sample].sort()).toEqual(["common", "rare"]);
  expect(samples.filter((s) => s[0] === "rare").length / 4000).toBeCloseTo(0.25, 1);
  expect(() => table.sample(3, random)).toThrow("from 0 to 2, got 3");

  const bag = shuffleBag(
    [
      ["hit", 3],
      ["miss", 1],
    ],
    4,
  );
  const round = (n: number) => [0, 1, 2, 3].map((i) => bag.draw(n * 4 + i));
  const rounds = SEEDS.map((_, n) => round(n));
  for (const r of rounds) expect(r.filter((x) => x === "miss")).toHaveLength(1);
  expect(new Set(rounds.map((r) => r.indexOf("miss"))).size).toBe(4);
  // Going back, as after a rollback.
  expect(round(0)).toEqual(rounds[0] as (typeof rounds)[number]);
});

function openBorderCells({ width, height, cells }: Grid): number {
  return cells.filter((cell, i) => {
    const x = i % width;
    const y = Math.floor(i / width);
    return cell !== 0 && (x === 0 || y === 0 || x === width - 1 || y === height - 1);
  }).length;
}

test("every cell of a generated map can be reached, and its border is closed", () => {
  for (const seed of SEEDS) {
    const size = { seed, width: 65, height: 49 };
    const plan = orThrow(planRooms({ seed, rooms: 14, mainPath: 6, loops: 0.3 }));
    const made: Record<string, Grid> = {
      rooms: orThrow(roomsAndCorridors({ ...size, rooms: 12, minRooms: 5 })).grid,
      crowded: orThrow(
        roomsAndCorridors({ ...size, rooms: 60, minRooms: 10, minRoom: 2, maxRoom: 5, loops: 2 }),
      ).grid,
      bsp: orThrow(bspDungeon(size)).grid,
      caves: orThrow(caves(size)).grid,
      narrow: orThrow(caves({ ...size, walls: 0.52, minRegion: 4, minFloor: 0.05 })).grid,
      largest: orThrow(caves({ ...size, connect: "largest", minFloor: 0.05 })).grid,
      walk: orThrow(randomWalk(size)).grid,
      maze: maze({ ...size, loops: 0.5 }),
      plan: digPlan(plan, { seed }).grid,
    };
    for (const [name, grid] of Object.entries(made)) {
      expect(isConnected(grid), `${name}, seed ${seed}`).toBe(true);
      expect(openBorderCells(grid), `${name}, seed ${seed}`).toBe(0);
    }
  }
});

test("areas in the corners of a grid are joined too", () => {
  const grid = fillGrid(12, 9, (x, y) => ((x === 0 || x === 11) && (y === 0 || y === 8) ? 1 : 0));
  expect(connectRegions(grid, { seed: 1 })).toBe(3);
  expect(isConnected(grid)).toBe(true);
});

test("a maze without loops has exactly one way between any two places", () => {
  for (const branches of [0, 0.5, 1]) {
    const { width, cells } = maze({ seed: 8, width: 41, height: 31, branches });
    const floor = cells.filter((c) => c !== 0).length;
    let ways = 0;
    cells.forEach((c, i) => {
      if (c === 0) return;
      if (cells[i + 1] !== 0) ways++;
      if (cells[i + width] !== 0) ways++;
    });
    expect(ways).toBe(floor - 1);
    // Every cell with an odd x and y is part of it.
    cells.forEach((c, i) => {
      if (Math.floor(i / width) % 2 === 0 || (i % width) % 2 === 0) return;
      expect(c).not.toBe(0);
    });
  }
});

test("any grid can be repaired: areas are joined, or what cannot be reached is filled", () => {
  for (const seed of SEEDS.slice(0, 20)) {
    const noise = createNoise({ seed, frequency: 0.12 });
    const make = () => fillGrid(70, 50, (x, y) => (noise(x, y) > 0.35 ? 1 : 0));
    const joined = make();
    expect(isConnected(joined)).toBe(false);
    expect(connectRegions(joined, { seed })).toBeGreaterThan(0);
    expect(isConnected(joined)).toBe(true);
    make().cells.forEach((cell, i) => cell === 0 || expect(joined.cells[i]).toBe(cell));

    const cut = make();
    const first = cut.cells.indexOf(1);
    const start = { x: first % 70, y: Math.floor(first / 70) };
    const reachable = distances(cut, [start]).filter((d) => d !== -1).length;
    const before = cut.cells.filter((c) => c === 1).length;
    expect(removeUnreachable(cut, [start])).toBe(before - reachable);
    expect(isConnected(cut)).toBe(true);
  }
});

/** Checks in the grid itself that locks hold and that no key is behind its own lock. */
function expectLocksHold(
  grid: Grid,
  locks: readonly Lock<string>[],
  doorOf: (link: number) => CellAt,
  placeOf: (room: RoomId) => CellAt,
  start: RoomId,
  goal: RoomId,
): void {
  locks.forEach(({ link, keyRoom }, i) => {
    const closed = locks.slice(i).map((lock) => doorOf(lock.link));
    expect(canReach(grid, placeOf(start), placeOf(goal), [doorOf(link)])).toBe(false);
    expect(canReach(grid, placeOf(start), placeOf(keyRoom), closed)).toBe(true);
  });
  expect(canReach(grid, placeOf(start), placeOf(goal))).toBe(true);
}
const middle = (r: { x: number; y: number; width: number; height: number }) => ({
  x: r.x + (r.width >> 1),
  y: r.y + (r.height >> 1),
});

test("a locked door cannot be walked around, and its key is always before it", () => {
  let placed = 0;
  for (const seed of SEEDS) {
    const plan = orThrow(planRooms({ seed, rooms: 16, mainPath: 8, loops: 0.15 }));
    const dungeon = digPlan(plan, { seed });
    const { start, goal } = plan;
    const inPlan = placeLocks({ seed, graph: plan, start, goal, locks: ["red", "blue"] });
    if (inPlan.ok) {
      placed++;
      const doorOf = (link: number) => (dungeon.doors[link] as readonly [CellAt, CellAt])[0];
      const placeOf = (room: RoomId) => middle(dungeon.rooms[room] as Dungeon["rooms"][number]);
      expectLocksHold(dungeon.grid, inPlan.locks, doorOf, placeOf, start, goal);
    } else expect(inPlan.reason).toBe("too-few-links");

    // Corridors that were dug one by one may meet: only the areas tell what a door really closes.
    const free = orThrow(
      roomsAndCorridors({ seed, width: 70, height: 60, rooms: 12, minRooms: 6 }),
    );
    const areas = areaGraph(free);
    const far = farthestRoom({ rooms: areas.rooms, links: areas.links }, roomId(0));
    const keyRoom = (room: RoomId) => areas.rooms[room]?.kind === "room" && room !== 0;
    const boss = areas.rooms[far]?.kind === "room" ? far : roomId(1);
    const inAreas = placeLocks({
      seed,
      graph: areas,
      start: roomId(0),
      goal: boss,
      locks: ["red"],
      keyRoom,
    });
    if (!inAreas.ok) continue;
    placed++;
    const doorOf = (link: number) => areas.doors[link] as CellAt;
    const placeOf = (room: RoomId) => middle(free.rooms[room] as Dungeon["rooms"][number]);
    expectLocksHold(free.grid, inAreas.locks, doorOf, placeOf, roomId(0), boss);
  }
  expect(placed).toBeGreaterThan(60);
});

test("a plan keeps its main path the shortest way, with the goal at a dead end", () => {
  for (const seed of SEEDS) {
    const size = { width: 6, height: 5 };
    const plan = orThrow(planRooms({ seed, ...size, rooms: 18, mainPath: 8, loops: 1 }));
    expect(plan.rooms).toHaveLength(18);
    expect(new Set(plan.rooms.map((r) => r.y * 6 + r.x)).size).toBe(18);
    const distance = roomDistances(plan, plan.start);
    expect(Math.min(...distance)).toBe(0);
    expect(distance[plan.goal]).toBe(7);
    expect(plan.links.filter((link) => link.includes(plan.goal))).toHaveLength(1);
  }
});

test("kinds of rooms follow their rules", () => {
  for (const seed of SEEDS) {
    const graph = orThrow(planRooms({ seed, rooms: 24, mainPath: 9, branch: 2 }));
    const { start } = graph;
    const { roomsOf, kinds } = orThrow(
      assignRooms({
        seed,
        graph,
        start,
        rules: {
          shop: { count: 2, distance: [2, 6], apart: 3 },
          treasure: { count: [1, 3], deadEnd: true },
          boss: { count: 1, allow: (room) => room === graph.goal },
        },
      }),
    );
    expect(roomsOf.boss).toEqual([graph.goal]);
    const [a, b] = roomsOf.shop as [RoomId, RoomId];
    expect(roomDistances(graph, a)[b]).toBeGreaterThanOrEqual(3);
    const distance = roomDistances(graph, start);
    for (const shop of [a, b]) expect([2, 3, 4, 5, 6]).toContain(distance[shop] as number);
    expect(roomsOf.treasure.length).toBeGreaterThan(0);
    for (const room of roomsOf.treasure) {
      expect(graph.links.filter((link) => link.includes(room))).toHaveLength(1);
      expect(kinds[room]).toBe("treasure");
    }
  }
});

test("rooms made by hand are joined at their doors, as many and as far as their rules say", () => {
  for (const seed of SEEDS) {
    const options = { seed, width: 70, height: 60, templates: TEMPLATES, legend: { c: 9 } };
    const map = orThrow(joinTemplates({ ...options, start: "hall", rooms: 10, loops: 1 }));
    const named = (name: string) =>
      map.rooms.flatMap((r, i) => (r.template === name ? [roomId(i)] : []));
    expect(map.rooms.length - named("passage").length).toBe(10);
    expect(named("boss")).toHaveLength(1);
    expect(named("treasure").length).toBeGreaterThan(0);
    const distance = roomDistances(map, roomId(0));
    expect(distance[named("boss")[0] as RoomId]).toBeGreaterThanOrEqual(4);
    // Every chest is there, and every passage leads somewhere.
    expect(map.grid.cells.filter((c) => c === 9)).toHaveLength(named("treasure").length);
    for (const room of named("passage")) {
      expect(map.links.filter((link) => link.includes(room)).length).toBeGreaterThan(1);
    }
    expect(isConnected(map.grid)).toBe(true);
    // Rooms touch at their doors only: closing one that has no way around it cuts the map there.
    map.links.forEach(([a, b], link) => {
      const distance = roomDistances(map, a, new Set([link]));
      const doors = map.doors[link] as readonly [CellAt, CellAt];
      const closed = { ...map.grid, cells: map.grid.cells.slice() };
      closed.cells[doors[0].y * 70 + doors[0].x] = 0;
      expect(isConnected(closed)).toBe(distance[b] !== -1);
      expect(Math.abs(doors[0].x - doors[1].x) + Math.abs(doors[0].y - doors[1].y)).toBe(1);
    });
  }
});

test("doors at opposite sides of a map are not next to each other", () => {
  // Three rooms fill the width: the outer doors are at the two ends of neighbouring rows.
  const templates = {
    middle: { rows: ["####", "+..+", "####"] },
    left: { rows: ["####", "#..+", "+..#", "####"], weight: 0, min: 1, max: 1 },
    right: { rows: ["####", "+..+", "####"], weight: 0, min: 1, max: 1 },
  };
  const options = { width: 12, height: 9, templates, start: "middle", rooms: 3, loops: 1 } as const;
  for (const seed of SEEDS) {
    const map = orThrow(joinTemplates({ ...options, seed }));
    expect(map.links).toHaveLength(2);
    expect(openBorderCells(map.grid)).toBe(0);
  }
});

test("what does not work is a failure that names the rule and the seed", () => {
  const size = { seed: 77, width: 14, height: 14 };
  const graph: RoomGraph = {
    rooms: [0, 1, 2, 3],
    links: [0, 1, 2, 3].map((i) => [roomId(i), roomId((i + 1) % 4)]),
  };
  const start = roomId(0);
  const { boss, hall } = TEMPLATES;
  const failures = [
    [roomsAndCorridors({ ...size, rooms: 50 }), "too-few-rooms", /50 rooms/],
    [bspDungeon({ ...size, minRoom: 13, maxRoom: 13 }), "too-small", /`minRoom`/],
    [caves({ ...size, walls: 0.95 }), "too-little-floor", /`minFloor` is 0.2/],
    [planRooms({ seed: 77, rooms: 9, mainPath: 9, width: 2, height: 2 }), "no-space", /into 2x2/],
    [
      assignRooms({ seed: 77, graph, start, rules: { vault: { count: 1, deadEnd: true } } }),
      "impossible",
      /rule "vault" needs 1 rooms, but only 0 of 4/,
    ],
    [
      assignRooms({
        seed: 77,
        graph,
        start,
        rules: { a: { count: 2, apart: 3 }, b: { count: 1 } },
      }),
      "impossible",
      /"a" found no room/,
    ],
    [
      placeLocks({ seed: 77, graph, start, goal: roomId(2), locks: ["gold"] }),
      "too-few-links",
      /gold/,
    ],
    [
      joinTemplates({ ...size, templates: { boss, hall }, start: "hall", rooms: 6 }),
      "no-fit",
      /no place for "boss"/,
    ],
  ] as const;
  for (const [result, reason, message] of failures) {
    expect(result).toMatchObject({ ok: false, reason });
    expect((result as { message: string }).message).toMatch(message);
    expect((result as { message: string }).message).toStartWith("[procgen] seed 77: ");
  }
  expect(() =>
    joinTemplates({ ...size, templates: { odd: { rows: ["#+", "#."] } }, start: "odd", rooms: 1 }),
  ).toThrow('template "odd": the door at (1, 0)');
  expect(() =>
    joinTemplates({
      ...size,
      templates: { odd: { rows: ["###", "#.."] } },
      start: "odd",
      rooms: 1,
    }),
  ).toThrow('template "odd": (1, 1) is open to the outside');
});

type Rules = readonly (readonly [string, string, string])[];
function expectRules(grid: Grid, tiles: readonly string[], rules: Rules): void {
  const allowed = new Set(
    rules.flatMap(([a, side, b]) =>
      side === "beside"
        ? ["right", "below"].flatMap((s) => [`${a} ${s} ${b}`, `${b} ${s} ${a}`])
        : [`${a} ${side} ${b}`],
    ),
  );
  const at = (x: number, y: number) => tiles[grid.cells[y * grid.width + x] as number];
  for (let y = 0; y < grid.height; y++) {
    for (let x = 0; x < grid.width; x++) {
      if (x + 1 < grid.width) expect(allowed).toContain(`${at(x, y)} right ${at(x + 1, y)}`);
      if (y + 1 < grid.height) expect(allowed).toContain(`${at(x, y)} below ${at(x, y + 1)}`);
    }
  }
}

test("wave function collapse follows its rules, what cells allow, and weights by place", () => {
  const learned = learnTiles(["~~~~~~", "~....~", "~.TT.~", "~....~", "~~~~~~"], {
    "~": "water",
    ".": "sand",
    T: "palm",
  });
  for (const seed of SEEDS.slice(0, 20)) {
    const island = orThrow(
      waveFunctionCollapse({
        ...ISLAND,
        seed,
        width: 30,
        height: 20,
        allow: (x, y) => (x === 7 && y === 5 ? ["sand"] : undefined),
        weightAt: (tile, x) => ((tile === "grass") === x > 15 ? 1 : 1e-4),
      }),
    );
    expectRules(island.grid, island.tiles, ISLAND.rules);
    expect(island.tiles[island.grid.cells[5 * 30 + 7] as number]).toBe("sand");
    const grass = island.tiles.indexOf("grass");
    const onRight = island.grid.cells.filter((c, i) => c === grass && i % 30 > 17).length;
    expect(onRight).toBeGreaterThan(0.9 * 12 * 20);

    const roads = orThrow(waveFunctionCollapse({ ...ROADS, seed, width: 20, height: 14 }));
    expect(roads.tiles.length).toBeGreaterThan(32);
    expectRules(roads.grid, roads.tiles, ROADS.rules);

    const beach = orThrow(waveFunctionCollapse({ ...learned, seed, width: 20, height: 14 }));
    expectRules(beach.grid, beach.tiles, learned.rules);
  }
});

test("wave function collapse tells an impossible rule set from one it gave up on", () => {
  // Two colours that never touch themselves cannot have the same one at both ends of an even row.
  const chess = {
    seed: 1,
    tiles: { a: 1, b: 1 },
    rules: [["a", "beside", "b"]],
    width: 6,
    height: 1,
  } as const;
  expect(waveFunctionCollapse(chess).ok).toBe(true);
  const ends = (x: number) => (x === 0 || x === 5 ? (["a"] as const) : undefined);
  const impossible = waveFunctionCollapse({ ...chess, allow: ends });
  expect(impossible).toMatchObject({ ok: false, reason: "impossible" });
  expect((impossible as { message: string }).message).toMatch(
    /seed 1: .*no tile fits at \(\d, 0\).*"[ab]"/,
  );
  const never = waveFunctionCollapse({ ...chess, accept: () => false, attempts: 3 });
  expect(never).toMatchObject({ ok: false, reason: "limit" });
  expect((never as { message: string }).message).toContain("`accept` rejected 3");
  // @ts-expect-error no such tile
  expect(() => waveFunctionCollapse({ ...chess, rules: [["a", "beside", "c"]] })).toThrow('"c"');
});

test("a chunk of an endless world does not depend on when it is made", () => {
  const world = (keep: number) => {
    const noise = createNoise({ seed: 6, octaves: 3 });
    const heights = createChunks({
      seed: 6,
      size: 16,
      keep,
      *generate({ area }) {
        const grid = fillGrid(16, 16, (x, y) => 128 + 100 * noise(area.x + x, area.y + y));
        yield;
        return grid.cells;
      },
    });
    return createChunks({
      seed: 7,
      size: 16,
      keep,
      // Looks at its neighbours in the layer below.
      *generate({ cx, cy, random }) {
        const around = [-1, 0, 1].map((d) => heights.get(cx + d, cy));
        yield;
        return { sum: around.map((c) => c.reduce((a, b) => a + b, 0)), roll: random() };
      },
    });
  };
  const places: [number, number][] = [];
  for (let cy = -3; cy < 3; cy++) for (let cx = -3; cx < 3; cx++) places.push([cx, cy]);
  const forwards = world(64);
  const first = places.map(([cx, cy]) => forwards.get(cx, cy));
  const backwards = world(5);
  const second = places.toReversed().map(([cx, cy]) => backwards.get(cx, cy));
  expect(second.reverse()).toEqual(first);

  const inSlices = world(64);
  let time = 0;
  const area = { x: -48, y: -48, width: 96, height: 96 };
  let calls = 0;
  // A chunk that is asked for while another one is half done.
  while (inSlices.prepare(area, 1, () => (time += 0.4)) > 0) {
    if (++calls === 2) expect(inSlices.get(2, 2)).toEqual(first[35] as (typeof first)[number]);
  }
  expect(calls).toBeGreaterThan(5);
  expect(places.map(([cx, cy]) => inSlices.peek(cx, cy))).toEqual(first);
});
