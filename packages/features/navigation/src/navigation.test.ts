import { describe, expect, test } from "bun:test";
import type { EntityId } from "@takten/ecs";
import { createApp, type App } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { createRng } from "@takten/math";
import { Transform2D, addTransform, transformPlugin } from "@takten/transform";

import {
  COST_DIAGONAL,
  COST_STRAIGHT,
  NAV_ARRIVED,
  NAV_FLOW,
  NAV_IDLE,
  NAV_LINK,
  NAV_MOVING,
  NAV_PATH,
  NAV_UNREACHABLE,
  NavAgent,
  NavAvoidance,
  NavLink,
  NavLinkEntered,
  NavObstacle,
  NavGraph,
  NavPathChanged,
  NavStatusChanged,
  NavWaypointReached,
  Navigation,
  NavigationGrid,
  NavigationMesh,
  circleOutline,
  completeLink,
  gridNavigation,
  meshNavigation,
  navigationPlugin,
  setDestination,
  stopAgent,
  type GridNavigationOptions,
  type MeshNavigationOptions,
  type NavMeshPolygon,
  type NavMeshSource,
  type NavigationBackend,
  type NavigationOptions,
} from "./index";
import { PASSAGES, swapRooms } from "../bench/corridors";
import { NavigationInternals, PathBuffer } from "./contract";

const CELL = 10;
type Point = readonly [number, number];
type Areas = NavigationOptions["areas"];

function build(
  backend: NavigationBackend,
  areas?: Areas,
  budgets: Pick<NavigationOptions, "searchBudget" | "flowBudget"> = {},
) {
  const app = buildTestApp(
    createApp({ rollback: true, deterministic: true })
      .use(transformPlugin)
      .use(navigationPlugin({ backend, areas, ...budgets })),
  );
  return { app, nav: app.get(Navigation), world: app.world };
}

/** `#` is blocked, a digit is that area, anything else normal ground. */
const areaOf = (c: string | undefined) =>
  c === undefined || c === "#" ? 0 : c >= "0" && c <= "9" ? Number(c) : 1;

function grid(map: readonly string[], areas?: Areas, options: Partial<GridNavigationOptions> = {}) {
  const shape = { cols: map[0]!.length, rows: map.length, cellSize: CELL };
  const backend = gridNavigation({
    ...shape,
    areaOf: (col, row) => areaOf(map[row]![col]),
    ...options,
  });
  const s = build(backend, areas);
  return { ...s, cells: s.app.get(NavigationGrid), grid: s.app.get(NavigationGrid).grid };
}

const rect = (x0: number, y0: number, x1: number, y1: number) => [x0, y0, x1, y0, x1, y1, x0, y1];

/** The outline of a polygon that has only one. */
const outlineOf = (p: { points: NavMeshPolygon["points"] }) => p.points as readonly number[];

/** The same map as polygons: one for everything, others and holes on top. */
function meshSource(map: readonly string[]): NavMeshSource {
  const polygons = [{ points: rect(0, 0, map[0]!.length * CELL, map.length * CELL), area: 1 }];
  const holes: number[][] = [];
  map.forEach((line, row) => {
    for (const { 0: run, index } of line.matchAll(/(#+)|(\d)\2*/g)) {
      const x = index * CELL;
      const points = rect(x, row * CELL, x + run.length * CELL, (row + 1) * CELL);
      if (run[0] === "#") holes.push(points);
      else polygons.push({ points, area: areaOf(run[0]) });
    }
  });
  return { polygons, holes };
}

function mesh(source: NavMeshSource, areas?: Areas, options: MeshNavigationOptions = {}) {
  const s = build(meshNavigation({ source, ...options }), areas);
  return { ...s, mesh: s.app.get(NavigationMesh) };
}

const BACKENDS = {
  grid: (map: readonly string[], areas?: Areas) => grid(map, areas),
  mesh: (map: readonly string[], areas?: Areas) => mesh(meshSource(map), areas),
};
const MODES = { path: NAV_PATH, flow: NAV_FLOW };

function randomMap(seed: number, cols: number, rows: number, walls: number): string[] {
  const rng = createRng(seed);
  return Array.from({ length: rows }, () =>
    Array.from({ length: cols }, () => (rng() < walls ? "#" : ".")).join(""),
  );
}

/** World centre of a cell. */
const at = (col: number, row: number): Point => [(col + 0.5) * CELL, (row + 0.5) * CELL];

function spawnAgent(app: App, [x, y]: Point, init: Record<string, unknown> = {}): EntityId {
  const e = app.world.spawn();
  addTransform(app.world, e, { x, y });
  app.world.add(e, NavAgent, { speed: 120, ...init });
  return e;
}

function spawnLink(app: App, from: Point, to: Point, init: Record<string, unknown> = {}): EntityId {
  const e = app.world.spawn();
  const [startX, startY] = from;
  const [endX, endY] = to;
  app.world.add(e, NavLink, { startX, startY, endX, endY, ...init });
  return e;
}

function spawnCircle(app: App, [x, y]: Point, radius: number, init: Record<string, unknown> = {}) {
  const e = app.world.spawn();
  addTransform(app.world, e, { x, y });
  app.world.add(e, NavObstacle, { radius, ...init });
  return e;
}

const pos = (app: App, e: EntityId) => {
  const { x, y } = app.world.get(e, Transform2D);
  return { x, y };
};
const gap = (a: { x: number; y: number }, b: { x: number; y: number }) =>
  Math.hypot(a.x - b.x, a.y - b.y);
const status = (app: App, e: EntityId) => app.world.getField(e, NavAgent, "status");

const inWall = (map: readonly string[], { x, y }: { x: number; y: number }) =>
  [-1e-3, 1e-3].every(
    (d) => areaOf(map[Math.floor((y + d) / CELL)]?.[Math.floor((x + d) / CELL)]) === 0,
  );

/** Steps until the agent has arrived; returns how many steps it took. */
function walk(app: App, e: EntityId, limit = 1000, each: () => void = () => {}): number {
  for (let i = 1; i <= limit; i++) {
    app.step();
    each();
    if (status(app, e) === NAV_ARRIVED) return i;
  }
  const { x, y } = pos(app, e);
  throw new Error(`stuck at ${x}, ${y} with status ${status(app, e)}`);
}

const pathLength = (from: Point, points: readonly { x: number; y: number }[]) => {
  let at = { x: from[0], y: from[1] };
  let sum = 0;
  for (const p of points) {
    sum += gap(at, p);
    at = p;
  }
  return sum;
};

const WALL = [
  ".....", //
  ".###.",
  "...#.",
  "...#.",
  ".....",
];
const MAZE = [
  "..........", //
  ".########.",
  ".#......#.",
  ".#.####.#.",
  ".#.#..#.#.",
  "...#....#.",
  "##########",
];
const RIVER = ["..#..", "..#..", "..#.."];

test("after any edits, a repaired flow field equals a new one in every cell", () => {
  const cols = 40;
  const map = randomMap(9, cols, 30, 0.25);
  const create = () => {
    const { app, nav } = grid(map, { 2: { cost: 3 } });
    spawnLink(app, at(2, 2), at(35, 25), { enterCost: 30, snap: 1000 });
    spawnLink(app, at(30, 3), at(5, 20), { enterCost: 30, snap: 1000 });
    return { nav, cells: app.get(NavigationGrid) };
  };
  const [warm, cold] = [create(), create()];
  const goal = 15 * cols + 20;
  const rng = createRng(12);
  const bytes = (a: Float64Array | Int32Array) => Buffer.from(a.buffer);
  for (let edit = 0; edit < 1000; edit++) {
    for (let k = 0; k <= edit % 3; k++) {
      const cell = Math.floor(rng() * map.length * cols);
      const area = cell === goal || edit === 0 ? 1 : Math.floor(rng() * 3);
      for (const { cells } of [warm, cold]) {
        cells.grid.setArea(cell % cols, Math.floor(cell / cols), area);
        if (edit === 0) cells.grid.setArea(20, 15, 1);
      }
    }
    // What an area means concerns the whole map, so this one starts anew every time.
    cold.nav.areas.set(9, { cost: 2 + edit });
    const repaired = warm.cells.flowField(goal)!;
    const fresh = cold.cells.flowField(goal)!;
    expect(bytes(repaired.dist).equals(bytes(fresh.dist))).toBe(true);
    expect(bytes(repaired.next).equals(bytes(fresh.next))).toBe(true);
  }
});

describe("multi-source and body-clearance flowField", () => {
  const bytes = (a: Float64Array | Int32Array) => Buffer.from(a.buffer, a.byteOffset, a.byteLength);

  test("two goals set every cell's distance strictly to the closer goal and follow a shortest path", () => {
    const map = randomMap(17, 24, 18, 0.2);
    const { cells, grid: g } = grid(map);
    const open = Array.from(g.cells).flatMap((a, i) => (a > 0 ? [i] : []));
    const goalA = open[0]!;
    const goalB = open[open.length - 1]!;

    const onlyA = cells.flowField(goalA)!;
    const distA = Float64Array.from(onlyA.dist);
    const onlyB = cells.flowField(goalB)!;
    const distB = Float64Array.from(onlyB.dist);

    const both = cells.flowField([goalA, goalB])!;
    expect(both.goals).toEqual([goalA, goalB].sort((a, b) => a - b));
    expect(both.dist[goalA]).toBe(0);
    expect(both.dist[goalB]).toBe(0);
    expect(both.next[goalA]).toBe(-1);
    expect(both.next[goalB]).toBe(-1);

    for (let cell = 0; cell < g.cols * g.rows; cell++) {
      const expected = Math.min(distA[cell]!, distB[cell]!);
      expect(both.dist[cell]).toBe(expected);
      if (expected === 0 || expected === Infinity) {
        expect(both.next[cell]).toBe(-1);
      } else {
        let cur = cell;
        let steps = 0;
        while (cur !== goalA && cur !== goalB && steps < 500) {
          cur = both.next[cur]!;
          expect(cur).toBeGreaterThanOrEqual(0);
          steps++;
        }
        expect(cur === goalA || cur === goalB).toBe(true);
      }
    }
  });

  test("multi-source deduplicates, ignores invalid/blocked goals, and produces bitwise-identical tie-breaks regardless of input order", () => {
    const map = [
      "...........",
      ".....#.....",
      ".....#.....",
      "...........",
      ".....#.....",
      ".....#.....",
      "...........",
    ];
    const run = (goals: readonly number[]) => {
      const { cells } = grid(map);
      const field = cells.flowField(goals)!;
      return {
        goals: field.goals,
        dist: bytes(Float64Array.from(field.dist)),
        next: bytes(Int32Array.from(field.next)),
      };
    };
    const cols = 11;
    const g1 = 1;
    const g2 = 9;
    const blocked = cols + 5;

    const a = run([g1, g2]);
    const b = run([g2, g1, g2, -1, 9999, blocked]);
    expect(a.goals).toEqual([g1, g2]);
    expect(b.goals).toEqual([g1, g2]);
    expect(a.dist.equals(b.dist)).toBe(true);
    expect(a.next.equals(b.next)).toBe(true);

    // Equidistant center cell (col 5, row 0) breaks ties deterministically towards the lower cell index (col 4).
    const { cells } = grid(map);
    const eq = cells.flowField([g1, g2])!;
    expect(eq.next[5]).toBe(4);
    expect(cells.flowField([])).toBeNull();
    expect(cells.flowField([blocked, -5])).toBeNull();
  });

  test("body-clearance flowField blocks 1-cell and 2-cell gaps for wide units while routing through 3-cell corridors", () => {
    const hall = (gap: number) => [
      ...Array.from({ length: 5 }, () => ".".repeat(13)),
      "#".repeat(5) + ".".repeat(gap) + "#".repeat(8 - gap),
      ...Array.from({ length: 5 }, () => ".".repeat(13)),
    ];
    const cols = 13;
    const start = 2 * cols + 6;
    const goal = 8 * cols + 6;

    // 1-cell gap: passable for radiusCells: 0, blocked for radiusCells: 1 (and equivalent world radius).
    {
      const { cells } = grid(hall(1));
      const small = cells.flowField(goal, { radiusCells: 0 })!;
      expect(small.dist[start]).toBeLessThan(Infinity);
      expect(small.next[start]).toBeGreaterThanOrEqual(0);

      const wideByCells = cells.flowField(goal, { radiusCells: 1 })!;
      expect(wideByCells.dist[start]).toBe(Infinity);
      expect(wideByCells.next[start]).toBe(-1);

      const wideByRadius = cells.flowField(goal, { radius: 1.5 * CELL })!;
      expect(wideByRadius.dist[start]).toBe(Infinity);
      expect(wideByRadius.next[start]).toBe(-1);
    }

    // 2-cell gap: still blocked for radiusCells: 1.
    {
      const { cells } = grid(hall(2));
      const wide = cells.flowField(goal, { radiusCells: 1 })!;
      expect(wide.dist[start]).toBe(Infinity);
    }

    // 3-cell gap: passable for radiusCells: 1, and deterministic across repeated runs.
    {
      const map3 = hall(3);
      const a = grid(map3).cells.flowField([goal, 8 * cols + 10], { radiusCells: 1 })!;
      const b = grid(map3).cells.flowField([8 * cols + 10, goal], { radiusCells: 1 })!;
      expect(a.dist[start]).toBeLessThan(Infinity);
      expect(bytes(a.dist).equals(bytes(b.dist))).toBe(true);
      expect(bytes(a.next).equals(bytes(b.next))).toBe(true);

      // Following `next` from start passes through the center cell (col 6, row 5) of the 3-cell gap.
      const walked = [start];
      while (a.next[walked.at(-1)!]! >= 0 && walked.length < 100) {
        walked.push(a.next[walked.at(-1)!]!);
      }
      expect(walked.includes(5 * cols + 6)).toBe(true);
      expect(a.goals.includes(walked.at(-1)!)).toBe(true);
    }
  });

  test("1,000 flowField queries with distinct oversized or invalid radii reject bad inputs and keep shrunken map cache O(1)", () => {
    const map = Array.from({ length: 16 }, () => ".".repeat(16));
    const { app, cells } = grid(map);
    const goal = 8 * 16 + 8;

    expect(() => cells.flowField(goal, { radius: -1 })).toThrow(/radius/);
    expect(() => cells.flowField(goal, { radius: Number.NaN })).toThrow(/radius/);
    expect(() => cells.flowField(goal, { radius: Number.POSITIVE_INFINITY })).toThrow(/radius/);
    expect(() => cells.flowField(goal, { radiusCells: -2 })).toThrow(/radiusCells/);
    expect(() => cells.flowField(goal, { radiusCells: 1.5 })).toThrow(/radiusCells/);

    // Valid baseline query with radiusCells = 1 populates at most 1 shrunken map.
    expect(cells.flowField(goal, { radiusCells: 1 })).not.toBeNull();

    // 1,000 distinct radii exceeding half the grid width make the entire map blocked and must not cache 1,000 maps.
    for (let i = 0; i < 1000; i++) {
      expect(cells.flowField(goal, { radius: (10 + i) * CELL })).toBeNull();
      expect(cells.flowField(goal, { radiusCells: 10 + i })).toBeNull();
    }

    const internals = app.get(NavigationInternals) as unknown as {
      device: { shrunken: unknown[] };
    };
    expect(internals.device.shrunken.length).toBeLessThanOrEqual(1);
  });

  test("interleaved flowField radii never alias evicted shrunken views or corrupt an in-flight multi-step A* search", () => {
    const size = 32;
    const map = Array.from({ length: size }, () => ".".repeat(size));
    const { app, nav, cells } = grid(map, undefined, { maxFlowFields: 4 });
    const goal = 16 * size + 16;
    const borderCell = 1 * size + 1;

    // 1. Interleaved radius queries across LRU eviction: radius 1 -> fill cache (2..8) -> radius 9 -> radius 1.
    const r1First = cells.flowField(goal, { radiusCells: 1 })!;
    expect(r1First.dist[borderCell]).toBe(15 * COST_DIAGONAL);
    const r1Snapshot = Float64Array.from(r1First.dist);

    for (let r = 2; r <= 8; r++) {
      expect(
        nav.findPath(16 * CELL + 5, 16 * CELL + 5, 17 * CELL + 5, 16 * CELL + 5, {
          radius: (r + 0.5) * CELL,
        }),
      ).not.toBeNull();
    }

    const r9 = cells.flowField(goal, { radiusCells: 9 })!;
    expect(r9.dist[borderCell]).toBe(Infinity);
    expect(r9.next[borderCell]).toBe(-1);
    expect(r9.dist[goal]).toBe(0);
    // Previously returned FlowField typed arrays must also stay untouched across cache eviction.
    expect(r1First.dist[borderCell]).toBe(15 * COST_DIAGONAL);

    const r1Again = cells.flowField(goal, { radiusCells: 1 })!;
    expect(r1Again.dist[borderCell]).toBe(15 * COST_DIAGONAL);
    expect(bytes(r1Again.dist).equals(bytes(r1Snapshot))).toBe(true);

    // 2. Multi-step budgeted A* holding a shrunken GridView while interleaved flowField queries evict shrunken cache.
    const corridor = [
      ...Array.from({ length: 12 }, () => ".".repeat(28)),
      "#".repeat(12) + "..." + "#".repeat(13),
      ...Array.from({ length: 15 }, () => ".".repeat(28)),
    ];
    const budgetedBackend = gridNavigation({
      cols: 28,
      rows: 28,
      cellSize: CELL,
      maxFlowFields: 2,
      areaOf: (col, row) => areaOf(corridor[row]![col]),
    });
    const budgeted = build(budgetedBackend, undefined, { searchBudget: 3 });
    const budgetedCells = budgeted.app.get(NavigationGrid);
    const wideRadius = 1.5 * CELL;
    const referencePath = budgeted.nav.findPath(25, 25, 255, 255, { radius: wideRadius });
    expect(referencePath).not.toBeNull();

    const agent = spawnAgent(budgeted.app, [25, 25], { radius: wideRadius, mode: NAV_PATH });
    setDestination(budgeted.world, agent, 255, 255);

    let settled = false;
    for (let step = 0; step < 80; step++) {
      budgeted.app.step();
      // Interleave distinct shrunken radii every step while the agent's multi-step A* is mid-flight.
      for (let r = 2; r <= 11; r++) {
        budgetedCells.flowField(20 * 28 + 14, { radiusCells: r });
      }
      const currentStatus = budgeted.world.get(agent, NavAgent).status;
      expect(currentStatus).not.toBe(NAV_UNREACHABLE);
      if (currentStatus === NAV_MOVING || currentStatus === NAV_ARRIVED) {
        settled = true;
        break;
      }
    }
    expect(settled).toBe(true);

    // Also verify raw device.beginSearch directly across interleaved shrunken evictions.
    const rawInternals = app.get(NavigationInternals);
    const outBuf = new PathBuffer();
    const search = rawInternals.device.beginSearch(
      15,
      15,
      305,
      305,
      { layers: ~0, radius: 1.5 * CELL, partial: false, maxCost: Infinity, floor: 0, goalFloor: 0 },
      outBuf,
    );
    expect(search.advance(2)).toBeUndefined();
    for (let r = 2; r <= 12; r++) {
      cells.flowField(goal, { radiusCells: r });
    }
    expect(search.lost).toBe(false);
    expect(search.advance(Infinity)).toBe(true);
    expect([outBuf.x.at(-1), outBuf.y.at(-1), outBuf.floor.at(-1)]).toEqual([305, 305, 0]);
  });

  test("wholeField sizes buffers to active view.cols * view.rows instead of maxCells and stays bit-exact across room switches", () => {
    const maxCells = 16384;
    const active = build(gridNavigation({ cols: 31, rows: 19, cellSize: CELL, maxCells }));
    const cells = active.app.get(NavigationGrid);
    const g = cells.grid;
    const room1Map = randomMap(101, 31, 19, 0.2);
    g.fill((col, row) => areaOf(room1Map[row]![col]));
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 2; dx++) {
        g.setArea(15 + dx, 9 + dy, 1);
      }
    }
    const goal1 = 9 * 31 + 15;

    const field1 = cells.flowField(goal1)!;
    expect(field1.next.length).toBe(31 * 19);
    expect(field1.dist.length).toBe(31 * 19);

    const ref1 = grid(room1Map);
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 2; dx++) {
        ref1.grid.setArea(15 + dx, 9 + dy, 1);
      }
    }
    const refField1 = ref1.cells.flowField(goal1)!;
    expect(bytes(field1.dist).equals(bytes(refField1.dist))).toBe(true);
    expect(bytes(field1.next).equals(bytes(refField1.next))).toBe(true);

    // Multi-source + clearance query on the same small room also stays sized to active grid.
    const field1Wide = cells.flowField([goal1, 9 * 31 + 16], { radiusCells: 1 })!;
    expect(field1Wide.next.length).toBe(31 * 19);
    expect(field1Wide.dist.length).toBe(31 * 19);
    const snap1 = Float64Array.from(field1.dist);

    // Switch to a larger room (100x60 = 6000 cells): cached buffers grow cleanly and match fresh reference.
    const room2Map = randomMap(202, 100, 60, 0.15);
    g.reset({ cols: 100, rows: 60, cellSize: CELL });
    g.fill((col, row) => areaOf(room2Map[row]![col]));
    const goal2 = 30 * 100 + 50;
    g.setArea(50, 30, 1);

    const field2 = cells.flowField(goal2)!;
    expect(field2.next.length).toBe(100 * 60);
    expect(field2.dist.length).toBe(100 * 60);
    const ref2 = grid(room2Map);
    ref2.grid.setArea(50, 30, 1);
    const refField2 = ref2.cells.flowField(goal2)!;
    expect(bytes(field2.dist).equals(bytes(refField2.dist))).toBe(true);
    expect(bytes(field2.next).equals(bytes(refField2.next))).toBe(true);

    // Switch back to an even smaller room (15x11 = 165 cells): returned arrays still match 165.
    const room3Map = randomMap(303, 15, 11, 0.1);
    g.reset({ cols: 15, rows: 11, cellSize: CELL });
    g.fill((col, row) => areaOf(room3Map[row]![col]));
    const goal3 = 5 * 15 + 7;
    g.setArea(7, 5, 1);

    const field3 = cells.flowField(goal3)!;
    expect(field3.next.length).toBe(15 * 11);
    expect(field3.dist.length).toBe(15 * 11);
    const ref3 = grid(room3Map);
    ref3.grid.setArea(7, 5, 1);
    const refField3 = ref3.cells.flowField(goal3)!;
    expect(bytes(field3.dist).equals(bytes(refField3.dist))).toBe(true);
    expect(bytes(field3.next).equals(bytes(refField3.next))).toBe(true);

    // Earlier returned buffers were not aliased or mutated by subsequent room switches.
    expect(bytes(field1.dist).equals(bytes(snap1))).toBe(true);
  });
});

test("closing weighted ground leaves the search budget for new goals", () => {
  const { app, nav, world } = build(
    gridNavigation({ cols: 129, rows: 3, cellSize: CELL, areaOf: (x) => (x === 3 ? 0 : 2) }),
    { 2: { cost: 1.5 } },
    { searchBudget: 2 },
  );
  const waiting = spawnAgent(app, at(0, 0), { partial: false });
  setDestination(world, waiting, ...at(4, 0));
  app.stepN(10);
  expect(status(app, waiting)).toBe(NAV_UNREACHABLE);
  app.get(NavigationGrid).grid.setWalkable(100, 1, false);
  for (let i = 0; i < 12; i++) {
    app.step();
    expect(nav.stats.nodes).toBe(0);
  }
  const other = spawnAgent(app, at(1, 1), { speed: 600 });
  setDestination(world, other, ...at(2, 1));
  app.step();
  expect(status(app, other)).toBe(NAV_ARRIVED);
});

test("failed grid agents wait through closures and retry when a costlier area admits their layer", () => {
  const {
    app,
    world,
    grid: map,
    nav,
  } = grid(["...2".padEnd(129, "."), "...#".padEnd(129, ".")], {
    2: { layers: 2 },
    3: { layers: 3, cost: 2 },
  });
  const agent = spawnAgent(app, at(2, 0));
  setDestination(world, agent, ...at(4, 0));
  app.stepN(20);
  expect(status(app, agent)).toBe(NAV_UNREACHABLE);
  map.setWalkable(4, 1, false);
  for (let step = 0; step < 12; step++) {
    app.step();
    expect(nav.stats.nodes).toBe(0);
  }
  map.setArea(3, 0, 3);
  walk(app, agent, 30);
});

describe("large bodies on a grid", () => {
  const hall = (gap: number) => [
    ...Array.from({ length: 8 }, () => ".".repeat(16)),
    "#".repeat(6) + ".".repeat(gap) + "#".repeat(10 - gap),
    ...Array.from({ length: 8 }, () => ".".repeat(16)),
  ];
  const radius = 1.5 * CELL;

  test("a body of 1.5 cells walks through a gap of 3 cells, but not of 2, in both modes and after edits", () => {
    for (const [gap, passes] of [
      [2, false],
      [3, true],
    ] as const) {
      const { nav } = grid(hall(gap));
      const path = nav.findPath(80, 30, 80, 140, { radius });
      expect(path !== null).toBe(passes);
      expect(nav.findPath(80, 30, 80, 140, { radius: 4 })).not.toBeNull();
    }
    for (const mode of [NAV_PATH, NAV_FLOW]) {
      const map = hall(3);
      const { app, world } = grid(map);
      const cells = app.get(NavigationGrid).grid;
      const e = spawnAgent(app, [80, 30], { radius, mode });
      const clear = () => {
        const { x, y } = pos(app, e);
        map.forEach((line, row) =>
          [...line].forEach((c, col) => {
            if (c !== "#") return;
            const dx = Math.max(col * CELL - x, 0, x - (col + 1) * CELL);
            const dy = Math.max(row * CELL - y, 0, y - (row + 1) * CELL);
            expect(Math.hypot(dx, dy)).toBeGreaterThan(radius - 0.05);
          }),
        );
      };
      // Closed while it is on its way, by a wall beside its path that a small body would not notice.
      cells.setWalkable(8, 8, false);
      setDestination(world, e, 80, 140);
      app.stepN(60);
      expect(status(app, e)).toBe(NAV_UNREACHABLE);
      cells.setWalkable(8, 8, true);
      walk(app, e, 1000, clear);
      expect(pos(app, e)).toMatchObject({ x: 80, y: 140 });
      setDestination(world, e, 80, 30);
      app.step();
      cells.setWalkable(8, 8, false);
      app.stepN(200);
      expect(pos(app, e).y).toBeGreaterThan(90);
      expect(status(app, e)).toBe(NAV_UNREACHABLE);
    }
  });

  test("every leg of a path keeps the radius from walls, also where it starts and ends beside one", () => {
    const [cols, rows] = [48, 48];
    let legs = 0;
    for (let seed = 1; seed <= 6; seed++) {
      const map = randomMap(seed, cols, rows, 0.02);
      const { nav } = grid(map);
      const rng = createRng(seed);
      const isWall = (c: number, r: number) => areaOf(map[r]?.[c]) === 0;
      const gap = (x: number, y: number) => {
        const [col, row] = [Math.floor(x / CELL), Math.floor(y / CELL)];
        let least = Infinity;
        for (let r = row - 2; r <= row + 2; r++) {
          for (let c = col - 2; c <= col + 2; c++) {
            if (!isWall(c, r)) continue;
            const dx = Math.max(c * CELL - x, 0, x - (c + 1) * CELL);
            const dy = Math.max(r * CELL - y, 0, y - (r + 1) * CELL);
            least = Math.min(least, Math.hypot(dx, dy));
          }
        }
        return least;
      };
      const spot = () => {
        for (;;) {
          const [x, y] = [rng() * cols * CELL, rng() * rows * CELL];
          if (gap(x, y) >= radius) return { x, y };
        }
      };
      for (let i = 0; i < 40; i++) {
        const [a, b] = [spot(), spot()];
        const points = nav.findPath(a.x, a.y, b.x, b.y, { radius })?.points ?? [];
        points.slice(1).forEach((to, k) => {
          const from = points[k]!;
          legs++;
          for (let t = 0; t <= 1; t += 1 / 64) {
            const [x, y] = [from.x + (to.x - from.x) * t, from.y + (to.y - from.y) * t];
            expect(gap(x, y)).toBeGreaterThan(radius - 1e-6);
          }
        });
      }
    }
    expect(legs).toBeGreaterThan(300);
  });

  test("it has room exactly where no wall is within its rings of cells", () => {
    const map = randomMap(5, 40, 30, 0.05);
    const { nav, app } = grid(map);
    const cells = app.get(NavigationGrid).grid;
    const rng = createRng(8);
    for (let edit = 0; edit < 30; edit++) {
      const [c, r] = [Math.floor(rng() * 40), Math.floor(rng() * 30)];
      cells.setWalkable(c, r, !cells.isWalkable(c, r));
      for (let i = 0; i < 40; i++) {
        const [col, row] = [Math.floor(rng() * 40), Math.floor(rng() * 30)];
        const rings = 1 + (i % 3);
        let free = true;
        for (let y = row - rings; y <= row + rings; y++) {
          for (let x = col - rings; x <= col + rings; x++) {
            free &&= x >= 0 && y >= 0 && x < 40 && y < 30 && cells.isWalkable(x, y);
          }
        }
        const p = at(col, row);
        const found = nav.closestPoint(...p, { radius: (rings + 0.5) * CELL });
        expect(found !== null && found.x === p[0] && found.y === p[1]).toBe(free);
      }
    }
  });
});

for (const [backend, create] of Object.entries(BACKENDS)) {
  describe(`${backend} queries`, () => {
    test("a wall edit retires a sliced reachability search before the next query", () => {
      const { app, nav, world } = create(["..#..", "....."]);
      const start = () => nav.beginReachability(...at(0, 0), ...at(4, 0), 100);
      const search = start();
      expect(search.advance(0)).toBeUndefined();
      expect(search.advance(0)).toBeUndefined();
      expect(search.nodes).toBe(0);
      expect(search.advance(1)).toBeUndefined();
      expect(search.advance(1)).toBeUndefined();
      expect(search.nodes).toBe(1);
      expect(search.reaches(...at(4, 0))).toBe(false);
      const open = world.snapshot();
      const mesh = app.tryGet(NavigationMesh);
      if (mesh) mesh.bake(meshSource(["..#..", "..#.."]));
      else app.get(NavigationGrid).grid.setWalkable(2, 1, false);
      expect(search.lost).toBe(true);
      expect(() => search.advance(100)).toThrow(/superseded/);
      const blocked = start();
      expect(blocked.advance(100)).toBe(false);
      expect(blocked.reaches(...at(4, 0))).toBe(false);
      world.restore(open);
      expect(() => blocked.reaches(...at(4, 0))).toThrow(/superseded/);
      expect(start().advance(100)).toBe(true);
    });

    test("a path has no needless points and every leg is walkable", () => {
      const { nav } = create(WALL);
      expect(nav.findPath(3, 3, 44, 7)!.points).toEqual([{ x: 44, y: 7, floor: 0, link: null }]);
      const path = nav.findPath(...at(2, 2), ...at(4, 2))!;
      let [x, y] = at(2, 2);
      for (const p of path.points) {
        expect(nav.lineOfSight(x, y, p.x, p.y)).toBe(true);
        ({ x, y } = p);
      }
      expect({ x, y }).toEqual({ x: 45, y: 25 });
      expect(path.points.length).toBeLessThanOrEqual(4);
      expect(path.cost).toBeCloseTo(pathLength(at(2, 2), path.points), 6);
    });

    test("without a way there is no path, or a partial one to the closest reachable point", () => {
      const { nav } = create(RIVER);
      expect(nav.findPath(...at(0, 0), ...at(4, 1))).toBeNull();
      expect(nav.findPath(...at(0, 0), ...at(2, 1))).toBeNull();
      const path = nav.findPath(...at(0, 0), ...at(4, 1), { partial: true })!;
      expect(path.partial).toBe(true);
      expect(path.points.at(-1)!.x).toBeCloseTo(20, 1);
      expect(path.points.at(-1)!.y).toBeCloseTo(15, 1);
      expect(nav.findPath(...at(0, 0), ...at(1, 2), { partial: true })!.partial).toBe(false);
    });

    test("an obstacle with an area is dangerous ground: paths avoid it if they can, and it opens nothing", () => {
      const map = Array.from({ length: 9 }, () => ".".repeat(21));
      const { app, nav, world } = create(map, { 5: { cost: 20 }, 6: { cost: 2 } });
      const from = at(1, 4);
      const to = at(19, 4);
      const danger = { carve: true, avoid: false, area: 5 };
      const fire = spawnCircle(app, at(10, 4), 25, danger);
      /** What the way costs beyond its length: that of the dangerous part. */
      const extra = () => {
        const { cost, points } = nav.findPath(...from, ...to)!;
        return cost - pathLength(from, points);
      };
      expect(nav.areaAt(...at(10, 4))).toBe(5);
      expect(nav.areaAt(...at(3, 4))).toBe(1);
      expect(extra()).toBeCloseTo(0, 6);

      // Without a way around it, they go through.
      const wide = spawnCircle(app, at(10, 4), 80, danger);
      expect(extra()).toBeGreaterThan(19 * 80);

      // The highest number counts, whichever came first, and a wall stays one.
      const other = spawnCircle(app, at(0, 4), 30, { ...danger, area: 6 });
      spawnCircle(app, at(0, 4), 30, danger);
      expect(nav.areaAt(...at(1, 4))).toBe(6);
      expect(nav.areaAt(-5, 45)).toBe(0);
      spawnCircle(app, at(1, 4), 4, { carve: true, avoid: false });
      expect(nav.areaAt(...at(1, 4))).toBe(0);

      world.destroyImmediate(wide);
      world.destroyImmediate(fire);
      expect(nav.areaAt(...at(10, 4))).toBe(1);
      world.set(other, NavObstacle, { area: 64 });
      expect(() => nav.areaAt(...at(10, 4))).toThrow(/area is 64/);
    });

    test("no path costs more than maxCost; a partial one ends where that is used up", () => {
      const { app, nav } = create([".".repeat(20), ".".repeat(20)], { 2: { cost: 2 } });
      const find = (maxCost: number, partial: boolean) =>
        nav.findPath(...at(1, 0), ...at(11, 0), { maxCost, partial });
      expect(find(10, false)).toBeNull();
      expect(find(101, false)!.partial).toBe(false);
      const path = find(33, true)!;
      expect(path.partial).toBe(true);
      expect(path.cost).toBeLessThanOrEqual(33);
      expect(path.points.at(-1)!.x).toBeGreaterThan(15);
      // A link that is too expensive is not entered.
      const link = spawnLink(app, at(2, 0), at(10, 0), { travelCost: 0, enterCost: 50 });
      expect(find(75, true)!.points.map((p) => p.link)).toContain(link);
      const short = find(40, true)!;
      expect(short.points.map((p) => p.link)).not.toContain(link);
      expect(short.cost).toBeLessThanOrEqual(40);
    });

    test("ground that touches only in a corner is not connected", () => {
      const { app, nav, world } = create(["..##", "..##", "##..", "##.."]);
      expect(nav.findPath(...at(0, 0), ...at(3, 3))).toBeNull();
      expect(nav.lineOfSight(...at(0, 0), ...at(3, 3))).toBe(false);
      const all = Object.values(MODES).map((mode) => spawnAgent(app, at(0, 0), { mode }));
      for (const e of all) setDestination(world, e, ...at(3, 3));
      app.stepN(120);
      expect(all.map((e) => status(app, e))).toEqual([NAV_UNREACHABLE, NAV_UNREACHABLE]);
    });

    test("a path goes around expensive ground when that is cheaper, and through it otherwise", () => {
      const map = [".......", ".22222.", ".22222.", ".22222."];
      const crosses = (cost: number) => {
        const { nav } = create(map, { 2: { cost } });
        const path = nav.findPath(...at(0, 3), ...at(6, 3))!;
        expect(path.cost).toBeGreaterThan(59);
        return path.points.length === 1;
      };
      expect(crosses(1)).toBe(true);
      expect(crosses(1.1)).toBe(true);
      expect(crosses(8)).toBe(false);
    });

    test("areas open and close by layer, also after the map was built", () => {
      const { nav } = create(["..2..", "..2..", "..2.."], { 2: { layers: 0b10 } });
      const reach = (layers: number) => nav.findPath(...at(0, 1), ...at(4, 1), { layers }) !== null;
      expect([reach(0b01), reach(0b11)]).toEqual([false, true]);
      const { version } = nav;
      nav.areas.set(2, { layers: 0b01 });
      expect(reach(0b01)).toBe(true);
      expect(nav.version).not.toBe(version);
    });

    test("links are used by direction, layer and price, and only while enabled", () => {
      const { app, nav, world } = create(RIVER);
      const link = spawnLink(app, at(1, 1), at(3, 1), { bidirectional: false, layers: 0b10 });
      const there = (layers = 0b11) => nav.findPath(...at(0, 1), ...at(4, 1), { layers });
      expect(there()!.points.map((p) => p.link)).toEqual([null, link, null]);
      expect(there()!.cost).toBeCloseTo(40, 6);
      expect(there(0b01)).toBeNull();
      expect(nav.findPath(...at(4, 1), ...at(0, 1), { layers: 0b11 })).toBeNull();
      world.set(link, NavLink, { enabled: false });
      expect(there()).toBeNull();

      // Walking around is 40 + 40 + 40.
      const open = create([".....", ".###.", ".###.", ".###.", ".###."]);
      const teleport = spawnLink(open.app, at(0, 4), at(4, 4), { travelCost: 0, enterCost: 100 });
      const uses = () =>
        open.nav.findPath(...at(0, 4), ...at(4, 4))!.points.some((p) => p.link === teleport);
      expect(uses()).toBe(true);
      open.world.set(teleport, NavLink, { enterCost: 140 });
      expect(uses()).toBe(false);
    });

    test("a carving obstacle closes the way while it stands there", () => {
      const { app, nav, world } = create([".....", "##.##", "....."]);
      const free = () => nav.findPath(...at(0, 0), ...at(0, 2)) !== null;
      expect(free()).toBe(true);
      const door = spawnCircle(app, at(2, 1), 8, { carve: true });
      expect(free()).toBe(false);
      world.set(door, Transform2D, { x: 5, y: -100 });
      app.step();
      expect(free()).toBe(true);
      world.set(door, Transform2D, { x: 25, y: 15 });
      app.step();
      expect(free()).toBe(false);
      world.destroyImmediate(door);
      expect(free()).toBe(true);
    });

    test("raycast, closestPoint and randomPoint know where the map ends", () => {
      const { nav } = create(WALL);
      const hit = nav.raycast(5, 25, 45, 25)!;
      expect(hit.x).toBeCloseTo(30, 3);
      expect([hit.nx, hit.ny]).toEqual([-1, 0]);
      expect(nav.raycast(5, 5, 45, 5)).toBeNull();
      const p = nav.closestPoint(32, 25)!;
      expect([p.x, p.y]).toEqual([expect.closeTo(30, 1), 25]);
      expect(nav.closestPoint(12, 33)).toEqual({ x: 12, y: 33 });
      const rng = build(gridNavigation({ cols: 1, rows: 1, cellSize: 1 })).world.rng;
      let left = 0;
      for (let i = 0; i < 2000; i++) {
        const r = nav.randomPoint(rng)!;
        expect(inWall(WALL, r)).toBe(false);
        if (r.x < 10) left++;
      }
      // The first column is 5 of 20 walkable cells.
      expect(left / 2000).toBeCloseTo(0.25, 1);
    });
  });

  for (const [modeName, mode] of Object.entries(MODES)) {
    describe(`${backend} agents, ${modeName} mode`, () => {
      test("walk around walls to the exact goal at their speed and report arrival", () => {
        const { app, world } = create(MAZE);
        const e = spawnAgent(app, at(9, 5), { mode });
        const arrived: EntityId[] = [];
        app.onStepEvent(NavStatusChanged, (ev) => {
          if (ev.status === NAV_ARRIVED) arrived.push(ev.agent);
        });
        setDestination(world, e, 46, 52);
        let from = pos(app, e);
        walk(app, e, 1000, () => {
          const to = pos(app, e);
          expect(inWall(MAZE, to)).toBe(false);
          expect(gap(from, to)).toBeLessThanOrEqual(2 + 1e-9);
          from = to;
        });
        expect(pos(app, e)).toEqual({ x: 46, y: 52 });
        app.stepN(5);
        expect(arrived).toEqual([e]);
      });

      test("wait on this side of a wall, and go on when a way opens", () => {
        const { app, world } = create(RIVER);
        const near = spawnAgent(app, at(0, 1), { mode });
        const still = spawnAgent(app, at(0, 1), { mode, partial: false });
        setDestination(world, near, ...at(4, 1));
        setDestination(world, still, ...at(4, 1));
        app.stepN(60);
        expect(status(app, near)).toBe(NAV_UNREACHABLE);
        expect(status(app, still)).toBe(NAV_UNREACHABLE);
        expect(pos(app, near).x).toBeCloseTo(20, 1);
        expect(pos(app, still).x).toBe(5);
        spawnLink(app, at(1, 1), at(3, 1));
        walk(app, near);
        walk(app, still);
      });

      test("go on when a way has opened while they were stopped", () => {
        const wall = Array.from({ length: 9 }, () => "....#....");
        const { app, world } = create(wall);
        const e = spawnAgent(app, at(1, 4), { mode });
        setDestination(world, e, ...at(7, 4));
        app.stepN(60);
        expect(status(app, e)).toBe(NAV_UNREACHABLE);
        stopAgent(world, e);
        const mesh = app.tryGet(NavigationMesh);
        if (mesh) mesh.bake(meshSource(wall.with(4, ".........")));
        else app.get(NavigationGrid).grid.setWalkable(4, 4, true);
        app.stepN(10);
        setDestination(world, e, ...at(7, 4));
        app.stepN(200);
        expect(status(app, e)).toBe(NAV_ARRIVED);
      });

      test("find their way again after being thrown behind a wall or into it", () => {
        const { app, world } = create(WALL);
        const e = spawnAgent(app, at(0, 4), { mode });
        setDestination(world, e, ...at(4, 2));
        app.stepN(5);
        for (const cell of [at(2, 2), at(3, 2)]) {
          world.set(e, Transform2D, { x: cell[0], y: cell[1] });
          let outside = false;
          walk(app, e, 120, () => {
            outside ||= !inWall(WALL, pos(app, e));
            if (outside) expect(inWall(WALL, pos(app, e))).toBe(false);
          });
          expect(pos(app, e)).toEqual({ x: 45, y: 25 });
        }
      });

      test("avoid expensive ground", () => {
        const { app, world } = create([".......", ".22222.", ".22222.", ".22222."], {
          2: { cost: 8 },
        });
        const e = spawnAgent(app, at(0, 3), { mode });
        setDestination(world, e, ...at(6, 3));
        walk(app, e, 1000, () => {
          const { x, y } = pos(app, e);
          const deep = x > 11 && x < 59 && y > 11;
          expect(deep).toBe(false);
        });
      });

      test("cross a link, and wait at a manual one until the game has moved them", () => {
        const { app, world } = create(RIVER);
        const link = spawnLink(app, at(1, 1), at(3, 1));
        const entered: unknown[] = [];
        app.onStepEvent(NavLinkEntered, (ev) => entered.push([ev.agent, ev.link, ev.x, ev.y]));
        const e = spawnAgent(app, at(0, 0), { mode });
        setDestination(world, e, ...at(4, 2));
        const seen = new Set<number>();
        walk(app, e, 200, () => seen.add(status(app, e)));
        expect(entered).toEqual([[e, link, 35, 15]]);
        expect(seen).toContain(NAV_LINK);

        world.set(link, NavLink, { manual: true });
        setDestination(world, e, ...at(0, 0));
        app.stepN(60);
        expect(status(app, e)).toBe(NAV_LINK);
        expect(pos(app, e)).toEqual({ x: 35, y: 15 });
        expect(entered).toHaveLength(2);
        world.set(e, Transform2D, { x: 15, y: 15 });
        completeLink(world, e);
        walk(app, e);
        expect(pos(app, e)).toEqual({ x: 5, y: 5 });
      });

      test("an agent forgets a link that is gone, like after a scene switch", () => {
        for (const manual of [false, true]) {
          const { app, world } = create(RIVER);
          const link = spawnLink(app, at(1, 1), at(3, 1), { manual });
          const e = spawnAgent(app, at(0, 1), { mode });
          setDestination(world, e, ...at(4, 1));
          for (let i = 0; status(app, e) !== NAV_LINK; i++) {
            if (i === 100) throw new Error("never reached the link");
            app.step();
          }
          world.destroyImmediate(link);
          world.set(e, Transform2D, { x: 5, y: 5 });
          setDestination(world, e, ...at(1, 2));
          walk(app, e, 100, () => expect(pos(app, e).x).toBeLessThan(20));
        }
      });
    });
  }

  describe(`${backend} agents`, () => {
    test("every bend of the path is reported once, in order", () => {
      const { app, nav, world } = create(WALL);
      const seen: Point[] = [];
      app.onStepEvent(NavWaypointReached, (ev) => seen.push([ev.x, ev.y]));
      const path = nav.findPath(...at(2, 2), ...at(4, 2))!;
      const e = spawnAgent(app, at(2, 2));
      setDestination(world, e, ...at(4, 2));
      walk(app, e);
      expect(path.points.length).toBeGreaterThan(1);
      expect(seen).toEqual(path.points.slice(0, -1).map((p) => [p.x, p.y]));
    });

    test("a body moved by physics gets there from the written velocity alone", () => {
      const { app, world } = create(MAZE);
      const e = spawnAgent(app, at(9, 5), { moveTransform: false, stopDistance: 2 });
      setDestination(world, e, 46, 52);
      walk(app, e, 1000, () => {
        const { vx, vy } = world.get(e, NavAgent);
        const { x, y } = pos(app, e);
        world.set(e, Transform2D, { x: x + vx / 60, y: y + vy / 60 });
      });
      expect(gap(pos(app, e), { x: 46, y: 52 })).toBeLessThanOrEqual(2);
    });

    test("stopDistance needs the goal in sight, but a goal inside a wall is reached from beside it", () => {
      const { app, world } = create(["...", ".#.", ".#.", ".#."]);
      const e = spawnAgent(app, at(0, 3), { stopDistance: 25 });
      setDestination(world, e, ...at(2, 3));
      app.step();
      expect(status(app, e)).toBe(NAV_MOVING);
      walk(app, e);
      setDestination(world, e, ...at(1, 3));
      walk(app, e);
    });

    test("acceleration and turn rate limit every change of velocity, and it still arrives exactly", () => {
      const [acceleration, turnRate] = [400, 4 * Math.PI];
      const limits = { speed: 60, acceleration, turnRate, slowRadius: 20 };
      const open = create(Array.from({ length: 30 }, () => ".".repeat(30)));
      const e = spawnAgent(open.app, [50, 150], limits);
      let [vx, vy] = [0, 0];
      let fastest = 0;
      const check = () => {
        const v = open.world.get(e, NavAgent);
        expect(Math.hypot(v.vx - vx, v.vy - vy)).toBeLessThan(acceleration / 60 + 1e-3);
        // Who stands still has no direction.
        const turn = Math.atan2(vx * v.vy - vy * v.vx, vx * v.vx + vy * v.vy);
        if (v.vx !== 0 || v.vy !== 0) expect(Math.abs(turn)).toBeLessThan(turnRate / 60 + 1e-3);
        [vx, vy] = [v.vx, v.vy];
        fastest = Math.max(fastest, Math.hypot(vx, vy));
      };
      setDestination(open.world, e, 250, 150);
      for (let i = 0; i < 60; i++) {
        open.app.step();
        check();
      }
      // Behind it.
      setDestination(open.world, e, 60, 140);
      walk(open.app, e, 600, check);
      expect(fastest).toBeCloseTo(60, 1);
      expect(Math.hypot(vx, vy)).toBeLessThan(30);
      expect(pos(open.app, e)).toMatchObject({ x: 60, y: 140 });

      const maze = create(MAZE);
      const f = spawnAgent(maze.app, at(9, 5), limits);
      setDestination(maze.world, f, 46, 52);
      walk(maze.app, f, 2000);
      expect(gap(pos(maze.app, f), { x: 46, y: 52 })).toBeLessThan(1e-3);
    });

    test("an agent beside a wall turns round when its goal is behind it", () => {
      for (const acceleration of [0, 400]) {
        const { app, world } = create(Array.from({ length: 10 }, () => ".".repeat(60)));
        // The shorter turn, or either, leads into the edge of the map.
        const e = spawnAgent(app, [500, 0], { speed: 60, turnRate: 12, acceleration });
        setDestination(world, e, 20, 0);
        app.stepN(60);
        expect(pos(app, e).y).toBe(0);
        setDestination(world, e, 500, 0);
        walk(app, e, 900);
        expect(pos(app, e)).toMatchObject({ x: 500, y: 0 });
      }
    });

    test("a chaser catches a target that keeps moving around walls", () => {
      const { app, world } = create(MAZE);
      const e = spawnAgent(app, at(9, 5), { stopDistance: 1 });
      const target = spawnAgent(app, at(8, 0), { speed: 60 });
      setDestination(world, target, 46, 52);
      setDestination(world, e, ...at(8, 0));
      let caught = 0;
      for (let i = 0; i < 700 && !caught; i++) {
        const { x, y } = pos(app, target);
        setDestination(world, e, x, y);
        app.step();
        expect(inWall(MAZE, pos(app, e))).toBe(false);
        if (status(app, e) === NAV_ARRIVED) caught = i;
      }
      expect(caught).toBeGreaterThan(0);
    });

    test("a path with more points than an agent remembers still takes every link", () => {
      const long = ".".repeat(60);
      const bend = `.${"#".repeat(59)}`;
      const { app, world } = create([long, bend, bend, bend]);
      for (const col of [2, 14, 26, 38])
        spawnLink(app, at(col, 0), at(col + 10, 0), { travelCost: 0 });
      let links = 0;
      app.onStepEvent(NavLinkEntered, () => links++);
      const e = spawnAgent(app, at(0, 3));
      setDestination(world, e, ...at(55, 0));
      walk(app, e);
      expect(links).toBe(4);
    });

    test("new layers take effect at once", () => {
      const { app, world } = create(["..2..", "..2..", "..2.."], { 2: { layers: 0b10 } });
      const e = spawnAgent(app, at(0, 1));
      setDestination(world, e, ...at(4, 1));
      app.stepN(30);
      expect(status(app, e)).toBe(NAV_UNREACHABLE);
      world.set(e, NavAgent, { layers: 0b11 });
      walk(app, e);
    });
  });

  test(`${backend}: of many goals in flow mode, those with the most agents share fields and the rest use paths`, () => {
    const start = () => {
      const { app, world } = create(Array.from({ length: 20 }, () => ".".repeat(20)));
      const goals = Array.from({ length: 12 }, (_, i): Point => [
        15 + (i % 6) * 34,
        i < 6 ? 15 : 185,
      ]);
      // Goal i has i + 1 agents, so the last 8 get fields. The ones with the lowest ids do not.
      const agents = goals.flatMap((goal, i) =>
        Array.from({ length: i + 1 }, (_, k) => {
          const e = spawnAgent(app, [20 + k * 12, 100], { mode: NAV_FLOW, stopDistance: 1 });
          setDestination(world, e, ...goal);
          return { e, i };
        }),
      );
      const searched = new Set<number>();
      app.onStepEvent(NavPathChanged, (ev) => {
        searched.add(agents.find(({ e }) => e === ev.agent)!.i);
      });
      return { app, agents, searched };
    };
    const { app, agents, searched } = start();
    app.step();
    expect([...searched].sort((a, b) => a - b)).toEqual([0, 1, 2, 3]);
    const snap = app.world.snapshot();
    const play = (a: App) => Array.from({ length: 150 }, () => (a.step(), a.world.stateHash()));
    const hashes = play(app);
    for (const { e } of agents) expect(status(app, e)).toBe(NAV_ARRIVED);
    // Other fields are cached now, which must not matter.
    app.world.restore(snap);
    expect(play(app)).toEqual(hashes);
    const second = start().app;
    second.step();
    expect(play(second)).toEqual(hashes);
  });

  describe(`${backend} avoidance`, () => {
    const OPEN = Array.from({ length: 30 }, () => ".".repeat(30));
    const spawnBody = (app: App, p: Point, goal: Point, init: Record<string, unknown> = {}) => {
      const e = spawnAgent(app, p, { radius: 4, speed: 60 });
      app.world.add(e, NavAvoidance, { distance: 60, ...init });
      setDestination(app.world, e, ...goal);
      return e;
    };

    test("two agents meeting head-on pass each other without touching", () => {
      const { app } = createWide(backend, OPEN);
      const a = spawnBody(app, [50, 150], [250, 150]);
      const b = spawnBody(app, [250, 150], [50, 150]);
      let closest = Infinity;
      walk(app, a, 600, () => (closest = Math.min(closest, gap(pos(app, a), pos(app, b)))));
      walk(app, b, 100);
      expect(closest).toBeGreaterThan(8 - 0.1);
    });

    test("a ring of agents swaps places without overlapping", () => {
      const { app } = createWide(backend, OPEN);
      const ring = (i: number): Point => {
        const angle = ((i + 0.3 * (i % 3)) * Math.PI) / 8;
        return [150 + 100 * Math.cos(angle), 150 + 100 * Math.sin(angle)];
      };
      const all = Array.from({ length: 16 }, (_, i) => spawnBody(app, ring(i), ring(i + 8)));
      let closest = Infinity;
      for (let i = 0; i < 900; i++) {
        app.step();
        const p = all.map((e) => pos(app, e));
        p.forEach((a, j) =>
          p.slice(j + 1).forEach((b) => (closest = Math.min(closest, gap(a, b)))),
        );
      }
      expect(all.map((e) => status(app, e))).toEqual(all.map(() => NAV_ARRIVED));
      expect(closest).toBeGreaterThan(8 - 0.5);
    });

    test("agents in the very same spot separate", () => {
      const { app } = createWide(backend, OPEN);
      const all = [0, 1, 2].map(() => spawnBody(app, [50, 150], [250, 150]));
      app.stepN(60);
      const [a, b, c] = all.map((e) => pos(app, e)) as [Point2, Point2, Point2];
      expect(Math.min(gap(a, b), gap(b, c), gap(a, c))).toBeGreaterThan(7.5);
    });

    test("the one with the higher priority walks straight on", () => {
      const { app } = createWide(backend, OPEN);
      const boss = spawnBody(app, [50, 150], [250, 150], { priority: 1 });
      const minion = spawnBody(app, [250, 150], [50, 150]);
      let closest = Infinity;
      walk(app, boss, 600, () => {
        expect(pos(app, boss).y).toBe(150);
        closest = Math.min(closest, gap(pos(app, boss), pos(app, minion)));
      });
      expect(closest).toBeGreaterThan(8 - 0.1);
    });

    test("agents steer around round and outlined obstacles, and out of the way of a moving one", () => {
      const { app, world } = createWide(backend, OPEN);
      spawnCircle(app, [120, 150], 15);
      const box = world.spawn();
      addTransform(world, box, { x: 190, y: 152 });
      // A radius counts only for a circle.
      const outline = { points: [...rect(-8, -8, 8, 8)], pointCount: 4, radius: 30 };
      world.add(box, NavObstacle, outline);
      const e = spawnBody(app, [50, 150], [250, 150]);
      let closest = Infinity;
      let closestToBox = Infinity;
      walk(app, e, 900, () => {
        const p = pos(app, e);
        const bx = Math.max(Math.abs(p.x - 190) - 8, 0);
        const by = Math.max(Math.abs(p.y - 152) - 8, 0);
        closestToBox = Math.min(closestToBox, Math.hypot(bx, by));
        closest = Math.min(closest, gap(p, { x: 120, y: 150 }) - 15, closestToBox);
      });
      expect(closest).toBeGreaterThan(4 - 0.2);
      expect(closestToBox).toBeLessThan(10);

      const roller = spawnCircle(app, [170, 200], 10, { vx: 80 });
      setDestination(world, e, 250, 250);
      closest = Infinity;
      for (let i = 0; i < 150; i++) {
        const p = pos(app, roller);
        world.set(roller, Transform2D, { x: p.x + 80 / 60 });
        app.step();
        closest = Math.min(closest, gap(pos(app, e), pos(app, roller)));
      }
      expect(closest).toBeGreaterThan(14 - 1.5);
    });

    test("an agent that is crowded against a wall slides along it", () => {
      const { app } = createWide(backend, ["..........", ".........."]);
      const e = spawnBody(app, [5, 16], [95, 16]);
      spawnBody(app, [95, 11], [5, 11], { priority: 1 });
      // A grid only keeps the centre of a pushed body on the map, a mesh all of it.
      const edge = backend === "grid" ? 20 : 16;
      let lowest = 0;
      walk(app, e, 400, () => {
        lowest = Math.max(lowest, pos(app, e).y);
      });
      expect(lowest).toBeLessThanOrEqual(edge + 1e-3);
      expect(lowest).toBeGreaterThan(edge === 20 ? 18.5 : 15.99);
    });

    test("a crowd in a narrow passage is not pushed into the walls", () => {
      const rooms = Array.from({ length: 4 }, () => ".".repeat(20));
      const map = [...rooms, "#########..#########", "#########..#########", ...rooms];
      const { app } = createWide(backend, map);
      const all = Array.from({ length: 10 }, (_, i) =>
        spawnBody(app, at(2 * i, 1), at(19 - 2 * i, 8)),
      );
      for (let i = 0; i < 600; i++) {
        app.step();
        for (const e of all) expect(inWall(map, pos(app, e))).toBe(false);
      }
      expect(all.filter((e) => status(app, e) === NAV_ARRIVED).length).toBe(10);
    });

    test("two groups get past each other through a gap as wide as one agent", () => {
      const rooms = Array.from({ length: 5 }, () => ".".repeat(20));
      const { app } = createWide(backend, [...rooms, "##########.#########", ...rooms]);
      const all = Array.from({ length: 12 }, (_, i) =>
        i % 2 === 0
          ? spawnBody(app, [50 + 9 * i, 20], [105, 90], { distance: 40 })
          : spawnBody(app, [50 + 9 * i, 90], [105, 20], { distance: 40 }),
      );
      for (const e of all) app.world.set(e, NavAgent, { stopDistance: 25 });
      app.stepN(1800);
      const across = all.filter((e, i) => pos(app, e).y > 55 === (i % 2 === 0));
      expect(across.length).toBe(12);
    });

    test("agents that have arrived make room for those behind them and then stand still", () => {
      const { app, world } = createWide(backend, OPEN);
      const all = Array.from({ length: 30 }, (_, i) =>
        spawnBody(app, [20 + 12 * (i % 5), 100 + 12 * Math.floor(i / 5)], [220, 150]),
      );
      for (const e of all) world.set(e, NavAgent, { stopDistance: 30 });
      app.stepN(900);
      expect(all.map((e) => status(app, e))).toEqual(all.map(() => NAV_ARRIVED));
      const before = all.map((e) => ({ ...pos(app, e) }));
      app.stepN(120);
      const moved = all.map((e, i) => gap(pos(app, e), before[i] as Point2));
      expect(Math.max(...moved)).toBeLessThan(0.5);
      expect(all.map((e) => status(app, e))).toEqual(all.map(() => NAV_ARRIVED));
    });
  });

  test(`${backend}: the same steps give the same hashes, in a second app and after a restore with edits`, () => {
    const map = randomMap(11, 32, 32, 0.12);
    // Fewer flow fields than the three goals, so the choice of who uses paths is covered too.
    const maxFlowFields = 2;
    const start = () => {
      const s =
        backend === "grid"
          ? grid(map, { 2: { cost: 3 } }, { maxFlowFields })
          : mesh(meshSource(map), { 2: { cost: 3 } }, { maxFlowFields, maxPoints: 4096 });
      const rng = createRng(4);
      spawnLink(s.app, at(2, 2), at(28, 28));
      for (let i = 0; i < 40; i++) {
        const e = spawnAgent(s.app, [rng() * 320, rng() * 320], { mode: i % 2 });
        if (i % 4 < 2) s.world.add(e, NavAvoidance);
        setDestination(s.world, e, 45 + 110 * (i % 3), 155);
      }
      const block = spawnCircle(s.app, at(16, 16), 12, { carve: true });
      s.app.stepN(20);
      return { ...s, block };
    };
    const play = ({ app, nav, world, block }: ReturnType<typeof start>, shift = 0) =>
      Array.from({ length: 60 }, (_, i) => {
        if (i % 20 === 0) world.set(block, Transform2D, { x: 100 + 4 * i + shift });
        if (i === 30) nav.areas.set(1, { cost: 1 + shift });
        if (i === 40) {
          const changed = map.with(12, ".".repeat(16) + "2".repeat(16));
          if (backend === "mesh") app.get(NavigationMesh).bake(meshSource(changed));
          else app.get(NavigationGrid).grid.fill((c, r) => areaOf(changed[r]![c]));
        }
        app.step();
        return app.world.stateHash();
      });
    const start0 = start();
    const snap = start0.world.snapshot();
    const hashes = play(start0);
    expect(play(start())).toEqual(hashes);
    // A mispredicted branch with other edits, then the real one again.
    start0.world.restore(snap);
    expect(play(start0, 7)).not.toEqual(hashes);
    start0.world.restore(snap);
    expect(play(start0)).toEqual(hashes);
  });
}

for (const backend of ["grid", "mesh"]) {
  test(`${backend}: what is cached does not change what agents do, nor in which step, while searches and fields take many`, () => {
    const map = randomMap(5, 48, 48, 0.2);
    const budgets = { searchBudget: 40, flowBudget: 90 };
    const create = () =>
      backend === "grid"
        ? build(
            gridNavigation({
              cols: 48,
              rows: 48,
              cellSize: CELL,
              maxFlowFields: 3,
              areaOf: (col, row) => areaOf(map[row]![col]),
            }),
            undefined,
            budgets,
          )
        : build(
            meshNavigation({ source: meshSource(map), maxFlowFields: 3, maxPoints: 4096 }),
            undefined,
            budgets,
          );
    const start = () => {
      const s = create();
      const events: object[] = [];
      for (const type of [NavStatusChanged, NavPathChanged, NavWaypointReached, NavLinkEntered]) {
        s.app.onStepEvent(type, (ev: object) => void events.push({ name: type.name, ...ev }));
      }
      return { ...s, events };
    };
    const warm = start();
    const { app, world } = warm;
    const rng = createRng(6);
    const agents = Array.from({ length: 40 }, (_, i) =>
      spawnAgent(app, [rng() * 480, rng() * 480], { mode: i % 4 === 0 ? NAV_PATH : NAV_FLOW }),
    );
    spawnLink(app, at(4, 4), at(40, 40));
    const block = spawnCircle(app, at(24, 24), 12, { carve: true });
    const stepOf = (s: typeof warm, i: number) => {
      agents.forEach((e, k) => {
        // Two goals stand still, and one walks along the map.
        const goal: Point = k % 3 === 0 ? at(6, 40) : k % 3 === 1 ? at(40, 6) : [90 + 3 * i, 200];
        setDestination(s.world, e, ...goal);
      });
      if (i % 25 === 24) s.world.set(block, Transform2D, { x: 100 + 3 * i });
      s.app.step();
      return s.events.splice(0);
    };
    let unfinished = 0;
    let repeated = 0;
    for (let i = 0; i < 90; i++) {
      const before = world.snapshot();
      const events = stepOf(warm, i);
      const { nodes, flowNodes, waiting } = warm.nav.stats;
      // A mesh may need a few more nodes to come to a stop. When the obstacle has moved, the search at hand is repeated.
      if (i % 25 !== 0) expect(nodes).toBeLessThanOrEqual(backend === "grid" ? 40 : 60);
      expect(flowNodes).toBeLessThanOrEqual(90 + 2);
      if (waiting > 0) unfinished++;
      const cold = start();
      cold.world.restore(before);
      expect(stepOf(cold, i)).toEqual(events);
      // It does more than the warm one, but has the same nodes left for others.
      expect(cold.nav.stats.nodes).toBe(nodes);
      repeated += cold.nav.stats.repeated;
      expect(Buffer.from(cold.world.snapshot()).equals(world.snapshot())).toBe(true);
      // The warm one now knows more than the Arena says.
      world.restore(before);
      expect(stepOf(warm, i)).toEqual(events);
      expect(Buffer.from(cold.world.snapshot()).equals(world.snapshot())).toBe(true);
    }
    expect(unfinished).toBeGreaterThan(40);
    expect(repeated).toBeGreaterThan(0);
  });
}

for (const backend of ["grid", "mesh"]) {
  describe(`${backend}: what agents do does not depend on`, () => {
    const create = (map: readonly string[], searchBudget: number) =>
      build(
        backend === "grid"
          ? gridNavigation({
              cols: map[0]!.length,
              rows: map.length,
              cellSize: CELL,
              areaOf: (col, row) => areaOf(map[row]![col]),
            })
          : meshNavigation({ source: meshSource(map), maxPoints: 8192 }),
        undefined,
        { searchBudget },
      );

    test("edits beside a link that still carries the route", () => {
      const row = "...#".padEnd(129, ".");
      const { app, nav, world } = create([row, row, row], 1);
      spawnLink(app, at(2, 0), at(4, 0), { bidirectional: false, travelCost: 0 });
      const agent = spawnAgent(app, at(0, 0), { speed: 0 });
      setDestination(world, agent, ...at(7, 0));
      app.stepN(20);
      world.set(agent, NavAgent, { speed: 60 });
      const obstacle = spawnCircle(app, at(5, 2), 4, { carve: true });
      for (let i = 0; i < 80; i++) {
        if (i % 10 === 0) world.set(obstacle, NavObstacle, { carve: i % 20 === 0 });
        app.step();
        expect(nav.stats.nodes).toBe(0);
      }
      expect(status(app, agent)).toBe(NAV_ARRIVED);
    });

    test("which link closes on the far side of an impassable wall", () => {
      const row = "...#".padEnd(129, ".");
      const { app, nav, world } = create([row, row], 1);
      const link = spawnLink(app, at(6, 0), at(7, 0));
      spawnLink(app, at(6, 1), at(7, 1));
      const agent = spawnAgent(app, at(0, 0), { partial: false });
      setDestination(world, agent, ...at(7, 0));
      app.stepN(12);
      expect(status(app, agent)).toBe(NAV_UNREACHABLE);
      world.set(link, NavLink, { enabled: false });
      for (let i = 0; i < 20; i++) {
        app.step();
        expect(nav.stats.searches).toBe(0);
      }
    });

    for (const crossing of ["ground", "link"]) {
      test("who gets the first search after losing access to " + crossing, () => {
        const row = crossing === "ground" ? "...2...." : "...#....";
        const { app, nav, world } = create([row], 1);
        nav.areas.set(2, { layers: 2 });
        if (crossing === "link")
          spawnLink(app, at(2, 0), at(4, 0), { layers: 2, bidirectional: false });
        const agents = Array.from({ length: 2 }, () => {
          const e = spawnAgent(app, at(0, 0), { layers: 3, partial: false, speed: 0 });
          setDestination(world, e, ...at(7, 0));
          return e;
        });
        app.stepN(30);
        for (const e of agents) world.set(e, NavAgent, { speed: 1200 });
        app.step();
        for (const e of agents) {
          expect(pos(app, e).x).toBe(25);
          world.set(e, NavAgent, { layers: 1 });
        }
        app.stepN(20);
        for (const e of agents) {
          expect(pos(app, e).x).toBe(25);
          expect(status(app, e)).toBe(NAV_UNREACHABLE);
        }
      });
    }

    test("who gets the first search after a wall closes across their path", () => {
      const { app, nav, world } = create(["........", "........"], 1);
      const agents = Array.from({ length: 2 }, () => {
        const e = spawnAgent(app, at(0, 0), { partial: false, speed: 0 });
        setDestination(world, e, ...at(7, 0));
        return e;
      });
      app.stepN(16);
      for (const e of agents) world.set(e, NavAgent, { speed: 1200 });
      app.step();
      for (const e of agents) expect(pos(app, e).x).toBe(25);
      const mesh = app.tryGet(NavigationMesh);
      if (mesh) mesh.bake(meshSource(["...#....", "........"]));
      else app.get(NavigationGrid).grid.setWalkable(3, 0, false);
      app.step();
      expect(nav.stats.waiting).toBeGreaterThan(0);
      for (const e of agents) expect(pos(app, e).x).toBe(25);
      for (const e of agents) walk(app, e, 60);
    });

    test("other cells closing in the same block when a passage opens", () => {
      const row = "...#".padEnd(129, ".");
      const { app, nav, world } = create([row, row], 2);
      const agents = [true, false].map((partial) => {
        const e = spawnAgent(app, at(2, 0), { partial });
        setDestination(world, e, ...at(4, 0));
        return e;
      });
      app.stepN(30);
      for (const e of agents) expect(status(app, e)).toBe(NAV_UNREACHABLE);

      const mesh = app.tryGet(NavigationMesh);
      if (mesh) mesh.bake(meshSource([".".repeat(129), "...###".padEnd(129, ".")]));
      else {
        const { grid } = app.get(NavigationGrid);
        grid.setWalkable(3, 0, true);
        grid.setWalkable(4, 1, false);
        grid.setWalkable(5, 1, false);
      }
      const edited = world.snapshot();
      const resume = () => {
        for (let step = 0; step < 30; step++) {
          app.step();
          expect(nav.stats.nodes).toBeLessThanOrEqual(2);
        }
        for (const e of agents) expect(status(app, e)).toBe(NAV_ARRIVED);
        return world.stateHash();
      };
      const hash = resume();
      world.restore(edited);
      expect(nav.findPath(...at(2, 0), ...at(4, 0))?.cost).toBe(20);
      expect(resume()).toBe(hash);
    });

    test("a search that was begun on the map of a discarded branch", () => {
      let unfinished = 0;
      for (let seed = 1; seed <= 12; seed++) {
        const map = randomMap(seed, 40, 40, 0.2);
        const other = randomMap(seed + 100, 40, 40, 0.2);
        const budget = backend === "grid" ? 60 : 8;
        const s = create(map, budget);
        const free = s.nav.closestPoint(...at(2, 2))!;
        const e = spawnAgent(s.app, [free.x, free.y]);
        s.app.step();
        const before = s.world.snapshot();
        const go = () => {
          setDestination(s.world, e, ...at(37, 37));
          s.app.step();
          return s.nav.stats.searches === 0;
        };
        if (!go()) continue;
        const real = s.world.snapshot();
        s.world.restore(before);
        if (backend === "mesh") s.app.get(NavigationMesh).bake(meshSource(other));
        else s.app.get(NavigationGrid).grid.fill((c, r) => areaOf(other[r]![c]));
        if (!go()) continue;
        unfinished++;
        s.world.restore(real);
        const cold = create(map, budget);
        cold.world.restore(real);
        for (let i = 0; i < 60; i++) {
          s.app.step();
          cold.app.step();
          expect(s.world.stateHash()).toBe(cold.world.stateHash());
        }
      }
      expect(unfinished).toBeGreaterThan(3);
    });

    test("where they are stored, when there are not enough nodes for all", () => {
      const play = (order: readonly number[]) => {
        const s = create(randomMap(2, 40, 40, 0.15), backend === "grid" ? 60 : 8);
        const agents = [10, 20, 30].map((row) => {
          const e = s.world.spawn();
          const free = s.nav.closestPoint(...at(2, row))!;
          addTransform(s.world, e, { x: free.x, y: free.y });
          return e;
        });
        for (const i of order) s.world.add(agents[i]!, NavAgent, { speed: 60 });
        for (const e of agents) setDestination(s.world, e, ...at(37, 20));
        s.app.stepN(30);
        return agents.map((e) => pos(s.app, e));
      };
      expect(play([2, 1, 0])).toEqual(play([0, 1, 2]));
    });
  });
}

type Point2 = { x: number; y: number };

/** Agents with a radius need a mesh baked for it. */
function createWide(backend: string, map: readonly string[]) {
  return backend === "grid" ? grid(map) : mesh(meshSource(map), {}, { agentRadii: [4] });
}

/** Two corridors between two halls; those in the upper half of the left hall go through the upper one. */
const CORRIDORS = Array.from({ length: 24 }, (_, row) =>
  Array.from({ length: 60 }, (_, col) =>
    col >= 20 && col < 40 && row !== 4 && row !== 19 ? "#" : ".",
  ).join(""),
);

for (const [backend, create] of Object.entries(BACKENDS)) {
  describe(`${backend} searches of many agents`, () => {
    /** Agents on the left walk to the right, at the same height. */
    const crowd = (count: number) => {
      const { app, nav, world } = create(CORRIDORS);
      const rng = createRng(4);
      const agents = Array.from({ length: count }, (_, i) => {
        const y = i % 2 === 0 ? 10 + rng() * 70 : 160 + rng() * 70;
        const e = spawnAgent(app, [5 + rng() * 90, y], { speed: 30 });
        setDestination(world, e, 505 + rng() * 90, y);
        return e;
      });
      return { app, nav, world, agents };
    };
    const pathless = (app: App, agents: readonly EntityId[]) =>
      agents.filter((e) => app.world.getField(e, NavAgent, "pathNone")).length;

    test("a step stops searching when its nodes are used up, and everyone gets a turn", () => {
      const { app, nav, world, agents } = crowd(300);
      const [x, y] = at(0, 0);
      let nodes = 0;
      let steps = 0;
      let largest = 0;
      const hashes: number[] = [];
      let snap = world.snapshot();
      while (pathless(app, agents) > 0) {
        app.step();
        expect(nav.stats.searches).toBeGreaterThan(0);
        nodes += nav.stats.nodes;
        largest = Math.max(largest, nav.stats.nodes);
        hashes.push(world.stateHash());
        if (++steps === 1) snap = world.snapshot();
      }
      // One search goes over the budget, by less than all cells of the map.
      expect(largest).toBeLessThan(2000 + CORRIDORS.length * 60);
      expect(steps).toBeGreaterThan(2);
      expect(steps).toBeLessThanOrEqual(Math.ceil(nodes / 2000));
      world.restore(snap);
      nav.findPath(x, y, 500, 100);
      for (let i = 1; i < steps; i++) {
        app.step();
        expect(world.stateHash()).toBe(hashes[i] as number);
      }
    });

    test("an agent on its way to an expensive link turns round when a cheaper way opens", () => {
      const wall = Array.from({ length: 24 }, () => ".".repeat(20) + "#" + ".".repeat(19));
      const { app, world } = create(wall);
      spawnLink(app, at(19, 2), at(21, 2), { enterCost: 2000 });
      const e = spawnAgent(app, at(0, 2), { speed: 30 });
      setDestination(world, e, ...at(39, 2));
      app.stepN(5);
      let entered = 0;
      app.onStepEvent(NavLinkEntered, () => entered++);
      const mesh = app.tryGet(NavigationMesh);
      if (mesh) mesh.bake(meshSource(wall.with(20, ".".repeat(40))));
      else app.get(NavigationGrid).grid.setWalkable(20, 20, true);
      walk(app, e, 2000);
      expect(entered).toBe(0);
    });

    test("after a change, only agents whose way is closed search at once, and others when theirs may be shorter", () => {
      const { app, nav, world, agents } = crowd(100);
      while (pathless(app, agents) > 0) app.step();
      for (let i = 0; i < 20; i++) app.step();
      const searches = (steps: number) => {
        let sum = 0;
        for (let i = 0; i < steps; i++) {
          app.step();
          sum += nav.stats.searches;
        }
        return sum;
      };
      expect(searches(5)).toBe(0);
      // In the middle of the right hall, where nobody walks.
      const [x, y] = at(45, 12);
      spawnCircle(app, [x, y], 4, { carve: true });
      expect(searches(20)).toBe(0);
      const goesUp = (e: EntityId) => world.getField(e, Transform2D, "y") < 120;
      const up = agents.filter(goesUp).length;
      const plug = spawnCircle(app, at(30, 4), 12, { carve: true });
      let most = 0;
      let sum = 0;
      while (sum < up) {
        app.step();
        most = Math.max(most, nav.stats.nodes);
        sum += nav.stats.searches;
      }
      expect(sum).toBe(up);
      expect(searches(5)).toBe(0);
      world.destroyImmediate(plug);
      app.step();
      expect(nav.stats.searches).toBeLessThan(up);
      expect(searches(12)).toBeGreaterThanOrEqual(up);
      const e = agents.find(goesUp) as EntityId;
      const { x: ex, y: ey } = pos(app, e);
      const { goalX, goalY } = world.get(e, NavAgent);
      const { cornerX, cornerY } = world.get(e, NavAgent);
      const path = nav.findPath(ex, ey, goalX, goalY)!;
      expect([cornerX[0], cornerY[0]]).toEqual([path.points[0]!.x, path.points[0]!.y]);
    });
  });
}

describe("a large grid, where paths follow a route over gates", () => {
  const SIZE = 256;
  /** Random walls, and one across the map with a few doors. */
  const map = (doors: number[]) =>
    randomMap(4, SIZE, SIZE, 0.28).map((line, row) =>
      Math.abs(row - 100) > 2
        ? line
        : Array.from(line, (c, col) => {
            if (doors.some((door) => Math.abs(door - col) < 2)) return ".";
            return row === 100 ? "#" : c;
          }).join(""),
    );
  const exact = { maxCost: 1e9 };

  test("finds a way where there is one, and hardly a longer one than the best", () => {
    const { app, nav, grid: cells } = grid(map([40, 210]));
    const rng = createRng(8);
    const spot = (): Point => [rng() * SIZE * CELL, rng() * SIZE * CELL];
    let [ways, closed, longer] = [0, 0, 0];
    for (let round = 0; round < 4; round++) {
      if (round === 1) spawnLink(app, at(60, 60), at(200, 190), { travelCost: 0.3, snap: 50 });
      // In the end, only the link leads through the wall.
      if (round === 2)
        for (const door of [40, 210]) {
          for (let col = door - 1; col <= door + 1; col++) cells.setWalkable(col, 100, false);
        }
      if (round === 3)
        for (let i = 0; i < 300; i++) cells.setWalkable(i % 256, (i * 37) % 99, true);
      for (let i = 0; i < 60; i++) {
        const [from, to] = [spot(), spot()];
        const options = { radius: i % 3 === 0 ? 0.8 * CELL : 4 };
        const best = nav.findPath(...from, ...to, { ...options, ...exact });
        const found = nav.findPath(...from, ...to, options);
        expect(found === null).toBe(best === null);
        if (found === null || best === null) {
          closed++;
          continue;
        }
        ways++;
        longer += found.cost / best.cost - 1;
        expect(found.cost).toBeLessThanOrEqual(1.15 * best.cost + 1e-6);
      }
    }
    expect(ways).toBeGreaterThan(50);
    expect(closed).toBeGreaterThan(20);
    expect(longer / ways).toBeLessThan(0.005);
  });

  test("a short way around a wall is on the right side of it", () => {
    const { nav, grid: cells } = grid(Array.from({ length: SIZE }, () => ".".repeat(SIZE)));
    for (let col = 102; col <= 119; col++) cells.setWalkable(col, 111, false);
    for (let col = 100; col < 122; col++) {
      const way = [...at(col, 106), ...at(col + 8, 116)] as const;
      const best = nav.findPath(...way, { radius: 4, ...exact })!;
      expect(nav.findPath(...way, { radius: 4 })!.cost).toBeLessThanOrEqual(1.15 * best.cost);
    }
  });

  test("without a way, a partial path ends where A* alone would end", () => {
    const { nav } = grid(map([]));
    const [from, to] = [at(30, 60), at(200, 180)];
    const options = { radius: 4, partial: true };
    const end = (more: object) => nav.findPath(...from, ...to, { ...options, ...more })!;
    expect(end({}).partial).toBe(true);
    expect(end({})).toEqual(end(exact));
  });

  test("an edit only computes the blocks it touches", () => {
    const { app, nav, grid: cells } = grid(map([40, 210]));
    const { device } = app.get(NavigationInternals);
    const find = () => {
      const before = device.built;
      expect(nav.findPath(...at(20, 26), ...at(195, 195), { radius: 4 })).not.toBeNull();
      return device.built - before;
    };
    expect(find()).toBeGreaterThan(20);
    expect(find()).toBe(0);
    const toggle = (col: number, row: number) =>
      cells.setWalkable(col, row, !cells.isWalkable(col, row));
    // Inside the block of the start, and next to one of its neighbours.
    toggle(27, 25);
    expect(find()).toBe(1);
    toggle(31, 24);
    expect(find()).toBe(2);
  });

  test("a replay with nothing cached does the same", () => {
    const lines = map([40, 210]);
    const create = () =>
      build(
        gridNavigation({
          cols: SIZE,
          rows: SIZE,
          cellSize: CELL,
          areaOf: (col, row) => areaOf(lines[row]![col]),
        }),
        undefined,
        { searchBudget: 700 },
      );
    const warm = create();
    const rng = createRng(6);
    const spot = (): Point => [rng() * SIZE * CELL, rng() * SIZE * CELL];
    for (let i = 0; i < 30; i++)
      setDestination(warm.world, spawnAgent(warm.app, spot()), ...spot());
    const step = (s: typeof warm, i: number) => {
      if (i % 7 === 6) {
        const { grid: cells } = s.app.get(NavigationGrid);
        cells.setWalkable(30 * (i % 8), 90, !cells.isWalkable(30 * (i % 8), 90));
      }
      s.app.step();
    };
    for (let i = 0; i < 40; i++) {
      const before = warm.world.snapshot();
      step(warm, i);
      if (i % 4 !== 2) continue;
      const cold = create();
      cold.world.restore(before);
      step(cold, i);
      expect(Buffer.from(cold.world.snapshot()).equals(warm.world.snapshot())).toBe(true);
      warm.world.restore(before);
      step(warm, i);
      expect(Buffer.from(cold.world.snapshot()).equals(warm.world.snapshot())).toBe(true);
    }
  });
});

test("an agent gets past one that stands close to a wall, one that stands idle in a narrow way, and one that has arrived and need not give way", () => {
  const near = build(gridNavigation({ cols: 40, rows: 20, cellSize: CELL }));
  const idle = spawnAgent(near.app, [200, 192.5], { radius: 4 });
  near.world.add(idle, NavAvoidance);
  const corridor = mesh({ polygons: [{ points: rect(0, 0, 600, 30) }] }, {}, { agentRadii: [4] });
  const walker = (app: App, from: Point, to: Point, priority = 0) => {
    const e = spawnAgent(app, from, { radius: 4, speed: 60, stopDistance: 6 });
    app.world.add(e, NavAvoidance, { priority });
    setDestination(app.world, e, ...to);
    return e;
  };
  for (const seed of [7, 10, 11, 12, 27]) {
    const rng = createRng(seed);
    const y = () => 6 + rng() * 18;
    const pair = [
      walker(corridor.app, [20, y()], [580, y()], 5),
      walker(corridor.app, [580, y()], [20, y()]),
    ];
    corridor.app.stepN(1200);
    for (const e of pair) {
      expect(corridor.world.getField(e, NavAgent, "status")).toBe(NAV_ARRIVED);
      corridor.world.destroyImmediate(e);
    }
  }
  const e = walker(near.app, [40, 192], [360, 192]);
  near.app.stepN(1200);
  expect(near.world.getField(e, NavAgent, "status")).toBe(NAV_ARRIVED);
  // Too narrow to pass by: the idle one gives way into the room behind it, and then stands still again.
  const narrow = mesh(
    { polygons: [{ points: [0, 0, 600, 0, 600, 200, 400, 200, 400, 20, 0, 20] }] },
    {},
    { agentRadii: [4] },
  );
  const blocker = spawnAgent(narrow.app, [200, 10], { radius: 4, speed: 60 });
  narrow.world.add(blocker, NavAvoidance);
  const through = walker(narrow.app, [20, 10], [550, 150]);
  let closest = Infinity;
  for (let i = 0; i < 1200; i++) {
    narrow.app.step();
    const [p, q] = [through, blocker].map((e) => narrow.world.get(e, Transform2D));
    closest = Math.min(closest, Math.hypot(p!.x - q!.x, p!.y - q!.y));
  }
  expect(narrow.world.getField(through, NavAgent, "status")).toBe(NAV_ARRIVED);
  // It squeezes past, but does not walk through.
  expect(closest).toBeGreaterThan(6);
  expect(narrow.world.get(blocker, NavAgent)).toMatchObject({ status: NAV_IDLE, vx: 0, vy: 0 });
});

describe("two groups swap rooms through a way for one", () => {
  for (const backend of ["grid", "mesh"] as const) {
    for (const passage of Object.keys(PASSAGES) as (keyof typeof PASSAGES)[]) {
      test(`${backend}, ${passage}: all arrive, whatever order they were created in`, () => {
        for (const seed of [1, 2]) {
          for (const shuffled of [false, true]) {
            const result = swapRooms({ backend, passage, count: 15, seed, shuffled });
            expect(result.arrived).toBe(30);
            expect(result.closest).toBeGreaterThan(0.8);
          }
          const agent = { acceleration: 300, turnRate: 12, slowRadius: 20 };
          expect(swapRooms({ backend, passage, count: 15, seed, agent }).arrived).toBe(30);
        }
      });
    }
  }
});

test("capacity makes room for more agents than by default", () => {
  const backend = gridNavigation({ cols: 40, rows: 40, cellSize: 10 });
  const create = (agents?: number) =>
    buildTestApp(
      createApp({ rollback: true })
        .use(transformPlugin)
        .use(navigationPlugin({ backend, capacity: { agents } })),
    );
  const fill = (app: App) => {
    let last = spawnAgent(app, [5, 5]);
    for (let i = 1; i < 1500; i++) last = spawnAgent(app, [5, 5]);
    return last;
  };
  expect(() => fill(create())).toThrow(/NavAgent.*capacity/);
  const app = create(1500);
  const last = fill(app);
  setDestination(app.world, last, 95, 5);
  walk(app, last);
  expect(pos(app, last).x).toBeCloseTo(95, 6);
  expect(() => create(70_000)).toThrow(/capacity\.agents.*70000/);
});

test("a graph finds the cheapest way over open points and one-way connections", () => {
  // Two ways from 0 to 3: over 1, and the longer one over 2.
  const points = [
    { x: 0, y: 0 },
    { x: 10, y: 5 },
    { x: 10, y: -20 },
    { x: 20, y: 0 },
  ];
  const graph = new NavGraph({
    points,
    edges: [
      { from: 0, to: 1 },
      { from: 1, to: 3, oneWay: true },
      { from: 0, to: 2 },
      { from: 2, to: 3 },
    ],
  });
  expect(graph.findPath(0, 3)).toEqual([0, 1, 3]);
  expect(graph.findPath(3, 0)).toEqual([3, 2, 0]);
  expect(graph.findPath(0, 3, (p) => (p === 1 ? 5 : 1))).toEqual([0, 2, 3]);
  expect(graph.findPath(3, 0, (p) => (p === 2 ? Infinity : 1))).toBeNull();
  expect(graph.closestPoint(9, 1)).toBe(1);
  expect(graph.closestPoint(9, 1, (p) => p !== 1)).toBe(0);
});

test("a graph chooses the cheapest reachable station with the current point weights", () => {
  const graph = new NavGraph({
    points: [
      { x: 0, y: 0 },
      { x: 1, y: 0 },
      { x: 0, y: 2 },
      { x: 0, y: 3 },
    ],
    edges: [
      { from: 0, to: 1 },
      { from: 0, to: 2, oneWay: true },
      { from: 2, to: 3 },
    ],
  });
  const stations = [1, 3] as const;
  const weights = [1, 4, 1, 1];
  const cost = (point: number) => weights[point]!;
  expect(graph.findPathToAny(0, stations, cost)).toEqual([0, 2, 3]);
  weights[2] = Infinity;
  expect(graph.findPathToAny(0, stations, cost)).toEqual([0, 1]);
  weights[2] = 1;
  expect(graph.findPathToAny(0, stations, cost)).toEqual([0, 2, 3]);
  expect(graph.findPathToAny(3, [1, 0])).toBeNull();
  expect(graph.findPath(0, 3)).toEqual([0, 2, 3]);
});

test("a graph follows the fixed route when only one distinct station is offered", () => {
  // Both routes cost four. The fixed-goal search prefers the longer first leg.
  const graph = new NavGraph({
    points: [0, 1, 3, 4].map((x) => ({ x, y: 0 })),
    edges: [
      { from: 0, to: 1 },
      { from: 0, to: 2 },
      { from: 1, to: 3 },
      { from: 2, to: 3 },
    ],
  });
  const fixed = graph.findPath(0, 3);
  expect(fixed).toEqual([0, 2, 3]);
  expect(graph.findPathToAny(0, [3])).toEqual(fixed);
  expect(graph.findPathToAny(0, [3, 3])).toEqual(fixed);
});

test("a graph resolves equal goal costs by point index, including zero-length links", () => {
  const graph = new NavGraph({
    points: [
      { x: 0, y: 0 },
      { x: 2, y: 0 },
      { x: 2, y: 0 },
      { x: 0, y: 2 },
    ],
    edges: [
      { from: 0, to: 3 },
      { from: 0, to: 2 },
      { from: 2, to: 1 },
    ],
  });
  expect(graph.findPathToAny(0, [3, 2])).toEqual([0, 2]);
  expect(graph.findPathToAny(0, [3, 2, 1, 2])).toEqual([0, 2, 1]);
  expect(graph.findPathToAny(0, [1, 2, 3])).toEqual([0, 2, 1]);
  expect(graph.findPathToAny(2, [1, 2], (p) => (p === 2 ? Infinity : 1))).toEqual([2]);
  expect(graph.findPathToAny(2, [1, 3], (p) => (p === 1 ? Infinity : 1))).toEqual([2, 0, 3]);
});

test("a graph distinguishes invalid input from an empty or unreachable goal set", () => {
  const graph = new NavGraph({
    points: [
      { x: 0, y: 0 },
      { x: 1, y: 0 },
      { x: 2, y: 0 },
    ],
    edges: [
      { from: 0, to: 1 },
      { from: 1, to: 2 },
    ],
  });
  expect(graph.findPathToAny(0, [])).toBeNull();
  expect(graph.findPathToAny(0, [1, 2], () => Infinity)).toBeNull();
  expect(() => graph.findPathToAny(-1, [])).toThrow(/start -1/);
  expect(() => graph.findPathToAny(0, [0, 3])).toThrow(/goal 3/);
  expect(() => graph.findPathToAny(0, [1], () => NaN)).toThrow(/point 1.*weight/);
  expect(graph.findPathToAny(0, [2])).toEqual([0, 1, 2]);
});

describe("grid path costs", () => {
  test("an agent walking around a corner never takes a round trip through a nearby link", () => {
    const from = at(3, 0);
    const to = at(2, 2);
    const a: Point = [29, 9];
    const b: Point = [1, 1];
    for (const { bidirectional, enterCost } of [
      { bidirectional: true, enterCost: 0 },
      { bidirectional: true, enterCost: 2 },
      { bidirectional: false, enterCost: 0 },
    ]) {
      const { app, nav, world } = grid(["....", "...#", "...."]);
      const walking = nav.findPath(...from, ...to);
      const options = { bidirectional, travelCost: 0, enterCost };
      spawnLink(app, a, b, options);
      if (!bidirectional) spawnLink(app, b, a, options);
      const entered: EntityId[] = [];
      app.onStepEvent(NavLinkEntered, (event) => entered.push(event.link));
      const e = spawnAgent(app, from);
      setDestination(world, e, ...to);
      walk(app, e, 100);
      expect(entered).toEqual([]);
      expect(nav.findPath(...from, ...to)).toEqual(walking);
    }
  });

  test("a cycle back to an entrance cannot displace an affordable walk after a link", () => {
    const { app, nav } = grid(["....2", ".####", "###.."], { 2: { cost: 2 } }, { cellSize: 1 });
    const oneWay = { travelCost: 0, bidirectional: false };
    const trip = [0.9, 1.5, 4.9, 0.9] as const;
    const first = spawnLink(app, [0.9, 1.5], [0.9, 0.9], oneWay);
    spawnLink(app, [2.5, 0.5], [4.5, 2.9], oneWay);
    spawnLink(app, [4.5, 2.9], [3.1, 2.5], oneWay);
    spawnLink(app, [3.1, 2.5], [2.5, 0.5], oneWay);
    // After the first crossing, walk 3.1 on normal ground and 0.9 on double-cost ground.
    const path = nav.findPath(...trip);
    expect(path?.cost).toBeCloseTo(4.9, 8);
    expect(path?.points.flatMap((p) => (p.link ? [p.link] : []))).toEqual([first]);
    expect(nav.findPath(...trip, { maxCost: 4.9 })).toEqual(path);
    const search = nav.beginReachability(...trip, 4.9);
    expect(search.advance(1)).toBeUndefined();
    expect(search.advance(32)).toBe(true);
    expect(nav.beginReachability(...trip, 4.89).advance(32)).toBe(false);
  });

  test("a cheaper arrival that would have to double back leaves a legal transfer available", () => {
    const from = at(3, 0);
    const to = at(2, 2);
    const near: Point = [29, 9];
    const far: Point = [1, 1];
    const oneWay = { bidirectional: false, travelCost: 0 };
    for (const transfer of [0, 0.1]) {
      const { app, nav, world } = grid(["....", "...#", "...."]);
      const first = spawnLink(app, from, far, { ...oneWay, enterCost: 8 });
      const route = [first];
      // Walking to the near end and crossing costs less than 8, but rules out returning there.
      if (transfer === 0) route.push(spawnLink(app, far, near, { travelCost: 0 }));
      else {
        spawnLink(app, near, far, oneWay);
        route.push(spawnLink(app, [1 + transfer, 1], [1, 25], oneWay));
        route.push(spawnLink(app, [1, 25], near, oneWay));
      }
      const path = nav.findPath(...from, ...to, { maxCost: 25 });
      expect(path?.cost).toBeCloseTo(8 + transfer + Math.hypot(4, 16), 8);
      expect(nav.findPath(...from, ...to)).toEqual(path);
      expect(nav.beginReachability(...from, ...to, 25).advance(32)).toBe(true);
      const entered: EntityId[] = [];
      app.onStepEvent(NavLinkEntered, (event) => entered.push(event.link));
      const e = spawnAgent(app, from);
      setDestination(world, e, ...to);
      walk(app, e, 100);
      expect(entered).toEqual(route);
    }
  });

  test("arrivals at the same exit compete on the smoothed cost between crossings", () => {
    const { app, nav } = grid([".#....#..."]);
    const oneWay = { travelCost: 0, bidirectional: false };
    const first = spawnLink(app, at(0, 0), [27.5, 7.5], oneWay);
    const second = spawnLink(app, [57.5, 7.5], at(7, 0), oneWay);
    spawnLink(app, at(0, 0), at(7, 0), { ...oneWay, enterCost: 30.5 });
    const trip = [...at(0, 0), ...at(9, 0)] as const;
    const path = nav.findPath(...trip);
    expect(path?.cost).toBe(50);
    expect(path?.points.map((p) => p.link)).toEqual([null, first, null, second, null]);
    expect(nav.findPath(...trip, { maxCost: 50 })).toEqual(path);
    expect(nav.beginReachability(...trip, 50).advance(20)).toBe(true);
  });

  test("the cost of a clear weighted segment is independent of a distant entrance", () => {
    const { app, nav } = grid(["..2..", ".#...", "....."], { 2: { cost: 5 } }, { cellSize: 1 });
    const trip = [0.1, 0.5, 2.5, 1.1] as const;
    const walking = nav.findPath(...trip);
    spawnLink(app, [4.1, 0.5], [4.1, 1.5], { travelCost: 0 });
    expect(nav.findPath(...trip)).toEqual(walking);
    expect(nav.findPath(...trip, { maxCost: 2.9 })?.cost).toBeCloseTo(2.886174, 6);
    expect(nav.beginReachability(...trip, 2.9).advance(16)).toBe(true);
  });

  test("an affordable crossing settles before exhausting the ground on this side of the wall", () => {
    const { app, nav } = build(
      gridNavigation({
        cols: 256,
        rows: 256,
        cellSize: CELL,
        areaOf: (col) => col !== 128,
      }),
    );
    const from = at(127, 128);
    const to = at(129, 128);
    const bridge = spawnLink(app, from, to, { travelCost: 0, bidirectional: false });
    const search = nav.beginReachability(...from, ...to, 5000);
    expect(search.advance(1)).toBeUndefined();
    expect(search.advance(2)).toBe(true);
    app.world.set(bridge, NavLink, { travelCost: 1 });
    expect(nav.beginReachability(...from, ...to, 5000).advance(2)).toBe(true);
    app.world.set(bridge, NavLink, { enterCost: CELL });
    expect(nav.beginReachability(...from, ...to, 5000).advance(32)).toBe(true);
    app.world.set(bridge, NavLink, { travelCost: 0, enterCost: 0 });
    spawnLink(app, at(0, 0), at(255, 0), { travelCost: 0 });
    expect(nav.beginReachability(...from, ...to, 5000).advance(2)).toBe(true);
  });

  test("only the budget left after a toll can expand the walk from a remote exit", () => {
    const { app, nav } = build(
      gridNavigation({
        cols: 128,
        rows: 128,
        cellSize: 1,
        areaOf: (col, row) => (col < 2 ? row === 0 : col !== 2 && col !== 126),
      }),
    );
    spawnLink(app, [0.5, 0.5], [125.5, 0.5], {
      bidirectional: false,
      travelCost: 0,
      enterCost: 254,
    });
    const search = nav.beginReachability(0.5, 0.5, 127.5, 0.5, 256);
    expect(search.advance(32)).toBe(false);
  });

  test("a row of free two-way crossings and an expensive last walk fit one search budget", () => {
    const {
      app,
      nav,
      grid: cells,
    } = grid([".".repeat(48) + "22222."], { 2: { cost: 5 } }, { cellSize: 1 });
    for (let x = 0.5; x < 48; x += 3) spawnLink(app, [x, 0.5], [x + 2, 0.5], { travelCost: 0 });
    const trip = [0.5, 0.5, 53.5, 0.5] as const;
    expect(nav.beginReachability(...trip, 41).advance(2000)).toBe(true);
    expect(nav.beginReachability(...trip, 40.9).advance(2000)).toBe(false);
    cells.setWalkable(48, 0, false);
    expect(nav.beginReachability(...trip, 80).advance(128)).toBe(false);
  });

  test("a partial walk spends its budget even when it could pay the toll alone", () => {
    const { app, nav } = grid([".........."], undefined, { cellSize: 1 });
    const link = spawnLink(app, [1.5, 0.5], [9.5, 0.5], {
      bidirectional: false,
      travelCost: 0,
      enterCost: 2,
    });
    const walk = (maxCost: number) => nav.findPath(0.5, 0.5, 9.5, 0.5, { maxCost, partial: true })!;
    for (const budget of [1.99, 2, 2.99]) {
      const path = walk(budget);
      expect(path.partial).toBe(true);
      expect(path.points).toEqual([
        { x: expect.closeTo(0.5 + budget, 6), y: 0.5, floor: 0, link: null },
      ]);
    }
    expect(walk(3).points.map((p) => p.link)).toContain(link);
  });

  test("a partial walk around a corner beats a visible finish beyond the budget of a link", () => {
    const { app, nav } = grid(["......#.............", ".".repeat(20)], undefined, { cellSize: 1 });
    const from: Point = [5.5, 0.5];
    const find = () => nav.findPath(...from, 15.5, 1.5, { partial: true, maxCost: 5 })!;
    const walking = find();
    expect(walking.partial).toBe(true);
    expect(walking.cost).toBeCloseTo(5, 6);
    expect(walking.points.at(-1)!.x).toBeGreaterThan(9);
    const link = spawnLink(app, from, [0.5, 1.5], { bidirectional: false, travelCost: 0 });
    expect(find()).toEqual(walking);
    app.world.set(link, NavLink, { endX: 5.5, enterCost: 4.9, bidirectional: true });
    expect(find()).toEqual(walking);
  });

  test("an isolated goal keeps the affordable walk from each side of a crossing", () => {
    const { app, nav } = grid(["..#.", "##..", "...."], undefined, { cellSize: 1 });
    const trip = [3.5, 0.5, 0.5, 0.5] as const;
    const options = { partial: true, maxCost: 2 };
    const walking = nav.findPath(...trip, options)!;
    spawnLink(app, [3.5, 0.5], [2.5, 1.5], { bidirectional: false, enterCost: 0.5, travelCost: 0 });
    const withLink = nav.findPath(...trip, options)!;
    const goal = { x: 0.5, y: 0.5 };
    expect(withLink.partial).toBe(true);
    expect(withLink.cost).toBeLessThanOrEqual(2);
    expect(gap(withLink.points.at(-1)!, goal)).toBeLessThanOrEqual(
      gap(walking.points.at(-1)!, goal),
    );
  });

  test("a cheaper arrival at the same exit can still approach the near side of a wall", () => {
    const { app, nav } = grid(["...#.", "##.##", "...#."], undefined, { cellSize: 1 });
    const from: Point = [4.5, 2.5];
    const exit: Point = [1.5, 2.5];
    const find = () => nav.findPath(...from, 0.5, 0.5, { partial: true, maxCost: 1.5 })!;
    const oneWay = { bidirectional: false, travelCost: 0 };
    spawnLink(app, from, exit, { ...oneWay, enterCost: 0.5 });
    const paid = find();
    const free = spawnLink(app, from, exit, oneWay);
    const path = find();
    expect(path.points.map((p) => p.link)).toContain(free);
    const goal = { x: 0.5, y: 0.5 };
    expect(gap(path.points.at(-1)!, goal)).toBeLessThanOrEqual(gap(paid.points.at(-1)!, goal));
    expect(path.points.at(-1)!.y).toBeCloseTo(2, 2);
  });

  test("a partial crossing chain pays both tolls and the walk before entering mud", () => {
    const { app, nav, world } = grid([".#.#.2.", ".#.#..."], { 2: { cost: 5 } }, { cellSize: 1 });
    const oneWay = { bidirectional: false, travelCost: 0 };
    const a = spawnLink(app, [0.5, 0.5], [2.5, 0.5], { ...oneWay, enterCost: 0.25 });
    const b = spawnLink(app, [2.5, 1.5], [4.5, 0.5], { ...oneWay, enterCost: 0.75 });
    const trip = [0.5, 0.5, 6.5, 0.5] as const;
    const find = () => nav.findPath(...trip, { partial: true, maxCost: 3 })!;
    const snapshot = world.snapshot();
    const path = find();
    expect(path.partial).toBe(true);
    expect(path.cost).toBeCloseTo(3, 6);
    expect(path.points.map((p) => p.link)).toEqual([null, a, null, b, null]);
    expect(path.points.at(-1)).toEqual({ x: expect.closeTo(5.1, 6), y: 0.5, floor: 0, link: null });
    const search = nav.beginReachability(...trip, 3);
    expect(search.advance(1)).toBeUndefined();
    expect(search.advance(32)).toBe(false);
    world.set(b, NavLink, { enabled: false });
    expect(find().points.at(-1)!.x).toBeLessThan(3);
    world.restore(snapshot);
    expect(find()).toEqual(path);
  });

  test("a partial walk takes a link when the approach and toll use the exact budget", () => {
    const { app, nav } = grid(["..#..."], undefined, { cellSize: 1 });
    const link = spawnLink(app, [1.25, 0.5], [3.5, 0.5], { enterCost: 0.08, travelCost: 0 });
    const path = nav.findPath(0.5, 0.5, 5.5, 0.5, { partial: true, maxCost: 0.83 });
    expect(path?.points).toEqual([
      { x: 1.25, y: 0.5, floor: 0, link: null },
      { x: 3.5, y: 0.5, floor: 0, link },
    ]);
  });

  test("the approach to a link pays for the smoothed walk around a wall", () => {
    const { app, nav } = grid(["..........", "..#......."], undefined, { cellSize: 1 });
    spawnLink(app, [4.5, 1.5], [9.5, 1.5], { bidirectional: false, travelCost: 0, enterCost: 2 });
    const path = nav.findPath(0.5, 1.5, 9.5, 1.5, { maxCost: 6, partial: true })!;
    expect(path.cost).toBeCloseTo(6, 6);
    expect(path.points.at(-1)!.x).toBeGreaterThan(5);
    expect(nav.beginReachability(0.5, 1.5, 9.5, 1.5, 6.48).advance(40)).toBe(true);
  });

  test("a free shortcut reached from weighted ground gives a finite path", () => {
    const { app, nav } = grid([".....2"], { 2: { cost: 2.5 } }, { cellSize: 1 });
    spawnLink(app, [2.75, 0.5], [1.85, 0.5], { travelCost: 0, bidirectional: false });
    const path = nav.findPath(5.15, 0.5, 0.01, 0.5, { maxCost: 5 });
    expect(path?.cost).toBeCloseTo(4.465, 6);
  });

  test("connections landing in one cell include the walk from each exit", () => {
    const { app, nav } = grid(["..#....."], undefined, { cellSize: 1 });
    spawnLink(app, [0.9, 0.5], [4.1, 0.5], { travelCost: 0, bidirectional: false });
    const near = spawnLink(app, [0.9, 0.5], [4.9, 0.5], {
      travelCost: 0,
      enterCost: 0.1,
      bidirectional: false,
    });
    const path = nav.findPath(0.9, 0.5, 7.1, 0.5, { maxCost: 2.31 });
    expect(path?.cost).toBeCloseTo(2.3, 6);
    expect(path?.points.map((point) => point.link)).toContain(near);
  });

  test("a zero-cost transfer can finish inside the arrival cell", () => {
    const { app, nav } = grid([".#."], undefined, { cellSize: 1 });
    const oneWay = { travelCost: 0, bidirectional: false };
    spawnLink(app, [0.5, 0.5], [2.1, 0.5], oneWay);
    spawnLink(app, [2.1, 0.5], [2.9, 0.5], oneWay);
    expect(nav.beginReachability(0.5, 0.5, 2.9, 0.5, 0).advance(8)).toBe(true);
    expect(nav.beginReachability(2.1, 0.5, 2.9, 0.5, 0).advance(8)).toBe(true);
    expect(nav.beginReachability(2.9, 0.5, 2.1, 0.5, 0).advance(8)).toBe(false);
  });

  test("a cheap link cannot displace a shorter walk near a cell edge", () => {
    const { app, nav } = build(gridNavigation({ cols: 256, rows: 256, cellSize: 1 }));
    const link = spawnLink(app, [0.5, 0.5], [1.5, 0.5], { bidirectional: false, travelCost: 0 });
    for (const [startX, endX] of [
      [0.5, 1.5],
      [0.9, 1.9],
      [0.8, 1.3],
    ] as const) {
      app.world.set(link, NavLink, { startX, endX });
      const path = nav.findPath(0.9, 0.5, 1.1, 0.5, { maxCost: 0.25 });
      expect(path?.cost).toBeCloseTo(0.2, 6);
      expect(nav.findPath(0.9, 0.5, 1.1, 0.5)).toEqual(path);
      expect(nav.beginReachability(0.9, 0.5, 1.1, 0.5, 0.25).advance(2)).toBe(true);
    }
    app.world.set(link, NavLink, { startX: 0.9, endX: 1.1 });
    expect(nav.beginReachability(0.9, 0.5, 1.1, 0.5, 0).advance(2)).toBe(true);
  });

  test("even a small toll change invalidates a pending reachability query", () => {
    const { app, nav, world } = grid([".#."]);
    const from = at(0, 0);
    const to = at(2, 0);
    const link = spawnLink(app, from, to, { travelCost: 0, enterCost: 0.01 });
    const version = nav.version;
    const search = nav.beginReachability(...from, ...to, 0.015);
    expect(search.advance(1)).toBeUndefined();
    world.set(link, NavLink, { enterCost: 0.02 });
    expect(search.lost).toBe(true);
    expect(nav.version).not.toBe(version);
    expect(nav.findPath(...from, ...to, { maxCost: 0.015 })).toBeNull();
  });

  test("equal total link prices take the same work after an edit", () => {
    const { app, nav, world } = grid([".....#."], undefined, { cellSize: 1 });
    const link = spawnLink(app, [2.5, 0.5], [1.5, 0.5], {
      travelCost: 0,
      enterCost: 1,
      bidirectional: false,
    });
    const start = () => nav.beginReachability(4.5, 0.5, 6.5, 0.5, 2);
    const pending = start();
    expect(pending.advance(1)).toBeUndefined();
    world.set(link, NavLink, { travelCost: 1, enterCost: 0 });
    const fresh = start();
    expect(fresh.advance(8)).toBe(false);
    expect(pending.advance(fresh.nodes)).toBe(false);
    expect(pending.nodes).toBe(fresh.nodes);
  });

  test("a short crossing pays for the distance on each side of the cell edge", () => {
    const { nav } = grid([".2"], { 2: { cost: 3 } });
    const path = (maxCost: number, partial = false) =>
      nav.findPath(9.5, 5, 10.5, 5, { maxCost, partial });
    expect(path(2)).toMatchObject({ cost: expect.closeTo(2, 6), partial: false });
    expect(path(1.5)).toBeNull();
    expect(path(1.5, true)!.cost).toBeCloseTo(1.5, 6);
    const search = nav.beginReachability(9.5, 5, 10.5, 5, 2);
    expect(search.advance(1)).toBeUndefined();
    expect(search.advance(2)).toBe(true);
    expect(search.advance(3)).toBe(true);
    expect(search.reaches(10.5, 5)).toBe(true);
    expect(search.reaches(11, 5)).toBe(false);
  });

  test("the cost limit applies to the smoothed detour around a wall", () => {
    const { nav } = grid([".....", "..#.."]);
    const from = at(0, 1);
    const to = at(4, 1);
    expect(nav.findPath(...from, ...to, { maxCost: 45 })?.cost).toBeCloseTo(44.72136, 5);
    expect(nav.beginReachability(...from, ...to, 45).advance(10)).toBe(true);
    expect(nav.beginReachability(...from, ...to, 44).advance(10)).toBe(false);
  });

  test("a zero cost limit permits a stationary point and a free one-way link", () => {
    const { app, nav } = grid(["..#."], undefined, { cellSize: 0.1 });
    const from: Point = [0.1, 0.05];
    const to: Point = [0.35, 0.05];
    expect(nav.findPath(...from, ...from, { maxCost: 0 })?.cost).toBe(0);
    spawnLink(app, from, to, { travelCost: 0, bidirectional: false });
    expect(nav.beginReachability(...from, ...to, 0).advance(4)).toBe(true);
    expect(nav.beginReachability(...to, ...from, 0).advance(4)).toBe(false);
  });

  test("a short reachability search stays local even with a distant free link", () => {
    const { app, nav } = grid([".".repeat(64) + "#."]);
    spawnLink(app, at(0, 0), at(1, 0), { travelCost: 0 });
    const search = nav.beginReachability(...at(63, 0), ...at(65, 0), 30);
    expect(search.advance(8)).toBe(false);
    expect(nav.beginReachability(631, 5, 632, 5, 2).advance(1)).toBe(true);
  });
});

describe("grid cells", () => {
  test("A* goes around a wall by the shortest way and does not cut its corners", () => {
    // From (2, 2) to (4, 2): down past (3, 3), never diagonally around it.
    expect(grid(WALL).cells.findCellPath(12, 14)).toEqual([12, 17, 22, 23, 24, 19, 14]);
  });

  test("the diagonal rules differ in which walls a diagonal step may touch", () => {
    const path = (map: string[], diagonals: "never" | "clear" | "oneClear" | "always") =>
      grid(map).cells.findCellPath(0, 3, { diagonals });
    expect(path(["..", ".."], "never")).toHaveLength(3);
    expect(path(["..", ".."], "clear")).toEqual([0, 3]);
    expect(path([".#", ".."], "clear")).toHaveLength(3);
    expect(path([".#", ".."], "oneClear")).toEqual([0, 3]);
    expect(path([".#", "#."], "oneClear")).toBeNull();
    expect(path([".#", "#."], "always")).toEqual([0, 3]);
  });

  test("on random maps every path is legal and as cheap as an exhaustive search finds", () => {
    const cols = 20;
    const rows = 16;
    const costs = [0, 1, 2.5, 6];
    for (let seed = 1; seed <= 12; seed++) {
      const rng = createRng(seed);
      const map = randomMap(seed, cols, rows, 0.28).map((line) =>
        line.replaceAll(".", () => "1123"[Math.floor(rng() * 4)]!),
      );
      const { app, cells } = grid(map, { 2: { cost: 2.5 }, 3: { cost: 6 } });
      const area = map.join("").split("").map(areaOf);
      const open = area.flatMap((a, i) => (a > 0 ? [i] : []));
      const links = new Map<number, number>();
      for (let i = 0; i < 3; i++) {
        const [a, b] = [
          open[Math.floor(rng() * open.length)]!,
          open[Math.floor(rng() * open.length)]!,
        ];
        if (a === b || links.has(a)) continue;
        links.set(a, b);
        const c = (cell: number) => at(cell % cols, Math.floor(cell / cols));
        spawnLink(app, c(a), c(b), { bidirectional: false, travelCost: 0, enterCost: 20 });
      }
      const exact = bellmanFord(area, costs, cols, open[0]!, links);
      const field = cells.flowField(open[0]!)!;
      expect(field.dist[open[0]!]).toBe(0);
      for (const goal of open) {
        const path = cells.findCellPath(open[0]!, goal);
        if (path === null) {
          expect(exact.get(goal)).toBeUndefined();
          continue;
        }
        let cost = 0;
        for (let i = 1; i < path.length; i++) {
          cost += stepCost(area, costs, cols, path[i - 1]!, path[i]!, links);
        }
        expect(cost).toBeCloseTo(exact.get(goal)!, 6);
      }
    }
  });

  test("following a flow field from any cell reaches the goal at the cost of the shortest path", () => {
    const { cells, grid: g } = grid(randomMap(5, 24, 20, 0.25));
    const goal = g.cells.indexOf(1);
    const field = cells.flowField(goal)!;
    const area = Array.from(g.cells);
    let reached = 0;
    for (let cell = 0; cell < 480; cell++) {
      if (area[cell] === 0) continue;
      const path = cells.findCellPath(cell, goal);
      if (path === null) {
        expect(field.dist[cell]).toBe(Infinity);
        continue;
      }
      const sum = (p: readonly number[]) =>
        p.slice(1).reduce((s, c, i) => s + stepCost(area, [0, 1], 24, p[i]!, c), 0);
      const walked = [cell];
      while (walked.at(-1) !== goal) walked.push(field.next[walked.at(-1)!]!);
      expect(sum(walked)).toBe(sum(path));
      reached++;
    }
    expect(reached).toBeGreaterThan(100);
  });

  test("among equally short paths the choice does not depend on earlier searches", () => {
    const fresh = grid(randomMap(3, 30, 30, 0.15)).cells;
    const used = grid(randomMap(3, 30, 30, 0.15)).cells;
    for (let i = 0; i < 50; i++) used.findCellPath(i, 899 - i);
    expect(used.findCellPath(31, 868)).toEqual(fresh.findCellPath(31, 868));
    expect(used.findCellPath(31, 868)).not.toBeNull();
  });

  test("line of sight is blocked by a wall, by a wall's corner, and earlier for a wide body", () => {
    const { nav } = grid(["...", ".#.", "..."]);
    expect(nav.lineOfSight(...at(0, 1), ...at(2, 1))).toBe(false);
    expect(nav.lineOfSight(...at(1, 0), ...at(0, 1))).toBe(false);
    expect(nav.lineOfSight(5, 8, 25, 8)).toBe(true);
    expect(nav.lineOfSight(5, 8, 25, 8, { radius: 4 })).toBe(false);
  });

  test("a smaller grid after reset() has none of the old cells or walls; a larger one is refused", () => {
    const { cells, grid: g, nav } = grid(RIVER);
    g.reset({ cols: 2, rows: 2, cellSize: 5, originX: 100 });
    expect(cells.findCellPath(8, 0)).toBeNull();
    expect(nav.findPath(101, 1, 109, 9)!.points).toEqual([{ x: 109, y: 9, floor: 0, link: null }]);
    expect(nav.findPath(101, 1, 1, 1)).toBeNull();
    expect(() => g.reset({ cols: 4, rows: 4, cellSize: 5 })).toThrow(/maxCells is 15/);
    expect(() => g.setWalkable(0.5, 0, false)).toThrow(/not a cell/);
  });
});

function stepCost(
  area: readonly number[],
  costs: readonly number[],
  cols: number,
  a: number,
  b: number,
  links = new Map<number, number>(),
): number {
  const dc = Math.abs((a % cols) - (b % cols));
  const dr = Math.abs(Math.floor(a / cols) - Math.floor(b / cols));
  const link = links.get(a) === b ? (20 * COST_STRAIGHT) / CELL : Infinity;
  if (Math.max(dc, dr) !== 1) return link;
  const ground = (costs[area[a]!]! + costs[area[b]!]!) / 2;
  return Math.min(link, ground * (dc + dr === 1 ? COST_STRAIGHT : COST_DIAGONAL));
}

/** Reference costs without a priority queue or heuristic. */
function bellmanFord(
  area: readonly number[],
  costs: readonly number[],
  cols: number,
  source: number,
  links: ReadonlyMap<number, number>,
): Map<number, number> {
  const dist = new Map([[source, 0]]);
  const ok = (c: number, r: number) =>
    c >= 0 && c < cols && r >= 0 && (area[r * cols + c] ?? 0) > 0;
  const none = new Map<number, number>();
  for (let changed = true; changed;) {
    changed = false;
    for (const [cell, d] of dist) {
      const reach = (n: number, cost: number) => {
        if (d + cost >= (dist.get(n) ?? Infinity) - 1e-9) return;
        dist.set(n, d + cost);
        changed = true;
      };
      const c = cell % cols;
      const r = Math.floor(cell / cols);
      for (let dr = -1; dr <= 1; dr++) {
        for (let dc = -1; dc <= 1; dc++) {
          if (!ok(c + dc, r + dr) || !ok(c + dc, r) || !ok(c, r + dr)) continue;
          const n = (r + dr) * cols + c + dc;
          if (n !== cell) reach(n, stepCost(area, costs, cols, cell, n, none));
        }
      }
      const to = links.get(cell);
      if (to !== undefined) reach(to, (20 * COST_STRAIGHT) / CELL);
    }
  }
  return dist;
}

describe("mesh", () => {
  test("a smaller mesh can still have a shorter passage through the same region", () => {
    const polygons = [{ points: rect(0, 0, 100, 70) }];
    const { app, mesh: map, world } = mesh({ polygons, holes: [rect(30, 0, 40, 60)] });
    const e = spawnAgent(app, at(0, 0), { speed: 0 });
    setDestination(world, e, ...at(7, 0));
    app.step();
    map.bake({ polygons, holes: [rect(30, 10, 40, 60), rect(40, 10, 60, 20)] });
    app.stepN(12);
    world.set(e, NavAgent, { speed: 60 });
    walk(app, e, 80);
  });

  test("an additional hole leaves a failed route asleep", () => {
    const { app, nav, mesh: map, world } = mesh(meshSource(RIVER));
    const e = spawnAgent(app, at(0, 0), { partial: false });
    setDestination(world, e, ...at(4, 0));
    app.step();
    expect(status(app, e)).toBe(NAV_UNREACHABLE);
    map.bake(meshSource(["..#..", "..#.#", "..#.."]));
    for (let i = 0; i < 12; i++) {
      app.step();
      expect(nav.stats.searches).toBe(0);
    }
  });

  // A C-shaped room with a slanted wall, and a triangular pillar.
  const ROOM: NavMeshSource = {
    polygons: [{ points: [0, 0, 200, 0, 200, 40, 60, 60, 60, 140, 200, 160, 200, 200, 0, 200] }],
    holes: [[30, 90, 50, 100, 30, 110]],
  };

  test("a path through a concave room is the shortest one around its corners", () => {
    const { nav } = mesh(ROOM);
    const path = nav.findPath(190, 20, 190, 180)!;
    expect(path.points.map((p) => [p.x, p.y])).toEqual([
      [expect.closeTo(60, 6), expect.closeTo(60, 6)],
      [expect.closeTo(60, 6), expect.closeTo(140, 6)],
      [190, 180],
    ]);
  });

  test("on random maps of slanted obstacles, paths are walkable and nearly as short as possible", () => {
    let checked = 0;
    for (let seed = 1; seed <= 15; seed++) {
      const rng = createRng(seed);
      const holes = Array.from({ length: 10 }, () => {
        const [x, y, r] = [40 + rng() * 320, 40 + rng() * 320, 15 + rng() * 35];
        const angles = [rng() * 2, 2.1 + rng() * 2, 4.2 + rng() * 2];
        return angles.flatMap((a) => [x + r * Math.cos(a), y + r * Math.sin(a)]);
      });
      const { nav } = mesh({ polygons: [{ points: rect(0, 0, 400, 400) }], holes });
      const corners = holes.flatMap((h) => [0, 2, 4].map((i): Point => [h[i]!, h[i + 1]!]));
      for (let k = 0; k < 6; k++) {
        const a: Point = [rng() * 20, rng() * 400];
        const b: Point = [380 + rng() * 20, rng() * 400];
        const best = visibilityLength(a, b, corners, holes);
        const path = nav.findPath(...a, ...b);
        if (best === Infinity) continue;
        const points = path!.points;
        let from: Point = a;
        for (const p of points) {
          for (const h of holes) expect(crossesTriangle(from, [p.x, p.y], h)).toBe(false);
          from = [p.x, p.y];
        }
        expect(from).toEqual(b);
        const length = pathLength(a, points);
        expect(length).toBeGreaterThan(best - 0.1);
        expect(length).toBeLessThan(best * 1.05 + 0.1);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(60);
  });

  test("overlapping polygons join; the last one decides the area, and holes cut through all", () => {
    const { nav, mesh: m } = mesh(
      {
        polygons: [
          { points: rect(0, 0, 60, 20) },
          { points: rect(40, 0, 100, 20), area: 2 },
          { points: rect(100, 0, 120, 20) },
        ],
        holes: [rect(70, -5, 75, 10)],
      },
      { 2: { cost: 2 } },
    );
    const path = nav.findPath(10, 15, 110, 15)!;
    expect(path.points).toHaveLength(1);
    expect(path.cost).toBeCloseTo(30 + 2 * 60 + 10, 6);
    expect(nav.lineOfSight(65, 5, 80, 5)).toBe(false);
    const size = (area: number) =>
      m.cells().reduce((s, c) => {
        const [x0, y0, x1, , x2, y2, x3] = c.points as [
          number,
          number,
          number,
          number,
          number,
          number,
          number,
        ];
        return s + (c.area === area ? ((x1 - x0 + x2 - x3) / 2) * (y2 - y0) : 0);
      }, 0);
    expect([size(1), size(2)]).toEqual([40 * 20 + 20 * 20, 60 * 20 - 50]);
  });

  test("the cells cover exactly the given ground, each spot once", () => {
    for (let seed = 1; seed <= 30; seed++) {
      const source = randomGround(seed);
      const outlines = [...source.polygons.map(outlineOf), ...source.holes!];
      const cells = mesh(source).mesh.cells();
      const rng = createRng(seed + 1000);
      for (let i = 0; i < 200; i++) {
        const [x, y] = [rng() * 500, rng() * 500];
        // Outlines are rounded to 1/256, so spots right at one may go either way.
        if (outlines.some((o) => edges(o).some((s) => segmentDistance(x, y, s) < 0.05))) continue;
        const inHole = source.holes!.some((h) => inPolygon(h, x, y));
        const top = source.polygons.findLast((p) => inPolygon(outlineOf(p), x, y));
        const expected = inHole || top === undefined ? [] : [top.area];
        const found = cells.filter((c) => inPolygon(c.points, x, y)).map((c) => c.area);
        expect(found).toEqual(expected as number[]);
      }
    }
  });

  test("a corner that touches the side of other ground does not connect them", () => {
    const { app, nav, world } = mesh({
      polygons: [{ points: rect(0, 0, 200, 50) }, { points: [100, 50, 150, 100, 50, 100] }],
    });
    expect(nav.findPath(20, 20, 100, 90)).toBeNull();
    const e = spawnAgent(app, [20, 20], { mode: NAV_FLOW });
    setDestination(world, e, 100, 90);
    app.stepN(200);
    expect(status(app, e)).toBe(NAV_UNREACHABLE);
  });

  test("bodies keep their radius from walls and stay out of gaps that are too narrow", () => {
    const { app, nav, world } = mesh(ROOM, {}, { agentRadii: [0, 12] });
    const walls = [...edges(outlineOf(ROOM.polygons[0]!)), ...edges(ROOM.holes![0]!)];
    const e = spawnAgent(app, [180, 18], { radius: 12 });
    setDestination(world, e, 180, 182);
    walk(app, e, 1000, () => {
      const { x, y } = pos(app, e);
      for (const w of walls) expect(segmentDistance(x, y, w)).toBeGreaterThan(12 - 0.01);
    });
    // Between the pillar's tip and the wall there are 10 units.
    expect(nav.lineOfSight(55, 80, 55, 120)).toBe(true);
    expect(nav.findPath(55, 80, 55, 120, { radius: 12 })).toBeNull();
    expect(() => nav.findPath(5, 5, 9, 9, { radius: 13 })).toThrow(
      /larger than every baked radius/,
    );
  });

  test("a hole of one polygon leaves ground of another inside it", () => {
    const { nav } = mesh(
      {
        polygons: [
          { points: rect(40, 40, 60, 60), area: 2 },
          { points: [rect(0, 0, 100, 100), rect(30, 30, 70, 70)] },
        ],
      },
      { 2: { cost: 2 } },
    );
    expect(nav.findPath(45, 50, 55, 50)!.cost).toBeCloseTo(20, 6);
    expect(nav.lineOfSight(31, 50, 39, 50)).toBe(false);
    expect(nav.findPath(10, 50, 50, 50)).toBeNull();
    expect(nav.findPath(10, 50, 90, 50)!.points).toHaveLength(3);
  });

  test("polygons that share a part of a side are one ground, at any angle", () => {
    for (let k = 0; k < 24; k++) {
      const angle = k * 0.37;
      const [c, s] = [Math.cos(angle), Math.sin(angle)];
      const turned = (points: number[]) =>
        points.map((v, i) =>
          i % 2 === 0 ? v * c - points[i + 1]! * s : points[i - 1]! * s + v * c,
        );
      // Three rooms on one side, two on the other: their corners are in different places.
      const rooms = [0, 1, 2].map((i) => rect(0, i * 70, 100, i * 70 + 70));
      rooms.push(rect(100, 0, 200, 95), rect(100, 95, 200, 210));
      const polygons = rooms.map((points) => ({ points: turned(points) }));
      const { nav } = mesh({ polygons }, {}, { agentRadii: [0, 8] });
      for (const radius of [0, 8]) {
        for (let y = 10; y <= 200; y += 5) {
          const [x0, y0, x1, y1] = turned([10, y, 190, 210 - y]) as [
            number,
            number,
            number,
            number,
          ];
          expect(nav.lineOfSight(x0, y0, x1, y1, { radius })).toBe(true);
        }
      }
    }
  });

  test("ground from a feed follows the World, also back through a restore", () => {
    const run = (noise: number) => {
      const { app, nav, world, mesh: m } = mesh({ polygons: [{ points: rect(0, 0, 100, 50) }] });
      const raft = world.spawn();
      addTransform(world, raft, { x: 300 });
      let reads = 0;
      m.addFeed({
        watch: (out) => out.push(noise, world.getField(raft, Transform2D, "x")),
        read: () => {
          reads++;
          const x = world.getField(raft, Transform2D, "x");
          return [{ polygons: [{ points: rect(x, 0, x + 100, 50) }] }];
        },
      });
      const e = spawnAgent(app, [20, 20], { mode: NAV_FLOW });
      setDestination(world, e, 180, 25);
      const hashes: number[] = [];
      const steps = (n: number) => {
        for (let i = 0; i < n; i++) {
          app.step();
          hashes.push(world.stateHash());
        }
      };
      steps(30);
      expect(status(app, e)).toBe(NAV_UNREACHABLE);
      const snap = world.snapshot();
      world.set(raft, Transform2D, { x: 100 });
      steps(200);
      expect(status(app, e)).toBe(NAV_ARRIVED);
      world.restore(snap);
      expect(nav.findPath(20, 20, 180, 25)).toBeNull();
      world.set(raft, Transform2D, { x: 100 });
      const first = hashes.splice(30);
      steps(200);
      expect(hashes.slice(30)).toEqual(first);
      expect(reads).toBeLessThan(8);
      return { hashes, version: nav.version };
    };
    // What a feed is watched by may differ between machines.
    expect(run(1)).toEqual(run(2));
  });

  test("edits in any order lead to the same mesh as baking it in one go", () => {
    const SIZE = 100;
    const ground = (seed: number): NavMeshSource => {
      const rng = createRng(seed + 1);
      const x = rng() * 500;
      const y = rng() * 500;
      const star = Array.from({ length: 5 }, (_, i) => {
        const angle = ((i + rng()) * 2 * Math.PI) / 5;
        const r = SIZE * (0.2 + 0.5 * rng());
        return [x + r * Math.cos(angle), y + r * Math.sin(angle)];
      }).flat();
      return seed % 3 === 0
        ? { polygons: [], holes: [star] }
        : { polygons: [{ points: star, area: 1 + (seed % 2) }] };
    };
    const create = (pieces: NavMeshSource[]) => {
      const s = mesh({ polygons: [] }, { 2: { cost: 2 } }, { agentRadii: [0, 6] });
      let version = 0;
      s.mesh.addFeed({ watch: (out) => out.push(version), read: () => [...pieces] });
      return { ...s, pieces, changed: () => void version++ };
    };
    const all = Array.from({ length: 60 }, (_, i) => ground(i));
    const result = ({ nav, mesh: m }: ReturnType<typeof create>) => {
      const rng = createRng(1);
      const paths = Array.from({ length: 60 }, (_, i) => {
        const radius = 6 * (i % 2);
        const a = nav.closestPoint(rng() * 600, rng() * 600, { radius });
        return nav.findPath(a!.x, a!.y, rng() * 600, rng() * 600, { radius, partial: true });
      });
      return { version: nav.version, cells: [m.cells(), m.cells(6)], paths };
    };
    const expected = result(create([...all]));
    for (let seed = 1; seed <= 2; seed++) {
      const rng = createRng(seed);
      const s = create(all.map((piece, i) => (rng() < 0.5 ? ground(100 + i) : piece)));
      result(s);
      const order = all.map((_, i) => i).sort(() => rng() - 0.5);
      for (const i of order) {
        // Pieces also come and go.
        const spare = i % 4 === 0 ? { polygons: [] } : ground(200 + i);
        s.pieces.splice(i, 0, spare);
        s.changed();
        if (rng() < 0.3) result(s);
        s.pieces.splice(i, 1);
        s.pieces[i] = all[i] as NavMeshSource;
        s.changed();
        if (rng() < 0.3) result(s);
      }
      expect(result(s)).toEqual(expected);
    }
  });

  test("prepare() bakes bit by bit and changes nothing", () => {
    const source = randomGround(5);
    const create = () => mesh(source, {}, { agentRadii: [0, 4], regionSize: 64 });
    const a = create();
    const b = create();
    let calls = 1;
    for (let left = a.mesh.prepare(8); left > 0; calls++) {
      const next = a.mesh.prepare(8);
      expect(next).toBeLessThan(left);
      left = next;
    }
    expect(calls).toBeGreaterThan(10);
    for (const s of [a, b]) setDestination(s.world, spawnAgent(s.app, [200, 200]), 300, 320);
    for (let i = 0; i < 50; i++) {
      a.app.step();
      b.app.step();
      expect(a.world.stateHash()).toBe(b.world.stateHash());
    }
  });

  test("ground that was baked ahead or loaded from a file is the same, and is not baked again", () => {
    const room = randomGround(5);
    const open = (source: NavMeshSource) => {
      const s = mesh(source, { 2: { cost: 2 } }, { agentRadii: [0, 4], regionSize: 64 });
      const barrel = s.world.spawn();
      addTransform(s.world, barrel, { x: 215, y: 215 });
      s.world.add(barrel, NavObstacle, { carve: true, avoid: false, radius: 15 });
      s.app.step();
      const { device } = s.app.get(NavigationInternals);
      const cells = () => [s.mesh.cells(0), s.mesh.cells(4)];
      return { ...s, cells, baked: () => device.built, barrel };
    };
    const rolled = { x: 300, y: 260 };
    const here = open(room);
    const text = here.mesh.saveBaked();
    const cells = here.cells();
    here.world.set(here.barrel, Transform2D, rolled);
    here.app.step();
    const cellsAfter = here.cells();

    const loaded = open({ polygons: [] });
    loaded.mesh.loadBaked(text);
    const ahead = open({ polygons: [] });
    const advance = ahead.mesh.bakeAhead([
      room,
      { polygons: [], holes: [circleOutline(215, 215, 15)] },
    ]);
    for (let left = advance(8); left > 0;) {
      const next = advance(8);
      expect(next).toBeLessThan(left);
      left = next;
    }
    for (const s of [loaded, ahead]) {
      const before = s.baked();
      s.mesh.bake(room);
      expect(s.cells()).toEqual(cells);
      expect(s.baked()).toBe(before);
      // Ground that is different is baked as usual, and only there.
      s.world.set(s.barrel, Transform2D, rolled);
      s.app.step();
      expect(s.cells()).toEqual(cellsAfter);
      expect(s.baked() - before).toBeWithin(1, 40);
    }
  });

  test("an edit inside a piece of ground only bakes the square around it", () => {
    // Nine pieces, each as large as a square of the mesh; the one in the middle gets a hole.
    const piece = (col: number, row: number, holes: number[][]): NavMeshSource => ({
      polygons: [{ points: rect(col * 64, row * 64, col * 64 + 64, row * 64 + 64) }],
      holes,
    });
    const { app, mesh: m, nav } = mesh({ polygons: [] }, {}, { agentRadii: [4], regionSize: 64 });
    let pieces = Array.from({ length: 9 }, (_, i) => piece(i % 3, Math.floor(i / 3), []));
    let version = 0;
    m.addFeed({ watch: (out) => void out.push(version), read: () => pieces });
    expect(nav.lineOfSight(70, 96, 122, 96, { radius: 4 })).toBe(true);
    const { device } = app.get(NavigationInternals);
    const before = device.built;
    pieces = pieces.with(4, piece(1, 1, [rect(90, 90, 100, 100)]));
    version++;
    expect(nav.lineOfSight(70, 96, 122, 96, { radius: 4 })).toBe(false);
    expect(device.built - before).toBe(1);
  });

  test("a file holds exactly what was baked, also where a corner is at 0", () => {
    const source = {
      polygons: [{ points: rect(-200, -200, 200, 200) }],
      holes: [rect(8, 8, 64, 64), rect(-64, -64, -8, -8)],
    };
    const play = (file?: string) => {
      const { app, mesh: m, world } = mesh(source, {}, { agentRadii: [8] });
      if (file !== undefined) m.loadBaked(file);
      const e = spawnAgent(app, [-50, -90], { radius: 8 });
      setDestination(world, e, 50, 90);
      app.stepN(10);
      return { hash: world.stateHash(), file: m.saveBaked() };
    };
    const baked = play();
    expect(play(baked.file).hash).toBe(baked.hash);
  });

  test("after a feed failed, the next query asks it again", () => {
    const { nav, mesh: m } = mesh({ polygons: [] });
    let points = [0, 0, 1, 1];
    m.addFeed({ watch: () => {}, read: () => [{ polygons: [{ points }] }] });
    expect(() => nav.lineOfSight(1, 1, 9, 9)).toThrow(/feed 0: polygon 0/);
    expect(() => nav.lineOfSight(1, 1, 9, 9)).toThrow(/feed 0: polygon 0/);
    points = rect(0, 0, 10, 10);
    expect(nav.lineOfSight(1, 1, 9, 9)).toBe(true);
  });

  test("bake() replaces the ground, and refuses outlines that are invalid or too large", () => {
    const { mesh: m, nav, world } = mesh(ROOM, {}, { maxPoints: 20 });
    const snap = world.snapshot();
    m.bake({ polygons: [{ points: rect(1000, 0, 1100, 100) }] });
    expect(nav.closestPoint(0, 50)).toEqual({ x: 1000, y: 50 });
    world.restore(snap);
    expect(nav.lineOfSight(10, 10, 190, 10)).toBe(true);
    expect(() => m.bake({ polygons: [{ points: [0, 0, 1, 1] }] })).toThrow(/polygon 0/);
    const many = Array.from({ length: 5 }, (_, i) => ({ points: rect(i, 0, i + 1, 1) }));
    expect(() => m.bake({ polygons: many })).toThrow(/maxPoints 25/);
    expect(nav.lineOfSight(10, 10, 190, 10)).toBe(true);
  });
});

/** Random overlapping concave polygons, some expensive, with holes. */
function randomGround(seed: number): NavMeshSource {
  const rng = createRng(seed);
  const star = (cx: number, cy: number, r: number) => {
    const n = 3 + Math.floor(rng() * 7);
    return Array.from({ length: n }, (_, i) => {
      const angle = ((i + rng() * 0.8) * 2 * Math.PI) / n;
      const q = r * (0.4 + 0.6 * rng());
      const round = (v: number) => (seed % 3 === 0 ? Math.round(v / 20) * 20 : v);
      return [round(cx + q * Math.cos(angle)), round(cy + q * Math.sin(angle))];
    }).flat();
  };
  return {
    polygons: Array.from({ length: 8 }, (_, i) => ({
      points: star(60 + rng() * 380, 60 + rng() * 380, 60 + rng() * 140),
      area: i % 3 === 2 ? 2 : 1,
    })),
    holes: Array.from({ length: 5 }, () => star(rng() * 500, rng() * 500, 20 + rng() * 40)),
  };
}

describe("random ground", () => {
  const areas = { 2: { cost: 2.5 } };
  const seeds = [...Array.from({ length: 24 }, (_, i) => i + 1), 66, 195, 281, 798];
  const worlds = {
    grid: (seed: number) => {
      const rng = createRng(seed);
      const map = randomMap(seed, 40, 40, 0.25);
      return grid(
        map.map((line) => line.replaceAll(".", () => (rng() < 0.3 ? "2" : "1"))),
        areas,
      );
    },
    mesh: (seed: number) => mesh(randomGround(seed), areas, { agentRadii: [0, 4] }),
  };
  for (const [name, create] of Object.entries(worlds)) {
    test(`${name}: agents of both modes reach exactly the goals that have a path, at about its cost`, () => {
      let trips = 0;
      for (const seed of seeds) {
        const { app, nav, world } = create(seed);
        const agents: { e: EntityId; cost: number; walked: number }[] = [];
        for (let i = 0; i < 12; i++) {
          const radius = i % 2 === 0 ? 0 : 4;
          const a = nav.randomPoint(world.rng, { radius })!;
          const b = nav.randomPoint(world.rng, { radius })!;
          const path = nav.findPath(a.x, a.y, b.x, b.y, { radius });
          let { x, y } = a;
          for (const p of path?.points ?? []) {
            if (name === "mesh") expect(nav.lineOfSight(x, y, p.x, p.y, { radius })).toBe(true);
            ({ x, y } = p);
          }
          if (path !== null) expect({ x, y }).toEqual({ x: b.x, y: b.y });
          for (const mode of Object.values(MODES)) {
            const e = spawnAgent(app, [a.x, a.y], { radius, mode, speed: 240 });
            setDestination(world, e, b.x, b.y);
            agents.push({ e, cost: path?.cost ?? Infinity, walked: 0 });
          }
        }
        for (let i = 0; i < 500; i++) {
          app.step();
          for (const agent of agents) {
            const { vx, vy } = world.get(agent.e, NavAgent);
            agent.walked += Math.hypot(vx, vy) / 60;
          }
        }
        for (const { e, cost, walked } of agents) {
          const expected = cost < Infinity ? NAV_ARRIVED : NAV_UNREACHABLE;
          expect([seed, status(app, e)]).toEqual([seed, expected]);
          expect(walked).toBeLessThan(cost * 1.25 + 5);
          trips++;
        }
      }
      expect(trips).toBeGreaterThan(300);
    });
  }
});

type Segment = readonly [number, number, number, number];

function edges(p: readonly number[]): Segment[] {
  return Array.from({ length: p.length / 2 }, (_, i) => {
    const j = (2 * i + 2) % p.length;
    return [p[2 * i]!, p[2 * i + 1]!, p[j]!, p[j + 1]!] as const;
  });
}

function inPolygon(p: readonly number[], x: number, y: number): boolean {
  let inside = false;
  for (const [ax, ay, bx, by] of edges(p)) {
    if (ay > y !== by > y && x < ax + ((y - ay) * (bx - ax)) / (by - ay)) inside = !inside;
  }
  return inside;
}

function segmentDistance(x: number, y: number, [ax, ay, bx, by]: Segment): number {
  const l2 = (bx - ax) ** 2 + (by - ay) ** 2;
  const t = Math.min(1, Math.max(0, ((x - ax) * (bx - ax) + (y - ay) * (by - ay)) / l2));
  return Math.hypot(ax + (bx - ax) * t - x, ay + (by - ay) * t - y);
}

/** Whether a line passes more than 0.05 deep through the inside of a triangle. */
function crossesTriangle(a: Point, b: Point, tri: readonly number[]): boolean {
  let [t0, t1] = [0, 1];
  const [x0, y0, x1, y1, x2, y2] = tri as [number, number, number, number, number, number];
  const sign = Math.sign((x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0));
  for (const [ax, ay, bx, by] of edges(tri)) {
    const l = Math.hypot(bx - ax, by - ay);
    const side = (p: Point) =>
      (sign * ((bx - ax) * (p[1] - ay) - (by - ay) * (p[0] - ax))) / l - 0.05;
    const [da, db] = [side(a), side(b)];
    if (da <= 0 && db <= 0) return false;
    if (da < 0) t0 = Math.max(t0, da / (da - db));
    if (db < 0) t1 = Math.min(t1, da / (da - db));
  }
  return t0 < t1;
}

/** Length of the shortest path over the corners of triangles, found by trying all of them. */
function visibilityLength(
  a: Point,
  b: Point,
  corners: readonly Point[],
  holes: readonly number[][],
): number {
  const inside = (p: Point) => p[0] >= 0 && p[1] >= 0 && p[0] <= 400 && p[1] <= 400;
  const points = [a, b, ...corners.filter(inside)];
  const dist = points.map(() => Infinity);
  dist[0] = 0;
  const done = new Set<number>();
  for (;;) {
    let i = -1;
    dist.forEach((d, j) => {
      if (!done.has(j) && d < Infinity && (i < 0 || d < dist[i]!)) i = j;
    });
    if (i < 0 || i === 1) return dist[1]!;
    done.add(i);
    points.forEach((p, j) => {
      const q = points[i]!;
      if (done.has(j) || holes.some((h) => crossesTriangle(q, p, h))) return;
      dist[j] = Math.min(dist[j]!, dist[i]! + Math.hypot(p[0] - q[0], p[1] - q[1]));
    });
  }
}

test("agents that wait for a search do not enter a link that is gone", () => {
  const app = buildTestApp(
    createApp({ rollback: true, deterministic: true })
      .use(transformPlugin)
      .use(
        navigationPlugin({
          backend: gridNavigation({
            cols: 5,
            rows: 3,
            cellSize: CELL,
            areaOf: (col, row) => areaOf(RIVER[row]![col]),
          }),
          searchBudget: 1,
        }),
      ),
  );
  const { world } = app;
  const link = spawnLink(app, at(1, 1), at(3, 1));
  const all = Array.from({ length: 4 }, () => spawnAgent(app, at(1, 1), { speed: 0 }));
  for (const e of all) {
    world.set(e, Transform2D, { x: 14 });
    setDestination(world, e, ...at(4, 1));
  }
  // One node in every step, until all of them know the way over the link.
  while (all.some((e) => world.getField(e, NavAgent, "pathNone"))) app.step();
  world.destroyImmediate(link);
  for (const e of all) world.set(e, NavAgent, { speed: 120 });
  app.stepN(all.length * 15);
  expect(all.map((e) => status(app, e))).toEqual(all.map(() => NAV_UNREACHABLE));
});
