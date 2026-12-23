import { expect, test } from "bun:test";
import { buildApp, createApp, type App } from "@takten/core";
import { runTest } from "@takten/core/testing";
import type { ComponentInit, EntityId } from "@takten/ecs";
import type { Vec3 } from "@takten/math";
import {
  CharacterController3D,
  Collider3D,
  Joint3D,
  JointBodyA3D,
  JointBodyB3D,
  Physics3D,
  RigidBody3D,
  Velocity3D,
  physics3dPlugin,
  type Physics3DApi,
  type QueryPose3D,
} from "@takten/physics3d";
import { headlessPlatform } from "@takten/platform/headless";
import { addTransform3D, ChildOf, Transform3D, transformPlugin } from "@takten/transform";
import { Effect } from "effect";
import { rapierPhysics3d } from "./index";

const origin = { x: 0, y: 0, z: 0 };
const right = { x: 2, y: 0, z: 0 };
const sphere = { shape: "sphere", radius: 0.25 } as const;
const box = { shape: "box", hx: 0.5, hy: 0.5, hz: 0.5 } as const;

type Collider = ComponentInit<typeof Collider3D.schema>;
type Controller = ComponentInit<typeof CharacterController3D.schema>;

function scenario(run: (app: App, physics: Physics3DApi) => void, substeps = 1) {
  const builder = createApp({ maxEntities: 32, rollback: true, deterministic: true })
    .use(transformPlugin)
    .use(physics3dPlugin({ backend: rapierPhysics3d(), settings: { gravityY: 0, substeps } }));
  return runTest(
    Effect.map(buildApp(builder), (app) => run(app, app.get(Physics3D))),
    headlessPlatform({ readFile: (path) => Bun.file(path).bytes() }),
  );
}

function body(
  { world }: App,
  pose: QueryPose3D,
  collider: Collider | null,
  type: "fixed" | "kinematic" | "dynamic" = "fixed",
) {
  const entity = world.spawn();
  addTransform3D(world, entity, pose);
  world.add(entity, RigidBody3D, { type });
  if (collider) world.add(entity, Collider3D, collider);
  if (type === "dynamic") world.add(entity, Velocity3D);
  return entity;
}

function child({ world }: App, parent: EntityId, collider: Collider) {
  const entity = world.spawn();
  world.relate(entity, ChildOf, parent);
  addTransform3D(world, entity);
  world.add(entity, Collider3D, collider);
  return entity;
}

function character(app: App, pose: Vec3, settings: Controller = {}) {
  const entity = body(app, pose, { shape: "capsule", radius: 0.3, halfHeight: 0.5 }, "kinematic");
  app.world.add(entity, CharacterController3D, settings);
  return entity;
}

test("queries see a complete commit, including removed lifetimes, until the next physics step", () =>
  scenario((app, physics) => {
    const first = body(app, right, box);
    const moving = body(app, { ...origin, x: 4 }, box, "kinematic");
    const ray = () => physics.ray(origin, right, 10);
    const sweep = () => physics.sweep(sphere, origin, right, 10);
    const overlap = () => physics.overlap(sphere, right);
    expect(physics.stepIndex).toBeUndefined();
    for (const query of [ray, sweep, overlap, () => physics.pairs()]) expect(query).toThrow();
    app.step();
    expect(physics.stepIndex).toBe(1);
    expect(ray().map((hit) => hit.distance)).toEqual([1.5, 3.5]);
    expect(sweep()[0]!.distance).toBeCloseTo(1.25, 4);
    expect(overlap().map((hit) => hit.collider)).toEqual([first]);
    app.world.destroyImmediate(first);
    const replacement = body(app, { ...origin, x: 6 }, box);
    physics.teleport(moving, right, "clear");
    expect(ray().map((hit) => hit.body)).toEqual([first, moving]);
    expect(sweep()[0]!.collider).toBe(first);
    expect(overlap()[0]!.body).toBe(first);
    app.step();
    expect(physics.stepIndex).toBe(2);
    expect(ray().map((hit) => hit.body)).toEqual([moving, replacement]);
    expect(overlap()[0]!.body).toBe(moving);
  }));

test("the capsule keeps its skin while walking and snaps down to a lower floor", () =>
  scenario((app, physics) => {
    const player = character(app, { ...origin, y: 0.81 }, { snap: 0.25 });
    const floor = body(app, { ...origin, y: -0.2 }, { ...box, hx: 3, hy: 0.2, hz: 2 });
    const step = body(app, { x: 4, y: -0.34, z: 0 }, { ...box, hx: 1, hy: 0.2, hz: 2 });
    app.step();
    physics.displace(player, { x: 0.25, y: -0.05, z: 0 });
    app.step();
    expect(app.world.get(player, Transform3D).y).toBeCloseTo(0.81, 2);
    expect(physics.character(player)!.support).toBe(floor);
    physics.displace(player, { x: 3.25, y: -0.02, z: 0 });
    app.step();
    expect(app.world.get(player, Transform3D).y).toBeCloseTo(0.67, 2);
    expect(physics.character(player)!.support).toBe(step);
  }));

test("casts sort tied children by lifetime and share overlap filtering without changing state", () =>
  scenario((app, physics) => {
    const self = body(app, origin, box);
    const owner = body(app, { ...origin, x: 3 }, null);
    const solid = { ...box, membership: 0x8000, filter: 2 };
    const a = child(app, owner, solid);
    const b = child(app, owner, solid);
    const sensor = child(app, owner, { ...solid, sensor: true, x: -1.5 });
    app.step();
    const hash = app.world.stateHash();
    const filter = { exclude: self, layers: 0x8000, mask: 2, sensors: true };
    const ray = physics.ray(origin, right, 4, filter);
    const sweep = physics.sweep(sphere, origin, right, 4, filter);
    for (const hits of [ray, sweep]) {
      expect(hits.map((hit) => hit.collider)).toEqual([sensor, a, b]);
      expect(hits.map((hit) => hit.body)).toEqual([owner, owner, owner]);
      expect(hits[0]!.sensor).toBe(true);
      expect(hits[1]!.normal!.x).toBeCloseTo(-1, 3);
      expect(hits[1]!.point!.x).toBeCloseTo(2.5, 3);
      expect(hits[1]!.initialOverlap).toBe(false);
    }
    expect(physics.ray(origin, right, 4, { exclude: self }).map((hit) => hit.collider)).toEqual([
      a,
      b,
    ]);
    expect(physics.sweep(sphere, origin, right, 4, { ...filter, mask: 1 })).toEqual([]);
    expect(physics.ray(origin, right, 4, { ...filter, layers: 1 })).toEqual([]);
    const area = { ...box, hx: 3 };
    const overlap = physics.overlap(area, right, filter);
    expect(overlap.map((hit) => hit.collider)).toEqual([a, b, sensor]);
    expect(physics.overlap(area, right, { ...filter, exclude: [self, owner] })).toEqual([]);
    expect(
      physics.overlap(area, right, { ...filter, exclude: [self, a] }).map((hit) => hit.collider),
    ).toEqual([b, sensor]);
    for (const hits of [physics.ray(origin, right, 0), physics.sweep(sphere, origin, right, 0)]) {
      expect(hits).toEqual([
        { collider: self, body: self, sensor: false, distance: 0, initialOverlap: true },
      ]);
    }
    expect(app.world.stateHash()).toBe(hash);
  }));

test("casts return world witnesses for a rotated box and reject invalid data", () =>
  scenario((app, physics) => {
    body(app, { ...right, qz: Math.SQRT1_2, qw: Math.SQRT1_2 }, { ...box, hy: 0.25 });
    app.step();
    const hit = physics.sweep(sphere, origin, right, 4)[0]!;
    expect(hit.distance).toBeCloseTo(1.5, 3);
    expect(hit.point!.x).toBeCloseTo(1.75, 3);
    expect(hit.normal!.x).toBeCloseTo(-1, 3);
    expect(() => physics.ray(origin, origin, 4)).toThrow("direction");
    expect(() => physics.sweep(sphere, origin, right, -1)).toThrow("distance");
    expect(() => physics.overlap({ ...box, hx: 0 }, origin)).toThrow("hx");
    expect(() => physics.overlap({ ...sphere, radius: Infinity }, origin)).toThrow("radius");
    expect(() => physics.overlap(box, { ...origin, qw: 0 })).toThrow("quaternion");
    expect(() => physics.ray(origin, right, 4, { layers: 65536 })).toThrow("layers");
    expect(physics.ray(origin, right, 4)[0]!.distance).toBeCloseTo(1.75, 4);
  }));

test("placement retains one-shots, clips against the committed wall and slides along it", () =>
  scenario((app, physics) => {
    const player = character(app, origin);
    body(app, { ...origin, x: 1.45 }, { ...box, hz: 3 });
    body(app, { ...origin, x: 0.4 }, { ...box, hx: 0.01, sensor: true });
    physics.displace(player, right);
    physics.move(player, { ...origin, z: 12 });
    app.step();
    expect(physics.character(player)!.pending).toEqual(right);
    expect(physics.character(player)!.achieved).toEqual(origin);
    physics.move(player, origin);
    app.step();
    const clipped = physics.character(player)!;
    expect(clipped.achieved.x).toBeCloseTo(0.64, 3);
    expect(clipped.achieved.z).toBeCloseTo(0, 3);
    expect(clipped.normals.some((n) => n.x < -0.99)).toBe(true);
    expect(clipped.pending).toEqual(origin);
    app.step();
    expect(physics.character(player)!.achieved).toEqual(origin);
    physics.displace(player, { x: 0.5, y: 0, z: 0.4 });
    app.step();
    expect(physics.character(player)!.achieved.z).toBeCloseTo(0.4, 2);
    expect(app.world.get(player, Transform3D).x).toBeCloseTo(0.64, 2);
  }));

test("teleport checkpoint preserves pending movement and the last target applies just once", () =>
  scenario((app, physics) => {
    const player = character(app, origin);
    app.step();
    physics.teleport(player, right, "clear");
    physics.displace(player, { ...origin, x: 0.4 });
    physics.displace(player, { ...origin, x: 0.2 });
    physics.move(player, { ...origin, x: 60 });
    app.step();
    expect(physics.character(player)!.pending.x).toBeCloseTo(0.6, 5);
    expect(app.world.get(player, Transform3D).x).toBe(2);
    const checkpoint = app.world.snapshot();
    function walk() {
      physics.displace(player, { ...origin, x: -0.1 });
      physics.move(player, { ...origin, x: 12 });
      physics.move(player, { ...origin, x: -12 });
      app.step();
      const motion = physics.character(player)!;
      expect(motion.velocityDelta.x).toBeCloseTo(-0.2, 5);
      expect(motion.displacement.x).toBeCloseTo(0.5, 5);
      expect(motion.achieved.x).toBeCloseTo(0.3, 5);
      app.step();
      expect(physics.character(player)!.achieved).toEqual(origin);
      expect(app.world.get(player, Transform3D).x).toBeCloseTo(2.3, 5);
      return app.world.stateHash();
    }
    const hash = walk();
    app.world.restore(checkpoint);
    expect(walk()).toBe(hash);
  }));

test("adding a slider to a touching crate preserves the character's push", () =>
  scenario((app, physics) => {
    const { world } = app;
    const player = character(app, origin, { mass: 1 });
    const crate = body(app, { ...origin, x: 1 }, box, "dynamic");
    const rail = body(app, right, box);
    app.step();
    const joint = world.spawn();
    world.add(joint, Joint3D, { type: "prismatic", axisX: 1, axisY: 0, ax: -1 });
    world.relate(joint, JointBodyA3D, rail);
    world.relate(joint, JointBodyB3D, crate);
    physics.displace(player, { ...origin, x: 0.26 });
    app.step();
    expect(physics.pairs()).toHaveLength(0);
    expect(world.get(crate, Velocity3D).x).toBeCloseTo(2.1, 2);
  }));

test("one point impulse pushes a unit-mass compound crate across four subdivisions and rewind", () =>
  scenario((app, physics) => {
    const player = character(app, origin, { mass: 1 });
    const crate = body(app, { ...origin, x: 1 }, null, "dynamic");
    child(app, crate, { ...box, hz: 0.25, z: -0.25 });
    child(app, crate, { ...box, hz: 0.25, z: 0.25 });
    app.step();
    physics.displace(player, { ...origin, x: 0.26 });
    const snapshot = app.world.snapshot();
    function push() {
      app.step();
      expect(physics.character(player)!.achieved.x).toBeCloseTo(0.19, 3);
      expect(app.world.get(crate, Velocity3D).x).toBeCloseTo(2.1, 2);
      expect(app.world.get(crate, Transform3D).x).toBeCloseTo(1.035, 3);
      return app.world.stateHash();
    }
    const hash = push();
    app.world.restore(snapshot);
    expect(push()).toBe(hash);
  }, 4));

test("a moving platform carries once, stops, reverses and clips at the wall after rewind", () =>
  scenario((app, physics) => {
    const player = character(app, { ...origin, y: 0.81 });
    const platform = body(
      app,
      { ...origin, y: -0.2 },
      { ...box, hx: 2, hy: 0.2, hz: 2 },
      "kinematic",
    );
    body(app, { ...origin, x: 1 }, { ...box, hx: 0.2, hy: 3, hz: 2 });
    app.step();
    expect(physics.character(player)!.support).toBe(platform);
    function travel(x: number) {
      physics.target(platform, { x, y: -0.2, z: 0 });
      const start = app.world.get(player, Transform3D).x;
      app.step();
      const result = physics.character(player)!;
      expect(result.achieved.x).toBeCloseTo(app.world.get(player, Transform3D).x - start, 5);
      expect(result.support).toBe(platform);
      return result;
    }
    expect(travel(0.1).carry.x).toBeCloseTo(0.1, 5);
    expect(travel(0.2).carry.x).toBeCloseTo(0.1, 5);
    expect(travel(0.2).carry.x).toBeCloseTo(0, 5);
    const snapshot = app.world.snapshot();
    function reverse() {
      expect(travel(0.1).carry.x).toBeCloseTo(-0.1, 5);
      const clipped = travel(0.9);
      expect(clipped.requestedCarry.x).toBeCloseTo(0.8, 5);
      expect(clipped.carry.x).toBeCloseTo(0.39, 3);
      expect(clipped.normals.some((n) => n.x < -0.99)).toBe(true);
      expect(travel(0.7).carry.x).toBeCloseTo(-0.2, 4);
      return app.world.stateHash();
    }
    const hash = reverse();
    app.world.restore(snapshot);
    expect(reverse()).toBe(hash);
  }, 4));

test("the previous platform velocity contributes nothing to the next relative movement", () =>
  scenario((app, physics) => {
    const player = character(app, { ...origin, y: 0.81 });
    const platform = body(
      app,
      { ...origin, y: -0.2 },
      { ...box, hx: 2, hy: 0.2, hz: 2 },
      "kinematic",
    );
    app.step();
    physics.target(platform, { x: 0.1, y: -0.2, z: 0 });
    app.step();
    physics.displace(player, { x: -0.1, y: -0.04, z: 0 });
    physics.target(platform, { ...origin, y: -0.2 });
    app.step();
    const motion = physics.character(player)!;
    expect(motion.carry.x).toBeCloseTo(-0.1, 4);
    expect(motion.achieved.x).toBeCloseTo(-0.2, 3);
  }));

test("rotation and descent use the local support point, then jumping clears carry at a ceiling", () =>
  scenario((app, physics) => {
    const player = character(app, { x: 1, y: 0.81, z: 0 }, { snap: 0.2 });
    const platform = body(app, { ...origin, y: -0.2 }, null, "kinematic");
    const deck = child(app, platform, { ...box, hx: 2, hy: 0.2, hz: 2 });
    body(app, { x: 0, y: 1.5, z: -1 }, { ...box, hx: 0.4, hy: 0.1, hz: 0.4 });
    app.step();
    expect(physics.character(player)!.support).toBe(deck);
    const rotation = { qy: Math.SQRT1_2, qw: Math.SQRT1_2 };
    physics.target(platform, { ...origin, y: -0.8, ...rotation });
    app.step();
    const motion = physics.character(player)!;
    expect(motion.supportBody).toBe(platform);
    expect(motion.carry.x).toBeCloseTo(-1, 3);
    expect(motion.carry.y).toBeCloseTo(-0.6, 4);
    expect(motion.carry.z).toBeCloseTo(-1, 3);
    physics.target(platform, { x: 1, y: -0.8, z: 0, ...rotation });
    physics.move(player, { ...origin, y: 60 }, true);
    app.step();
    const jump = physics.character(player)!;
    expect(jump.carry).toEqual(origin);
    expect(jump.grounded).toBe(false);
    expect(jump.normals.some((n) => n.y < -0.99)).toBe(true);
    expect(app.world.get(player, Transform3D).y).toBeCloseTo(0.59, 3);
  }));

test("support transfers after solving and cannot follow a recycled body", () =>
  scenario((app, physics) => {
    const player = character(app, { x: -0.6, y: 0.81, z: 0 });
    const floor = { ...box, hx: 1, hy: 0.2, hz: 2 };
    const first = body(app, { x: -1, y: -0.2, z: 0 }, floor, "kinematic");
    const other = body(app, { x: 1, y: -0.2, z: 0 }, floor, "kinematic");
    app.step();
    expect(physics.character(player)!.support).toBe(first);
    physics.displace(player, { ...origin, x: 1.2 });
    physics.target(other, { x: 1, y: -0.2, z: 0.5 });
    app.step();
    expect(physics.character(player)!.support).toBe(other);
    expect(physics.character(player)!.carry.z).toBeCloseTo(0, 5);
    physics.target(other, { x: 1, y: -0.2, z: 1 });
    app.step();
    expect(physics.character(player)!.carry.z).toBeCloseTo(0.5, 5);
    app.world.destroyImmediate(other);
    const replacement = body(app, { x: 1, y: -0.2, z: 1 }, floor, "kinematic");
    physics.target(replacement, { x: 1, y: -0.2, z: 5 });
    app.step();
    expect(physics.character(player)!.carry).toEqual(origin);
    expect(physics.character(player)!.grounded).toBe(false);
  }));

test("autostep clears a low ledge while the climb limit blocks a steep ramp", () =>
  scenario((app, physics) => {
    const player = character(
      app,
      { ...origin, y: 0.81 },
      { stepHeight: 0.25, stepWidth: 0.2, snap: 0.2 },
    );
    body(app, { ...origin, y: -0.2 }, { ...box, hx: 2, hy: 0.2, hz: 2 });
    const ledge = body(app, { x: 1.3, y: 0.1, z: 0 }, { ...box, hx: 0.8, hy: 0.1, hz: 2 });
    app.step();
    for (let i = 0; i < 5; i++) {
      physics.displace(player, { x: 0.2, y: -0.03, z: 0 });
      app.step();
    }
    expect(physics.character(player)!.support).toBe(ledge);
    expect(app.world.get(player, Transform3D).y).toBeCloseTo(1.01, 2);
    const walker = character(app, { x: 0, y: 0.81, z: 6 }, { maxSlope: 0.5, minSlide: 0.5 });
    body(app, { x: 0, y: -0.2, z: 6 }, { ...box, hx: 3, hy: 0.2, hz: 2 });
    body(
      app,
      { x: 1.5866, y: 1.682, z: 6, qz: 0.5, qw: Math.sqrt(0.75) },
      { ...box, hx: 2, hy: 0.1, hz: 2 },
    );
    app.step();
    for (let i = 0; i < 4; i++) {
      physics.displace(walker, { x: 0.25, y: -0.05, z: 0 });
      app.step();
    }
    expect(app.world.get(walker, Transform3D).x).toBeLessThan(0.4);
    expect(app.world.get(walker, Transform3D).y).toBeCloseTo(0.81, 2);
    expect(physics.character(walker)!.normals.some((n) => n.x < -0.8)).toBe(true);
  }));

test("a downward target crosses flush deck seams, stops at the wall and replays after support removal", () =>
  scenario((app, physics) => {
    const player = character(app, { x: -0.6, y: 0.81, z: 0 });
    const floor = { ...box, hx: 1, hy: 0.2, hz: 2 };
    body(app, { x: -1, y: -0.2, z: 0 }, floor, "kinematic");
    const other = body(app, { x: 1, y: -0.2, z: 0 }, floor, "kinematic");
    body(app, { x: 1.4, y: 0.8, z: 0 }, { ...box, hx: 0.1, hy: 1 });
    app.step();
    physics.move(player, { x: 120, y: -3, z: 0 });
    app.step();
    const motion = physics.character(player)!;
    expect(motion.support).toBe(other);
    expect(motion.achieved.x).toBeCloseTo(1.59, 2);
    expect(motion.achieved.y).toBeCloseTo(0, 3);
    expect(motion.normals.some((n) => n.x < -0.99)).toBeTrue();
    const checkpoint = app.world.snapshot();
    const drop = () => {
      app.world.destroyImmediate(other);
      app.step();
      expect(physics.character(player)!.grounded).toBeFalse();
      return app.world.stateHash();
    };
    const hash = drop();
    app.world.restore(checkpoint);
    expect(physics.character(player)).toEqual(motion);
    expect(drop()).toBe(hash);
  }));

test("queries on a character checkpoint preserve its bytes and the next solved motion", () =>
  scenario((app, physics) => {
    const player = character(app, { ...origin, y: 0.81 });
    body(app, { ...origin, y: -0.2 }, { ...box, hx: 2, hy: 0.2, hz: 2 }, "kinematic");
    app.step();
    physics.displace(player, { ...origin, x: 0.2 });
    const checkpoint = app.world.snapshot();
    app.step();
    const expected = app.world.snapshot();
    app.world.restore(checkpoint);
    const pose = { ...origin, y: 0.81 };
    expect(physics.ray(pose, right, 1)[0]?.collider).toBe(player);
    expect(physics.sweep(box, pose, right, 1)[0]?.collider).toBe(player);
    expect(physics.overlap(sphere, pose)[0]?.collider).toBe(player);
    expect(physics.character(player)?.grounded).toBeTrue();
    expect(Buffer.compare(checkpoint, app.world.snapshot())).toBe(0);
    app.step();
    expect(Buffer.compare(expected, app.world.snapshot())).toBe(0);
  }));
