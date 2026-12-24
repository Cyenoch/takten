import { expect, test } from "bun:test";
import { buildApp, CapacityError, createApp, type App } from "@takten/core";
import { runTest } from "@takten/core/testing";
import { SnapshotRing, type EntityId, type ComponentInit } from "@takten/ecs";
import {
  Collider3D,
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
    const ring = new SnapshotRing(world, 2, { storage, maxBytes: 8 << 20 });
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
      const ring = new SnapshotRing(world, 3, { storage, maxBytes: 8 << 20 });
      const image = [...app.resources.values()].find((def) => def.name.startsWith("Physics3D:v3:"));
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
      const ring = new SnapshotRing(world, 2, { storage, maxBytes: 8 << 20 });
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
