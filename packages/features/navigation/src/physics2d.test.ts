import { expect, test } from "bun:test";
import { defineRawResource } from "@takten/ecs";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { createRng } from "@takten/math";
import {
  BodyType,
  CharacterController2D,
  Collider2D,
  Physics2D,
  RigidBody2D,
  Velocity2D,
  attachColliders,
  box,
  capsule,
  chain,
  circle,
  physics2dPlugin,
  polygon,
  segment,
  StaticGround2D,
  type ColliderInit,
  type StaticChunks2D,
} from "@takten/physics2d";
import { box2dForTests } from "@takten/physics2d-box2d/testing";
import { ChildOf, Transform2D, addTransform, transformPlugin } from "@takten/transform";

import { backendOf } from "../../../backends/physics2d-rapier/src/backend";
import { newInstance } from "../../../backends/physics2d-rapier/src/testing/instances";
import {
  NAV_ARRIVED,
  NAV_FLOW,
  NAV_LINK,
  NAV_MOVING,
  NAV_PATH,
  NavAgent,
  NavAvoidance,
  NavLink,
  NavLinkEntered,
  Navigation,
  NavigationGrid,
  NavigationMesh,
  completeLink,
  gridNavigation,
  meshNavigation,
  navigationPlugin,
  setDestination,
  stopAgent,
  type NavigationBackend,
} from "./index";
import { NavigationInternals } from "./contract";
import { colliderFeed, navigationPhysics2d, type ColliderFeedOptions } from "./physics2d";

const SIZE = 400;

const meshBackend = () =>
  meshNavigation({ source: { polygons: [{ points: [0, 0, SIZE, 0, SIZE, SIZE, 0, SIZE] }] } });
const gridBackend = () => gridNavigation({ cols: SIZE / 10, rows: SIZE / 10, cellSize: 10 });

function setup(options?: ColliderFeedOptions, backend: NavigationBackend = meshBackend()) {
  const app = buildTestApp(
    createApp({ rollback: true, deterministic: true })
      .use(transformPlugin)
      .use(physics2dPlugin({ backend: box2dForTests() }))
      .use(navigationPlugin({ backend })),
  );
  const { world } = app;
  (app.tryGet(NavigationMesh) ?? app.get(NavigationGrid)).addFeed(colliderFeed(app, options));
  const spawn = (x: number, y: number, init: ColliderInit, rotation = 0) => {
    const e = world.spawn();
    addTransform(world, e, { x, y, rotation });
    world.add(e, Collider2D, init);
    return e;
  };
  return { app, world, nav: app.get(Navigation), spawn };
}

test("ground is exactly where physics has no static collider, for every shape in any pose", () => {
  const { app, nav, world, spawn } = setup();
  const physics = app.get(Physics2D);
  const rng = createRng(5);
  const shapes = [
    circle(25),
    box(30, 12),
    capsule(20, 10),
    polygon([-30, 10, 0, -25, 30, 15]),
    segment(-25, 5, 30, -10, 6),
  ];
  for (let i = 0; i < 20; i++) {
    const at = { offsetX: rng() * 20, offsetY: -rng() * 20 };
    const pose = [40 + rng() * 320, 40 + rng() * 320] as const;
    const e = spawn(...pose, { ...shapes[i % shapes.length], ...at }, rng() * 7);
    if (i % 4 !== 0) continue;
    // A scaled and turned parent moves its colliders without changing their size.
    const parent = world.spawn();
    addTransform(world, parent, { x: 20, y: -10, rotation: 0.4, scaleX: 0.8, scaleY: 1.1 });
    world.relate(e, ChildOf, parent);
  }
  let blocked = 0;
  let open = 0;
  for (let i = 0; i < 3000; i++) {
    const [x, y] = [rng() * SIZE, rng() * SIZE];
    const near = physics.overlapCircle(x, y, 1.2).length > 0;
    const inside = physics.overlapPoint(x, y).length > 0;
    // A circle is a polygon here, so spots right at a border may go either way.
    if (near && !inside) continue;
    const p = nav.closestPoint(x, y)!;
    const walkable = p.x === x && p.y === y;
    expect(walkable).toBe(!inside);
    if (inside) blocked++;
    else open++;
  }
  expect(Math.min(blocked, open)).toBeGreaterThan(300);
});

test("chains and loops block the way across from both sides, whether or not they are split", () => {
  const { nav, world } = setup();
  const owner = world.spawn();
  addTransform(world, owner, { x: 0, y: 0 });
  // Seven points need more than one piece; no way leads through the joints.
  const wall = Array.from({ length: 7 }, (_, i) => [200 + (i % 2) * 20, (i * SIZE) / 6]).flat();
  attachColliders(world, owner, chain(wall));
  for (let y = 5; y < SIZE; y += 5) {
    expect(nav.lineOfSight(150, y, 250, y)).toBe(false);
    expect(nav.lineOfSight(250, y, 150, y)).toBe(false);
  }
  expect(nav.findPath(100, 200, 300, 200)).toBeNull();

  // A closed chain of more than 8 points is made of pieces; both kinds block the same.
  const square = [20, 20, 80, 20, 80, 80, 20, 80];
  const dense = [20, 20, 40, 20, 60, 20, 80, 20, 80, 50, 80, 80, 60, 80, 40, 80, 20, 80, 20, 50];
  for (const [outline, pieces] of [
    [square, 1],
    [dense, 2],
  ] as const) {
    const colliders = attachColliders(world, owner, chain(outline, { closed: true }));
    expect(colliders).toHaveLength(pieces);
    expect(nav.closestPoint(50, 40)).toEqual({ x: 50, y: 40 });
    expect(nav.findPath(50, 40, 70, 70)).not.toBeNull();
    for (const [x, y] of [
      [50, 5],
      [95, 45],
      [50, 95],
      [5, 45],
    ] as const) {
      expect(nav.findPath(50, 40, x, y)).toBeNull();
      expect(nav.findPath(x, y, 50, 40)).toBeNull();
    }
    for (const e of colliders) world.remove(e, Collider2D);
  }
});

test("on a grid, a line is free only where a ray hits no static collider", () => {
  const { app, nav, spawn } = setup({}, gridBackend());
  const physics = app.get(Physics2D);
  const rng = createRng(6);
  const shapes = [circle(25), box(30, 12), capsule(20, 10), segment(-25, 5, 30, -10)];
  for (let i = 0; i < 12; i++) {
    spawn(40 + rng() * 320, 40 + rng() * 320, shapes[i % shapes.length]!, rng() * 7);
  }
  let free = 0;
  let blocked = 0;
  for (let i = 0; i < 1000; i++) {
    const [x0, y0, x1, y1] = Array.from({ length: 4 }, () => 1 + rng() * (SIZE - 2)) as [
      number,
      number,
      number,
      number,
    ];
    // The spot a line starts on is not tested.
    const start = nav.closestPoint(x0, y0)!;
    if (start.x !== x0 || start.y !== y0) continue;
    if (physics.raycast(x0, y0, x1, y1) !== null) {
      blocked++;
      expect(nav.lineOfSight(x0, y0, x1, y1)).toBe(false);
    } else if (nav.lineOfSight(x0, y0, x1, y1)) {
      free++;
    }
  }
  expect(Math.min(free, blocked)).toBeGreaterThan(100);
});

for (const [name, backend] of [
  ["mesh", meshBackend],
  ["grid", gridBackend],
] as const) {
  test(`${name}: only static, solid colliders of the mask that are included count, as they are now`, () => {
    const left = new Set<number>();
    const { nav, world, spawn } = setup({ mask: 0b110, include: (e) => !left.has(e) }, backend());
    const free = () => nav.lineOfSight(50, 200, 350, 200);
    const wall = box(10, 300);
    spawn(200, 200, { ...wall, layer: 1 });
    spawn(200, 200, { ...wall, layer: 2, isSensor: true });
    spawn(200, 200, { ...wall, layer: 2, oneWay: true });
    const crate = spawn(200, 200, { ...wall, layer: 2 });
    world.add(crate, RigidBody2D, { type: BodyType.Dynamic });
    left.add(spawn(200, 200, { ...wall, layer: 2 }));
    expect(free()).toBe(true);

    const snap = world.snapshot();
    const { version } = nav;
    const door = spawn(200, 200, { ...wall, layer: 4 });
    expect(free()).toBe(false);
    world.set(door, Transform2D, { y: 600 });
    expect(free()).toBe(true);
    world.set(door, Transform2D, { y: 200 });
    expect(free()).toBe(false);
    world.restore(snap);
    expect(free()).toBe(true);
    expect(nav.version).toBe(version);
    world.set(crate, RigidBody2D, { type: BodyType.Static });
    expect(free()).toBe(false);
  });
}

/** Walls of colliders with a gap at the top and one at the bottom, and agents that physics moves. */
function walkers() {
  const R = 6;
  const app = buildTestApp(
    createApp({ rollback: true, deterministic: true })
      .use(transformPlugin)
      .use(physics2dPlugin({ backend: box2dForTests(), settings: { gravityY: 0 } }))
      .use(
        navigationPlugin({
          backend: meshNavigation({
            source: { polygons: [{ points: [0, 0, SIZE, 0, SIZE, SIZE, 0, SIZE] }] },
            agentRadii: [R + 1],
          }),
        }),
      )
      .use(navigationPhysics2d),
  );
  const { world } = app;
  app.get(NavigationMesh).addFeed(colliderFeed(app, { mask: 1 }));
  const wall = (x: number, y: number) => {
    const e = world.spawn();
    addTransform(world, e, { x, y });
    world.add(e, Collider2D, { ...box(10, 160), layer: 1 });
  };
  wall(150, 240);
  wall(250, 160);
  const spawn = (x: number, y: number, kind: "character" | "kinematic" | "dynamic") => {
    const e = world.spawn();
    addTransform(world, e, { x, y });
    world.add(e, Collider2D, { ...circle(R), layer: 2 });
    const type = kind === "dynamic" ? BodyType.Dynamic : BodyType.Kinematic;
    world.add(e, RigidBody2D, { type });
    world.add(e, Velocity2D);
    if (kind === "character") world.add(e, CharacterController2D, { upX: 0, upY: 0 });
    const radius = R + 1;
    world.add(e, NavAgent, { speed: 90, radius, moveTransform: false, stopDistance: 30 });
    world.add(e, NavAvoidance, { distance: 40 });
    return e;
  };
  return { app, world, spawn };
}

test("bodies and characters walk around walls to the goal, pushed or not, and replay the same", () => {
  const { app, world, spawn } = walkers();
  const physics = app.get(Physics2D);
  const all = (["character", "kinematic", "dynamic"] as const).flatMap((kind, i) =>
    [0, 1, 2].map((j) => spawn(30 + 30 * j, 300 + 30 * i, kind)),
  );
  for (const e of all) setDestination(world, e, 350, 60);
  const run = (steps: number) =>
    Array.from({ length: steps }, () => {
      app.step();
      for (const e of all) {
        const { x, y } = world.get(e, Transform2D);
        expect(physics.overlapCircle(x, y, 5, { layers: 1 })).toEqual([]);
      }
      return world.stateHash();
    });
  run(60);
  // A blow that throws one of each kind off its way.
  for (const e of [all[0]!, all[3]!, all[6]!]) world.set(e, Transform2D, { x: 60, y: 60 });
  const snap = world.snapshot();
  const first = run(200);
  world.restore(snap);
  expect(run(200)).toEqual(first);
  run(700);
  expect(all.map((e) => world.getField(e, NavAgent, "status"))).toEqual(all.map(() => NAV_ARRIVED));
});

function stairway(startX: number, endX: number, mode = NAV_PATH, backend = box2dForTests()) {
  const app = buildTestApp(
    createApp({ deterministic: true, rollback: true })
      .use(transformPlugin)
      .use(physics2dPlugin({ backend, settings: { gravityY: 0 } }))
      .use(
        navigationPlugin({
          backend: gridNavigation({ cols: 5, rows: 1, floors: 2, cellSize: 10, maxCells: 30 }),
        }),
      )
      .use(navigationPhysics2d),
  );
  const { world } = app;
  const stairs = world.spawn();
  world.add(stairs, NavLink, { startX, startY: 5, endX, endY: 5, endFloor: 1, snap: 0 });
  const walker = world.spawn();
  addTransform(world, walker, { x: 5, y: 5 });
  world.add(walker, Collider2D, circle(1));
  world.add(walker, NavAgent, { mode, speed: 120, stopDistance: 0.1, moveTransform: false });
  return { app, world, stairs, walker };
}

for (const mode of [NAV_PATH, NAV_FLOW]) {
  const route = mode === NAV_PATH ? "path" : "field";
  test(`a Rapier body following a ${route} can reach fractional landings across substeps`, () => {
    const { app, world, walker } = stairway(15.2, 25.4, mode, backendOf(newInstance()));
    world.set(walker, Collider2D, { offsetX: 1 });
    world.add(walker, RigidBody2D, { type: BodyType.Dynamic });
    world.add(walker, Velocity2D);
    world.set(walker, NavAgent, { stopDistance: 0 });
    setDestination(world, walker, 35.1, 5, 1);
    app.stepN(30);
    expect(world.get(walker, NavAgent)).toMatchObject({ floor: 1, status: NAV_ARRIVED });
    expect(world.getField(walker, Transform2D, "x")).toBeCloseTo(35.1, 4);
  });

  test(`a character following a ${route} must reach both stair landings against collisions`, () => {
    const { app, world, stairs, walker } = stairway(15, 25, mode);
    const wall = world.spawn();
    addTransform(world, wall, { x: 16.5, y: 5 });
    world.add(wall, Collider2D, box(1, 4));
    world.add(walker, CharacterController2D, { upX: 0, upY: 0 });
    const entered: number[] = [];
    app.onStepEvent(NavLinkEntered, (event) => entered.push(event.link));
    setDestination(world, walker, 25, 5, 1);

    app.stepN(20);
    expect(world.getField(walker, Transform2D, "x")).toBeCloseTo(14, 2);
    expect(entered).toEqual([]);
    expect(world.get(walker, NavAgent)).toMatchObject({ floor: 0, status: NAV_MOVING });

    world.set(wall, Transform2D, { x: 26.5 });
    app.stepN(20);
    expect(world.getField(walker, Transform2D, "x")).toBeCloseTo(24, 2);
    expect(entered).toEqual([stairs]);
    expect(world.get(walker, NavAgent)).toMatchObject({ floor: 0, status: NAV_LINK });

    world.destroyImmediate(wall);
    app.stepN(5);
    expect(world.getField(walker, Transform2D, "x")).toBeCloseTo(25, 2);
    expect(world.get(walker, NavAgent)).toMatchObject({ floor: 1, status: NAV_ARRIVED });
    expect(entered).toEqual([stairs]);
  });
}

test("a body continues a long route from a fractional landing", () => {
  const { app, world, walker, stairs } = stairway(15, 15);
  app.get(NavigationGrid).grid.reset({ cols: 5, rows: 1, cellSize: 10, floors: 6 });
  world.set(stairs, NavLink, { bidirectional: false, enterCost: 1 });
  for (const [i, x] of [25, 15, 25, 15.1].entries()) {
    world.add(world.spawn(), NavLink, {
      startX: x,
      startY: 5,
      startFloor: i + 1,
      endX: x,
      endY: 5,
      endFloor: i + 2,
      bidirectional: false,
      enterCost: 1,
      snap: 0,
    });
  }
  world.add(walker, RigidBody2D, { type: BodyType.Kinematic });
  world.add(walker, Velocity2D);
  const floors: number[] = [];
  app.onStepEvent(NavLinkEntered, (event) => floors.push(event.floor));
  setDestination(world, walker, 35, 5, 5);
  app.stepN(80);
  expect(floors).toEqual([1, 2, 3, 4, 5]);
  expect(world.get(walker, NavAgent)).toMatchObject({ floor: 5, status: NAV_ARRIVED });
});

test("a physics body can reach fractional landings and resume a manual return after restore", () => {
  const { app, world, stairs, walker } = stairway(15.1, 25.3);
  // Box2D preserves the authored precision on the stationary axis.
  world.set(stairs, NavLink, { startY: 5.1, endY: 5.1 });
  world.set(walker, Transform2D, { y: 5.1 });
  world.add(walker, RigidBody2D, { type: BodyType.Kinematic });
  world.add(walker, Velocity2D);
  setDestination(world, walker, 35, 5.1, 1);
  app.stepN(24);
  expect(world.get(walker, NavAgent)).toMatchObject({ floor: 1, status: NAV_ARRIVED });
  world.set(stairs, NavLink, { manual: true });
  setDestination(world, walker, 5, 5.1, 0);
  app.stepN(10);
  expect(world.get(walker, NavAgent)).toMatchObject({ floor: 1, status: NAV_LINK });
  const waiting = world.snapshot();
  const descend = () => {
    expect(completeLink(world, walker)).toBeTrue();
    world.set(walker, Transform2D, { x: 15.1, y: 5.1 });
    app.stepN(10);
    expect(world.get(walker, NavAgent)).toMatchObject({ floor: 0, status: NAV_ARRIVED });
    return world.stateHash();
  };
  const hash = descend();
  world.restore(waiting);
  expect(descend()).toBe(hash);
});

test("a stopped agent stops its body and then leaves it alone", () => {
  const { app, world, spawn } = walkers();
  for (const kind of ["kinematic", "dynamic"] as const) {
    const e = spawn(60, 350, kind);
    setDestination(world, e, 60, 60);
    app.stepN(20);
    expect(world.get(e, Velocity2D).vy).toBeCloseTo(-90, 6);
    stopAgent(world, e);
    app.step();
    expect(world.get(e, Velocity2D).vy).toBe(0);
    world.set(e, Velocity2D, { vy: 50 });
    app.stepN(2);
    expect(world.get(e, Velocity2D).vy).toBeCloseTo(50, 6);
    world.destroyImmediate(e);
  }
});

test("a blow to a body with acceleration fades, and the agent walks on", () => {
  const { app, world, spawn } = walkers();
  const e = spawn(60, 350, "dynamic");
  world.set(e, NavAgent, { acceleration: 600 });
  setDestination(world, e, 60, 60);
  app.stepN(30);
  expect(world.get(e, Velocity2D).vy).toBeCloseTo(-90, 1);
  world.set(e, Velocity2D, { vx: 200, vy: 0 });
  app.stepN(10);
  expect(world.get(e, Velocity2D).vx).toBeGreaterThan(80);
  app.stepN(400);
  expect(world.getField(e, NavAgent, "status")).toBe(NAV_ARRIVED);
});

/** Of the ground in the state: the four chunks of a wall across the map. 0 a gap, 1 a box, 2 a loop around the box. */
const wallCells = defineRawResource("NavTestWall", 4);

/** Box2D with a wall of static ground at x 200 that has a gap at y 200 to 300. */
function walledByGround(backend: NavigationBackend, isIncluded = true) {
  let chunks!: StaticChunks2D;
  const app = buildTestApp(
    createApp({ rollback: true, deterministic: true })
      .use(transformPlugin)
      .use(physics2dPlugin({ backend: box2dForTests(), settings: { gravityY: 0 } }))
      .use(navigationPlugin({ backend }))
      .use({
        name: "wall",
        build: (b) =>
          b.resource(wallCells).startup((app) => {
            const cells = app.world.readRawResource(wallCells);
            chunks = app.get(StaticGround2D).addSource({
              shapesOf: (_owner, _cx, cy) => {
                const y = 100 * cy;
                const around = [190, y, 210, y, 210, y + 100, 190, y + 100];
                return [[], [polygon(around)], chain(around, { closed: true })][cells[cy]!]!;
              },
            });
          }),
      }),
  );
  const { world } = app;
  const owner = world.spawn();
  addTransform(world, owner);
  const set = (cy: number, value: number) => {
    world.rawResource(wallCells)[cy] = value;
    chunks.put(owner, 0, cy);
  };
  [1, 1, 0, 1].forEach((value, cy) => set(cy, value));
  app.step();
  (app.tryGet(NavigationMesh) ?? app.get(NavigationGrid)).addFeed(
    colliderFeed(app, { include: (e) => isIncluded || e !== owner }),
  );
  const nav = app.get(Navigation);
  const across = () => nav.findPath(50, 250, 350, 250) !== null;
  return { app, world, nav, set, across };
}

test("static ground of Box2D closes and opens the way, rolls back, and bakes only around a change", () => {
  for (const isMesh of [true, false]) {
    const { app, world, nav, set, across } = walledByGround(
      isMesh
        ? meshNavigation({
            source: { polygons: [{ points: [0, 0, SIZE, 0, SIZE, SIZE, 0, SIZE] }] },
            regionSize: 64,
          })
        : gridBackend(),
    );
    expect(across()).toBe(true);
    const { device } = app.get(NavigationInternals);
    const built = device.built;
    const snap = world.snapshot();
    set(2, 1);
    app.step();
    // A query far away brings the map up to date without preparing searches.
    nav.lineOfSight(10, 10, 20, 20);
    // Only the four squares of 64 that the piece at x 190 to 210, y 200 to 300 touches.
    if (isMesh) expect(device.built - built).toBe(4);
    expect(across()).toBe(false);
    set(2, 0);
    app.step();
    expect(across()).toBe(true);
    world.restore(snap);
    // A restore and two other changes, which the map follows as any others.
    set(2, 1);
    set(1, 0);
    app.step();
    expect(nav.lineOfSight(50, 250, 350, 250)).toBe(false);
    expect(nav.lineOfSight(50, 150, 350, 150)).toBe(true);
    if (!isMesh) continue;
    // A loop with the same points has no inside: there is ground in it, out of reach.
    set(3, 2);
    app.step();
    expect(nav.lineOfSight(195, 320, 205, 380)).toBe(true);
    expect(nav.lineOfSight(50, 350, 350, 350)).toBe(false);
    expect(nav.lineOfSight(50, 150, 350, 150)).toBe(true);
  }
});

test("static ground of an owner that is not included does not close the way", () => {
  const { app, set, across } = walledByGround(gridBackend(), false);
  set(2, 1);
  app.step();
  expect(across()).toBe(true);
});
