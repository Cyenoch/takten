import { expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import { Effect } from "effect";
import { assetsPlugin } from "@takten/assets";
import { aiPlugin, SquadMember } from "@takten/ai";
import { makeNoise3D, perception3DPlugin, perceptionStats3D, Senses3D } from "@takten/ai/spatial";
import {
  Physics3D,
  geometryCatalog3D,
  CharacterMotor3D,
  CharacterController3D,
  claimMotor3D,
  driveMotor3D,
  Collider3D,
  physics3dPlugin,
  RigidBody3D,
} from "@takten/physics3d";
import { rapierPhysics3d } from "@takten/physics3d-rapier";
import { headlessPlatform } from "@takten/platform/headless";
import { runTest } from "@takten/core/testing";
import { buildApp, createApp, type App } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import {
  ComponentRegistry,
  compileScene,
  spawnScene,
  parseDocument,
  resolveDocument,
} from "@takten/scene";
import { addTransform3D, transformPlugin, Transform3D } from "@takten/transform";
import { SCENE_DATA_VERSION, type SceneData } from "@takten/scene/runtime";
import { authoring as transforms } from "@takten/transform/authoring";
import { fixedOccurrences3D, physics3dAuthoring } from "@takten/physics3d/authoring";
import {
  NavAgent3D,
  navigation3DPlugin,
  Navigation3D,
  setDestination3D,
  stopAgent3D,
  type Endpoint3D,
  type MapRecipe3D,
} from "@takten/navigation/spatial";
import { openSurface, routeFilter, project } from "@takten/navigation/spatial/map";
import { bakeNavigation3D } from "./navigation3d";
import { documentsModule, NO_PREFABS } from "./projectTypes";
import { getMiniGameUtf8Prelude } from "./miniGame";

const scene = "harbor.scene";
const profile = { cellSize: 0.2, cellHeight: 0.1, radius: 0.4, height: 1.8, climb: 0.3, slope: 45 };
const endpoint = (x: number, y: number, z: number): Endpoint3D => ({
  point: [x, y, z],
  horizontal: 0.6,
  vertical: 0.6,
});
const from = endpoint(2, 0, 2),
  to = endpoint(8, 4, 8);
const link = { name: "lift", action: "ride", start: endpoint(5, 0, 5), end: endpoint(5, 4, 5) };
const deck = (y: number) => ({
  Transform3D: { x: 5, y: y - 0.25, z: 5 },
  RigidBody3D: { type: "fixed" },
  Collider3D: { hx: 5, hy: 0.25, hz: 5 },
});
function occurrences(entities: Record<string, unknown>) {
  const registry = new ComponentRegistry({ names: { physics3d: ["world"] } }).use(
    transforms,
    physics3dAuthoring(),
  );
  const source = parseDocument(JSON.stringify({ entities }), scene, registry);
  return fixedOccurrences3D(
    resolveDocument(new Map([[scene, source]]), registry, scene).entities,
    registry,
  );
}
const fixed = occurrences({ lower: deck(0), upper: deck(4) });
function bake(options: Partial<MapRecipe3D> = {}) {
  return bakeNavigation3D({ scene, profile, links: [link], ...options }, fixed);
}
function game(
  asset = bake(),
  capacity = 64,
  expansions = 1,
  options: { frontier?: number; corridor?: number; retries?: number } = {},
) {
  const app = buildTestApp(
    createApp({ rollback: true, deterministic: true, maxEntities: 1024 })
      .use(transformPlugin)
      .use(navigation3DPlugin(asset, { capacity, expansions, starts: 3, ...options })),
  );
  const nav = app.get(Navigation3D);
  const { world } = app;
  function request() {
    const id = world.spawn();
    addTransform3D(world, id, { x: 2, z: 2 });
    world.add(id, NavAgent3D, capacity === 500 ? { speed: 0, mask: 0, layers: 0 } : {});
    setDestination3D(world, id, to.point);
    return id;
  }
  return { app, nav, world, request };
}

test("mini games deliver large scenes and navigable maps losslessly on a bare host", async () => {
  const asset = bake({ links: [{ ...link, name: "升降梯 🚡" }] });
  const navigation3D = Object.fromEntries(
    Array.from({ length: 24 }, (_, i) => [`雪谷 ${i}`, asset]),
  );
  const harbor: SceneData = {
    file: scene,
    formatVersion: SCENE_DATA_VERSION,
    fields: {},
    entities: Array.from({ length: 1024 }, (_, i) => ({
      id: `loading-bay-${i}`,
      parent: i - 1,
      components: {},
    })),
  };
  const documents = { [scene]: harbor };
  for (const target of ["wechat", "douyin"] as const) {
    const source = documentsModule(
      documents,
      { navigation3D, names: {}, playedByCode: [] },
      target,
    );
    const entry = `${import.meta.dir}/loadMaps.ts`;
    const result = await Bun.build({
      entrypoints: [entry],
      files: {
        [entry]: `import { documents, navigation3D } from "./documents.ts";
          globalThis.snapshot = JSON.stringify({ documents, navigation3D });`,
        [`${import.meta.dir}/documents.ts`]: source,
        [`${import.meta.dir}/prefabs`]: NO_PREFABS,
      },
      target: "browser",
      format: "iife",
      minify: true,
      define: { "process.env.NODE_ENV": '"production"' },
    });
    const bundle = result.outputs[0]!;
    const original = JSON.stringify({ documents, navigation3D });
    expect(bundle.size).toBeLessThan(Buffer.byteLength(original) / 2);
    const context = { TextDecoder: undefined, Buffer: undefined, snapshot: "" };
    runInNewContext(`${await getMiniGameUtf8Prelude()}\n${await bundle.text()}`, context);
    expect(context.snapshot).toBe(original);
    const restored = JSON.parse(context.snapshot).navigation3D["雪谷 0"];
    expect(openSurface(restored, profile).links[0]!.name).toBe("升降梯 🚡");
    expect(game(restored).nav.route({ from, to }, 256).status).toBe("complete");
  }
});

test("stacked decks preserve both directions, explicit partial progress and a bounded floor hint", () => {
  const { nav, world } = game();
  const before = world.stateHash();
  const middle = { ...endpoint(5, 2.1, 5), vertical: 3 };
  const result = nav.locate(middle);
  expect(result.status).toBe("ambiguous");
  if (result.status !== "ambiguous") throw Error(result.status);
  expect(nav.locate({ ...middle, floor: result.floors[1] })).toMatchObject({
    status: "located",
    floor: result.floors[1],
  });
  expect(nav.locate(endpoint(-200, 0, 2)).status).toBe("outside");
  const path = nav.route({ from, to }, 256);
  expect(path.status).toBe("complete");
  if (path.status === "complete")
    expect(path.path.filter((p) => p.crossing !== undefined)).toHaveLength(1);
  expect(nav.route({ from: to, to: from }, 256).status).toBe("unreachable");
  expect(nav.route({ from: to, to: from, partial: true }, 256).status).toBe("partial");
  expect(world.stateHash()).toBe(before);
  nav.setLink("lift", false);
  expect(nav.route({ from, to }, 256).status).toBe("unreachable");
});

test("baking checks physical inputs, clearance, link attachment, area conflicts and map identity", () => {
  const asset = bake();
  expect(asset).toEqual(bake());
  expect(() => game({ ...asset, data: asset.data + " " })).toThrow(/digest/);
  expect(() => navigation3DPlugin(asset, { profile: { ...profile, height: 2 } })).toThrow(
    /profile/,
  );
  expect(() => bake({ profile: { ...profile, cellSize: 0.00001 } })).toThrow(/raster/);
  expect(() => bake({ links: [{ ...link, end: link.start }] })).toThrow(/zero length/);
  expect(() =>
    bake({ links: [{ ...link, end: { ...endpoint(5, 2.1, 5), vertical: 3 } }] }),
  ).toThrow(/ambiguous/);
  const area = { name: "oil", cost: 4, min: [0, -1, 0], max: [10, 1, 10] } as const;
  expect(() =>
    bake({
      areas: [
        { ...area, min: [...area.min], max: [...area.max] },
        { name: "mud", cost: 1, min: [0, -1, 0], max: [10, 1, 10] },
      ],
    }),
  ).toThrow(/overlapping/);
  const low = bakeNavigation3D(
    { scene, profile },
    occurrences({ lower: deck(0), roof: deck(1.5) }),
  );
  expect(game(low).nav.locate(from).status).toBe("outside");
  const altered = game(bake({ profile: { ...profile, radius: 0.5 } }));
  expect(() => altered.world.restore(game(asset).world.snapshot())).toThrow();
});

test("restore into a fresh world at each expansion resumes the exact frontier and rejects obsolete movement", () => {
  const asset = bake();
  const { app, world, nav, request } = game(asset);
  const id = request();
  for (let i = 0; i < 64; i++) {
    const cold = game(asset);
    cold.world.restore(world.snapshot());
    cold.app.step();
    app.step();
    expect(nav.stats.expanded).toBeLessThanOrEqual(1);
    expect(cold.nav.stats).toEqual(nav.stats);
    expect(cold.world.stateHash()).toBe(world.stateHash());
    if (nav.inspect(id).status !== "pending") break;
  }
  expect(nav.inspect(id).status).toBe("walking");
  nav.setLink("lift", false);
  app.step();
  expect(nav.inspect(id)).toMatchObject({ status: "pending", vx: 0, vz: 0 });
  setDestination3D(world, id, from.point);
  app.step();
  expect(nav.inspect(id).status).toBe("arrived");
  world.set(id, Transform3D, { y: 4 });
  setDestination3D(world, id, from.point);
  for (let i = 0; i < 64; i++) app.step();
  expect(nav.inspect(id).status).toBe("unreachable");
});

test("500 simultaneous goals share the actual start and expansion caps", () => {
  const { app, nav, request } = game(bake(), 500, 16);
  const ids = Array.from({ length: 500 }, request);
  for (let i = 0; i < 600; i++) {
    app.step();
    expect(nav.stats.expanded).toBeLessThanOrEqual(16);
    expect(nav.stats.starts).toBeLessThanOrEqual(3);
    if (!nav.stats.waiting) break;
  }
  expect(nav.inspect(ids.at(-1)!).status).toBe("walking");
});

function physical(run: (app: App) => void, asset = bake()) {
  const builder = createApp({ rollback: true, deterministic: true, maxEntities: 128 })
    .use(transformPlugin)
    .use(physics3dPlugin({ motors: true, backend: rapierPhysics3d() }))
    .use(navigation3DPlugin(asset, { expansions: 1 }))
    .use(perception3DPlugin({ hearing: 1, rays: 1 }))
    .use(assetsPlugin)
    .use(aiPlugin({ brains: [] }));
  return runTest(
    Effect.map(buildApp(builder), run),
    headlessPlatform({ readFile: (path) => Bun.file(path).bytes() }),
  );
}

test("committed floors block vision, a sensor does not and a heard position expires across slot reuse", () =>
  physical((app) => {
    const { world } = app;
    function body(y: number, membership: number, sensor = false) {
      const id = world.spawn();
      addTransform3D(world, id, { x: 5, y, z: 5 });
      world.add(id, RigidBody3D, { type: "fixed" });
      world.add(id, Collider3D, { hx: 1, hy: 0.1, hz: 1, sensor, membership });
      return id;
    }
    const guard = body(0.8, 4);
    const subject = body(4.8, 2);
    const floor = body(4, 1);
    body(2, 1, true);
    world.add(guard, Senses3D, { every: 1, lookY: 1, verticalAngle: 0.1, memory: 4 });
    app.stepN(2);
    expect(world.get(guard, Senses3D)).toMatchObject({ known: false, blocker: floor });
    const emitted = app.stepIndex;
    app.schedule.addSystem("update", "bell", () => {
      if (app.stepIndex === emitted) makeNoise3D(world, { x: 5, y: 4, z: 5 }, 8, subject);
    });
    app.step();
    expect(world.get(guard, Senses3D)).toMatchObject({
      known: true,
      evidence: "noise",
      visible: false,
      target: subject,
      lastStep: emitted,
      lastY: 4,
    });
    world.destroyImmediate(floor);
    app.stepN(2);
    expect(world.get(guard, Senses3D)).toMatchObject({ visible: true, target: subject });
    world.set(guard, Senses3D, { lookY: 0, lookZ: -1 });
    app.step();
    expect(world.getField(guard, Senses3D, "visible")).toBe(false);
    world.add(guard, SquadMember, {
      around: subject,
      turn: 1,
      turnEnd: 1000,
      asks: 1,
      askEnd: 1000,
    });
    world.destroyImmediate(subject);
    const replacement = body(4.8, 2);
    expect(replacement).not.toBe(subject);
    app.stepN(5);
    expect(world.get(guard, Senses3D)).toMatchObject({
      visible: false,
      known: false,
      target: 0,
      evidence: "none",
    });
    expect(world.get(guard, SquadMember)).toMatchObject({ around: 0, turn: 0, asks: 0 });
  }));

test("equal-distance targets use full identity, and an empty look clears the previous blocker", () =>
  physical((app) => {
    const { world } = app;
    function spawn(x: number, z: number, membership: number) {
      const id = world.spawn();
      addTransform3D(world, id, { x, y: 1, z });
      world.add(id, RigidBody3D, { type: "fixed" });
      world.add(id, Collider3D, { hx: 0.2, hy: 0.2, hz: 0.2, membership });
      return id;
    }
    const guard = spawn(0, 0, 4);
    const first = spawn(1, -4, 2),
      second = spawn(-1, -4, 2);
    world.add(guard, Senses3D, { every: 1 });
    app.stepN(2);
    expect(world.getField(guard, Senses3D, "target")).toBe(first < second ? first : second);
    const obstacle = spawn(0.25, -1, 1);
    app.stepN(2);
    expect(world.getField(guard, Senses3D, "blocker")).toBe(obstacle);
    world.set(guard, Senses3D, { sightRange: 0 });
    app.step();
    expect(world.get(guard, Senses3D)).toMatchObject({ visible: false, blocker: 0 });
  }));

test("spatial path hearing rechecks a changed lift and restores independently of agent progress", () =>
  physical((app) => {
    const { world } = app;
    const nav = app.get(Navigation3D);
    const guard = world.spawn();
    addTransform3D(world, guard, { x: 8, y: 4, z: 8 });
    world.add(guard, Senses3D, { every: 1, hearAlongPaths: true });
    const runner = world.spawn();
    addTransform3D(world, runner, { x: 2, z: 2 });
    world.add(runner, NavAgent3D);
    setDestination3D(world, runner, to.point);
    const emitted = app.stepIndex;
    app.schedule.addSystem("update", "bell", () => {
      if (app.stepIndex === emitted) makeNoise3D(world, { x: 2, y: 0, z: 2 }, 25);
    });
    app.stepN(2);
    expect(perceptionStats3D(world)).toMatchObject({ count: 1, expanded: 1 });
    const checkpoint = world.snapshot();
    function finish() {
      const trace = [];
      for (let i = 0; i < 32; i++) {
        app.step();
        expect(perceptionStats3D(world).expanded).toBeLessThanOrEqual(1);
        expect(nav.stats.expanded).toBeLessThanOrEqual(1);
        trace.push(world.stateHash());
        if (!perceptionStats3D(world).count) break;
      }
      return trace;
    }
    const original = finish();
    expect(world.get(guard, Senses3D)).toMatchObject({
      known: true,
      visible: false,
      lastY: 0,
      lastZ: 2,
      lastStep: emitted,
    });
    world.restore(checkpoint);
    expect(finish()).toEqual(original);
    world.restore(checkpoint);
    nav.setLink("lift", false);
    finish();
    expect(world.getField(guard, Senses3D, "known")).toBe(false);
  }));

test("a one-way lift edit leaves both searches on the upper deck in progress", () =>
  physical((app) => {
    const { world } = app;
    const nav = app.get(Navigation3D);
    const guard = world.spawn();
    addTransform3D(world, guard, { x: 8, y: 4, z: 8 });
    world.add(guard, Senses3D, { sightRange: 0, hearAlongPaths: true });
    const walker = world.spawn();
    addTransform3D(world, walker, { x: 2, y: 4, z: 2 });
    world.add(walker, NavAgent3D);
    setDestination3D(world, walker, to.point);
    app.schedule.addSystem("update", "bell", () => {
      if (app.stepIndex === 0) makeNoise3D(world, { x: 2, y: 4, z: 2 }, 25);
    });
    app.step();
    expect(nav.inspect(walker).status).toBe("pending");
    const snapshot = world.snapshot();
    function run(toggle: boolean) {
      const progress = [];
      for (let i = 0; i < 32; i++) {
        if (toggle) nav.setLink("lift", i % 2 === 1);
        app.step();
        progress.push([nav.inspect(walker).status, world.getField(guard, Senses3D, "known")]);
      }
      return progress;
    }
    const reference = run(false);
    expect(reference.at(-1)).toEqual(["walking", true]);
    world.restore(snapshot);
    const edited = run(true);
    expect(edited.at(-1)).toEqual(["walking", true]);
    expect(edited).toEqual(reference);
    expect(nav.revision).toBe(32);
  }));

test("both searches reconsider a rejected link that opens between slices across restore", () =>
  physical((app) => {
    const { world } = app;
    const nav = app.get(Navigation3D);
    nav.setLink("lift", false);
    const id = world.spawn();
    addTransform3D(world, id, { x: 5, z: 5 });
    world.add(id, NavAgent3D);
    setDestination3D(world, id, to.point);
    const guard = world.spawn();
    addTransform3D(world, guard, { x: 8, y: 4, z: 8 });
    world.add(guard, Senses3D, { sightRange: 0, hearAlongPaths: true });
    app.schedule.addSystem("update", "bell", () => {
      if (app.stepIndex === 0) makeNoise3D(world, { x: 5, y: 0, z: 5 }, 25);
    });
    app.step();
    const closed = world.snapshot();
    app.stepN(32);
    expect(nav.inspect(id).status).toBe("unreachable");
    expect(world.getField(guard, Senses3D, "known")).toBe(false);
    world.restore(closed);
    nav.setLink("lift", true);
    const opened = world.snapshot();
    app.stepN(32);
    expect(nav.inspect(id).status).toBe("traversing");
    expect(world.get(guard, Senses3D)).toMatchObject({ known: true, lastStep: 0 });
    const hash = world.stateHash();
    world.restore(opened);
    app.stepN(32);
    expect(world.stateHash()).toBe(hash);
  }));

test("only losing the foot projection clears the inspected floor", () => {
  const { app, world, nav, request } = game(bake(), 64, 64);
  const id = request();
  app.step();
  const floor = nav.inspect(id).floor;
  expect(floor).toBeGreaterThanOrEqual(0);
  setDestination3D(world, id, [200, 0, 2]);
  app.step();
  expect(nav.inspect(id)).toMatchObject({ status: "outside", floor });
  setDestination3D(world, id, to.point);
  app.step();
  world.set(id, Transform3D, { x: 200 });
  app.stepN(2);
  expect(nav.inspect(id)).toMatchObject({ status: "outside", floor: -1 });
});

for (const retries of [0, 1]) {
  test("failed lift rides yield to waiting agents and obey retries=" + retries, () => {
    const { app, world, nav, request } = game(bake(), 64, 64, { retries });
    const first = request(),
      second = request();
    for (const id of [first, second]) world.set(id, Transform3D, { x: 5, z: 5 });
    app.step();
    const ticket = nav.inspect(first);
    expect(ticket.action).toBe("ride");
    expect(nav.completeLink(first, ticket.generation, false)).toBe(false);
    app.step();
    expect(nav.inspect(second).action).toBe("ride");
    expect(nav.inspect(first).retries).toBe(retries);
    stopAgent3D(world, second);
    app.step();
    if (retries) {
      const next = nav.inspect(first);
      expect(next.action).toBe("ride");
      expect(nav.completeLink(first, next.generation, true)).toBe(false);
    }
    app.step();
    expect(nav.inspect(first)).toMatchObject({ status: "blocked", retries });
  });
}

test("a lift reservation ends only on a verified landing, failure or revocation", () => {
  const { app, world, nav, request } = game(bake(), 64, 64);
  const first = request(),
    second = request();
  for (const id of [first, second]) world.set(id, Transform3D, { x: 5, z: 5 });
  app.step();
  const ticket = nav.inspect(first);
  expect(ticket).toMatchObject({ status: "traversing", action: "ride" });
  expect(nav.inspect(second).status).toBe("walking");
  world.set(first, NavAgent3D, { speed: 0, layers: 0, mask: 0 });
  app.step();
  expect(nav.inspect(second).status).toBe("walking");
  expect(nav.completeLink(first, ticket.generation, true)).toBe(false);
  expect(world.getField(first, Transform3D, "y")).toBe(0);
  world.set(first, Transform3D, { x: 3 });
  app.step();
  const next = nav.inspect(second);
  expect(next.status).toBe("traversing");
  expect(nav.completeLink(first, ticket.generation, true)).toBe(false);
  nav.setLink("lift", false);
  world.set(second, Transform3D, { y: 4 });
  expect(nav.completeLink(second, next.generation, true)).toBe(false);
  nav.setLink("lift", true);
  world.set(second, Transform3D, { y: 0 });
  app.step();
  const crossing = nav.inspect(second);
  expect(crossing.status).toBe("traversing");
  world.set(second, Transform3D, { y: 4 });
  expect(nav.completeLink(second, crossing.generation, true)).toBe(true);
  app.step();
  expect(nav.inspect(second).status).toBe("walking");
});

test("a missed jump and a cancelled jump release the crossing without accepting a stale landing", () => {
  const { app, world, nav, request } = game(bake({ links: [{ ...link, action: "jump" }] }), 64, 64);
  const first = request(),
    second = request();
  for (const id of [first, second]) world.set(id, Transform3D, { x: 5, z: 5 });
  app.step();
  const miss = nav.inspect(first);
  expect(miss.action).toBe("jump");
  world.set(first, Transform3D, { x: 5.35, z: 5.35, y: 4 });
  expect(nav.completeLink(first, miss.generation, true)).toBe(false);
  expect(nav.inspect(first).status).toBe("pending");
  app.step();
  const ticket = nav.inspect(second);
  expect(ticket.action).toBe("jump");
  stopAgent3D(world, second);
  world.set(second, Transform3D, { y: 4 });
  expect(nav.completeLink(second, ticket.generation, true)).toBe(false);
  const third = request();
  world.set(third, Transform3D, { x: 5, z: 5 });
  app.step();
  expect(nav.inspect(third).action).toBe("jump");
  expect(nav.completeLink(third, nav.inspect(third).generation, false)).toBe(false);
  expect(nav.inspect(third).status).toBe("pending");
});

test("a stalled leg retries within its allowance and a separate floor keeps moving across a closure", () => {
  const { app, world, nav, request } = game(bake(), 64, 64);
  const first = request(),
    other = request();
  world.set(other, Transform3D, { y: 4 });
  app.step();
  const route = nav.inspect(other);
  expect(route.vx).toBeGreaterThan(0);
  nav.setLink("lift", false);
  app.step();
  expect(nav.inspect(first).status).toBe("unreachable");
  expect(nav.inspect(other).generation).toBe(route.generation);
  expect(nav.inspect(other).vx).toBeGreaterThan(route.vx);
  app.stepN(200);
  expect(nav.inspect(other)).toMatchObject({ status: "blocked", retries: 2, vx: 0, vz: 0 });
});

test("narrow doorway traffic yields on its own floor", () => {
  const wall = (z: number) => ({
    Transform3D: { x: 5, y: 1, z },
    RigidBody3D: { type: "fixed" },
    Collider3D: { hx: 0.45, hy: 1, hz: 2.15 },
  });
  const asset = bakeNavigation3D(
    { scene, profile: { ...profile, cellSize: 0.1 } },
    occurrences({ lower: deck(0), upper: deck(4), left: wall(2.15), right: wall(7.85) }),
  );
  function pass(overhead: boolean) {
    const { world, app, nav } = game(asset, 64, 64);
    function spawn(x: number, y: number, z: number, goal?: number) {
      const id = world.spawn();
      addTransform3D(world, id, { x, y, z });
      world.add(id, NavAgent3D, { speed: goal ? 2 : 0, acceleration: 15 });
      if (goal) setDestination3D(world, id, [goal, y, z]);
      return id;
    }
    const a = spawn(2, 0, 5, 8),
      b = spawn(8, 0, 5, 2);
    spawn(6.8, 0, 4);
    const moving = [a, b];
    if (overhead) moving.push(spawn(8, 4, 5, 2));
    const trace = [];
    let gap = 10,
      waited = false;
    for (let step = 0; step < 650; step++) {
      app.step();
      for (const id of moving) {
        const { vx, vz } = nav.inspect(id);
        const { x, z } = world.get(id, Transform3D);
        world.set(id, Transform3D, { x: x + vx / 60, z: z + vz / 60 });
      }
      const p = world.get(a, Transform3D),
        q = world.get(b, Transform3D);
      gap = Math.min(gap, Math.sqrt((p.x - q.x) ** 2 + (p.z - q.z) ** 2));
      if (!waited && world.getField(b, NavAgent3D, "yieldTo")) {
        waited = true;
        const snapshot = world.snapshot();
        for (const displaced of [a, b]) {
          world.set(displaced, Transform3D, { y: 4 });
          app.step();
          expect(nav.inspect(b)).toMatchObject({ status: "pending", yieldTo: 0, vx: 0, vz: 0 });
          world.restore(snapshot);
        }
      }
      trace.push([p.x, p.z, q.x, q.z]);
      if (nav.inspect(a).status === "arrived" && nav.inspect(b).status === "arrived") break;
    }
    expect(waited).toBe(true);
    expect([nav.inspect(a).status, nav.inspect(b).status, gap > 0.75]).toEqual([
      "arrived",
      "arrived",
      true,
    ]);
    return trace;
  }
  expect(pass(true)).toEqual(pass(false));
});

test("a costly shortcut loses to a longer corridor with clearance on each walk", () => {
  const pier = {
    Transform3D: { x: 5, y: 1, z: 6.5 },
    RigidBody3D: { type: "fixed" },
    Collider3D: { hx: 1, hy: 1, hz: 1.5 },
  };
  const obstacles = occurrences({ lower: deck(0), pier });
  const surface = (cost: number) =>
    bakeNavigation3D(
      { scene, profile, areas: [{ name: "mud", cost, min: [3, -1, 0], max: [7, 1, 5] }] },
      obstacles,
    );
  const request = { from: endpoint(2, 0, 6), to: endpoint(8, 0, 6) };
  function route(cost: number) {
    const asset = surface(cost);
    const result = game(asset).nav.route(request, 256);
    if (result.status !== "complete") throw Error(result.status);
    const map = openSurface(asset);
    const filter = routeFilter(map, new Set());
    let p = project(map, request.from, filter);
    let length = 0;
    for (const { point } of result.path) {
      if (p.status !== "located") throw Error(p.status);
      // A ray along a boundary can start on either side of a portal. Check the
      // physical radius against the pier throughout each smoothed segment.
      for (let i = 0; i <= 64; i++) {
        const x = p.point[0] + ((point[0] - p.point[0]) * i) / 64;
        const z = p.point[2] + ((point[2] - p.point[2]) * i) / 64;
        const dx = Math.max(0, Math.abs(x - 5) - 1);
        const dz = Math.max(0, Math.abs(z - 6.5) - 1.5);
        expect(Math.sqrt(dx * dx + dz * dz)).toBeGreaterThanOrEqual(profile.radius - 1e-6);
      }
      length += Math.sqrt((p.point[0] - point[0]) ** 2 + (p.point[2] - point[2]) ** 2);
      p = project(map, { ...request.to, point }, filter);
    }
    return length;
  }
  expect(route(12)).toBeGreaterThan(route(1));
  expect(() => surface(0)).toThrow(/invalid area/);
  expect(() => bake({ links: [{ ...link, extraCost: -4 }] })).toThrow(/invalid link/);
});

test("route limits identify the exhausted resource and a new goal supersedes the active slice", () => {
  for (const resource of ["frontier", "corridor"] as const) {
    const { nav, app, request } = game(bake(), 64, 64, { [resource]: 1 });
    const id = request();
    app.step();
    expect(nav.inspect(id)).toMatchObject({ status: "capacity", resource, vx: 0, vz: 0 });
    expect(nav.stats.exhausted).toBe(1);
  }
  const { nav, app, world, request } = game();
  expect(nav.route({ from, to }, 1)).toEqual({ status: "capacity", resource: "expansions" });
  const id = request();
  app.step();
  expect(nav.stats.frontierBytes).toBeGreaterThan(0);
  setDestination3D(world, id, from.point);
  app.step();
  expect(nav.inspect(id)).toMatchObject({ status: "arrived", generation: 2 });
  expect(nav.stats).toMatchObject({ waiting: 0, frontierBytes: 0 });
});

test("a blocked capsule follows solved progress, brakes after recovery and yields to a manual owner", () =>
  physical((app) => {
    const { world } = app,
      nav = app.get(Navigation3D);
    const floor = world.spawn();
    addTransform3D(world, floor, { x: 5, y: -0.25, z: 5 });
    world.add(floor, RigidBody3D, { type: "fixed" });
    world.add(floor, Collider3D, { hx: 5, hy: 0.25, hz: 5 });
    const wall = world.spawn();
    addTransform3D(world, wall, { x: 4, y: 1, z: 5 });
    world.add(wall, RigidBody3D, { type: "kinematic" });
    world.add(wall, Collider3D, { hx: 0.2, hy: 1, hz: 2 });
    const id = world.spawn();
    addTransform3D(world, id, { x: 2, y: 0.91, z: 5 });
    world.add(id, RigidBody3D, { type: "kinematic" });
    world.add(id, Collider3D, { shape: "capsule", radius: 0.4, halfHeight: 0.5 });
    world.add(id, CharacterController3D, { skin: 0.01, snap: 0.08 });
    world.add(id, CharacterMotor3D);
    world.add(id, NavAgent3D, { drive: true, footOffset: 0.91, acceleration: 6, speed: 2 });
    app.stepN(3);
    setDestination3D(world, id, [8, 0, 5]);
    for (let i = 0; i < 400 && nav.inspect(id).status !== "blocked"; i++) app.step();
    expect(nav.inspect(id)).toMatchObject({ status: "blocked", retries: 2, vx: 0 });
    expect(world.getField(id, Transform3D, "x")).toBeLessThan(3.5);
    world.destroyImmediate(wall);
    setDestination3D(world, id, [8, 0, 5]);
    world.set(id, CharacterMotor3D, { frozen: true });
    app.stepN(183);
    expect(nav.inspect(id)).toMatchObject({ status: "walking", retries: 0, stalled: 0 });
    world.set(id, CharacterMotor3D, { frozen: false });
    const speeds = [];
    for (let i = 0; i < 260; i++) {
      app.step();
      const { vx, status, solved } = nav.inspect(id);
      const motion = world.get(id, CharacterMotor3D);
      expect(solved).toEqual([motion.relativeVx, motion.relativeVz]);
      if (status === "arrived") break;
      if (vx > 0) speeds.push(vx);
    }
    expect(nav.inspect(id).status).toBe("arrived");
    expect(speeds[0]).toBeLessThan(0.12);
    expect(Math.max(...speeds)).toBeCloseTo(2, 2);
    expect(speeds.at(-1)).toBeLessThan(1.2);
    setDestination3D(world, id, [2, 0, 5]);
    const old = nav.inspect(id).motor;
    const manual = claimMotor3D(world, id, 1);
    expect(driveMotor3D(world, id, old, { x: 3, z: 0 })).toBe(false);
    expect(driveMotor3D(world, id, manual, { x: 0, z: 2 })).toBe(true);
    app.step();
    expect(nav.inspect(id)).toMatchObject({ status: "idle", motor: 0 });
    expect(world.getField(id, Transform3D, "z")).toBeGreaterThan(5);
  }));

test("expanded rotated prefab surfaces agree with Rapier across all fixed collider kinds", () => {
  const top = [-2, 0, -2, -2, 0, 2, 2, 0, 2, 2, 0, -2];
  const geometry = geometryCatalog3D([
    { name: "slab", kind: "hull", vertices: [...top, 0, -1, 0] },
    { name: "paving", kind: "trimesh", vertices: top, indices: [0, 1, 2, 0, 2, 3] },
    {
      name: "field",
      kind: "heightfield",
      rows: 2,
      columns: 2,
      width: 4,
      depth: 4,
      heights: [0, 0.1, 0.2, 0, 0.1, 0.2, 0, 0.1, 0.2],
    },
  ]);
  const colliders = [
    { shape: "box", hx: 2, hy: 0.5, hz: 2 },
    { shape: "sphere", radius: 2 },
    { shape: "capsule", radius: 2, halfHeight: 0.5 },
    { shape: "cylinder", radius: 2, halfHeight: 0.5 },
    { shape: "hull", geometry: "slab" },
    { shape: "trimesh", geometry: "paving" },
    { shape: "heightfield", geometry: "field" },
  ];
  const registry = new ComponentRegistry({ names: { physics3d: ["world"] } }).use(
    transforms,
    physics3dAuthoring(geometry),
  );
  const prefab = "prefabs/quay.prefab";
  const children = Object.fromEntries(
    colliders.map((shape, i) => [
      "step" + i,
      {
        parent: "root",
        Transform3D: { x: i * 6 },
        Collider3D: { ...shape, x: 0.5 },
      },
    ]),
  );
  const source = {
    root: "root",
    entities: {
      root: {
        Transform3D: { x: 7, z: 2, qy: Math.SQRT1_2, qw: Math.SQRT1_2 },
        RigidBody3D: { type: "fixed" },
      },
      ...children,
      sensor: { parent: "root", Collider3D: { sensor: true } },
    },
  };
  const layout = {
    entities: {
      quay: { prefab: "prefabs/quay" },
      moving: { Transform3D: { x: -10 }, RigidBody3D: { type: "kinematic" }, Collider3D: {} },
      decorative: { Transform3D: {} },
    },
  };
  const documents = new Map([
    [scene, parseDocument(JSON.stringify(layout), scene, registry)],
    [prefab, parseDocument(JSON.stringify(source), prefab, registry)],
  ]);
  const staticShapes = fixedOccurrences3D(
    resolveDocument(documents, registry, scene).entities,
    registry,
  );
  expect(staticShapes).toHaveLength(colliders.length);
  const asset = bakeNavigation3D(
    { scene, profile: { ...profile, cellSize: 0.1, cellHeight: 0.05, radius: 0.15 } },
    staticShapes,
  );
  const builder = createApp({ maxEntities: 64 })
    .use(transformPlugin)
    .use(physics3dPlugin({ backend: rapierPhysics3d(), geometry }))
    .use(navigation3DPlugin(asset));
  return runTest(
    Effect.map(buildApp(builder), (app) => {
      spawnScene(app.world, compileScene(scene, { documents, registry, resolveAsset: () => 0 }));
      app.step();
      const nav = app.get(Navigation3D),
        physics = app.get(Physics3D);
      for (let i = 0; i < colliders.length; i++) {
        const x = 7.25,
          z = 1.5 - 6 * i;
        const hit = physics.ray({ x, y: 6, z }, { x: 0, y: -1, z: 0 }, 10)[0]!;
        const y = 6 - hit.distance;
        const location = nav.locate({ point: [x, y, z], horizontal: 0.02, vertical: 0.12 });
        expect(location.status).toBe("located");
      }
      expect(nav.locate(endpoint(-10, 0, 0)).status).toBe("outside");
    }),
    headlessPlatform({ readFile: (path) => Bun.file(path).bytes() }),
  );
});

test("a steep face is rejected and the curved tessellation cap names its source", () => {
  const steep = occurrences({
    ramp: { ...deck(0), Transform3D: { qx: 0.5, qw: Math.sqrt(0.75) } },
  });
  expect(() => bakeNavigation3D({ scene, profile }, steep)).toThrow(/no walkable/);
  const giant = occurrences({
    dome: { ...deck(0), Collider3D: { shape: "sphere", radius: 1000 } },
  });
  expect(() => bakeNavigation3D({ scene, profile }, giant)).toThrow(/dome.*chord/);
});

test("an agent remounted mid-search cannot inherit the old route or its action ticket", () => {
  const { app, world, nav, request } = game();
  const id = request();
  app.step();
  world.remove(id, NavAgent3D);
  world.add(id, NavAgent3D);
  setDestination3D(world, id, [3, 0, 2]);
  app.stepN(10);
  const result = nav.inspect(id);
  expect(result.xs[result.count - 1]).toBe(3);
  expect(result.ys[result.count - 1]).toBeLessThan(1);
  world.set(id, Transform3D, { x: 5, z: 5 });
  setDestination3D(world, id, to.point);
  app.stepN(12);
  const old = nav.inspect(id);
  expect(old.action).toBe("ride");
  world.remove(id, NavAgent3D);
  world.add(id, NavAgent3D);
  setDestination3D(world, id, to.point);
  app.stepN(12);
  expect(nav.completeLink(id, old.generation, false)).toBe(false);
  expect(nav.inspect(id).action).toBe("ride");
});

test("route answers are independent and an incomplete descent stops on walkable ground", () => {
  const { nav } = game();
  const path = nav.route({ from, to }, 256);
  if (path.status !== "complete") throw Error(path.status);
  const original = structuredClone(path);
  for (const waypoint of path.path) waypoint.point[0] = 75;
  expect(nav.route({ from, to }, 256)).toEqual(original);
  const downward = { ...link, start: link.end, end: link.start };
  const asset = bakeNavigation3D(
    { scene, profile, links: [downward] },
    occurrences({ lower: deck(0), middle: deck(4), upper: deck(8) }),
  );
  const partial = game(asset).nav.route(
    { from: endpoint(2, 4, 2), to: endpoint(5, 8, 5), partial: true },
    256,
  );
  if (partial.status !== "partial") throw Error(partial.status);
  expect(partial.path.at(-1)!.point[1]).toBeCloseTo(4.1);
  expect(partial.path.every((corner) => corner.crossing === undefined)).toBe(true);
  expect(() => bake({ profile: { ...profile, slope: 0 } })).toThrow(/slope/);
});

test("jumping ahead of an unexecuted crossing invalidates the current leg", () => {
  const { world, nav, app, request } = game(bake(), 64, 64);
  const id = request();
  app.step();
  expect(nav.inspect(id).vx).toBeGreaterThan(0);
  world.set(id, NavAgent3D, { speed: 0 });
  app.step();
  expect(nav.inspect(id)).toMatchObject({ vx: 0, vz: 0 });
  world.set(id, NavAgent3D, { speed: 3 });
  world.set(id, Transform3D, { x: 8, y: 4, z: 8 });
  app.step();
  expect(nav.inspect(id)).toMatchObject({ status: "pending", vx: 0, vz: 0 });
  app.step();
  expect(nav.inspect(id).status).toBe("arrived");
});

test("a real capsule jumps the gap under the action owner and hands back a supported landing", () => {
  const crossing = {
    name: "gap",
    action: "jump",
    start: endpoint(3, 0, 5),
    end: endpoint(7, 0, 5),
  };
  const ledge = (x: number) => ({
    ...deck(0),
    Transform3D: { x, y: -0.25, z: 5 },
    Collider3D: { hx: 2, hy: 0.25, hz: 5 },
  });
  const asset = bakeNavigation3D(
    { scene, profile, links: [crossing] },
    occurrences({ a: ledge(2), b: ledge(8) }),
  );
  return physical((app) => {
    const { world } = app,
      nav = app.get(Navigation3D);
    for (const x of [2, 8]) {
      const floor = world.spawn();
      addTransform3D(world, floor, ledge(x).Transform3D);
      world.add(floor, RigidBody3D, { type: "fixed" });
      world.add(floor, Collider3D, ledge(x).Collider3D);
    }
    const id = world.spawn();
    addTransform3D(world, id, { x: 3, y: 0.91, z: 5 });
    world.add(id, RigidBody3D, { type: "kinematic" });
    world.add(id, Collider3D, { shape: "capsule", radius: 0.4, halfHeight: 0.5 });
    world.add(id, CharacterController3D, { skin: 0.01, snap: 0.08 });
    world.add(id, CharacterMotor3D, { jumpSpeed: 5 });
    world.add(id, NavAgent3D, { drive: true, footOffset: 0.91 });
    app.stepN(3);
    setDestination3D(world, id, [8, 0, 5]);
    for (let i = 0; i < 30 && nav.inspect(id).status === "pending"; i++) app.step();
    const ticket = nav.inspect(id);
    expect(ticket.action).toBe("jump");
    const beforeJump = world.snapshot();
    world.remove(id, NavAgent3D);
    expect(driveMotor3D(world, id, ticket.motor, { x: 4, z: 0, jump: true })).toBe(false);
    expect(nav.completeLink(id, ticket.generation, true)).toBe(false);
    world.restore(beforeJump);
    const manual = claimMotor3D(world, id, 1);
    world.remove(id, NavAgent3D);
    expect(driveMotor3D(world, id, manual, { x: 1, z: 0 })).toBe(true);
    world.restore(beforeJump);
    let high = 0;
    for (let i = 0; i < 90; i++) {
      expect(driveMotor3D(world, id, ticket.motor, { x: 4, z: 0, jump: true })).toBe(true);
      app.step();
      high = Math.max(high, world.getField(id, Transform3D, "y"));
      if (world.getField(id, CharacterMotor3D, "landed")) break;
    }
    expect(high).toBeGreaterThan(2);
    expect(nav.completeLink(id, ticket.generation, true)).toBe(true);
    expect(driveMotor3D(world, id, ticket.motor, { x: 1, z: 0 })).toBe(false);
    app.stepN(90);
    expect(nav.inspect(id).status).toBe("arrived");
  }, asset);
});
