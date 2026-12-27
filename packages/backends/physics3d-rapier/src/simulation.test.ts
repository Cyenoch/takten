import { expect, test } from "bun:test";
import { buildApp, CapacityError, createApp, type App } from "@takten/core";
import { runTest } from "@takten/core/testing";
import { SnapshotRing, type EntityId, type ComponentInit } from "@takten/ecs";
import {
  Collider3D,
  createHitBuffer3D,
  PhysicsTransition3D,
  Joint3D,
  JointBodyA3D,
  JointBodyB3D,
  Physics3D,
  Physics3DSettings,
  RigidBody3D,
  Velocity3D,
  physics3dPlugin,
  geometryCatalog3D,
  type GeometryCatalog3D,
  type Physics3DApi,
} from "@takten/physics3d";
import { headlessPlatform } from "@takten/platform/headless";
import {
  ChildOf,
  Transform3D,
  addTransform3D,
  sampleTransform3D,
  transformPlugin,
} from "@takten/transform";
import { Effect } from "effect";
import { rapierPhysics3d } from "./index";

const platform = headlessPlatform({ readFile: (path) => Bun.file(path).bytes() });
const backend = rapierPhysics3d();
const zero = { x: 0, y: 0, z: 0 };
const right = { ...zero, x: 1 };
const down = { ...zero, y: -1 };
function game(maxEntities = 32, geometry = geometryCatalog3D(), solver = backend) {
  return buildApp(
    createApp({ maxEntities, deterministic: true, rollback: true })
      .use(transformPlugin)
      .use(physics3dPlugin({ backend: solver, geometry })),
  );
}
function scenario(run: (app: App, p: Physics3DApi) => void, catalog?: GeometryCatalog3D) {
  return runTest(
    Effect.map(game(32, catalog), (app) => run(app, app.get(Physics3D))),
    platform,
  );
}
function spawn(
  { world }: App,
  x: number,
  y: number,
  type: "fixed" | "dynamic" | "kinematic" = "dynamic",
  shape: ComponentInit<typeof Collider3D.schema> | null = {},
) {
  const e = world.spawn();
  addTransform3D(world, e, { x, y });
  world.add(e, RigidBody3D, { type });
  if (shape) world.add(e, Collider3D, shape);
  return e;
}
function captureHistory({ world }: App) {
  return (["full", "pages"] as const).map((storage) => {
    const ring = new SnapshotRing(world, 2, { storage });
    ring.capture(world);
    return ring;
  });
}

function track(app: App) {
  const records: string[] = [];
  app.onStepEvent(PhysicsTransition3D, (event) =>
    records.push(JSON.stringify([app.stepIndex, event])),
  );
  return records;
}

test("two scoped Apps restore a sleeping stack, contact data and pending point impulses at the first observer", () =>
  runTest(
    Effect.gen(function* () {
      const [a, b] = yield* Effect.all([game(32), game(64)], { concurrency: "unbounded" });
      const p = a.get(Physics3D),
        q = b.get(Physics3D);
      const floor = spawn(a, 0, -0.5, "fixed", { hx: 4 });
      const box = spawn(a, 0, 3);
      expect(spawn(b, 0, 9)).toBe(floor);
      const events = track(a);
      const initial = a.world.snapshot();
      a.stepN(240);
      b.step();
      expect(q.stepIndex).toBe(1);
      expect(a.world.get(box, Transform3D).y).toBeCloseTo(0.5, 2);
      expect(a.world.get(box, Velocity3D).sleeping).toBe(true);
      expect(p.pairs()[0]).toMatchObject({
        a: floor,
        b: box,
        bodyA: floor,
        bodyB: box,
        sensor: false,
      });
      expect(p.pairs()[0]!.normal!.y).toBeCloseTo(1);
      expect(events.length).toBe(1);
      p.impulse(box, { x: 1, y: 4, z: 0 }, { x: 0.25, y: 0.5, z: 0 });
      const snapshot = a.world.snapshot();
      const rings = captureHistory(a);
      const suffix = () => {
        events.length = 0;
        const hashes = Array.from({ length: 120 }, () => {
          a.step();
          return a.world.stateHash();
        });
        return { hashes, events: events.slice(), pose: a.world.get(box, Transform3D) };
      };
      const expected = suffix();
      expect(expected.events.length).toBeGreaterThan(1);
      a.world.destroyImmediate(box);
      a.step();
      const seen: unknown[] = [];
      const stop = a.world.observe(RigidBody3D, {
        onAdd: () => () => {
          seen.push([p.stepIndex, p.ray({ x: 0, y: 4, z: 0 }, down, 5)[0]?.body, p.pairs().length]);
        },
      });
      spawn(a, 1, 3);
      a.world.restore(snapshot);
      stop();
      expect(seen).toEqual([[240, box, 1]]);
      expect(suffix()).toEqual(expected);
      for (const ring of rings) {
        expect(ring.restoreLatest(a.world)).toBe(true);
        expect(p.pairs()[0]).toMatchObject({ a: floor, b: box });
        expect(p.ray({ x: 0, y: 4, z: 0 }, down, 5)[0]?.body).toBe(box);
        expect(suffix()).toEqual(expected);
      }
      a.world.restore(initial);
      expect(p.stepIndex).toBeUndefined();
      expect(() => p.ray(zero, down, 5)).toThrow();
      b.step();
      expect(q.stepIndex).toBe(2);
    }),
    platform,
  ));

test.each(["full", "pages"] as const)(
  "a damaged %s ring and direct snapshot leave queries, Arena, commands and later history usable",
  (storage) =>
    scenario((app, p) => {
      const { world } = app;
      const id = spawn(app, 0, 3);
      app.step();
      const ring = new SnapshotRing(world, 3, { storage });
      const image = [...app.resources.values()].find((def) => def.name.startsWith("Physics3D:v6:"));
      if (!image || image.kind !== "resizableRaw") throw new Error("Missing solver image");
      const data = world.rawResource(image);
      data[36] = data[36]! ^ 1;
      ring.capture(world);
      data[36] = data[36]! ^ 1;
      const broken = ring.getBuffer(1)!;
      expect(ring.count).toBe(1);
      app.step();
      p.impulse(id, right);
      ring.capture(world);
      const hash = world.stateHash(),
        before = world.restoreCount;
      expect(() => ring.restore(world, 1)).toThrow(/image/);
      expect(() => world.restore(broken)).toThrow(/image/);
      expect(world.restoreCount).toBe(before);
      expect(world.stateHash()).toBe(hash);
      expect(p.ray({ x: 0, y: 4, z: 0 }, down, 5)[0]!.body).toBe(id);
      app.step();
      const motion = world.stateHash();
      expect(ring.restore(world, 2)).toBe(true);
      app.step();
      expect(world.stateHash()).toBe(motion);
    }),
);

for (const substeps of [1, 4])
  test(`loads and axis locks at ${substeps} subdivisions`, () =>
    scenario((app, p) => {
      const { world } = app;
      Object.assign(world.resource(Physics3DSettings), { gravityY: 0, substeps });
      const e = spawn(app, 0, 0, "dynamic", { density: 2 });
      world.set(e, RigidBody3D, { lockTranslations: 4, lockRotations: 2 });
      p.impulse(e, { x: 2, y: 0, z: 3 }, { x: 0, y: 1, z: 0 });
      p.force(e, { x: 120, y: 0, z: 0 });
      p.torque(e, { x: 20, y: 20, z: 0 });
      app.step();
      const v = world.get(e, Velocity3D);
      expect(v.x).toBeCloseTo(2, 4);
      expect(v.z).toBe(0);
      expect(v.wx).toBeGreaterThan(0);
      expect(v.wy).toBeCloseTo(0);
      expect(v.wz).toBeLessThan(0);
      app.step();
      expect(world.get(e, Velocity3D).x).toBeCloseTo(2, 4);
      p.teleport(e, { x: 4, y: 1, z: 0 }, "keep");
      app.step();
      expect(world.get(e, Velocity3D).x).toBeCloseTo(2, 4);
      expect(sampleTransform3D(world, e, 0).m03).toBeCloseTo(world.get(e, Transform3D).x);
      p.teleport(e, zero, "clear");
      app.step();
      expect(world.get(e, Velocity3D).x).toBe(0);
      const good = world.snapshot();
      world.setField(e, Transform3D, "x", 123);
      expect(() => app.step()).toThrow(/Transform3D/);
      expect(() => p.pairs()).toThrow(/faulted/);
      world.restore(good);
      app.step();
      expect(world.get(e, Transform3D).x).toBe(0);
    }));

test("a child trigger follows its fixed ancestor and retires its old lifetime on a filter edit or slot reuse", () =>
  scenario((app, p) => {
    const { world } = app;
    const parent = world.spawn();
    addTransform3D(world, parent, { x: -3 });
    const fixed = spawn(app, 0, 0, "fixed", null);
    world.relate(fixed, ChildOf, parent);
    function trigger() {
      const child = world.spawn();
      world.relate(child, ChildOf, fixed);
      addTransform3D(world, child, { x: 1 });
      world.add(child, Collider3D, { sensor: true, membership: 0x8000, filter: 1 });
      return child;
    }
    const first = trigger();
    const other = spawn(app, 1, 0, "kinematic", { filter: 1 });
    const events = track(app);
    app.step();
    world.setField(parent, Transform3D, "x", 0);
    app.step();
    expect(p.pairs()).toEqual([]);
    world.setField(other, Collider3D, "filter", 0x8000);
    app.step();
    expect(p.pairs()).toEqual([{ a: first, b: other, bodyA: fixed, bodyB: other, sensor: true }]);
    const checkpoint = world.snapshot();
    const rings = captureHistory(app);
    function replace() {
      events.length = 0;
      world.destroyImmediate(first);
      const next = trigger();
      app.step();
      expect(next).not.toBe(first);
      expect(p.pairs()[0]!.b).toBe(next);
      world.setField(other, Collider3D, "filter", 1);
      app.step();
      expect(p.pairs()).toEqual([]);
      return { events: events.slice(), hash: world.stateHash() };
    }
    const result = replace();
    expect(result.events.map((event) => JSON.parse(event)[1].kind)).toEqual([
      "sensorExit",
      "sensorEnter",
      "sensorExit",
    ]);
    world.restore(checkpoint);
    expect(replace()).toEqual(result);
    for (const ring of rings) {
      expect(ring.restoreLatest(world)).toBe(true);
      expect(p.pairs()).toEqual([{ a: first, b: other, bodyA: fixed, bodyB: other, sensor: true }]);
      expect(replace()).toEqual(result);
    }
  }));

test("restored child colliders retain committed queries and apply pending edits on the next step", () =>
  scenario((app, physics) => {
    const { world } = app;
    const fixed = spawn(app, 0, 0, "fixed", null);
    const child = world.spawn();
    world.relate(child, ChildOf, fixed);
    addTransform3D(world, child);
    world.add(child, Collider3D);
    const hit = (x: number) => physics.ray({ x, y: 2, z: 0 }, down, 4)[0]?.collider;
    app.step();
    world.setField(child, Transform3D, "x", 3);
    const pending = world.snapshot();
    app.step();
    const moved = world.stateHash();
    expect(hit(3)).toBe(child);
    // The future cache has the pending local pose but a different committed frame.
    world.restore(pending);
    expect(hit(0)).toBe(child);
    expect(hit(3)).toBeUndefined();
    app.step();
    expect(world.stateHash()).toBe(moved);
    expect(hit(3)).toBe(child);
    // The committed row now matches. Pending pose and collider edits still take effect.
    world.setField(child, Transform3D, "x", 5);
    world.setField(child, Collider3D, "x", 2);
    world.restore(world.snapshot());
    expect(hit(3)).toBe(child);
    app.step();
    expect(hit(3)).toBeUndefined();
    expect(hit(7)).toBe(child);
  }));

test("a sphere needs CCD to hit the thin dynamic target", () =>
  scenario((app, p) => {
    const { world } = app;
    world.resource(Physics3DSettings).gravityY = 0;
    const start = world.snapshot();
    function shot(ccd: boolean, fixed = false, substeps = 1) {
      world.restore(start);
      world.resource(Physics3DSettings).substeps = substeps;
      const ball = spawn(app, -1, 0, "dynamic", { shape: "sphere", radius: 0.05 });
      world.setField(ball, RigidBody3D, "ccd", ccd);
      const target = spawn(app, 0, 0, fixed ? "fixed" : "dynamic", { hx: 0.02 });
      const hits: EntityId[] = [];
      const off = app.onStepEvent(PhysicsTransition3D, (ev) => {
        if (ev.kind === "contactBegin") hits.push(ev.b);
      });
      app.step();
      p.impulse(ball, { ...zero, x: 220 * (4 / 3) * Math.PI * 0.05 ** 3 });
      app.step();
      const x = world.get(ball, Transform3D).x;
      app.step();
      off();
      if (ccd) expect(hits).toContain(target);
      return x;
    }
    expect(shot(false)).toBeGreaterThan(2);
    expect(shot(true)).toBeLessThan(0);
    expect(shot(true, true)).toBeLessThan(0);
    expect(shot(true, false, 4)).toBe(shot(true, false, 4));
  }));

for (const type of ["fixed", "spherical", "prismatic", "revolute"] as const)
  test(`${type} joint restores its loaded state and retires with either endpoint`, () =>
    scenario((app, p) => {
      const { world } = app;
      const a = spawn(app, 0, 0, "fixed");
      const b = spawn(app, 0, -1);
      const e = world.spawn();
      const driven = type === "revolute" || type === "prismatic";
      world.add(e, Joint3D, {
        type,
        by: 1,
        axisZ: 1,
        axisY: 0,
        limited: driven,
        min: -0.2,
        max: 0.2,
        motor: driven,
        targetPosition: 0.4,
        stiffness: 250,
        damping: 8,
        maxForce: 50,
      });
      world.relate(e, JointBodyA3D, a);
      world.relate(e, JointBodyB3D, b);
      app.stepN(50);
      const checkpoint = world.snapshot();
      const rings = captureHistory(app);
      const run = () => {
        app.stepN(120);
        const joint = p.debug().joints[0]!;
        const delta = Math.abs(joint.anchorA.z - joint.anchorB.z);
        if (type === "prismatic") expect(delta).toBeGreaterThan(0.15);
        if (type === "revolute")
          expect(Math.abs(world.get(b, Transform3D).qz)).toBeGreaterThan(0.05);
        expect(delta).toBeLessThan(type === "prismatic" ? 0.205 : 0.005);
        expect(Math.abs(joint.anchorA.y - joint.anchorB.y)).toBeLessThan(0.005);
        const hash = world.stateHash();
        world.destroyImmediate(b);
        const replacement = spawn(app, 3, 0);
        expect(replacement).not.toBe(b);
        app.step();
        expect(p.stats().joints).toBe(0);
        expect(world.isAlive(e)).toBe(false);
        return hash;
      };
      const hash = run();
      world.restore(checkpoint);
      expect(run()).toBe(hash);
      for (const ring of rings) {
        expect(ring.restoreLatest(world)).toBe(true);
        expect(run()).toBe(hash);
      }
    }));

test.each([
  [128, 128],
  [256, 256],
  [309, 335], // The sensor toggles the solver payload across 512 KiB.
  [416, 416],
])("paged history shares %i by %i terrain across sensor hits", (rows, columns) => {
  const heights = Float32Array.from(
    { length: (rows + 1) * (columns + 1) },
    (_, i) => i / (rows * columns),
  );
  const terrain = geometryCatalog3D([
    {
      name: "slope",
      kind: "heightfield",
      rows,
      columns,
      width: 128,
      depth: 128,
      heights,
    },
  ]);
  return scenario((app, physics) => {
    const { world } = app;
    spawn(app, 0, 0, "fixed", { shape: "heightfield", geometry: 0 });
    const sensor = spawn(app, 0, 3, "fixed", { sensor: true });
    const actor = spawn(app, 2, 3, "kinematic");
    const ring = new SnapshotRing(world, 60, { storage: "pages" });
    app.step();
    for (let step = 0; step < 60; step++) {
      physics.teleport(actor, { x: (step % 2) * 2, y: 3, z: 0 }, "clear");
      app.step();
      ring.capture(world);
    }
    expect(ring.count).toBe(60);
    const { sharedPages, peakBytes, logicalBytes } = ring.stats();
    expect(sharedPages).toBeGreaterThan(0);
    expect(logicalBytes - peakBytes).toBeGreaterThanOrEqual(heights.byteLength * (ring.count - 1));
    const hash = world.stateHash();
    expect(physics.pairs()).toEqual([]);
    expect(ring.restore(world, world.tick - 1)).toBe(true);
    expect(physics.pairs()).toMatchObject([{ a: sensor, b: actor, sensor: true }]);
    physics.teleport(actor, { x: 2, y: 3, z: 0 }, "clear");
    app.step();
    expect(world.stateHash()).toBe(hash);
  }, terrain);
});

test("a moving hull lands on an indexed ramp beside asymmetric terrain, with stable heights after restore", () => {
  const rows = 8,
    columns = 4;
  const heights = Array.from(
    { length: (rows + 1) * (columns + 1) },
    (_, i) => Math.floor(i / (rows + 1)) * 0.25 + (i % (rows + 1)) * 0.125,
  );
  const catalog = geometryCatalog3D([
    { name: "terrain", kind: "heightfield", rows, columns, width: 4, depth: 8, heights },
    {
      name: "ramp",
      kind: "trimesh",
      vertices: [-3, 0, -3, 3, 0.5, -3, -3, 0, 3, 3, 0.5, 3],
      indices: [0, 2, 1, 2, 3, 1],
    },
    { name: "hull", kind: "hull", vertices: [-0.3, 0, -0.3, 0.3, 0, -0.3, 0, 0.6, 0, 0, 0, 0.3] },
  ]);
  return scenario((app, p) => {
    const { world } = app;
    const terrain = spawn(app, 0, 0, "fixed", { shape: "heightfield", geometry: 2 });
    const ramp = spawn(app, 6, 0, "fixed", { shape: "trimesh", geometry: 1 });
    const hull = spawn(app, 6, 1, "dynamic", { shape: "hull", geometry: 0 });
    app.step();
    function sample() {
      for (const [x, z] of [
        [1, 2],
        [3, 5],
      ] as const) {
        const hit = p.ray({ x: x - 2, y: 4, z: z - 4 }, down, 8)[0]!;
        expect(hit.body).toBe(terrain);
        expect(hit.point!.y).toBeCloseTo(heights[x * (rows + 1) + z]!, 4);
      }
    }
    sample();
    const saved = world.snapshot();
    app.stepN(120);
    expect(p.pairs().some((pair) => pair.bodyA === ramp && pair.bodyB === hull)).toBe(true);
    const hash = world.stateHash();
    world.restore(saved);
    sample();
    app.stepN(120);
    expect(world.stateHash()).toBe(hash);
  }, catalog);
});

test("a high-density child sensor leaves mass unchanged, emits both transitions inside one step and can change owners", () =>
  scenario((app, p) => {
    const { world } = app;
    Object.assign(world.resource(Physics3DSettings), { gravityY: 0, substeps: 12 });
    const crate = spawn(app, 0, 0);
    const child = world.spawn();
    world.relate(child, ChildOf, crate);
    addTransform3D(world, child, { x: 2 });
    world.add(child, Collider3D, { shape: "cylinder", radius: 0.4, sensor: true, density: 1000 });
    const traveller = spawn(app, 1, 0, "kinematic", { shape: "sphere", radius: 0.1 });
    const steps: number[] = [];
    app.onStepEvent(PhysicsTransition3D, (ev) => steps.push(ev.subdivision));
    app.step();
    p.impulse(crate, right);
    p.target(traveller, { ...zero, x: 3 });
    app.step();
    expect(world.get(crate, Velocity3D).x).toBeCloseTo(1);
    expect(steps).toHaveLength(2);
    expect(steps[1]).toBeGreaterThan(steps[0]!);
    expect(p.pairs()).toHaveLength(0);
    world.relate(child, ChildOf, traveller);
    app.step();
    expect(p.ray({ x: 5, y: 3, z: 0 }, down, 6, { sensors: true })[0]).toMatchObject({
      body: traveller,
      collider: child,
    });
  }));

test("restitution reverses the incident velocity and friction slows a sliding box", () =>
  scenario((app, p) => {
    const { world } = app;
    spawn(app, 0, -0.5, "fixed", { hx: 10, friction: 1, restitution: 1 });
    const ball = spawn(app, 0, 2, "dynamic", { shape: "sphere", radius: 0.3, restitution: 1 });
    let bounced = false;
    for (let i = 0; i < 60; i++) {
      app.step();
      bounced ||= world.get(ball, Velocity3D).y > 4;
    }
    expect(bounced).toBe(true);
    const box = spawn(app, 4, 0.5, "dynamic", { friction: 1 });
    app.step();
    p.impulse(box, right);
    app.stepN(60);
    expect(Math.abs(world.get(box, Velocity3D).x)).toBeLessThan(0.05);
  }));

test("losing the support of a sleeping body wakes it and posts one exit on the same boundary", () =>
  scenario((app, p) => {
    const { world } = app;
    const floor = spawn(app, 0, -0.5, "fixed");
    const box = spawn(app, 0, 0.5);
    app.stepN(240);
    expect(world.get(box, Velocity3D).sleeping).toBe(true);
    const saved = world.snapshot();
    const exits: EntityId[] = [];
    app.onStepEvent(PhysicsTransition3D, (ev) => {
      if (ev.kind === "contactEnd") exits.push(ev.a);
    });
    const fall = () => {
      world.destroyImmediate(floor);
      app.step();
      expect(world.get(box, Velocity3D).sleeping).toBe(false);
      expect(p.pairs().length).toBe(0);
      app.stepN(10);
      expect(world.get(box, Transform3D).y).toBeLessThan(0.4);
      return world.stateHash();
    };
    const hash = fall();
    world.restore(saved);
    expect(fall()).toBe(hash);
    expect(exits).toEqual([floor, floor]);
  }));

test("a throwing velocity observer cannot publish a partially solved pose", () =>
  scenario((app, p) => {
    const id = spawn(app, 0, 1);
    const other = spawn(app, 2, 1);
    const before = app.world.snapshot();
    const off = app.world.onAdd(Velocity3D, (_world, e) => {
      if (e === other) throw new Error("velocity hook");
    });
    expect(() => app.step()).toThrow(/velocity hook/);
    off();
    expect(app.world.get(id, Transform3D).y).toBe(1);
    expect(() => p.debug()).toThrow(/faulted/);
    app.world.restore(before);
    app.step();
    expect(p.debug().colliders[0]!.pose.y).toBeLessThan(1);
  }));

test.each(["full", "pages"] as const)(
  "queries stop after a failed %s restore observer until a known-good checkpoint is installed",
  (storage) =>
    scenario((app, p) => {
      const { world } = app;
      const box = spawn(app, 0, 2);
      app.step();
      const checkpoint = world.snapshot();
      const ring = new SnapshotRing(world, 2, { storage });
      ring.capture(world);
      const off = world.observe(RigidBody3D, {
        onAdd: () => () => {
          throw new Error("retired");
        },
      });
      spawn(app, 2, 3);
      expect(() => ring.restoreLatest(world)).toThrow("retired");
      off();
      expect(() => p.pairs()).toThrow("faulted");
      expect(() => app.step()).toThrow("faulted");
      world.restore(checkpoint);
      expect(p.ray({ x: 0, y: 4, z: 0 }, down, 5)[0]!.body).toBe(box);
      app.step();
      expect(p.stepIndex).toBe(2);
    }),
);

test("a failed solve blocks game hooks and recovery failure terminates the session", () =>
  runTest(
    Effect.gen(function* () {
      let updates = 0;
      const app = yield* buildApp(
        createApp({ maxEntities: 16, deterministic: true, rollback: true })
          .use(transformPlugin)
          .use(physics3dPlugin({ backend }))
          .system("update", "count", () => () => {
            updates++;
          }),
      );
      const { world } = app;
      const e = spawn(app, 0, 1);
      app.step();
      const good = world.snapshot();
      world.setField(e, Collider3D, "hx", 0);
      expect(() => app.step()).toThrow(/hx/);
      expect(world.restoreStatus).toBe("faulted");
      expect(() => app.step()).toThrow(/faulted/);
      app.setSystemEnabled("physics", "physics3d.step", false);
      expect(() => app.step()).toThrow(/faulted/);
      expect(updates).toBe(2);
      world.restore(good);
      app.setSystemEnabled("physics", "physics3d.step", true);
      app.step();
      expect(updates).toBe(3);
      world.setField(e, Collider3D, "hx", 0);
      expect(() => app.step()).toThrow(/hx/);
      expect(() => world.restore(good.slice(0, 32))).toThrow();
      expect(world.restoreStatus).toBe("terminated");
      expect(() => world.restore(good)).toThrow(/terminated/);
    }),
    platform,
  ));

test("disabled physics checkpoints preserve the last committed boundary and pending work", () =>
  scenario((app, physics) => {
    const id = spawn(app, 0, 2);
    const { world } = app;
    const enable = (on: boolean) => app.setSystemEnabled("physics", "physics3d.step", on);
    enable(false);
    app.stepN(5);
    const initial = world.snapshot();
    enable(true);
    app.step();
    const first = physics.debug();
    expect(first.stepIndex).toBe(6);
    physics.impulse(id, right);
    enable(false);
    app.stepN(3);
    const paused = world.snapshot();
    enable(true);
    app.step();
    const expected = world.stateHash();
    world.restore(initial);
    expect(physics.stepIndex).toBeUndefined();
    expect(() => physics.pairs()).toThrow(/uninitialized/);
    app.step();
    expect(physics.debug()).toEqual(first);
    world.restore(paused);
    expect(world.tick).toBe(9);
    expect(physics.debug()).toEqual(first);
    app.step();
    expect(world.stateHash()).toBe(expected);
  }));

test("Rapier image capacity overflow throws structured physics3d CapacityError, faults world, and recovers on restore", () =>
  runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(
        createApp({ maxEntities: 16, deterministic: true, rollback: true })
          .use(transformPlugin)
          .use(physics3dPlugin({ backend: rapierPhysics3d({ imageBytes: 32 }) })),
      );
      const { world } = app;
      const before = world.snapshot();
      spawn(app, 0, 1);

      let caught: unknown;
      try {
        app.step();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(CapacityError);
      const cap = caught as CapacityError;
      expect(cap.owner).toBe("physics3d");
      expect(cap.resource).toBe("image");
      expect(cap.unit).toBe("bytes");
      expect(cap.available).toBe(32);
      expect(cap.required).toBeGreaterThan(32);
      expect(world.restoreStatus).toBe("faulted");
      expect(() => app.step()).toThrow(/faulted/);

      let imageRejected = 0;
      app.forEachBudget((u) => {
        if (u.owner === "physics3d" && u.resource === "image") imageRejected = u.rejected;
      });
      expect(imageRejected).toBe(1);

      world.restore(before);
      expect(world.restoreStatus).toBe("ready");
    }),
    platform,
  ));

test("terrain rays cover four metre grid lines and retain the exact footprint after restore", () => {
  const cells = 500;
  const catalog = geometryCatalog3D([
    {
      name: "ground",
      kind: "heightfield",
      rows: cells,
      columns: cells,
      width: 2000,
      depth: 2000,
      heights: new Float32Array((cells + 1) ** 2),
    },
  ]);
  return runTest(
    Effect.map(game(32, catalog, rapierPhysics3d({ imageBytes: 2 * 1024 * 1024 })), (app) => {
      const physics = app.get(Physics3D);
      const ground = spawn(app, 0, 0, "fixed", { shape: "heightfield", geometry: 0, surface: 17 });
      app.step();
      const saved = app.world.snapshot();
      const hit = createHitBuffer3D();
      const sample = () => {
        for (const x of [-1000, -508, -492, 0, 1000]) {
          const start = { x, y: 12, z: -508 };
          expect(physics.occluded(start, down, 12)).toBe(true);
          expect(physics.rayFirst(start, down, 12, hit)).toBe(true);
          expect(hit).toMatchObject({
            collider: ground,
            surface: 17,
            distance: 12,
            normal: { y: 1 },
          });
          expect(physics.ray(start, down, 12)[0]).toEqual(hit);
          expect(physics.occluded(start, down, 11.99)).toBe(false);
        }
        const diagonal = physics.ray({ x: -524, y: 12, z: -508 }, { x: 4, y: -3, z: 0 }, 21)[0]!;
        expect(diagonal.distance).toBeCloseTo(20, 4);
        expect(diagonal.point!.x).toBeCloseTo(-508, 4);
        expect(physics.ray({ x: 1000.01, y: 5, z: 0 }, down, 6)).toEqual([]);
      };
      sample();
      app.world.destroyImmediate(ground);
      app.step();
      expect(physics.ray({ x: -508, y: 5, z: -508 }, down, 6)).toEqual([]);
      app.world.restore(saved);
      sample();
    }),
    platform,
  );
});

for (const [columns, rows, crease] of [
  [8, 8, 4],
  [10, 6, 4],
  [2, 1, 0],
] as const) {
  test(`rays on either side of the crease in a ${columns} × ${rows} terrain keep the incident face`, () => {
    const width = columns * 4;
    const catalog = geometryCatalog3D([
      {
        name: "crease",
        kind: "heightfield",
        columns,
        rows,
        width,
        depth: rows * 4,
        heights: Array.from({ length: (columns + 1) * (rows + 1) }, (_, i) =>
          Math.abs(Math.floor(i / (rows + 1)) * 4 - width / 2 - crease),
        ),
      },
    ]);
    return scenario((app, physics) => {
      const terrain = spawn(app, 0, 0, "fixed", {
        shape: "heightfield",
        geometry: 0,
      });
      app.step();
      const saved = app.world.snapshot();
      const hit = createHitBuffer3D();
      const verify = () => {
        // Snapping either adjacent float32 value to the grid line loses a slope.
        const sides = crease === 0 ? [-(2 ** -149), 2 ** -149] : [4 - 2 ** -22, 4 + 2 ** -21];
        for (const x of sides) {
          for (const y of [-3, 3]) {
            for (const z of [-4, 0, 4]) {
              const start = { x, y: Math.abs(x - crease) - y, z: -z };
              const direction = { x: 0, y, z };
              const distance = z === 0 ? 3 : 5;
              expect(physics.rayFirst(start, direction, distance, hit)).toBe(true);
              expect(hit.collider).toBe(terrain);
              expect(hit.distance).toBe(distance);
              expect(hit.normal.x / hit.normal.y).toBeCloseTo(Math.sign(crease - x), 6);
              expect(hit.normal.y * y).toBeLessThan(0);
              expect(physics.ray(start, direction, distance)).toEqual([hit]);
              expect(physics.occluded(start, direction, distance)).toBe(true);
              expect(physics.occluded(start, direction, distance - 0.00001)).toBe(false);
            }
          }
        }
      };
      verify();
      app.world.restore(saved);
      verify();
    }, catalog);
  });
}

test("a ray touching only a terrain corner returns the inclusive endpoint from both sides", () => {
  const catalog = geometryCatalog3D([
    {
      name: "slope",
      kind: "heightfield",
      columns: 1,
      rows: 1,
      width: 4,
      depth: 4,
      heights: [0, 0, 0.625, 0.625],
    },
  ]);
  return scenario((app, physics) => {
    const terrain = spawn(app, 0, 0, "fixed", {
      shape: "heightfield",
      geometry: 0,
    });
    app.step();
    const hit = createHitBuffer3D();
    const distance = Math.sqrt(5 * 5 + 19 * 19 + 1);
    for (const sign of [-1, 1]) {
      const direction = { x: -5 * sign, y: 19 * sign, z: sign };
      const origin = {
        x: -2 - direction.x,
        y: -direction.y,
        z: -2 - direction.z,
      };
      expect(physics.rayFirst(origin, direction, distance, hit)).toBe(true);
      expect(hit.distance).toBe(Math.fround(distance));
      expect(Math.sign(hit.normal.y)).toBe(-sign);
      expect(hit.normal.x / hit.normal.y).toBeCloseTo(-0.625 / 4, 6);
      expect(physics.ray(origin, direction, distance)).toEqual([hit]);
      expect(physics.occluded(origin, direction, distance, { exclude: [terrain] })).toBe(false);
      expect(physics.occluded(origin, direction, distance - 0.0001)).toBe(false);
      expect(physics.occluded({ ...origin, z: origin.z - 0.0001 }, direction, distance + 1)).toBe(
        false,
      );
    }
    const start = { x: -22, y: 80, z: 0 };
    const slant = { x: 0.25, y: -1, z: 0 };
    expect(physics.rayFirst(start, slant, 83, hit)).toBe(true);
    expect(hit.point.x).toBeCloseTo(-2, 5);
    expect(hit.point.y).toBeCloseTo(0, 5);
  }, catalog);
});

test("terrain rays starting on a slope distinguish entry, departure and a later crossing", () => {
  const catalog = geometryCatalog3D([
    {
      name: "valley",
      kind: "heightfield",
      columns: 2,
      rows: 1,
      width: 4,
      depth: 4,
      heights: [2, 2, 0, 0, 2, 2],
    },
  ]);
  return scenario((app, physics) => {
    const ground = spawn(app, 0, 0, "fixed", {
      shape: "heightfield",
      geometry: 0,
      surface: 17,
    });
    const lower = spawn(app, -2, -4, "fixed", {
      shape: "heightfield",
      geometry: 0,
      surface: 33,
    });
    app.step();
    const start = { x: -1, y: 1, z: 0 };
    const hit = createHitBuffer3D();
    expect(physics.rayFirst(start, down, 0, hit)).toBe(true);
    expect(hit).toMatchObject({
      collider: ground,
      initialOverlap: false,
      distance: 0,
      surface: 17,
    });
    expect(hit.normal.x).toBeCloseTo(Math.SQRT1_2, 6);
    expect(physics.occluded(start, { x: 0, y: 0, z: 1 }, 3)).toBe(false);
    expect(physics.occluded(start, { x: 0, y: 1, z: 0 }, 3)).toBe(false);
    expect(physics.rayFirst(start, right, 3, hit)).toBe(true);
    expect(hit.distance).toBe(2);
    expect(hit.normal.x).toBeCloseTo(-Math.SQRT1_2, 6);
    expect(physics.ray(start, right, 3)).toEqual([hit]);

    const from = { ...start, y: 3 };
    const hits = physics.ray(from, down, 8);
    expect(hits.map((h) => h.collider)).toEqual([ground, lower]);
    expect(hits[0]!.normal!.x).toBeGreaterThan(0);
    expect(hits[1]!.normal!.x).toBeLessThan(0);
    const saved = app.world.snapshot();
    app.world.restore(saved);
    const before = physics.queryStats();
    Object.assign(hit.point, from);
    Object.assign(hit.normal, down);
    expect(physics.rayFirst(hit.point, hit.normal, 8, hit)).toBe(true);
    expect(hits[0]!).toEqual(hit);
    expect(physics.rayFirst(from, down, 8, hit, { exclude: ground })).toBe(true);
    expect(hits[1]!).toEqual(hit);
    expect(physics.queryStats()).toMatchObject({
      jsAllocs: before.jsAllocs,
      wasmAllocs: before.wasmAllocs,
      resultWrappers: before.resultWrappers,
    });
  }, catalog);
});

test("horizontal rays crossing both halves of one cell take the nearest face in either direction", () => {
  const catalog = geometryCatalog3D([
    {
      name: "ridge",
      kind: "heightfield",
      columns: 1,
      rows: 1,
      width: 2,
      depth: 2,
      heights: [0, 2, 2, 0],
    },
  ]);
  return scenario((app, physics) => {
    spawn(app, 0, 0, "fixed", { shape: "heightfield", geometry: 0 });
    app.step();
    for (const sign of [-1, 1]) {
      const start = { x: -2 * sign, y: 1, z: -2 * sign };
      const direction = { x: sign, y: 0, z: sign };
      const hit = createHitBuffer3D();
      expect(physics.rayFirst(start, direction, 6, hit)).toBe(true);
      expect(hit.point.x).toBeCloseTo(-0.5 * sign, 6);
      expect(hit.point.z).toBeCloseTo(-0.5 * sign, 6);
      expect(hit.normal.x / hit.normal.y).toBeCloseTo(-sign, 6);
      expect(physics.ray(start, direction, 6)).toEqual([hit]);
      expect(physics.occluded(start, direction, 2)).toBe(false);
    }
  }, catalog);
});

test("asymmetric terrain clips incoming rays, transforms normals and keeps solid ground", () => {
  const field = { kind: "heightfield", rows: 7, columns: 10, width: 40, depth: 14 } as const;
  const catalog = geometryCatalog3D([
    {
      ...field,
      name: "a",
      heights: Array.from({ length: 88 }, (_, i) => 1 + Math.floor(i / 8) / 4 + (i % 8) / 8),
    },
    { ...field, name: "b", heights: new Float32Array(88) },
  ]);
  return scenario((app, physics) => {
    const ground = spawn(app, 6, 3, "fixed", {
      shape: "heightfield",
      x: 2,
      qy: 1,
      qw: 0,
      geometry: 0,
    });
    app.step();
    const start = { x: 16, y: 17, z: 3 };
    const diagonal = { x: -4, y: -3, z: 0 };
    const hit = createHitBuffer3D();
    const sample = () => {
      expect(physics.rayFirst(start, down, 14, hit)).toBe(true);
      expect(hit.point.y).toBeCloseTo(5, 5);
      expect(hit.normal.x / hit.normal.y).toBeCloseTo(1 / 16, 5);
      expect(hit.normal.z / hit.normal.y).toBeCloseTo(1 / 16, 5);
      const edge = { x: -12, y: 17, z: -7 };
      expect(physics.rayFirst(edge, down, 18, hit)).toBe(true);
      expect(hit.point.y).toBeCloseTo(7.375, 5);
      expect(hit.normal.x / hit.normal.y).toBeCloseTo(1 / 16, 5);
      expect(hit.normal.z / hit.normal.y).toBeCloseTo(1 / 16, 5);
      const fromOutside = { ...start, x: 32 };
      expect(physics.rayFirst(fromOutside, diagonal, 21, hit)).toBe(true);
      expect(hit.distance).toBeCloseTo(20, 4);
      expect(physics.ray(fromOutside, diagonal, 21)[0]).toEqual(hit);
      expect(physics.occluded({ x: 28.01, y: 9, z: 3 }, down, 8)).toBe(false);
      expect(physics.occluded({ x: 27.99, y: 9, z: 3 }, right, 8)).toBe(false);
      expect(physics.occluded({ x: 16, y: 17, z: 7.01 }, down, 14)).toBe(false);
    };
    sample();
    const saved = app.world.snapshot();
    app.world.setField(ground, Collider3D, "geometry", 1);
    sample();
    const box = spawn(app, 8, 4);
    app.stepN(100);
    expect(app.world.get(box, Transform3D).y).toBeCloseTo(3.5, 2);
    expect(physics.ray(start, down, 15)[0]!.point!.y).toBeCloseTo(3, 5);
    app.world.restore(saved);
    sample();
  }, catalog);
});

test("a ray grazing a grid line still meets the rising ground ahead of it", () => {
  const catalog = geometryCatalog3D([
    {
      name: "gully",
      kind: "heightfield",
      columns: 5,
      rows: 1,
      width: 100,
      depth: 4,
      heights: [100, 100, 100, 100, -10, -10, 0, 0, 0, 0, 0, 0],
    },
  ]);
  return scenario((app, physics) => {
    spawn(app, 0, 0, "fixed", { shape: "heightfield", geometry: 0 });
    app.step();
    // Multiplying the last double west of x=10 by the grid scale rounds to 0.5.
    const start = { x: 9.999999999999998, y: -5e-16, z: 0 };
    const hit = createHitBuffer3D();
    expect(physics.rayFirst(start, { x: -1, y: 0, z: 0 }, 50, hit)).toBe(true);
    expect(hit.distance).toBeCloseTo(20 + 20 / 11, 5);
  }, catalog);
});

test("a ray entering a finite terrain can cross the surface after the outer edge", () => {
  const catalog = geometryCatalog3D([
    {
      name: "trench",
      kind: "heightfield",
      columns: 10,
      rows: 1,
      width: 10,
      depth: 2,
      heights: [0, 0, -3, -3, ...new Float32Array(18)],
    },
  ]);
  return scenario((app, physics) => {
    spawn(app, 0, 0, "fixed", { shape: "heightfield", geometry: 0 });
    app.step();
    const from = { x: -7, y: 1, z: 0 };
    const direction = { x: 1, y: -1, z: 0 };
    const hit = createHitBuffer3D();
    expect(physics.occluded(from, direction, 3)).toBe(false);
    expect(physics.rayFirst(from, direction, 4, hit)).toBe(true);
    expect(hit.point.x).toBeCloseTo(-4.5, 5);
    expect(hit.point.y).toBeCloseTo(-1.5, 5);
    expect(physics.ray(from, direction, 4)[0]).toEqual(hit);
    expect(physics.ray({ x: 4.5, y: 1, z: 0 }, direction, 3)).toEqual([]);
  }, catalog);
});

test("compound ray endpoints include tied colliders in identity order", () => {
  const catalog = geometryCatalog3D([
    {
      kind: "compound",
      name: "plate",
      parts: [{ shape: "box", x: 0, y: 0, z: 0, hx: 2, hy: 1, hz: 2 }],
    },
  ]);
  return scenario((app, physics) => {
    const plate = { shape: "compound", geometry: 0 } as const;
    const a = spawn(app, 0, 0, "fixed", plate);
    const b = spawn(app, 0, 0, "fixed", plate);
    app.step();
    const start = { x: 0, y: 11, z: 0 };
    const hit = createHitBuffer3D();
    expect(physics.ray(start, down, 10).map((h) => h.collider)).toEqual([a, b]);
    expect(physics.rayFirst(start, down, 10, hit)).toBe(true);
    expect(hit.collider).toBe(a);
    expect(hit.normal.y).toBe(1);
    expect(physics.occluded(start, down, 10)).toBe(true);
    expect(physics.occluded(start, down, 9.99999)).toBe(false);
    expect(physics.ray(start, down, 9.99999)).toEqual([]);
    expect(physics.rayFirst(start, down, 9.99999, hit)).toBe(false);
  }, catalog);
});

test("a fixed group's rotated solids share a filtered identity, leave a gap and restore contacts", () => {
  const turn = Math.SQRT1_2;
  const geometry = geometryCatalog3D([
    {
      name: "awning",
      kind: "compound",
      parts: [
        { shape: "box", x: 1, y: 0, z: 0, hx: 1, hy: 0.125, hz: 0.5, qz: turn, qw: turn },
        { shape: "cylinder", x: 4, y: 0, z: 0, radius: 0.25, halfHeight: 1.5, qx: turn, qw: turn },
      ],
    },
  ]);
  return scenario((app, physics) => {
    const { world } = app;
    const body = spawn(app, 10, 0, "fixed", null);
    const collider = world.spawn();
    world.relate(collider, ChildOf, body);
    addTransform3D(world, collider, { x: 1, qy: turn, qw: turn });
    world.add(collider, Collider3D, {
      shape: "compound",
      geometry: 0,
      x: 2,
      z: 1,
      surface: 42,
      membership: 4,
      filter: 2,
    });
    app.step();
    const origin = { x: 12, y: 0, z: 0 };
    const forward = { ...zero, z: -1 };
    const filter = { layers: 4, mask: 2 };
    const ray = () => physics.ray(origin, forward, 8, filter);
    const sweep = physics.sweep({ shape: "sphere", radius: 0.25 }, origin, forward, 8, filter);
    const area = physics.overlap(
      { shape: "box", hx: 1, hy: 1, hz: 2 },
      { ...origin, z: -4.5 },
      filter,
    );
    for (const hits of [ray(), sweep, area]) {
      expect(hits).toHaveLength(1);
      expect(hits[0]).toMatchObject({ body, collider, sensor: false });
    }
    expect(ray()[0]!.surface).toBe(42);
    expect(ray()[0]!.distance).toBeCloseTo(2.875, 4);
    expect(sweep[0]!.distance).toBeCloseTo(2.625, 3);
    expect(sweep[0]!.normal!.z).toBeCloseTo(1, 3);
    const fromAbove = (z: number) => physics.ray({ x: 12, y: 3, z }, down, 5, filter);
    expect(fromAbove(-3)[0]!.distance).toBeCloseTo(2, 4);
    expect(fromAbove(-6)[0]!.distance).toBeCloseTo(2.75, 3);
    expect(fromAbove(-4.5)).toEqual([]);
    expect(physics.ray(origin, forward, 8, { ...filter, mask: 1 })).toEqual([]);

    const actor = spawn(app, 12, 0, "kinematic", { membership: 2, filter: 4, z: -3 });
    app.step();
    expect(physics.pairs()[0]).toMatchObject({ a: collider, b: actor, sensor: false });
    const checkpoint = world.snapshot();
    const hits = ray();
    const edit = () => {
      world.setField(collider, Collider3D, "sensor", true);
      app.step();
      expect(ray()).toEqual([]);
      expect(physics.ray(origin, forward, 8, { ...filter, sensors: true })[0]).toMatchObject({
        collider,
        sensor: true,
      });
      expect(physics.pairs()[0]).toMatchObject({ a: collider, b: actor, sensor: true });
      world.destroyImmediate(collider);
      app.step();
      expect(physics.pairs()).toEqual([]);
      return world.stateHash();
    };
    const hash = edit();
    world.restore(checkpoint);
    expect(ray()).toEqual(hits);
    expect(edit()).toBe(hash);
  }, geometry);
});
