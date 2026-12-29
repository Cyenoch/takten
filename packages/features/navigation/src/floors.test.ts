import { expect, test } from "bun:test";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { ComponentRegistry, parseDocument, serializeDocument } from "@takten/scene";
import { addTransform, Transform2D, transformPlugin } from "@takten/transform";

import {
  NAV_ARRIVED,
  NAV_FLOW,
  NAV_LINK,
  NAV_PATH,
  NAV_UNREACHABLE,
  Navigation,
  NavigationGrid,
  NavAgent,
  NavAvoidance,
  NavLink,
  NavLinkEntered,
  NavObstacle,
  NavPathChanged,
  completeLink,
  gridNavigation,
  navigationPlugin,
  setDestination,
  stopAgent,
  type GridNavigationOptions,
} from "./index";
import { authoring } from "./authoring";

function building(shape: Partial<GridNavigationOptions> = {}, budget = 1000) {
  const backend = gridNavigation({ cols: 7, rows: 5, cellSize: 1, floors: 2, ...shape });
  const app = buildTestApp(
    createApp({ deterministic: true, rollback: true })
      .use(transformPlugin)
      .use(navigationPlugin({ backend, searchBudget: budget, flowBudget: budget })),
  );
  const cells = app.get(NavigationGrid);
  return { app, world: app.world, nav: app.get(Navigation), cells, grid: cells.grid };
}

test("overlapping floors have separate cells, rays, clearance, obstacles and restorable edits", () => {
  const { world, grid, nav } = building({
    areaOf: (col, row, floor) => floor === 0 || col !== 3 || row === 2,
  });
  const lower = grid.cellAt(3.5, 2.5);
  const upper = grid.cellAt(3.5, 2.5, 1);
  expect(upper).not.toBe(lower);
  expect([grid.floorOf(upper), grid.centerX(upper), grid.centerY(upper)]).toEqual([1, 3.5, 2.5]);
  expect(grid.cellAt(3.5, 5, 0)).toBe(-1);
  expect(grid.cellAt(3.5, 0, 2)).toBe(-1);
  expect(nav.areaAt(3.5, 1.5, 0, 1)).toBe(0);
  expect(nav.lineOfSight(1.5, 2.5, 5.5, 2.5, { floor: 1 })).toBeTrue();
  expect(nav.lineOfSight(1.5, 2.5, 5.5, 2.5, { floor: 1, radius: 0.6 })).toBeFalse();
  expect(nav.lineOfSight(1.5, 2.5, 5.5, 2.5, { radius: 0.6 })).toBeTrue();
  const original = world.snapshot();
  grid.setWalkable(3, 2, false, 1);
  expect(grid.isWalkable(3, 2)).toBeTrue();
  expect(grid.isWalkable(3, 2, 1)).toBeFalse();
  expect(nav.raycast(1.5, 2.5, 5.5, 2.5, { floor: 1 })?.x).toBe(3);
  expect(nav.raycast(1.5, 2.5, 5.5, 2.5)).toBeNull();
  expect(nav.closestPoint(3.5, 2.5, { floor: 1 })!.x).toBeLessThan(3);
  const obstacle = world.spawn();
  world.add(obstacle, NavObstacle, {
    floor: 1,
    carve: true,
    pointCount: 4,
    points: [1, 2, 2, 2, 2, 3, 1, 3],
  });
  expect(nav.areaAt(1.5, 2.5, 0, 1)).toBe(0);
  expect(nav.areaAt(1.5, 2.5)).toBe(1);
  grid.fill((_x, _y, floor) => floor === 0);
  expect(nav.randomPoint(world.rng, { floor: 1 })).toBeNull();
  expect(() => grid.setArea(0, 0, 1, 2)).toThrow(/floor/);
  expect(() => grid.reset({ cols: 7, rows: 5, floors: 3, cellSize: 1 })).toThrow(/maxCells/);
  expect(grid.floors).toBe(2);
  const before = world.stateHash();
  expect(() => grid.fill((_col, _row, floor) => (floor ? 64 : 0))).toThrow(/area/);
  expect(() => grid.reset({ cols: 1, rows: 1, floors: 1.5, cellSize: 1 })).toThrow(/grid/);
  expect(world.stateHash()).toBe(before);
  world.restore(original);
  expect(nav.areaAt(1.5, 2.5, 0, 1)).toBe(1);
  expect(nav.lineOfSight(1.5, 2.5, 5.5, 2.5, { floor: 1 })).toBeTrue();
});

test("only a directed link connects coincident floors, including across the last and first row", () => {
  const { world, nav, cells, grid } = building({ rows: 2, cols: 3 });
  const low = grid.cellAt(1.5, 1.5, 0);
  const high = grid.cellAt(1.5, 1.5, 1);
  const up = () => nav.findPath(1.5, 1.5, 1.5, 1.5, { goalFloor: 1 });
  expect(up()).toBeNull();
  expect(cells.findCellPath(low, high, { diagonals: "always" })).toBeNull();
  expect(cells.flowField(high)!.next[low]).toBe(-1);
  const lift = world.spawn();
  world.add(lift, NavLink, {
    startX: 1.5,
    startY: 1.5,
    endX: 1.5,
    endY: 1.5,
    endFloor: 1,
    snap: 0,
    bidirectional: false,
    enterCost: 3,
  });
  expect(cells.findCellPath(low, high)).toEqual([low, high]);
  expect(cells.flowField(high)!.next[low]).toBe(high);
  expect(cells.findCellPath(high, low)).toBeNull();
  expect(cells.flowField(low)!.dist[high]).toBe(Infinity);
  const path = up()!;
  expect(path.cost).toBe(3);
  expect(path.partial).toBeFalse();
  expect(path.points.find((point) => point.link === lift)).toEqual({
    x: 1.5,
    y: 1.5,
    floor: 1,
    link: lift,
  });
  expect(path.points[0]!.floor).toBe(0);
  expect(nav.findPath(1.5, 1.5, 1.5, 1.5, { floor: 1, goalFloor: 0 })).toBeNull();
  grid.setWalkable(2, 1, false, 1);
  const audible = nav.beginReachability(1.5, 1.5, 1.5, 1.5, 4, undefined, { goalFloor: 1 });
  expect(audible.advance(16)).toBeTrue();
  expect(audible.reaches(0.5, 1.5)).toBeTrue();
  expect(audible.reaches(2.5, 1.5)).toBeFalse();
  grid.setWalkable(1, 1, false, 1);
  expect(audible.lost).toBeTrue();
  expect(up()).toBeNull();
  expect(grid.isWalkable(1, 1)).toBeTrue();
  grid.setWalkable(1, 1, true, 1);
  expect(up()?.cost).toBe(3);
  world.set(lift, NavLink, { enabled: false });
  expect(up()).toBeNull();
});

test("a link cannot bypass the entrance area's walking layers", () => {
  const { world, nav, cells } = building({
    cols: 1,
    rows: 1,
    areaOf: (_col, _row, floor) => (floor === 0 ? 2 : 1),
  });
  nav.areas.set(2, { layers: 2 });
  world.add(world.spawn(), NavLink, {
    startX: 0.5,
    startY: 0.5,
    endX: 0.5,
    endY: 0.5,
    endFloor: 1,
    layers: 1,
    snap: 0,
    bidirectional: false,
  });
  expect(cells.findCellPath(0, 1, { layers: 3 })).toEqual([0, 1]);
  expect(cells.flowField(1, { layers: 1 })!.next[0]).toBe(-1);
  expect(nav.findPath(0.5, 0.5, 0.5, 0.5, { layers: 1, goalFloor: 1 })).toBeNull();
  expect(cells.findCellPath(0, 1, { layers: 1 })).toBeNull();
});

test("a priced stair and lift retain both landings, split only walking legs and repair flows after a local edit", () => {
  const { world, nav, grid, cells } = building({
    floors: 3,
    cols: 9,
    rows: 3,
    areaOf: (_x, y, floor) => floor !== 1 || y === 1,
  });
  const stair = world.spawn();
  world.add(stair, NavLink, {
    startX: 1.5,
    startY: 1.5,
    endX: 3.5,
    endY: 1.5,
    endFloor: 1,
    snap: 0,
    enterCost: 1,
    travelCost: 1,
  });
  const lift = world.spawn();
  world.add(lift, NavLink, {
    startX: 6.5,
    startY: 1.5,
    startFloor: 1,
    endX: 6.5,
    endY: 1.5,
    endFloor: 2,
    bidirectional: false,
    enterCost: 2,
  });
  const route = (maxCost = Infinity, partial = false) =>
    nav.findPath(0.5, 1.5, 8.5, 1.5, { goalFloor: 2, maxCost, partial });
  const full = route()!;
  expect(full.cost).toBe(11);
  expect(full.points.map((p) => [p.x, p.floor, p.link])).toEqual([
    [1.5, 0, null],
    [3.5, 1, stair],
    [6.5, 1, null],
    [6.5, 2, lift],
    [8.5, 2, null],
  ]);
  expect(route(10)).toBeNull();
  expect(route(11)).toEqual(full);
  for (const [budget, cost, floor, x] of [
    [0.5, 0.5, 0, 1],
    [2, 1, 0, 1.5],
    [4, 4, 1, 3.5],
    [5, 5, 1, 4.5],
    [8, 7, 1, 6.5],
    [9, 9, 2, 6.5],
    [10, 10, 2, 7.5],
  ] as const) {
    const prefix = route(budget, true)!;
    expect(prefix.partial).toBeTrue();
    expect(prefix.cost).toBeCloseTo(cost, 6);
    expect(prefix.points.at(-1)!.floor).toBe(floor);
    expect(prefix.points.at(-1)!.x).toBeCloseTo(x, 6);
  }
  const start = grid.cellAt(0.5, 1.5);
  const goal = grid.cellAt(8.5, 1.5, 2);
  expect(cells.flowField(goal)!.dist[start]).toBe(770);
  expect(cells.findCellPath(start, goal)!.map((cell) => grid.floorOf(cell))).toEqual([
    0, 0, 1, 1, 1, 1, 2, 2, 2,
  ]);
  const snapshot = world.snapshot();
  grid.setWalkable(5, 1, false, 1);
  expect(route()).toBeNull();
  expect(nav.findPath(0.5, 1.5, 8.5, 1.5, { floor: 2 })?.cost).toBe(8);
  expect(cells.flowField(goal)!.dist[start]).toBe(Infinity);
  expect(cells.flowField(goal)!.next[start]).toBe(-1);
  expect(cells.findCellPath(start, goal)).toBeNull();
  world.restore(snapshot);
  expect(route()).toEqual(full);
  expect(cells.flowField(goal)!.dist[start]).toBe(770);
  expect(nav.findPath(8.5, 1.5, 0.5, 1.5, { floor: 2, goalFloor: 0 })).toBeNull();
});

test("a projected stair uses only its own floor's nearest landing and respects an upper detour", () => {
  const { world, nav, grid } = building({
    areaOf: (col, row, floor) =>
      floor === 0 || ((col !== 3 || row === 4) && (col !== 1 || row !== 2)),
  });
  const stair = world.spawn();
  world.add(stair, NavLink, {
    startX: 1.9,
    startY: 2.5,
    endX: 1.9,
    endY: 2.5,
    endFloor: 1,
    snap: 0.2,
  });
  const route = () => nav.findPath(1.9, 2.5, 6.5, 2.5, { goalFloor: 1 });
  const path = route()!;
  expect(path.points[0]).toEqual({ x: 1.9, y: 2.5, floor: 0, link: null });
  expect(path.points[1]?.x).toBeCloseTo(2.001, 5);
  expect(path.points[1]?.link).toBe(stair);
  expect(path.points.slice(1).every((p) => p.floor === 1)).toBeTrue();
  expect(path.points.some((p) => p.y > 4)).toBeTrue();
  grid.setWalkable(3, 4, false, 1);
  expect(route()).toBeNull();
  const near = nav.findPath(1.9, 2.5, 6.5, 2.5, { goalFloor: 1, partial: true })!;
  expect(near.partial).toBeTrue();
  expect(near.points.at(-1)!.floor).toBe(1);
  expect(near.points.at(-1)!.x).toBeCloseTo(2.999, 5);
  expect(nav.lineOfSight(1.9, 2.5, 6.5, 2.5)).toBeTrue();
  world.set(stair, NavLink, { snap: 0 });
  expect(route()).toBeNull();
});

test("gated routes use the selected floor on a large grid before and after reshaping", () => {
  const { world, grid, nav } = building({
    rows: 256,
    cols: 256,
    areaOf: (col, row, floor) => floor === 0 || col !== 128 || row === 228,
  });
  const upper = () => nav.findPath(8.5, 6.5, 246.5, 6.5, { floor: 1 });
  const upperPath = upper()!;
  expect(upperPath.points.some((p) => p.y > 228)).toBeTrue();
  expect(upperPath.points.every((p) => p.floor === 1)).toBeTrue();
  expect(nav.findPath(8.5, 6.5, 246.5, 6.5)?.cost).toBe(238);
  grid.setWalkable(128, 228, false, 1);
  expect(upper()).toBeNull();
  grid.reset({ rows: 128, cols: 512, floors: 2, cellSize: 1 });
  expect(upper()?.cost).toBe(238);
  grid.reset({ rows: 256, cols: 512, cellSize: 1 });
  expect(upper).toThrow(/floor 1/);
  expect(() => nav.randomPoint(world.rng, { floor: 1 })).toThrow(/floor 1/);
});

function crossing(mode: number, budget = 1000) {
  const game = building({}, budget);
  const { world, app } = game;
  const link = world.spawn();
  world.add(link, NavLink, {
    startX: 3.5,
    startY: 2.5,
    endX: 3.5,
    endY: 2.5,
    endFloor: 1,
    snap: 0,
    manual: true,
  });
  const agent = world.spawn();
  world.add(agent, Transform2D, { x: 0.5, y: 2.5 });
  world.add(agent, NavAgent, { speed: 60, mode });
  const entered: number[] = [];
  app.onStepEvent(NavLinkEntered, (ev) => entered.push(ev.floor));
  const state = () => world.get(agent, NavAgent);
  setDestination(world, agent, 0.5, 2.5, 1);
  return { ...game, link, agent, state, entered };
}

for (const mode of [NAV_PATH, NAV_FLOW]) {
  const label = mode === NAV_PATH ? "path" : "field";
  test(`${label} movement reserves a vertical crossing until completion and rejects a removed landing`, () => {
    const { world, app, agent, link, entered, state, grid } = crossing(mode);
    app.stepN(10);
    expect(state()).toMatchObject({ status: NAV_LINK, floor: 0, linkFloor: 1, goalFloor: 1, link });
    expect(entered).toEqual([1]);
    const saved = world.snapshot();
    grid.setWalkable(3, 2, false, 1);
    expect(completeLink(world, agent)).toBeFalse();
    app.stepN(4);
    expect(state()).toMatchObject({ status: NAV_UNREACHABLE, floor: 0 });
    expect(world.getField(agent, Transform2D, "x")).toBe(3.5);
    grid.setWalkable(3, 2, true, 1);
    app.stepN(16);
    expect(state().status).toBe(NAV_LINK);
    world.set(link, NavLink, { enabled: false });
    app.step();
    expect(state().floor).toBe(0);
    expect(state().status).not.toBe(NAV_LINK);
    world.restore(saved);
    stopAgent(world, agent);
    expect(completeLink(world, agent)).toBeFalse();
    setDestination(world, agent, 0.5, 2.5, 1);
    app.stepN(4);
    expect(state().status).toBe(NAV_LINK);
    expect(completeLink(world, agent)).toBeTrue();
    expect(state().floor).toBe(1);
    expect(completeLink(world, agent)).toBeFalse();
    app.stepN(8);
    expect(state()).toMatchObject({ status: NAV_ARRIVED, floor: 1 });
    expect(world.getField(agent, Transform2D, "x")).toBe(0.5);
    setDestination(world, agent, 5.5, 2.5);
    app.stepN(8);
    expect(state()).toMatchObject({ status: NAV_ARRIVED, floor: 1, goalFloor: 1 });
    setDestination(world, agent, 5.5, 2.5, 0);
    app.stepN(5);
    expect(state()).toMatchObject({ status: NAV_LINK, floor: 1, linkFloor: 0 });
    expect(entered.at(-1)).toBe(0);
    expect(completeLink(world, agent)).toBeTrue();
    app.stepN(6);
    expect(state()).toMatchObject({ status: NAV_ARRIVED, floor: 0 });
  });

  test(`${label} keeps the floor of a sliced order and crossing in a fresh world`, () => {
    const home = crossing(mode, 1);
    const { app, world, agent, grid, state } = home;
    app.step();
    const inSearch = world.snapshot();
    expect(state().status).not.toBe(NAV_ARRIVED);
    setDestination(world, agent, 0.5, 2.5, 0);
    app.stepN(5);
    expect(state()).toMatchObject({ status: NAV_ARRIVED, floor: 0 });
    const cold = building({}, 1);
    world.restore(inSearch);
    cold.world.restore(inSearch);
    grid.setWalkable(1, 2, false);
    cold.grid.setWalkable(1, 2, false);
    for (let i = 0; i < 120 && state().status !== NAV_LINK; i++) {
      app.step();
      cold.app.step();
      expect(cold.world.stateHash()).toBe(world.stateHash());
    }
    expect(state().status).toBe(NAV_LINK);
    const onLink = world.snapshot();
    const resumed = building({}, 1);
    resumed.world.restore(onLink);
    for (const run of [home, resumed]) {
      expect(completeLink(run.world, agent)).toBeTrue();
      run.grid.setWalkable(2, 2, false, 1);
    }
    for (let i = 0; i < 120 && state().status !== NAV_ARRIVED; i++) {
      app.step();
      resumed.app.step();
      expect(resumed.world.stateHash()).toBe(world.stateHash());
    }
    expect(state()).toMatchObject({ status: NAV_ARRIVED, floor: 1 });
    expect(world.getField(agent, Transform2D, "x")).toBe(0.5);
  });
}

test("a nearby flow goal cannot keep a failed crossing pending after an individual search", () => {
  const { app, world } = building({ cols: 10 });
  const walk = (goalX: number) => {
    const agent = world.spawn();
    world.add(agent, Transform2D, { x: 0.5, y: 1.5 });
    world.add(agent, NavAgent, { mode: NAV_FLOW, partial: false });
    setDestination(world, agent, goalX, 1.5, 1);
    return agent;
  };
  const first = walk(9.5);
  app.stepN(2);
  expect(world.getField(first, NavAgent, "status")).toBe(NAV_UNREACHABLE);
  const next = walk(8.5);
  app.stepN(60);
  expect(world.getField(next, NavAgent, "status")).toBe(NAV_UNREACHABLE);
  const lift = world.spawn();
  world.add(lift, NavLink, { startX: 4.5, startY: 1.5, endX: 4.5, endY: 1.5, endFloor: 1 });
  app.stepN(60);
  for (const agent of [first, next]) {
    expect(world.get(agent, NavAgent)).toMatchObject({ floor: 1, status: NAV_ARRIVED });
  }
});

test("agents and obstacles on another floor exert no avoidance and share no false goal", () => {
  const { world, app } = building();
  const add = (floor: number) => {
    const id = world.spawn();
    world.add(id, Transform2D, { x: 1.5, y: 2.5 });
    world.add(id, NavAgent, { mode: NAV_FLOW, floor, speed: 6, radius: 0.35 });
    world.add(id, NavAvoidance, { distance: 5 });
    setDestination(world, id, 5.5, 2.5, floor);
    return id;
  };
  const top = add(1);
  const base = add(0);
  const obstacle = world.spawn();
  addTransform(world, obstacle, { x: 2.3, y: 2.5 });
  world.add(obstacle, NavObstacle, { radius: 0.4, floor: 0 });
  app.stepN(20);
  expect(world.getField(top, Transform2D, "x")).toBeCloseTo(3.5, 6);
  expect(world.getField(top, Transform2D, "y")).toBe(2.5);
  expect(world.getField(base, Transform2D, "x")).toBeLessThan(3);
  setDestination(world, base, 5.5, 2.5, 1);
  app.stepN(30);
  expect(world.getField(base, NavAgent, "status")).toBe(NAV_UNREACHABLE);
  expect(world.getField(top, NavAgent, "status")).toBe(NAV_ARRIVED);
});

test("automatic travel crosses a long chain in both directions without skipping coincident landings", () => {
  const { app, world, grid } = building({ floors: 11, cols: 4, rows: 2 });
  for (let level = 0; level < grid.floors - 1; level++) {
    const lift = world.spawn();
    world.add(lift, NavLink, {
      startX: 2.5,
      startY: 1.5,
      startFloor: level,
      endX: 2.5,
      endY: 1.5,
      endFloor: level + 1,
      enterCost: 1,
      snap: 0,
    });
  }
  const e = world.spawn();
  world.add(e, Transform2D, { x: 0.5, y: 1.5 });
  world.add(e, NavAgent, { speed: 120, stopDistance: 0.2 });
  const visited: number[] = [];
  app.onStepEvent(NavLinkEntered, (ev) => visited.push(ev.floor));
  setDestination(world, e, 0.5, 1.5, 10);
  app.stepN(30);
  expect(visited).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  expect(world.get(e, NavAgent)).toMatchObject({ status: NAV_ARRIVED, floor: 10 });
  setDestination(world, e, 0.5, 1.5, 0);
  app.stepN(30);
  expect(visited.slice(10)).toEqual([9, 8, 7, 6, 5, 4, 3, 2, 1, 0]);
  expect(world.get(e, NavAgent)).toMatchObject({ status: NAV_ARRIVED, floor: 0 });
});

test("a changed upper walk is revoked before the agent can cross a closing door", () => {
  const { world, grid, app } = building({ cols: 9, rows: 1 });
  let searches = 0;
  app.onStepEvent(NavPathChanged, () => searches++);
  const upstairs = world.spawn();
  world.add(upstairs, Transform2D, { x: 0.5, y: 0.5 });
  world.add(upstairs, NavAgent, { floor: 1, speed: 60, partial: false });
  setDestination(world, upstairs, 8.5, 0.5);
  app.step();
  grid.setWalkable(3, 0, false);
  app.step();
  expect(world.getField(upstairs, Transform2D, "x")).toBe(2.5);
  grid.setWalkable(3, 0, false, 1);
  app.stepN(3);
  expect(world.getField(upstairs, NavAgent, "status")).toBe(NAV_UNREACHABLE);
  expect(world.getField(upstairs, Transform2D, "x")).toBe(2.5);
  const waits = searches;
  grid.setWalkable(3, 0, true);
  app.stepN(14);
  expect(searches).toBe(waits);
  grid.setWalkable(3, 0, true, 1);
  app.stepN(20);
  expect(world.getField(upstairs, NavAgent, "status")).toBe(NAV_ARRIVED);
  expect(world.getField(upstairs, NavAgent, "floor")).toBe(1);
});

test("authored links and agents retain floors while old scenes migrate with ground-level defaults", () => {
  const registry = new ComponentRegistry({ names: { navigation: ["walk"] } })
    .register(Transform2D)
    .use(authoring);
  const file = "tower.scene";
  const migrate = (source: string) =>
    serializeDocument(parseDocument(source, file, registry), file, registry);
  const legacy = migrate(
    JSON.stringify({
      entities: {
        guard: { NavAgent: { speed: 15 } },
        stairs: { NavLink: { startX: 4, endY: 8 } },
        fence: { NavObstacle: { points: { p0x: 2, p1y: 6 }, pointCount: 2 } },
      },
    }),
  );
  const saved = JSON.parse(legacy);
  expect(saved.versions).toEqual({ NavAgent: 2, NavLink: 2, NavObstacle: 3 });
  expect(saved.entities.guard.NavAgent).toEqual({ speed: 15 });
  expect(saved.entities.stairs.NavLink).toEqual({ startX: 4, endY: 8 });
  expect(saved.entities.fence.NavObstacle).not.toHaveProperty("pointCount");
  expect(migrate(legacy)).toBe(legacy);
  saved.entities.guard.NavAgent.floor = 2;
  saved.entities.guard.NavAgent.goalFloor = 1;
  saved.entities.stairs.NavLink.startFloor = 2;
  saved.entities.stairs.NavLink.endFloor = 1;
  saved.entities.fence.NavObstacle.floor = 2;
  expect(JSON.parse(migrate(JSON.stringify(saved)))).toEqual(saved);
  saved.entities.guard.NavAgent.linkFloor = 1;
  expect(() => migrate(JSON.stringify(saved))).toThrow(/linkFloor/);
});
