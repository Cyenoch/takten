import { expect, test } from "bun:test";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { CharacterMotor3D, claimMotor3D, driveMotor3D } from "@takten/physics3d";
import { addTransform3D, Transform3D, transformPlugin } from "@takten/transform";
import {
  addOffMeshConnection,
  addTile,
  buildTile,
  createNavMesh,
  OffMeshConnectionDirection,
  polygonsToNavMeshTilePolys,
  polysToTileDetailMesh,
  type Box3,
  type NavMesh,
  type Vec3,
} from "navcat";
import { MotorClaims3D } from "../../../physics3d/src/motor";
import {
  NavAgent3D,
  Navigation3D,
  navigation3DPlugin,
  route3D,
  setDestination3D,
  stopAgent3D,
  type RouteLimits3D,
} from "./index";
import { encodeSurface, openSurface } from "./map";

const endpoint = (x: number, y: number) => ({
  point: [x, y, 1] as Vec3,
  horizontal: 0.2,
  vertical: 0.2,
});
const from = endpoint(0.5, 0);
const to = endpoint(95.5, 4);
const lift = { name: "lift", action: "ride", start: endpoint(30.5, 0), end: endpoint(31.5, 4) };

const profile = {
  cellSize: 0.1,
  cellHeight: 0.1,
  height: 1.8,
  radius: 0.2,
  climb: 0.3,
  slope: 45,
};

function addStrips(
  mesh: NavMesh,
  tileX: number,
  strips: [start: number, end: number, y: number][],
  edges: Readonly<Record<number, number>> = {},
  tileY = 0,
) {
  const left = tileX * mesh.tileWidth;
  const top = tileY * mesh.tileHeight;
  const bounds: Box3 = [left, 0, top, left + mesh.tileWidth, 5, top + mesh.tileHeight];
  const vertices: number[] = [],
    polygons = [];
  for (const [start, end, y] of strips) {
    for (let x = start; x <= end; x++) {
      const i = vertices.length / 3;
      const edge = edges[x] ?? x;
      vertices.push(edge, y, top, edge, y, top + mesh.tileHeight);
      if (x < end) polygons.push({ vertices: [i, i + 1, i + 3, i + 2], flags: 1, area: 0 });
    }
  }
  return addGround(mesh, vertices, polygons, bounds, tileX, tileY);
}

function addGround(
  mesh: NavMesh,
  vertices: number[],
  polygons: { vertices: number[]; flags: number; area: number }[],
  bounds: Box3,
  tileX: number,
  tileY: number,
) {
  const tile = polygonsToNavMeshTilePolys(polygons, vertices, 1, bounds);
  addTile(
    mesh,
    buildTile({
      ...tile,
      ...polysToTileDetailMesh(tile.polys),
      bounds,
      tileX,
      tileY,
      tileLayer: 0,
      cellSize: profile.cellSize,
      cellHeight: profile.cellHeight,
      walkableHeight: profile.height,
      walkableRadius: profile.radius,
      walkableClimb: profile.climb,
    }),
  );
  return bounds;
}

// Explicit quads keep the off-mesh node at entry 32 independently of voxel simplification.
function decks(edges: Readonly<Record<number, number>> = {}) {
  const mesh = createNavMesh();
  mesh.tileWidth = 96;
  mesh.tileHeight = 2;
  const bounds = addStrips(
    mesh,
    0,
    [
      [0, 31, 0],
      [31, 96, 4],
    ],
    edges,
  );
  const floors = Array<number>(96).fill(0).fill(31, 31);
  addOffMeshConnection(mesh, {
    start: lift.start.point,
    end: lift.end.point,
    radius: 0.1,
    direction: OffMeshConnectionDirection.START_TO_END,
    flags: 1,
    area: 0,
  });
  return encodeSurface({
    bounds,
    scene: "decks.scene",
    geometry: 1,
    profile,
    mesh,
    floors,
    areas: [],
    links: [lift],
  });
}

const asset = decks();
function game(options: Partial<RouteLimits3D> = {}, map = asset) {
  const app = buildTestApp(
    createApp({ rollback: true, deterministic: true, maxEntities: 64 })
      .use(transformPlugin)
      .component(CharacterMotor3D)
      .resource(MotorClaims3D)
      .use(navigation3DPlugin(map, { suffix: 66, starts: 1, ...options })),
  );
  const { world } = app;
  const nav = app.get(Navigation3D);
  function request(continuation = true) {
    const id = world.spawn();
    addTransform3D(world, id, { x: 0.5, z: 1 });
    world.add(id, NavAgent3D, { continuation, speed: 12, acceleration: 0, mask: 0 });
    setDestination3D(world, id, to.point, 31);
    return id;
  }
  return { app, nav, world, request };
}

test("a wide frontier resumes across tiles and reports the whole oversized suffix", () => {
  const mesh = createNavMesh();
  // The last polygon needs one more entry than the largest suffix pool.
  const width = 4098;
  const count = 16 * width;
  mesh.tileWidth = width;
  mesh.tileHeight = 2;
  for (let tileX = 0; tileX < 16; tileX++) {
    const start = tileX * width;
    addStrips(mesh, tileX, [[start, start + width, 0]]);
  }
  const strip = encodeSurface({
    bounds: [0, 0, 0, count, 5, 2],
    scene: "strip.scene",
    geometry: 1,
    profile,
    mesh,
    floors: Array<number>(count).fill(0),
    areas: [],
    links: [],
  });
  const limits = { frontier: count, expansions: 32768, suffix: 65535 };
  const { app, nav, world, request } = game(limits, strip);
  const id = request();
  setDestination3D(world, id, [count - 0.5, 0, 1]);
  app.stepN(2);
  expect(nav.inspect(id).status).toBe("pending");
  expect(nav.stats.expanded).toBe(limits.expansions);
  const cold = game(limits, strip);
  cold.world.restore(world.snapshot());
  app.step();
  cold.app.step();
  expect(cold.world.stateHash()).toBe(world.stateHash());
  expect(nav.inspect(id)).toMatchObject({
    status: "capacity",
    resource: "suffix",
    suffixRequired: 65536,
    suffixAvailable: 65535,
  });
  expect(nav.stats).toMatchObject({ suffixAvailable: 65535, frontierBytes: 0 });
  setDestination3D(world, id, [count - 1.5, 0, 1]);
  app.stepN(3);
  expect(nav.inspect(id)).toMatchObject({ status: "walking", suffixCount: 65535 });
  expect(nav.stats.suffixAvailable).toBe(0);
  stopAgent3D(world, id);
  expect(nav.stats.suffixAvailable).toBe(65535);
  expect(nav.route({ from, to: endpoint(2.5, 0) }).status).toBe("complete");
  expect(() => game({ suffix: 65536 })).toThrow(/invalid suffix/);
  // Four possible arrival sides for each ground polygon and authored crossing.
  const maxFrontier = 4 * (262144 + 256);
  const wide = game({ frontier: maxFrontier });
  expect(wide.nav.route({ from, to: endpoint(2.5, 0) }).status).toBe("complete");
  expect(() => navigation3DPlugin(asset, { frontier: maxFrontier + 1 })).toThrow(
    /invalid frontier/,
  );
});

test("a 96-polygon walk crosses once at entry 32 and arrives on the upper deck", () => {
  const surface = openSurface(asset);
  const route = route3D(surface, { from, to }, 256, 97);
  if (route.status !== "complete") throw Error(route.status);
  expect(route.polygons).toHaveLength(97);
  expect(route.polygons[31]).toBe(surface.mesh.offMeshConnectionAttachments[0]!.offMeshNode);
  const { app, nav, world, request } = game();
  expect(nav.route({ from, to })).toEqual({ status: "capacity", resource: "corridor" });
  expect(route3D(surface, { from, to })).toEqual({ status: "capacity", resource: "corridor" });
  const id = request();
  app.step();
  expect(nav.inspect(id)).toMatchObject({ outcome: "continuing", length: 31, suffixCount: 66 });
  let rides = 0;
  const windows = new Set<number>();
  for (let i = 0; i < 600; i++) {
    const state = nav.inspect(id);
    if (state.status === "arrived") break;
    expect(state.length).toBeLessThanOrEqual(32);
    expect(state.count).toBeLessThanOrEqual(32);
    expect(state.goalX).toBe(95.5);
    expect(state.retries).toBe(0);
    const at = world.get(id, Transform3D);
    expect(nav.locate({ point: [at.x, at.y, at.z], horizontal: 0, vertical: 0 })).toMatchObject({
      status: "located",
      floor: rides ? 31 : 0,
    });
    windows.add(state.suffixCount);
    if (state.status === "traversing") {
      expect(state.action).toBe("ride");
      expect(state.xs[state.corner]).toBe(30.5);
      expect(state.xs[state.corner + 1]).toBe(31.5);
      expect(state.ys[state.corner + 1]).toBe(4);
      world.set(id, Transform3D, { x: 31.5, y: 4 });
      expect(nav.completeLink(id, state.generation, true)).toBe(true);
      rides++;
    } else {
      expect(state.status).toBe("walking");
      world.set(id, Transform3D, { x: at.x + state.vx / 60, z: at.z + state.vz / 60 });
    }
    app.step();
  }
  expect(rides).toBe(1);
  expect(windows.size).toBeGreaterThanOrEqual(4);
  expect(nav.inspect(id)).toMatchObject({
    status: "arrived",
    outcome: "complete",
    floor: 31,
    suffixCount: 0,
  });
});

test("a goal radius larger than the window still permits progress through every portal", () => {
  const { app, nav, world, request } = game({ corridor: 3 });
  const id = request();
  world.set(id, NavAgent3D, { stopDistance: 4 });
  setDestination3D(world, id, [15.5, 0, 1], 0);
  app.step();
  for (let step = 0; step < 100 && nav.inspect(id).status === "walking"; step++) {
    const { vx } = nav.inspect(id);
    expect(vx).toBeGreaterThan(0);
    world.set(id, Transform3D, { x: world.getField(id, Transform3D, "x") + vx / 60 });
    app.step();
  }
  expect(nav.inspect(id)).toMatchObject({ status: "arrived", retries: 0, suffixCount: 0 });
  expect(Math.abs(world.getField(id, Transform3D, "x") - 15.5)).toBeLessThanOrEqual(4);
});

test("a solved step across an open portal keeps the walk within the body radius", () => {
  const { app, nav, world, request } = game({ retries: 0 });
  const id = request();
  world.set(id, Transform3D, { x: 1.5 });
  setDestination3D(world, id, [5.5, 0, 1], 0);
  app.step();
  world.set(id, Transform3D, { x: 1 - Number.EPSILON });
  app.step();
  expect(nav.inspect(id)).toMatchObject({ status: "walking", retries: 0 });
  expect(nav.inspect(id).vx).toBeGreaterThan(0);
  world.set(id, Transform3D, { x: 0.99 });
  app.step();
  expect(nav.inspect(id)).toMatchObject({ status: "walking", retries: 0 });
  expect(nav.inspect(id).vx).toBeGreaterThan(0);
  world.set(id, Transform3D, { x: 0.79 });
  app.step();
  expect(nav.inspect(id).status).toBe("blocked");
});

test("a solved foot can return across a narrow strip within its radius", () => {
  const { app, nav, world, request } = game({ retries: 0 }, decks({ 1: 0.95, 2: 1 }));
  const id = request();
  world.set(id, Transform3D, { x: 1.5 });
  setDestination3D(world, id, [5.5, 0, 1], 0);
  app.step();
  world.set(id, Transform3D, { x: 0.94 });
  app.step();
  expect(nav.inspect(id)).toMatchObject({ status: "walking", retries: 0 });
  expect(nav.inspect(id).vx).toBeGreaterThan(0);
  world.set(id, Transform3D, { x: 0.79 });
  app.step();
  expect(nav.inspect(id).status).toBe("blocked");
});

function twoRows(mesh: NavMesh, columns: number) {
  return encodeSurface({
    bounds: [0, 0, 0, mesh.tileWidth * columns, 5, mesh.tileHeight * 2],
    scene: "portals.scene",
    geometry: 1,
    profile,
    mesh,
    floors: mesh.nodes.map(() => 0),
    areas: [],
    links: [],
  });
}

test("a baked surface preserves zero and custom polygon flags beside ordinary ground", () => {
  const mesh = createNavMesh();
  mesh.tileWidth = 3;
  mesh.tileHeight = 2;
  addStrips(mesh, 0, [[0, 3, 0]]);
  const tile = Object.values(mesh.tiles)[0]!;
  tile.polys[0]!.flags = 0;
  tile.polys[2]!.flags = 7;
  const restored = openSurface(twoRows(mesh, 1));
  expect(restored.mesh.nodes.map((node) => node.flags)).toEqual([0, 1, 7]);
});

for (const halfGap of [0.05, 0.0000002]) {
  test(`a nearby leg across a ${2 * halfGap} m gap still requires the walk around it`, () => {
    const mesh = createNavMesh();
    mesh.tileWidth = 2;
    mesh.tileHeight = 2;
    // Two separated strips are connected by the next tile at z = 2.
    addStrips(
      mesh,
      0,
      [
        [0, 1, 0],
        [2, 3, 0],
      ],
      { 1: 1 - halfGap, 2: 1 + halfGap, 3: 2 },
    );
    addStrips(mesh, 0, [[0, 2, 0]], {}, 1);
    const map = twoRows(mesh, 1);
    const { app, nav, world, request } = game({ retries: 0 }, map);
    const id = request();
    expect(nav.route({ from, to: endpoint(1.5, 0) }, 32).status).toBe("complete");
    world.set(id, Transform3D, { x: 1.5 });
    setDestination3D(world, id, [1.9, 0, 1], 0);
    app.step();
    expect(nav.inspect(id).status).toBe("walking");
    world.set(id, Transform3D, { x: 1 - halfGap * 1.2 });
    app.step();
    expect(nav.inspect(id).status).toBe("blocked");
  });
}

const walkSpeed = 6.4;
const quantize = (v: number) => (Math.round((v / walkSpeed) * 32767) / 32767) * walkSpeed;

for (const { speed, acceleration, turnRate, drift, corridor, steps, stopAt } of [
  { speed: walkSpeed, acceleration: 0, turnRate: 0, drift: 0.007, corridor: 32, steps: 240 },
  {
    speed: walkSpeed,
    acceleration: 0,
    turnRate: 0,
    drift: 0.0005,
    corridor: 32,
    steps: 240,
    stopAt: 20,
  },
  { speed: 3, acceleration: 15, turnRate: 8, drift: 0.0005, corridor: 32, steps: 460 },
  { speed: walkSpeed, acceleration: 6, turnRate: 8, drift: 0.007, corridor: 4, steps: 390 },
  { speed: walkSpeed, acceleration: 6, turnRate: 0, drift: 0.007, corridor: 4, steps: 390 },
  { speed: walkSpeed, acceleration: 10, turnRate: 8, drift: 0.0005, corridor: 4, steps: 300 },
]) {
  test(`${drift} m of edge drift allows progress with acceleration ${acceleration} and turn rate ${turnRate}`, () => {
    const { app, nav, world, request } = game({ corridor, retries: 0 });
    const id = request();
    world.set(id, NavAgent3D, { speed, acceleration, turnRate, stopDistance: 0.02 });
    world.set(id, Transform3D, { z: 0 });
    setDestination3D(world, id, [20.5, 0, 0], 0);
    for (let i = 0; i < steps; i++) {
      app.step();
      const state = nav.inspect(id);
      if (state.status !== "walking") break;
      const { x, z } = world.get(id, Transform3D);
      expect(Math.hypot(state.vx, state.vz)).toBeLessThanOrEqual(speed + 1e-8);
      world.set(id, Transform3D, {
        x: i === stopAt ? x : x + quantize(state.vx) * app.stepDt,
        z: z + quantize(state.vz) * app.stepDt - drift,
      });
    }
    expect(nav.inspect(id)).toMatchObject({ status: "arrived", retries: 0 });
  });
}

test("a sideways push at speed leaves room for a turn toward the distant goal", () => {
  const { app, nav, world, request } = game({ retries: 0 });
  const id = request();
  world.set(id, NavAgent3D, { speed: walkSpeed, turnRate: 8 });
  world.set(id, Transform3D, { z: 0 });
  setDestination3D(world, id, [20.5, 0, 0], 0);
  app.step();
  world.set(id, Transform3D, { x: 0.6, z: -0.15 });
  app.step();
  const turn = nav.inspect(id);
  expect(turn.vz).toBeGreaterThan(0);
  expect(turn.vx).toBeGreaterThan(walkSpeed / 2);
});

test("quantized steps follow a partial portal after landing just short of its corner", () => {
  const mesh = createNavMesh();
  mesh.tileWidth = 15;
  mesh.tileHeight = 4;
  // Two openings in the same edge leave a wall from x=3 to x=12 at z=4.
  addStrips(
    mesh,
    0,
    [
      [0, 1, 0],
      [2, 4, 0],
    ],
    { 1: 3, 2: 12, 3: 14, 4: 15 },
  );
  addStrips(mesh, 0, [[0, 1, 0]], { 1: 15 }, 1);
  const map = twoRows(mesh, 1);
  const { app, nav, world, request } = game({ corridor: 3, retries: 0 }, map);
  const id = request();
  world.set(id, NavAgent3D, { speed: walkSpeed, turnRate: 0 });
  world.set(id, Transform3D, { x: 1.5 });
  setDestination3D(world, id, [14.5, 0, 1], 0);
  app.step();
  expect(nav.inspect(id).suffixCount).toBe(1);
  world.set(id, Transform3D, { x: 2.9999996, z: 3.9999992 });
  for (let i = 0; i < 160; i++) {
    app.step();
    const state = nav.inspect(id);
    if (state.status !== "walking") break;
    const { x, z } = world.get(id, Transform3D);
    if (x > 3 && x < 12) expect(z).toBeGreaterThanOrEqual(4);
    const dx = quantize(state.vx) * app.stepDt;
    if (i === 0) expect(dx).toBeGreaterThan(0.1);
    world.set(id, Transform3D, { x: x + dx, z: z + quantize(state.vz) * app.stepDt });
  }
  expect(nav.inspect(id)).toMatchObject({ status: "arrived", retries: 0 });
});

test("a displaced foot approaches the opening when a quantized step clips at the wall", () => {
  const mesh = createNavMesh();
  mesh.tileWidth = 3;
  mesh.tileHeight = 16;
  addStrips(mesh, 0, [[0, 1, 0]], { 1: 3 });
  addStrips(mesh, 0, [[0, 1, 0]], { 0: 2, 1: 3 }, 1);
  const map = twoRows(mesh, 1);
  const { app, nav, world, request } = game({ retries: 0 }, map);
  const id = request();
  world.set(id, NavAgent3D, { speed: walkSpeed, turnRate: 0, stopDistance: 0.02 });
  world.set(id, Transform3D, { x: 2.5 });
  setDestination3D(world, id, [2.00005, 0, 31], 0);
  app.step();
  world.set(id, Transform3D, { x: 1.99985, z: 15.9999996 });
  for (let i = 0; i < 160; i++) {
    app.step();
    const state = nav.inspect(id);
    if (state.status !== "walking") break;
    const { x, z } = world.get(id, Transform3D);
    if (z > 16) expect(x).toBeGreaterThanOrEqual(2);
    expect(Math.hypot(state.vx, state.vz)).toBeLessThanOrEqual(walkSpeed + 1e-8);
    world.set(id, Transform3D, {
      x: x + quantize(state.vx) * app.stepDt,
      z: z + quantize(state.vz) * app.stepDt,
    });
  }
  expect(nav.inspect(id)).toMatchObject({ status: "arrived", retries: 0 });
});

test("a body pushed down an angled wall can walk back to its opening", () => {
  const mesh = createNavMesh();
  mesh.tileWidth = 8;
  mesh.tileHeight = 48;
  // The wall from (1,16) to (6,17.5) slopes away from the opening at x=1.
  const ground: [number, number][] = [
    [0, 0],
    [0, 16],
    [0, 48],
    [1, 48],
    [1, 16],
    [1, 0],
    [6, 17.5],
    [6, 0],
  ];
  addGround(
    mesh,
    ground.flatMap(([x, z]) => [x, 0, z]),
    [
      [5, 4, 6, 7],
      [0, 1, 4, 5],
      [1, 2, 3, 4],
    ].map((vertices) => ({ vertices, flags: 1, area: 0 })),
    [0, 0, 0, 8, 5, 48],
    0,
    0,
  );
  const { app, nav, world, request } = game({ retries: 0, stallSteps: 60 }, twoRows(mesh, 1));
  function displaced() {
    const id = request();
    world.set(id, NavAgent3D, { speed: walkSpeed, acceleration: 15, turnRate: 8 });
    world.set(id, Transform3D, { x: 1.01 });
    setDestination3D(world, id, [0.5, 0, 47], 0);
    app.step();
    world.set(id, Transform3D, { x: 6, z: 17.5 });
    return id;
  }
  const fixed = displaced();
  for (let i = 0; i <= 60; i++) app.step();
  expect(nav.inspect(fixed).status).toBe("blocked");
  const id = displaced();
  for (let i = 0; i < 600; i++) {
    app.step();
    const state = nav.inspect(id);
    if (state.status !== "walking") break;
    const { x, z } = world.get(id, Transform3D);
    if (x > 1.0001) expect(z).toBeLessThanOrEqual(16 + 0.3 * (x - 1) + 0.0001);
    expect(Math.hypot(state.vx, state.vz)).toBeLessThanOrEqual(walkSpeed + 1e-8);
    world.set(id, Transform3D, {
      x: x + quantize(state.vx) * app.stepDt,
      z: z + quantize(state.vz) * app.stepDt,
    });
  }
  expect(nav.inspect(id)).toMatchObject({ status: "arrived", retries: 0 });
});

function landings(rise: number) {
  const mesh = createNavMesh();
  mesh.tileWidth = mesh.tileHeight = 2;
  // Four tiles meet at (2, 2). Heights increase clockwise from the first tile.
  addStrips(mesh, 0, [[0, 1, 0]], { 1: 2 });
  addStrips(mesh, 1, [[0, 1, rise]], { 0: 2, 1: 4 });
  addStrips(mesh, 1, [[0, 1, 2 * rise]], { 0: 2, 1: 4 }, 1);
  addStrips(mesh, 0, [[0, 1, 3 * rise]], { 1: 2 }, 1);
  return twoRows(mesh, 2);
}

test("a solved foot can return through the connected tiles of a shared vertex", () => {
  const { app, nav, world, request } = game({ retries: 0 }, landings(0));
  const id = request();
  world.set(id, NavAgent3D, { turnRate: 0 });
  setDestination3D(world, id, [1.5, 0, 1.5], 0);
  app.step();
  world.set(id, Transform3D, { x: 2.0000003, z: 2.0000006 });
  app.step();
  expect(nav.inspect(id)).toMatchObject({ status: "walking", retries: 0 });
  expect(nav.inspect(id).vx).toBeLessThan(0);
});

test("a turn shared by adjacent stair landings takes a single step", () => {
  const { app, nav, world, request } = game({ retries: 0 }, landings(0.25));
  const id = request();
  world.set(id, Transform3D, { x: 0.1, z: 0.1 });
  world.set(id, NavAgent3D, { turnRate: 0 });
  setDestination3D(world, id, [0.1, 0.75, 3], 0);
  app.step();
  world.set(id, Transform3D, { x: 2, y: 0.5, z: 2 });
  app.step();
  expect(nav.inspect(id).vx).toBeLessThan(0);
  expect(nav.inspect(id).vz).toBeGreaterThan(0);
});

test("braking to zero keeps the current motor heading", () => {
  const { app, nav, world } = game();
  const id = world.spawn();
  addTransform3D(world, id, { x: 0.5, z: 1 });
  world.add(id, CharacterMotor3D, { heading: 1.25, relativeVx: -0.25 });
  world.add(id, NavAgent3D, { drive: true, acceleration: 15, turnRate: 0 });
  setDestination3D(world, id, [5.5, 0, 1], 0);
  app.step();
  expect(nav.inspect(id)).toMatchObject({ status: "walking", vx: 0, vz: 0 });
  expect(world.getField(id, CharacterMotor3D, "facing")).toBe(1.25);
});

test("oscillation at a fixed waypoint consumes the same stall budget after restore", () => {
  const limits = { retries: 0, stallSteps: 4 };
  const { app, nav, world, request } = game(limits);
  const id = request();
  setDestination3D(world, id, [5.5, 0, 1], 0);
  app.step();
  world.set(id, Transform3D, { x: 0.49 });
  app.step();
  const cold = game(limits);
  cold.world.restore(world.snapshot());
  for (const x of [0.5, 0.49, 0.5]) {
    expect(nav.inspect(id).status).toBe("walking");
    world.set(id, Transform3D, { x });
    cold.world.set(id, Transform3D, { x });
    app.step();
    cold.app.step();
    expect(cold.world.stateHash()).toBe(world.stateHash());
  }
  expect(nav.inspect(id).status).toBe("blocked");
});

test("small solved advances can accumulate enough progress to keep walking", () => {
  const { app, nav, world, request } = game({ retries: 0, stallSteps: 4 });
  const id = request();
  setDestination3D(world, id, [5.5, 0, 1], 0);
  for (let step = 0; step < 12; step++) {
    world.set(id, Transform3D, { x: 0.5 + step * 0.00004 });
    app.step();
  }
  expect(nav.inspect(id)).toMatchObject({ status: "walking", retries: 0 });
});

test("a sub-millimetre portal with no room to advance exhausts the retry allowance", () => {
  const { app, nav, world, request } = game({ corridor: 2, retries: 1 }, decks({ 2: 1.0004 }));
  const id = request();
  world.set(id, Transform3D, { x: 0.9996 });
  setDestination3D(world, id, [5.5, 0, 1], 0);
  app.stepN(3);
  expect(nav.inspect(id)).toMatchObject({ status: "blocked", retries: 1, suffixCount: 0 });
  expect(nav.stats).toMatchObject({ starts: 0, waiting: 0, suffixAvailable: 66 });
});

test("one free slot cannot admit a lift and its landing together", () => {
  const map = decks({ 30: 30.4996 });
  const { app, nav, world, request } = game({ corridor: 3, retries: 1 }, map);
  const id = request();
  world.set(id, Transform3D, { x: 28.5 });
  app.step();
  const { corridor, suffixCount } = nav.inspect(id);
  expect(corridor).toHaveLength(3);
  expect(suffixCount).toBe(66);
  expect(corridor[2]).toBe(openSurface(map).mesh.offMeshConnectionAttachments[0]!.startPolyNode);
  const x = 30.4992;
  expect(nav.locate(endpoint(x, 0))).toMatchObject({ status: "located", polygon: corridor[1] });
  world.set(id, Transform3D, { x });
  app.stepN(3);
  expect(nav.inspect(id).status).toBe("blocked");
  expect(nav.inspect(id)).toMatchObject({ retries: 1, vx: 0, vz: 0, suffixCount: 0 });
  expect(nav.stats).toMatchObject({ starts: 0, waiting: 0, suffixAvailable: 66 });
});

test("a refill keeps the motor claim and a new owner releases the retained route", () => {
  const { app, nav, world } = game();
  const id = world.spawn();
  addTransform3D(world, id, { x: 0.5, z: 1 });
  world.add(id, CharacterMotor3D);
  world.add(id, NavAgent3D, { drive: true, continuation: true });
  setDestination3D(world, id, to.point, 31);
  app.step();
  const { motor } = nav.inspect(id);
  expect(motor).toBeGreaterThan(0);
  world.set(id, Transform3D, { x: 23.5 });
  app.stepN(2);
  expect(nav.inspect(id)).toMatchObject({ motor, suffixCount: 42, status: "walking" });
  expect(world.getField(id, CharacterMotor3D, "generation")).toBe(motor);
  const manual = claimMotor3D(world, id, 1);
  app.step();
  expect(nav.inspect(id)).toMatchObject({ status: "idle", motor: 0, suffixCount: 0 });
  expect(nav.stats.suffixAvailable).toBe(66);
  expect(driveMotor3D(world, id, manual, { x: 1, z: 0 })).toBe(true);
});

for (const closeLift of [false, true]) {
  test(
    "a pending refill resumes in scheduler order across rollback and cold restore, close lift=" +
      closeLift,
    () => {
      const options = { starts: 1, expansions: 16, suffix: 132 };
      const live = game(options);
      const { app, nav, world, request } = live;
      const id = request();
      for (let i = 0; i < 10 && nav.inspect(id).status === "pending"; i++) app.step();
      expect(nav.inspect(id).suffixCount).toBe(66);
      world.set(id, Transform3D, { x: 22.5 });
      app.step();
      expect(nav.inspect(id).outcome).toBe("continuing");
      const second = request();
      world.set(id, Transform3D, { x: 23.5 });
      app.step();
      expect(nav.inspect(id)).toMatchObject({ outcome: "pending", status: "walking", vx: 12 });
      expect(nav.stats.waiting).toBe(2);
      const checkpoint = world.snapshot();
      const run = (room: ReturnType<typeof game>) => {
        const trace = [];
        if (closeLift) room.nav.setLink("lift", false);
        else room.world.set(id, Transform3D, { x: 30.5 });
        for (let i = 0; i < 10; i++) {
          room.app.step();
          const state = room.nav.inspect(id);
          if (closeLift) {
            expect(state).toMatchObject({ suffixCount: 0, vx: 0, vz: 0 });
          } else if (state.outcome === "pending") {
            expect(state).toMatchObject({ status: "walking", vx: 0, vz: 0 });
          }
          trace.push([
            room.world.stateHash(),
            room.nav.stats,
            state.outcome,
            state.corridor,
            room.nav.inspect(second).status,
          ]);
        }
        if (closeLift) {
          expect(room.nav.inspect(id).outcome).toBe("unreachable");
          expect(room.nav.inspect(second).outcome).toBe("unreachable");
        } else {
          expect(room.nav.inspect(id)).toMatchObject({ status: "traversing", action: "ride" });
          expect(room.nav.inspect(second).suffixCount).toBe(66);
        }
        return trace;
      };
      const cold = game(options);
      const expected = run(live);
      cold.world.restore(checkpoint);
      expect(run(cold)).toEqual(expected);
      world.restore(checkpoint);
      expect(run(live)).toEqual(expected);
    },
  );
}

test("a replacement or displacement during refill withdraws the previous walk", () => {
  const { app, nav, world, request } = game();
  const id = request();
  app.step();
  world.set(id, Transform3D, { x: 23.5 });
  app.step();
  const snapshot = world.snapshot();
  const cold = game();
  cold.world.restore(snapshot);
  for (const room of [{ app, nav, world }, cold]) {
    setDestination3D(room.world, id, [10, 0, 1], 0);
    expect(room.nav.stats.suffixAvailable).toBe(66);
    room.app.step();
    expect(room.nav.inspect(id).vx).toBeLessThan(0);
  }
  expect(cold.world.stateHash()).toBe(world.stateHash());
  world.restore(snapshot);
  world.set(id, Transform3D, { x: 40, y: 4 });
  app.step();
  expect(nav.inspect(id)).toMatchObject({ status: "pending", vx: 0, vz: 0, suffixCount: 0 });
  expect(nav.stats.suffixAvailable).toBe(66);
});

test("reserve the entire suffix or stop, then reuse released space across agent lifetimes", () => {
  const { app, nav, world, request } = game({ suffix: 131, starts: 3, expansions: 320 });
  const first = request(),
    second = request(),
    fixed = request(false);
  app.step();
  expect(nav.stats).toMatchObject({ exhausted: 2, suffixAvailable: 65 });
  expect(nav.inspect(first)).toMatchObject({
    outcome: "continuing",
    suffixRequired: 66,
    suffixAvailable: 131,
  });
  expect(nav.inspect(second)).toMatchObject({
    outcome: "capacity",
    resource: "suffix",
    suffixRequired: 66,
    suffixAvailable: 65,
    length: 0,
    count: 0,
    vx: 0,
    vz: 0,
  });
  expect(nav.inspect(fixed)).toMatchObject({ status: "capacity", resource: "corridor" });
  stopAgent3D(world, first);
  expect(nav.stats.suffixAvailable).toBe(131);
  setDestination3D(world, second, to.point);
  app.step();
  expect(nav.inspect(second).outcome).toBe("continuing");
  world.remove(second, NavAgent3D);
  expect(nav.stats.suffixAvailable).toBe(131);
});

test("partial walks exhaust their proven suffix without claiming arrival", () => {
  const { app, nav, world, request } = game();
  const id = request();
  world.set(id, Transform3D, { x: 95.5, y: 4 });
  world.set(id, NavAgent3D, { partial: true });
  setDestination3D(world, id, from.point, 0);
  app.step();
  expect(nav.inspect(id)).toMatchObject({
    outcome: "continuing",
    incomplete: true,
    suffixCount: 33,
  });
  for (let i = 0; i < 400 && nav.inspect(id).status === "walking"; i++) {
    world.set(id, Transform3D, {
      x: world.getField(id, Transform3D, "x") + nav.inspect(id).vx / 60,
    });
    app.step();
  }
  expect(nav.inspect(id)).toMatchObject({
    status: "partial",
    outcome: "partial",
    floor: 31,
    suffixCount: 0,
  });
  expect(world.getField(id, Transform3D, "x")).toBeCloseTo(31, 0);
});

test("a window must fit a directed crossing and a room must fit its retained suffix", () => {
  for (const [options, resource] of [
    [{ corridor: 2, suffix: 128 }, "corridor"],
    [{ suffix: 0 }, "suffix"],
    [{ frontier: 32 }, "frontier"],
  ] as const) {
    const { app, nav, request } = game(options);
    const id = request();
    app.step();
    expect(nav.inspect(id)).toMatchObject({
      outcome: "capacity",
      resource,
      length: 0,
      vx: 0,
      vz: 0,
    });
    expect(nav.stats.suffixAvailable).toBe(nav.limits.suffix);
  }
});
