import { expect, test } from "bun:test";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import {
  gridNavigation,
  meshNavigation,
  navigationPlugin,
  Navigation,
  NavigationGrid,
  NavAgent,
  NavLink,
  NavObstacle,
  setDestination,
} from "@takten/navigation";
import { Collider2D, physics2dPlugin, ShapeKind } from "@takten/physics2d";
import { box2dForTests } from "@takten/physics2d-box2d/testing";
import { transformPlugin, addTransform, Transform2D } from "@takten/transform";
import { perceptionPlugin, perceptionStats, Senses, makeNoise } from "./index";

const physics = () => physics2dPlugin({ backend: box2dForTests(), settings: { gravityY: 0 } });

test("a map edit hidden by carving preserves paid hearing work across warm and cold restores", () => {
  function create() {
    const app = buildTestApp(
      createApp({ rollback: true })
        .use(transformPlugin)
        .use(physics())
        .use(navigationPlugin({ backend: gridNavigation({ cols: 3, rows: 1, cellSize: 1 }) }))
        .use(perceptionPlugin({ hearing: 1, maxSearch: 2 })),
    );
    const { world } = app;
    const listener = world.spawn();
    addTransform(world, listener, { x: 1.1, y: 0.5 });
    world.add(listener, Senses, { sightRange: 0, hearAlongPaths: true });
    const obstacle = world.spawn();
    addTransform(world, obstacle, { x: 2.5, y: 0.5 });
    world.add(obstacle, NavObstacle, { carve: true, radius: 0.15 });
    app.schedule.addSystem("update", "bell", () => {
      if (app.stepIndex === 0) makeNoise(world, 0.9, 0.5, 0.25);
    });
    return { app, world, listener };
  }
  const warm = create();
  warm.app.step();
  expect(perceptionStats(warm.world)).toMatchObject({ expanded: 1, count: 1 });
  const nav = warm.app.get(Navigation);
  const version = nav.version;
  warm.app.get(NavigationGrid).grid.setWalkable(2, 0, false);
  const snap = warm.world.snapshot();
  const cold = create();
  cold.world.restore(snap);
  const finish = ({ app, world, listener }: ReturnType<typeof create>) => {
    app.step();
    expect(app.get(Navigation).version).toBe(version);
    expect(perceptionStats(world)).toMatchObject({ expanded: 1, count: 0, searchLimit: 0 });
    expect(world.get(listener, Senses)).toMatchObject({ evidence: "noise", lastStep: 0 });
    return world.stateHash();
  };
  const hash = finish(cold);
  expect(finish(warm)).toBe(hash);
  warm.world.restore(snap);
  expect(finish(warm)).toBe(hash);
});

test("sixteen guards share eight rays fairly across 32 hidden targets and pending sight can expire", () => {
  const app = buildTestApp(
    createApp({ rollback: true })
      .use(transformPlugin)
      .use(physics())
      .use(perceptionPlugin({ rays: 8, scans: 4, candidates: 9 })),
  );
  const { world } = app;
  function spawn(x: number, y: number, layer: number, radius = 0.2) {
    const id = world.spawn();
    addTransform(world, id, { x, y });
    world.add(id, Collider2D, { shape: ShapeKind.Circle, radius, layer });
    return id;
  }
  const wall = spawn(30, 0, 1, 15);
  const targets = Array.from({ length: 32 }, (_, i) => spawn(60 + i, 0, 2));
  const guards = Array.from({ length: 16 }, (_, i) => {
    const guard = spawn(0, i / 10, 4);
    world.add(guard, Senses, {
      every: 1,
      known: true,
      target: targets[0]!,
      visible: true,
      memory: 3,
    });
    return guard;
  });
  app.stepN(2);
  expect(world.get(guards[0]!, Senses)).toMatchObject({ visible: true, pending: true });
  for (let step = 0; step < 16; step++) {
    app.step();
    expect(perceptionStats(world)).toMatchObject({ rays: 8, candidates: 8, scans: 1 });
  }
  for (const id of guards)
    expect(world.get(id, Senses)).toMatchObject({
      known: false,
      visible: false,
      blocker: wall,
      pending: true,
    });
  app.stepN(48);
  for (const id of guards) expect(world.getField(id, Senses, "sampled")).toBeGreaterThan(0);
});

for (const mode of ["grid", "mesh"]) {
  test(
    mode +
      ": hearing survives restore after a map edit and has a separate frontier from locomotion",
    () => {
      const backend =
        mode === "grid"
          ? gridNavigation({
              cols: 20,
              rows: 10,
              cellSize: 10,
              areaOf: (x, y) => (x === 10 && y < 8 ? 0 : 1),
            })
          : meshNavigation({
              source: {
                polygons: [{ points: [0, 0, 200, 0, 200, 100, 0, 100], area: 1 }],
                holes: [[100, 0, 110, 0, 110, 80, 100, 80]],
              },
            });
      const app = buildTestApp(
        createApp({ rollback: true })
          .use(transformPlugin)
          .use(physics())
          .use(navigationPlugin({ backend, searchBudget: 1 }))
          .use(perceptionPlugin({ hearing: 1, queue: 1 })),
      );
      const { world } = app;
      const guard = world.spawn();
      addTransform(world, guard, { x: 15, y: 15 });
      world.add(guard, Senses, { every: 1, hearAlongPaths: true });
      world.add(guard, NavAgent, { speed: 0 });
      setDestination(world, guard, 185, 15);
      const nav = app.get(Navigation);
      const emitted = app.stepIndex;
      let send = true;
      app.schedule.addSystem("update", "bell", () => {
        if (!send) return;
        send = false;
        makeNoise(world, 185, 15, 400);
        makeNoise(world, 195, 15, 400);
      });
      app.step();
      expect(perceptionStats(world)).toMatchObject({ queueFull: 1, count: 1, expanded: 1 });
      // Both branches explicitly own the gate. A terrain default with the same value
      // would behave differently after a tile set replacement.
      nav.areas.set(1, { layers: 1 });
      nav.areas.set(2, { cost: 3 });
      app.step();
      const checkpoint = world.snapshot();
      function finish() {
        const external = nav.beginReachability(185, 15, 15, 15, 400);
        expect(external.advance(1)).toBeUndefined();
        const hashes = [];
        for (let i = 0; i < 180; i++) {
          app.step();
          expect(perceptionStats(world).expanded).toBeLessThanOrEqual(1);
          expect(nav.stats.nodes).toBeLessThanOrEqual(1);
          hashes.push(world.stateHash());
          if (!perceptionStats(world).count) break;
        }
        expect(world.get(guard, Senses)).toMatchObject({
          known: true,
          visible: false,
          lastX: 185,
          lastY: 15,
          lastStep: emitted,
        });
        expect(external.lost).toBe(false);
        expect(external.nodes).toBe(1);
        expect(external.advance(512)).toBe(true);
        return hashes;
      }
      const original = finish();
      world.restore(checkpoint);
      expect(perceptionStats(world).repeated).toBe(1);
      expect(finish()).toEqual(original);
      world.restore(checkpoint);
      // An inspection between edits can retire the workspace even when the same map comes back.
      const version = nav.version;
      nav.areas.set(1, { layers: 0 });
      expect(nav.version).not.toBe(version);
      const closed = world.snapshot();
      nav.areas.set(1, { layers: 1 });
      expect(nav.version).toBe(version);
      expect(finish()).toEqual(original);
      world.restore(closed);
      nav.areas.set(1, { layers: 1 });
      expect(finish()).toEqual(original);
      const low = nav.beginReachability(15, 15, 185, 15, 171);
      expect(low.advance(512)).toBe(false);
      const workspace = {};
      const old = nav.beginReachability(15, 15, 185, 15, 400, workspace);
      expect(old.advance(1)).toBeUndefined();
      const replacement = nav.beginReachability(185, 15, 15, 15, 400, workspace);
      expect(old.lost).toBe(true);
      expect(() => old.advance(512)).toThrow(/superseded/);
      expect(replacement.advance(512)).toBe(true);
    },
  );
}

function deferredSight(maxEntities = 32) {
  const app = buildTestApp(
    createApp({ rollback: true, maxEntities })
      .use(transformPlugin)
      .use(physics())
      .use(perceptionPlugin({ rays: 1, candidates: 1 })),
  );
  const { world } = app;
  function spawn(x: number, y: number, layer: number) {
    const id = world.spawn();
    addTransform(world, id, { x, y });
    world.add(id, Collider2D, { shape: ShapeKind.Circle, radius: 1, layer });
    return id;
  }
  const guard = spawn(0, 0, 4);
  world.add(guard, Senses, { every: 1 });
  spawn(8, 0, 1);
  return { app, world, guard, spawn };
}

test("a deferred scan still checks the next target when the earlier target disappears", () => {
  const { app, world, guard, spawn } = deferredSight();
  const first = spawn(15, 0, 2),
    second = spawn(20, 15, 2);
  app.stepN(2);
  expect(world.get(guard, Senses)).toMatchObject({ visible: false, pending: true });
  world.destroyImmediate(first);
  app.step();
  expect(world.get(guard, Senses)).toMatchObject({ visible: true, pending: false, target: second });
});

test("two hidden targets trading places cannot starve a visible third, even after restore", () => {
  const { app, world, guard, spawn } = deferredSight();
  const a = spawn(15, 0, 2);
  const b = spawn(20, 0, 2);
  const visible = spawn(25, 15, 2);
  app.step();
  world.set(a, Transform2D, { x: 20 });
  world.set(b, Transform2D, { x: 15 });
  app.step();
  expect(world.get(guard, Senses)).toMatchObject({ pending: true, lastCandidate: a });
  const checkpoint = world.snapshot();
  function scan() {
    const trace = [];
    for (let i = 0; i < 2; i++) {
      world.set(a, Transform2D, { x: i % 2 ? 20 : 15 });
      world.set(b, Transform2D, { x: i % 2 ? 15 : 20 });
      app.step();
      expect(perceptionStats(world)).toMatchObject({ candidates: 1, rays: 1 });
      trace.push(world.stateHash());
    }
    expect(world.get(guard, Senses)).toMatchObject({
      pending: false,
      visible: true,
      target: visible,
    });
    return trace;
  }
  const hashes = scan();
  world.restore(checkpoint);
  expect(scan()).toEqual(hashes);
});

test("a pending target loses its place on slot reuse and a resumed scan checks the current cone", () => {
  const { app, world, guard, spawn } = deferredSight(5);
  spawn(15, 0, 2);
  const old = spawn(20, 15, 2);
  spawn(25, 15, 2);
  app.stepN(2);
  world.destroyImmediate(old);
  const replacement = spawn(20, -15, 2);
  expect(world.slotOf(replacement)).toBe(world.slotOf(old));
  world.set(guard, Senses, { lookY: -1, sightAngle: 1 });
  app.step();
  expect(world.get(guard, Senses)).toMatchObject({ pending: false, known: false });
  app.stepN(3);
  expect(world.get(guard, Senses)).toMatchObject({ target: replacement, visible: true });
});

test("a full sight queue defers whole scans and all guards finish within the ray budget", () => {
  const { app, world, guard, spawn } = deferredSight(11);
  const guards = [guard, spawn(0, 0, 4), spawn(0, 0, 4)];
  for (const id of guards.slice(1)) world.add(id, Senses, { every: 1 });
  for (let i = 0; i < 7; i++) spawn(15 + i, 0, 2);
  for (let i = 0; i < 40; i++) {
    app.step();
    expect(perceptionStats(world).rays).toBeLessThanOrEqual(1);
  }
  expect(perceptionStats(world).sightQueueFull).toBeGreaterThan(0);
  for (const id of guards) expect(world.getField(id, Senses, "sampled")).toBeGreaterThan(0);
});

test("a single path noise slot rotates between listeners on each emission, including after restore", () => {
  const app = buildTestApp(
    createApp({ rollback: true })
      .use(transformPlugin)
      .use(physics())
      .use(
        navigationPlugin({
          backend: gridNavigation({ cols: 4, rows: 1, cellSize: 10, areaOf: () => 1 }),
        }),
      )
      .use(perceptionPlugin({ queue: 1 })),
  );
  const { world } = app;
  const ids = [15, 25].map((x) => {
    const id = world.spawn();
    addTransform(world, id, { x, y: 5 });
    world.add(id, Senses, { sightRange: 0, hearAlongPaths: true });
    return id;
  });
  app.schedule.addSystem("update", "noise", () => makeNoise(world, 5, 5, 30));
  app.step();
  expect(ids.map((id) => world.getField(id, Senses, "known"))).toEqual([true, false]);
  const snap = world.snapshot();
  app.step();
  expect(ids.map((id) => world.getField(id, Senses, "known"))).toEqual([true, true]);
  const hash = world.stateHash();
  world.restore(snap);
  app.step();
  expect(world.stateHash()).toBe(hash);
});

function wallGame(x: number, maxSearch = 4096, cost = 1) {
  const backend = gridNavigation({
    cols: 20,
    rows: 10,
    cellSize: 10,
    areaOf: (x) => (x === 10 ? 0 : 1),
  });
  const app = buildTestApp(
    createApp({ rollback: true })
      .use(transformPlugin)
      .use(physics())
      .use(navigationPlugin({ backend }))
      .use(perceptionPlugin({ hearing: 1, maxSearch })),
  );
  const { world } = app;
  app.get(Navigation).areas.set(1, { cost });
  const guard = world.spawn();
  addTransform(world, guard, { x, y: 15 });
  world.add(guard, Senses, { hearAlongPaths: true });
  return { app, world, guard };
}

function listenAcrossWall(x: number, { maxSearch = 4096, cost = 1, radius = 400 } = {}) {
  const { app, world, guard } = wallGame(x, maxSearch, cost);
  app.schedule.addSystem("update", "noise", () => {
    if (app.stepIndex === 0) makeNoise(world, 95, 15, radius);
  });
  app.step();
  expect(perceptionStats(world).count).toBe(1);
  function finish() {
    for (let i = 0; i < 160 && perceptionStats(world).count; i++) {
      app.step();
      expect(perceptionStats(world).expanded).toBeLessThanOrEqual(1);
    }
    expect(perceptionStats(world).count).toBe(0);
    return world.get(guard, Senses);
  }
  return { app, world, guard, finish };
}

test("a sealed wall cannot delay direct hearing or monopolize path expansions", () => {
  const { app, world } = wallGame(115);
  const direct = world.spawn();
  addTransform(world, direct, { x: 85, y: 15 });
  world.add(direct, Senses, { sightRange: 0, memory: 4 });
  const close = world.spawn();
  addTransform(world, close, { x: 85, y: 15 });
  world.add(close, Senses, { sightRange: 0, memory: 6, hearAlongPaths: true });
  app.schedule.addSystem("update", "bell", () => {
    if (app.stepIndex % 30 === 0) makeNoise(world, 95, 15, 400);
  });
  const samples = [];
  for (let i = 0; i < 66; i++) {
    const step = app.stepIndex;
    app.step();
    expect(perceptionStats(world).expanded).toBeLessThanOrEqual(1);
    if (step % 30 === 0 || step % 30 === 5) {
      const sample = world.get(step % 30 === 0 ? direct : close, Senses);
      samples.push(sample.known ? sample.lastStep : -1);
    }
  }
  expect(samples).toEqual([0, 0, 30, 30, 60, 60]);
});

test("one-way links across a wall leave enough work for a nearby sound", () => {
  const backend = gridNavigation({ cols: 70, rows: 1, cellSize: 1, areaOf: (x) => x !== 65 });
  const app = buildTestApp(
    createApp()
      .use(transformPlugin)
      .use(physics())
      .use(navigationPlugin({ backend }))
      .use(perceptionPlugin({ hearing: 8 })),
  );
  const { world } = app;
  const listener = world.spawn();
  addTransform(world, listener, { x: 66.5, y: 0.5 });
  world.add(listener, Senses, { sightRange: 0, memory: 2, hearAlongPaths: true });
  for (let i = 0; i < 4; i++) {
    world.add(world.spawn(), NavLink, {
      startX: 66.5 + i,
      startY: 0.5,
      endX: 59.5 - 6 * i,
      endY: 0.5,
      travelCost: 0,
      bidirectional: false,
    });
  }
  app.schedule.addSystem("update", "bell", () => {
    makeNoise(world, 64.5, 0.5, 2);
    makeNoise(world, 69.5, 0.5, 3);
  });
  app.step();
  expect(world.get(listener, Senses)).toMatchObject({ evidence: "noise", lastX: 69.5 });
  expect(perceptionStats(world).expanded).toBeLessThanOrEqual(8);
});

for (const secondNoise of [false, true]) {
  const priority = secondNoise ? " before another guard's second noise" : "";
  test("a waiting guard gets a freed search slot in the same step" + priority, () => {
    const backend = gridNavigation({ cols: 9, rows: 1, cellSize: 10, areaOf: () => 1 });
    const app = buildTestApp(
      createApp({ rollback: true })
        .use(transformPlugin)
        .use(physics())
        .use(navigationPlugin({ backend }))
        .use(perceptionPlugin({ hearing: 4 })),
    );
    const { world } = app;
    const guards = [5, 85, 55].map((x) => {
      const guard = world.spawn();
      addTransform(world, guard, { x, y: 5 });
      world.add(guard, Senses, { sightRange: 0, hearAlongPaths: true, memory: 2 });
      return guard;
    });
    app.schedule.addSystem("update", "bell", () => {
      if (app.stepIndex === 0) makeNoise(world, 45, 5, 100);
      if (secondNoise && app.stepIndex === 1) makeNoise(world, 15, 5, 15);
    });
    // Each distant guard has one expansion left when the nearby guard gets its turn.
    app.step();
    expect(perceptionStats(world)).toMatchObject({ expanded: 4, count: 3 });
    app.step();
    expect(perceptionStats(world)).toMatchObject({ expanded: 4, count: secondNoise ? 4 : 3 });
    const snapshot = world.snapshot();
    function finish() {
      app.step();
      expect(perceptionStats(world)).toMatchObject({ expanded: 4, count: secondNoise ? 1 : 0 });
      for (const guard of guards) {
        expect(world.get(guard, Senses)).toMatchObject({
          known: true,
          lastX: 45,
          lastY: 5,
          lastStep: 0,
        });
      }
      const hash = world.stateHash();
      app.step();
      expect(perceptionStats(world)).toMatchObject({ expanded: secondNoise ? 2 : 0, count: 0 });
      expect(world.getField(guards[2]!, Senses, "known")).toBe(false);
      if (secondNoise)
        expect(world.get(guards[0]!, Senses)).toMatchObject({
          known: true,
          lastX: 15,
          lastStep: 1,
        });
      return [hash, world.stateHash()];
    }
    const hashes = finish();
    world.restore(snapshot);
    expect(perceptionStats(world).repeated).toBe(8);
    expect(finish()).toEqual(hashes);
  });
}

test("a listener crossing a sealed wall cannot publish a search to its previous position", () => {
  const { world, guard, finish } = listenAcrossWall(15);
  world.set(guard, Transform2D, { x: 115 });
  expect(finish().known).toBe(false);
});

test("switching to direct hearing preserves the latest sound and gives sight priority", () => {
  const { app, world, guard } = listenAcrossWall(15);
  world.set(guard, Senses, { every: 1, hearAlongPaths: false });
  app.schedule.addSystem("update", "nearby", () => {
    makeNoise(world, 45, 15, 100);
    makeNoise(world, 25, 15, 100);
  });
  app.step();
  expect(world.get(guard, Senses)).toMatchObject({ evidence: "noise", lastStep: 1, lastX: 25 });
  expect(perceptionStats(world)).toMatchObject({ count: 0, stale: 1 });
  const target = world.spawn();
  addTransform(world, target, { x: 55, y: 15 });
  world.add(target, Collider2D, { shape: ShapeKind.Circle, radius: 1, layer: 2 });
  app.stepN(2);
  expect(world.get(guard, Senses)).toMatchObject({ evidence: "sight", lastX: 55, target });
});

test("a listener crossing to the source side hears the original noise before expiry", () => {
  const { world, guard, finish } = listenAcrossWall(115);
  world.set(guard, Senses, { memory: 10 });
  world.set(guard, Transform2D, { x: 85 });
  expect(finish()).toMatchObject({ known: true, lastStep: 0, lastX: 95 });
});

test("changing hearing cannot reset the total expansion limit", () => {
  const { app, world, guard, finish } = listenAcrossWall(15, { maxSearch: 9 });
  world.set(guard, Senses, { hearing: 0.5 });
  expect(finish().known).toBe(false);
  expect(app.stepIndex).toBe(9);
  expect(perceptionStats(world).searchLimit).toBe(1);
});

test("a shorter route can fit the same cost limit after the original endpoint fails", () => {
  const { world, guard, finish } = listenAcrossWall(15, { cost: 2, radius: 120 });
  const snapshot = world.snapshot();
  expect(finish().known).toBe(false);
  world.restore(snapshot);
  world.set(guard, Transform2D, { x: 85 });
  expect(finish()).toMatchObject({ known: true, lastStep: 0, lastX: 95 });
});

test("a lower hearing factor limits route cost even within straight-line range", () => {
  const { world, guard, finish } = listenAcrossWall(15, { cost: 2 });
  world.set(guard, Senses, { hearing: 0.25 });
  expect(finish().known).toBe(false);
});

test("detaching a queued listener preserves the active search and the remaining noise", () => {
  const backend = gridNavigation({ cols: 12, rows: 4, cellSize: 10, areaOf: () => 1 });
  const app = buildTestApp(
    createApp({ rollback: true })
      .use(transformPlugin)
      .use(physics())
      .use(navigationPlugin({ backend }))
      .use(perceptionPlugin({ hearing: 1, queue: 3 })),
  );
  const { world } = app;
  function listener(x: number) {
    const id = world.spawn();
    addTransform(world, id, { x, y: 15 });
    world.add(id, Senses, { hearAlongPaths: true });
    return id;
  }
  const first = listener(15);
  const removed = listener(45);
  const last = listener(85);
  app.schedule.addSystem("update", "bell", () => {
    if (app.stepIndex === 0) makeNoise(world, 95, 15, 100);
  });
  app.stepN(3);
  expect(perceptionStats(world).count).toBe(3);
  const snap = world.snapshot();
  function finish() {
    world.remove(removed, Senses);
    world.add(removed, Senses);
    expect(perceptionStats(world)).toMatchObject({ count: 2, stale: 1 });
    // The first listener has paid two of nine expansions. The last needs only two.
    app.stepN(3);
    expect(world.get(last, Senses)).toMatchObject({ known: true, lastX: 95, lastStep: 0 });
    expect(world.getField(first, Senses, "known")).toBe(false);
    app.stepN(6);
    expect(world.getField(first, Senses, "known")).toBe(true);
    expect(world.getField(removed, Senses, "known")).toBe(false);
    expect(perceptionStats(world).count).toBe(0);
    return world.stateHash();
  }
  const hash = finish();
  world.restore(snap);
  expect(perceptionStats(world).repeated).toBe(3);
  expect(finish()).toBe(hash);
});

for (const change of ["deaf", "reattach"]) {
  test("pending hearing is discarded when senses change: " + change, () => {
    const { world, guard, finish } = listenAcrossWall(15);
    if (change === "deaf") world.set(guard, Senses, { hearing: 0 });
    else {
      world.remove(guard, Senses);
      world.add(guard, Senses, { hearAlongPaths: true });
    }
    expect(finish().known).toBe(false);
    expect(perceptionStats(world).stale).toBe(1);
  });
}
