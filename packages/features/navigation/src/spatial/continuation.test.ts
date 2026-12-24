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
import { openSurface, surfaceDigest, type Surface3D } from "./map";

const endpoint = (x: number, y: number) => ({
  point: [x, y, 1] as Vec3,
  horizontal: 0.2,
  vertical: 0.2,
});
const from = endpoint(0.5, 0);
const to = endpoint(95.5, 4);
const lift = { name: "lift", action: "ride", start: endpoint(30.5, 0), end: endpoint(31.5, 4) };

// Explicit quads keep the off-mesh node at entry 32 independently of voxel simplification.
function decks(edges: Readonly<Record<number, number>> = {}) {
  const mesh = createNavMesh();
  const bounds: Box3 = [0, 0, 0, 96, 5, 2];
  mesh.tileWidth = 96;
  mesh.tileHeight = 2;
  const vertices: number[] = [],
    polygons = [],
    floors = [];
  for (const [start, end, y] of [
    [0, 31, 0],
    [31, 96, 4],
  ] as const) {
    for (let x: number = start; x <= end; x++) {
      const i = vertices.length / 3;
      const edge = edges[x] ?? x;
      vertices.push(edge, y, 0, edge, y, 2);
      if (x === end) break;
      polygons.push({ vertices: [i, i + 1, i + 3, i + 2], flags: 1, area: 0 });
      floors.push(start);
    }
  }
  const tile = polygonsToNavMeshTilePolys(polygons, vertices, 0, bounds);
  const profile = {
    cellSize: 0.1,
    cellHeight: 0.1,
    height: 1.8,
    radius: 0.2,
    climb: 0.3,
    slope: 45,
  };
  addTile(
    mesh,
    buildTile({
      ...tile,
      ...polysToTileDetailMesh(tile.polys),
      bounds,
      tileX: 0,
      tileY: 0,
      tileLayer: 0,
      cellSize: profile.cellSize,
      cellHeight: profile.cellHeight,
      walkableHeight: profile.height,
      walkableRadius: profile.radius,
      walkableClimb: profile.climb,
    }),
  );
  addOffMeshConnection(mesh, {
    start: lift.start.point,
    end: lift.end.point,
    radius: 0.1,
    direction: OffMeshConnectionDirection.START_TO_END,
    flags: 1,
    area: 0,
  });
  const data = JSON.stringify({
    scene: "decks.scene",
    geometry: 1,
    profile,
    mesh,
    floors,
    areas: [],
    links: [lift],
  } satisfies Surface3D);
  return { data, digest: surfaceDigest(data) };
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
