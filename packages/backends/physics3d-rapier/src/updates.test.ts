import { expect, test } from "bun:test";
import { buildApp, createApp, type App } from "@takten/core";
import { runTest } from "@takten/core/testing";
import { entitySlot, type ComponentInit } from "@takten/ecs";
import {
  CharacterController3D,
  Collider3D,
  Joint3D,
  JointBodyA3D,
  JointBodyB3D,
  Physics3D,
  Physics3DSettings,
  PhysicsTransition3D,
  RigidBody3D,
  Velocity3D,
  physics3dPlugin,
  type Physics3DApi,
} from "@takten/physics3d";
import { headlessPlatform } from "@takten/platform/headless";
import { addTransform3D, ChildOf, Transform3D, transformPlugin } from "@takten/transform";
import { Effect } from "effect";
import { rapierPhysics3d } from "./index";

function scenario(run: (app: App, physics: Physics3DApi) => void) {
  const builder = createApp({ maxEntities: 16, rollback: true, deterministic: true })
    .use(transformPlugin)
    .use(physics3dPlugin({ backend: rapierPhysics3d() }));
  return runTest(
    Effect.map(buildApp(builder), (app) => run(app, app.get(Physics3D))),
    headlessPlatform({ readFile: (path) => Bun.file(path).bytes() }),
  );
}

function body(
  { world }: App,
  type: "fixed" | "kinematic" | "dynamic",
  y: number,
  collider: ComponentInit<typeof Collider3D.schema> | null = {},
) {
  const entity = world.spawn();
  addTransform3D(world, entity, { y });
  world.add(entity, RigidBody3D, { type });
  if (collider) world.add(entity, Collider3D, collider);
  return entity;
}

test("child collider queries follow pending column writes, restore and the complete hierarchy", () =>
  scenario((app, physics) => {
    const { world } = app;
    const owner = body(app, "fixed", 0, null);
    const child = world.spawn();
    world.relate(child, ChildOf, owner);
    addTransform3D(world, child, { x: 2 });
    world.add(child, Collider3D, { x: 0.5 });
    const distance = () => physics.ray({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, 20)[0]!.distance;
    app.stepN(2);
    world.columns(Transform3D).x[entitySlot(child)] = 4;
    const pending = world.snapshot();
    expect(distance()).toBeCloseTo(2);
    app.step();
    expect(distance()).toBeCloseTo(4);
    world.restore(pending);
    expect(distance()).toBeCloseTo(2);
    app.step();
    expect(distance()).toBeCloseTo(4);
    const pivot = world.spawn();
    addTransform3D(world, pivot, { x: 1 });
    world.relate(pivot, ChildOf, owner);
    world.relate(child, ChildOf, pivot);
    app.step();
    expect(distance()).toBeCloseTo(5);
    world.setField(pivot, Transform3D, "x", 2);
    app.step();
    expect(distance()).toBeCloseTo(6);
    world.columns(Transform3D).x[entitySlot(pivot)] = 3;
    const nested = world.snapshot();
    app.step();
    expect(distance()).toBeCloseTo(7);
    const moved = world.stateHash();
    world.restore(nested);
    expect(distance()).toBeCloseTo(6);
    app.step();
    expect(distance()).toBeCloseTo(7);
    expect(world.stateHash()).toBe(moved);
    const other = body(app, "fixed", 0, null);
    world.setField(other, Transform3D, "x", 3);
    world.relate(pivot, ChildOf, other);
    app.step();
    expect(distance()).toBeCloseTo(10);
    world.relate(child, ChildOf, owner);
    app.step();
    expect(distance()).toBeCloseTo(4);
    world.columns(Transform3D).scaleZ[entitySlot(child)] = 1 + Number.EPSILON;
    expect(() => app.step()).toThrow(/unit scale/);
  }));

test("rebuilding a nested fixed body preserves world placement on the first solve and replay", () =>
  scenario((app, physics) => {
    const { world } = app;
    const parent = world.spawn();
    addTransform3D(world, parent, { x: 10 });
    const owner = body(app, "fixed", 0, null);
    world.relate(owner, ChildOf, parent);
    world.setField(owner, Transform3D, "x", 2);
    const child = world.spawn();
    world.relate(child, ChildOf, owner);
    addTransform3D(world, child, { x: 1 });
    world.add(child, Collider3D);
    const distance = () => physics.ray({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, 20)[0]!.distance;
    app.stepN(2);
    expect(distance()).toBeCloseTo(12.5);
    world.setField(owner, RigidBody3D, "canSleep", false);
    const pending = world.snapshot();
    const checkRebuild = () => {
      expect(distance()).toBeCloseTo(12.5);
      app.step();
      expect(distance()).toBeCloseTo(12.5);
      app.step();
      expect(distance()).toBeCloseTo(12.5);
    };
    checkRebuild();
    world.restore(pending);
    checkRebuild();
  }));

test("a child sensor becoming solid invalidates the character until a valid restore", () =>
  scenario((app, physics) => {
    const player = body(app, "kinematic", 0, { shape: "capsule" });
    app.world.add(player, CharacterController3D);
    const child = app.world.spawn();
    app.world.relate(child, ChildOf, player);
    app.world.add(child, Collider3D, { sensor: true });
    app.stepN(2);
    const valid = app.world.snapshot();
    app.world.setField(child, Collider3D, "sensor", false);
    expect(() => app.step()).toThrow(/one solid capsule/);
    app.world.restore(valid);
    physics.move(player, { x: 6, y: 0, z: 0 });
    app.step();
    expect(physics.character(player)?.achieved.x).toBeCloseTo(0.1, 5);
  }));

test("material edits preserve a placed character's movement for this step", () =>
  scenario((app, physics) => {
    const player = body(app, "kinematic", 0, { shape: "capsule" });
    app.world.add(player, CharacterController3D);
    app.step();
    app.world.set(player, Collider3D, { friction: 0.8 });
    physics.move(player, { x: 6, y: 0, z: 0 });
    app.step();
    expect(physics.character(player)?.achieved.x).toBeCloseTo(0.1, 5);
    app.step();
    expect(app.world.get(player, Transform3D).x).toBeCloseTo(0.1, 5);
  }));

test("an edited platform carries only while its support still admits the character", () =>
  scenario((app, physics) => {
    const player = body(app, "kinematic", 1.01, { shape: "capsule" });
    app.world.add(player, CharacterController3D);
    const platform = body(app, "kinematic", -0.5, { hx: 3 });
    app.step();
    expect(physics.character(player)?.support).toBe(platform);
    app.world.set(platform, Collider3D, { friction: 0.8 });
    physics.target(platform, { x: 0.2, y: -0.5, z: 0 });
    app.step();
    expect(physics.character(player)?.carry.x).toBeCloseTo(0.2, 5);
    app.world.set(platform, Collider3D, { filter: 0 });
    physics.target(platform, { x: 0.4, y: -0.5, z: 0 });
    app.step();
    expect(physics.character(player)?.carry.x).toBe(0);
    expect(physics.character(player)?.grounded).toBe(false);
  }));

test("damping preserves sleep and changing gravity wakes the box", () =>
  scenario((app) => {
    body(app, "fixed", -0.5, { hx: 4, hz: 4 });
    const box = body(app, "dynamic", 1);
    app.stepN(240);
    expect(app.world.get(box, Velocity3D).sleeping).toBe(true);
    const events: string[] = [];
    app.onStepEvent(PhysicsTransition3D, (event) => events.push(event.kind));
    app.world.set(box, RigidBody3D, { linearDamping: 2 });
    app.step();
    expect(events).toEqual([]);
    expect(app.world.get(box, Velocity3D).sleeping).toBe(true);
    app.world.set(box, RigidBody3D, { gravityScale: -1 });
    app.step();
    expect(app.world.get(box, Velocity3D).y).toBeGreaterThan(0);
  }));

test("body type, damping and axis edits take effect before this step's impulses", () =>
  scenario((app, physics) => {
    const { world } = app;
    const box = body(app, "fixed", 1);
    app.step();
    world.set(box, RigidBody3D, {
      type: "dynamic",
      gravityScale: 0,
      linearDamping: 60,
      lockTranslations: 4,
      lockRotations: 2,
    });
    physics.impulse(box, { x: 2, y: 0, z: 3 }, { x: 1, y: 1, z: 0 });
    app.step();
    const v = world.get(box, Velocity3D);
    expect(v.x).toBeCloseTo(1, 5);
    expect(v.y).toBe(0);
    expect(v.z).toBe(0);
    expect(v.wy).toBe(0);
    world.set(box, RigidBody3D, { linearDamping: 0, lockTranslations: 0, lockRotations: 0 });
    physics.impulse(box, { x: 0, y: 0, z: 3 }, { x: 1, y: 1, z: 0 });
    app.step();
    expect(world.get(box, Velocity3D).z).toBeCloseTo(3, 5);
    expect(world.get(box, Velocity3D).wy).toBeLessThan(0);
  }));

test("a rotated child keeps its sleeping contact through a material edit and restore", () =>
  scenario((app) => {
    const { world } = app;
    const floor = body(app, "fixed", -0.5, null);
    const child = world.spawn();
    world.relate(child, ChildOf, floor);
    addTransform3D(world, child, { x: 0.1, qy: 0.6, qw: 0.8 });
    world.add(child, Collider3D, { x: 0.2, z: 0.3, hx: 3, hz: 3 });
    const box = body(app, "dynamic", 0.5);
    app.stepN(240);
    expect(world.get(box, Velocity3D).sleeping).toBe(true);
    const events: string[] = [];
    app.onStepEvent(PhysicsTransition3D, (event) => events.push(event.kind));
    world.set(child, Collider3D, { friction: 0.7 });
    const checkpoint = world.snapshot();
    function run() {
      events.length = 0;
      app.step();
      expect(world.get(box, Velocity3D).sleeping).toBe(true);
      expect(events).toEqual([]);
      const hashes = [world.stateHash()];
      world.set(child, Collider3D, { sensor: true });
      app.step();
      hashes.push(world.stateHash());
      world.set(child, Collider3D, { sensor: false });
      for (let i = 0; i < 118; i++) {
        app.step();
        hashes.push(world.stateHash());
      }
      return { hashes, events: events.slice() };
    }
    const expected = run();
    expect(expected.events).toEqual(["contactEnd", "sensorEnter", "sensorExit", "contactBegin"]);
    world.restore(checkpoint);
    expect(run()).toEqual(expected);
  }));

test("changing a sleeping slider's drive and limits wakes it and restores its loaded motion", () =>
  scenario((app) => {
    const { world } = app;
    world.resource(Physics3DSettings).gravityY = 0;
    const a = body(app, "fixed", 0, null);
    const b = body(app, "dynamic", 0);
    const joint = world.spawn();
    world.add(joint, Joint3D, {
      type: "prismatic",
      limited: true,
      min: -0.2,
      max: 0,
      motor: true,
      stiffness: 250,
      damping: 12,
    });
    world.relate(joint, JointBodyA3D, a);
    world.relate(joint, JointBodyB3D, b);
    app.stepN(240);
    expect(world.get(b, Velocity3D).sleeping).toBe(true);
    world.set(joint, Joint3D, { max: 0.25, targetPosition: 0.5 });
    const checkpoint = world.snapshot();
    const slide = () => {
      app.stepN(60);
      expect(world.get(b, Transform3D).y).toBeCloseTo(0.25, 2);
      return world.stateHash();
    };
    const hash = slide();
    world.restore(checkpoint);
    expect(slide()).toBe(hash);
  }));

test("resizing a supporting box keeps an uninterrupted contact when the surface stays put", () =>
  scenario((app, physics) => {
    const floor = body(app, "fixed", -0.5);
    body(app, "dynamic", 0.5);
    app.stepN(240);
    const events: string[] = [];
    app.onStepEvent(PhysicsTransition3D, (event) => events.push(event.kind));
    app.world.set(floor, Collider3D, { hx: 3 });
    app.step();
    expect(physics.pairs()).toHaveLength(1);
    expect(events).toEqual([]);
  }));

test("material edits preserve an overlap while filter edits close and reopen it", () =>
  scenario((app) => {
    const trigger = body(app, "fixed", 0, { sensor: true });
    body(app, "kinematic", 0);
    app.step();
    const events: string[] = [];
    app.onStepEvent(PhysicsTransition3D, (event) => events.push(event.kind));
    app.world.set(trigger, Collider3D, { friction: 0.8 });
    app.step();
    expect(events).toEqual([]);
    app.world.set(trigger, Collider3D, { filter: 0 });
    app.step();
    app.world.set(trigger, Collider3D, { filter: 1 });
    app.step();
    expect(events).toEqual(["sensorExit", "sensorEnter"]);
  }));

for (const change of [{ x: 3 }, { hy: 0.1 }, { filter: 0 }, { sensor: true }]) {
  test(`a sleeping box wakes when its support changes ${JSON.stringify(change)}`, () =>
    scenario((app, physics) => {
      const { world } = app;
      const floor = body(app, "fixed", -0.5);
      const box = body(app, "dynamic", 0.5);
      app.stepN(240);
      expect(world.get(box, Velocity3D).sleeping).toBe(true);
      const events: string[] = [];
      app.onStepEvent(PhysicsTransition3D, (event) => events.push(event.kind));
      world.set(floor, Collider3D, change);
      app.step();
      expect(world.get(box, Velocity3D).sleeping).toBe(false);
      expect(events).toEqual("sensor" in change ? ["contactEnd", "sensorEnter"] : ["contactEnd"]);
      app.stepN(10);
      expect(world.get(box, Transform3D).y).toBeLessThan(0.4);
      if ("sensor" in change) expect(physics.pairs()[0]?.sensor).toBe(true);
    }));
}

test("switching a live pair between sensor and solid closes the previous kind first", () =>
  scenario((app, physics) => {
    const floor = body(app, "fixed", 0);
    body(app, "kinematic", 0.75);
    const events: string[] = [];
    app.onStepEvent(PhysicsTransition3D, (event) => events.push(event.kind));
    app.step();
    app.world.set(floor, Collider3D, { sensor: true });
    app.step();
    expect(physics.pairs()[0]?.sensor).toBe(true);
    app.world.set(floor, Collider3D, { sensor: false });
    app.step();
    expect(physics.pairs()[0]?.sensor).toBe(false);
    expect(events).toEqual([
      "contactBegin",
      "contactEnd",
      "sensorEnter",
      "sensorExit",
      "contactBegin",
    ]);
  }));

test("a compound uses its edited solid mass for impulses before the solve and after restore", () =>
  scenario((app, physics) => {
    const { world } = app;
    world.resource(Physics3DSettings).gravityY = 0;
    const box = body(app, "dynamic", 0);
    const child = world.spawn();
    world.relate(child, ChildOf, box);
    addTransform3D(world, child, { x: 1.3, qz: Math.SQRT1_2, qw: Math.SQRT1_2 });
    world.add(child, Collider3D, { y: 0.2, density: 10, sensor: true });
    app.step();
    world.set(box, Collider3D, { hx: 1, density: 2 });
    world.set(child, Collider3D, { friction: 0.9 });
    const push = () => physics.impulse(box, { x: 4, y: 0, z: 0 });
    push();
    const checkpoint = world.snapshot();
    function run() {
      const hashes = [];
      app.step();
      hashes.push(world.stateHash());
      expect(world.get(box, Velocity3D).x).toBeCloseTo(1, 5);
      world.set(child, Collider3D, { sensor: false, density: 4 });
      push();
      app.step();
      hashes.push(world.stateHash());
      expect(world.get(box, Velocity3D).x).toBeCloseTo(1.5, 5);
      world.set(child, Collider3D, { sensor: true });
      push();
      app.step();
      hashes.push(world.stateHash());
      expect(world.get(box, Velocity3D).x).toBeCloseTo(2.5, 5);
      return hashes;
    }
    const expected = run();
    world.restore(checkpoint);
    expect(run()).toEqual(expected);
    world.set(box, Collider3D, { density: 0 });
    expect(() => app.step()).toThrow(/positive finite solid mass/);
  }));

test("locks discard existing dynamic motion and preserve the other axes", () =>
  scenario((app) => {
    const { world } = app;
    const box = body(app, "dynamic", 0);
    world.set(box, RigidBody3D, { gravityScale: 0, lockTranslations: 1, lockRotations: 2 });
    world.add(box, Velocity3D, { x: 6, z: 3, wy: 3, wz: 2 });
    app.step();
    expect(world.get(box, Velocity3D)).toMatchObject({ x: 0, z: 3, wy: 0 });
    expect(world.get(box, Velocity3D).wz).toBeCloseTo(2, 5);
    expect(world.get(box, Transform3D).x).toBe(0);
    world.set(box, RigidBody3D, { lockTranslations: 4, lockRotations: 4 });
    const pose = world.get(box, Transform3D);
    app.step();
    world.set(box, RigidBody3D, { lockTranslations: 0, lockRotations: 0 });
    app.stepN(40);
    expect(world.get(box, Transform3D)).toEqual(pose);
  }));

test("inertia cannot restore locked spin between subdivisions or after unlocking", () =>
  scenario((app) => {
    const { world } = app;
    const box = body(app, "dynamic", 0, { hx: 1, hy: 2, hz: 3, x: 1 });
    world.set(box, RigidBody3D, { gravityScale: 0, lockRotations: 2 });
    world.add(box, Velocity3D, { wx: 4, wy: 3, wz: 2 });
    app.step();
    expect(world.get(box, Velocity3D).wy).toBe(0);
    const pose = world.get(box, Transform3D);
    expect(pose.qy).toBeCloseTo(0, 7);
    expect(pose.qx).toBeGreaterThan(0);
    expect(pose.qz).toBeGreaterThan(0);
    // The offset box spins about its centre of mass at (1, 0, 0).
    expect(pose.x + 1 - 2 * (pose.qy ** 2 + pose.qz ** 2)).toBeCloseTo(1, 5);
    expect(pose.z + 2 * (pose.qx * pose.qz - pose.qw * pose.qy)).toBeCloseTo(0, 5);
    const checkpoint = world.snapshot();
    function run() {
      world.resource(Physics3DSettings).substeps = 4;
      world.set(box, RigidBody3D, { lockRotations: 5 });
      app.stepN(30);
      expect(world.get(box, Velocity3D)).toMatchObject({ wx: 0, wy: 0, wz: 0 });
      expect(world.get(box, Transform3D).qy).toBeCloseTo(pose.qy, 6);
      return world.stateHash();
    }
    const expected = run();
    world.restore(checkpoint);
    expect(run()).toBe(expected);
  }));

test("fixed bodies discard momentum across restore and sleep policy changes", () =>
  scenario((app) => {
    const { world } = app;
    const box = body(app, "dynamic", 0);
    world.add(box, Velocity3D, { x: 6, wy: 3 });
    app.step();
    world.set(box, RigidBody3D, { type: "fixed" });
    app.step();
    expect(world.get(box, Velocity3D)).toMatchObject({ x: 0, y: 0, wy: 0, sleeping: false });
    const saved = world.snapshot();
    for (const canSleep of [true, false]) {
      world.restore(saved);
      world.set(box, RigidBody3D, { type: "dynamic", canSleep });
      app.step();
      expect(world.get(box, Velocity3D)).toMatchObject({ x: 0, wy: 0 });
    }
  }));

test("changing world gravity wakes sleeping bodies with gravity after restore", () =>
  scenario((app) => {
    const { world } = app;
    world.resource(Physics3DSettings).gravityY = 0;
    const box = body(app, "dynamic", 0);
    const free = body(app, "dynamic", 5);
    world.set(free, RigidBody3D, { gravityScale: 0 });
    app.stepN(240);
    expect(world.get(box, Velocity3D).sleeping).toBe(true);
    const saved = world.snapshot();
    function drop() {
      world.resource(Physics3DSettings).gravityY = -10;
      app.step();
      expect(world.get(box, Velocity3D).y).toBeLessThan(0);
      expect(world.get(free, Velocity3D).sleeping).toBe(true);
      return world.stateHash();
    }
    const expected = drop();
    world.restore(saved);
    expect(drop()).toBe(expected);
  }));

test("a slider changes an existing contact before solving and replays its events", () =>
  scenario((app, physics) => {
    const { world } = app;
    world.resource(Physics3DSettings).gravityY = 0;
    const a = body(app, "fixed", 0);
    const b = body(app, "dynamic", 1);
    body(app, "dynamic", -1);
    const joint = world.spawn();
    world.add(joint, Joint3D, { type: "prismatic", contactsEnabled: true });
    world.relate(joint, JointBodyA3D, a);
    world.relate(joint, JointBodyB3D, b);
    app.step();
    expect(physics.pairs()).toHaveLength(2);
    const events: string[] = [];
    app.onStepEvent(PhysicsTransition3D, (event) => events.push(event.kind));
    const saved = world.snapshot();
    function run() {
      events.length = 0;
      world.set(joint, Joint3D, { contactsEnabled: false });
      physics.impulse(b, { x: 0, y: -6, z: 0 });
      app.step();
      expect(world.get(b, Velocity3D).y).toBeCloseTo(-6, 4);
      expect(physics.pairs()).toHaveLength(1);
      world.set(joint, Joint3D, { contactsEnabled: true });
      app.step();
      expect(physics.pairs()).toHaveLength(2);
      expect(events).toEqual(["contactEnd", "contactBegin"]);
      return world.stateHash();
    }
    const expected = run();
    world.restore(saved);
    expect(run()).toBe(expected);
  }));
