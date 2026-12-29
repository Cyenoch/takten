import { expect, test } from "bun:test";
import { buildApp, createApp, type App } from "@takten/core";
import { runTest } from "@takten/core/testing";
import type { ComponentInit, EntityId } from "@takten/ecs";
import { rayCapsuleDistance3D, type Vec3 } from "@takten/math";
import { createHitHistory, firstCapsuleHit } from "@takten/net";
import {
  CharacterController3D,
  createHitBuffer3D,
  spatialHitFromCast3D,
  CharacterMotor3D,
  driveMotor3D,
  claimMotor3D,
  releaseMotor3D,
  Physics3DSettings,
  Physics3DChanges,
  PhysicsTransition3D,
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

function scenario(run: (app: App, physics: Physics3DApi) => void, substeps = 1, motors = false) {
  const builder = createApp({ maxEntities: 32, rollback: true, deterministic: true })
    .use(transformPlugin)
    .use(
      physics3dPlugin({ motors, backend: rapierPhysics3d(), settings: { gravityY: 0, substeps } }),
    );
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

for (const halfHeight of [1, 0]) {
  test(`analytic rays match a committed ${halfHeight ? "capsule" : "sphere"} including the 1 cm edge band`, () =>
    scenario((app, physics) => {
      const center = { x: 4, y: 0, z: 0 };
      const radius = 0.5;
      body(
        app,
        center,
        halfHeight === 0 ? { shape: "sphere", radius } : { shape: "capsule", radius, halfHeight },
      );
      app.step();
      const compare = (start: Vec3, direction: Vec3, range = 8) => {
        const distance = rayCapsuleDistance3D(start, direction, range, center, radius, halfHeight);
        const reference = physics.ray(start, direction, range)[0]?.distance;
        const label = JSON.stringify({ start, direction, range, distance, reference });
        if (reference === undefined) expect(distance, label).toBeUndefined();
        else expect(Math.abs(distance! - reference), label).toBeLessThanOrEqual(0.001);
      };
      compare(center, right, 0);
      compare({ ...center, y: 4 }, { x: 0, y: -3, z: 0 });
      compare({ ...center, z: 1 }, { x: 0, y: 3, z: 0 });
      compare(origin, right, 3.5);
      compare(origin, right, 3.499);
      compare({ ...origin, y: 2 }, { x: 2, y: -1, z: 0 });
      for (const sign of [-1, 1]) {
        compare({ ...origin, y: sign * halfHeight }, right);
        compare({ ...origin, y: sign * (halfHeight + 0.25) }, right);
        for (const offset of [-0.01, 0, 0.01]) {
          compare({ ...origin, z: sign * (radius + offset) }, right);
          compare({ ...origin, y: sign * (halfHeight + radius + offset) }, right);
        }
      }
    }));
}

test("keyed historical hits match the nearest committed collider of one fixed body", () =>
  scenario((app, physics) => {
    const id = body(app, origin, null);
    const actor = { id, life: 3, jump: 2, alive: true };
    const ball = {
      ...actor,
      shapeKey: 37,
      center: { x: 3.1, y: 0.2, z: -0.1 },
      radius: 0.37,
      halfHeight: 0,
    };
    const capsule = {
      ...actor,
      shapeKey: 4,
      center: { x: 5.3, y: -0.1, z: 0.1 },
      radius: 0.46,
      halfHeight: 0.73,
    };
    const front = child(app, id, { shape: "sphere", ...ball.center, radius: ball.radius });
    const back = child(app, id, {
      shape: "capsule",
      ...capsule.center,
      radius: capsule.radius,
      halfHeight: capsule.halfHeight,
    });
    app.step();
    const history = createHitHistory(1, 2);
    const view = { tick: app.stepIndex, fraction: 0 };
    history.record(view.tick, [ball, capsule]);
    const compare = (start: Vec3, direction: Vec3, expected: EntityId | undefined) => {
      const reference = physics.ray(start, direction, 9)[0];
      expect(reference?.collider).toBe(expected);
      const hit = firstCapsuleHit(history, view, {
        origin: start,
        direction,
        metres: 9,
        shooter: 0,
        coverDistance: undefined,
        eligible: () => true,
      });
      if (!reference) {
        expect(hit).toBeUndefined();
        return;
      }
      expect(hit?.id).toBe(reference.body);
      expect(hit?.shapeKey).toBe(reference.collider === front ? ball.shapeKey : capsule.shapeKey);
      expect(Math.abs(hit!.distance - reference.distance)).toBeLessThanOrEqual(0.001);
    };
    expect(physics.ray(origin, right, 9).map((hit) => hit.collider)).toEqual([front, back]);
    compare(origin, right, front);
    compare(ball.center, right, front);
    compare({ x: 8, y: 0, z: 0 }, { x: -1, y: 0, z: 0 }, back);
    compare({ x: 0, y: 0.93, z: 0.12 }, right, back);
    compare({ x: 5.3, y: 3, z: 0.1 }, { x: 0, y: -2, z: 0 }, back);
    compare({ x: 0, y: 1.1, z: 0.1 }, right, undefined);
  }));

test("a committed cover ray bounds historical targets without touching solver state or events", () =>
  scenario((app, physics) => {
    const shooter = body(app, origin, box);
    body(app, origin, { ...box, membership: 2 }, "kinematic");
    body(app, right, { ...box, sensor: true });
    body(app, right, { ...box, filter: 4 });
    const wall = body(app, { ...right, x: 4 }, box);
    const transitions: string[] = [];
    app.onStepEvent(PhysicsTransition3D, (event) => transitions.push(event.kind));
    app.step();
    const target = (id: number) => ({
      id,
      life: 1,
      jump: 0,
      alive: true,
      center: { ...right, x: 4 },
      radius: 0.5,
      halfHeight: 1,
    });
    const history = createHitHistory(3);
    const filter = { layers: 1, mask: 2, exclude: shooter };
    const cover = createHitBuffer3D();
    function resolve(tick: number, expected: number | undefined) {
      const hash = app.world.stateHash();
      const pairs = physics.pairs();
      const events = transitions.slice();
      expect(physics.rayFirst(origin, right, 10, cover, filter)).toBe(true);
      expect(cover.body).toBe(wall);
      const hit = firstCapsuleHit(
        history,
        { tick, fraction: 0 },
        {
          origin,
          direction: right,
          metres: 10,
          shooter: 1,
          coverDistance: cover.distance,
          eligible: () => true,
        },
      );
      expect(hit?.id).toBe(expected);
      expect(physics.ray(origin, right, 10, filter)).toEqual([cover]);
      expect(physics.pairs()).toEqual(pairs);
      expect(transitions).toEqual(events);
      expect(app.world.stateHash()).toBe(hash);
    }
    const self = { ...target(1), center: origin };
    history.record(1, [self, target(9), target(3)]);
    history.record(2, [target(3), target(9), self]);
    resolve(1, undefined);
    physics.teleport(wall, { ...right, x: 5 }, "clear");
    app.step();
    resolve(1, 3);
    resolve(2, 3);
  }));

test("committed solid changes include moved and retired cover and exclude sensors", () =>
  scenario((app, physics) => {
    const wall = body(app, right, null);
    const block = child(app, wall, { ...box, membership: 1 });
    body(app, origin, { ...box, sensor: true, membership: 2 });
    body(app, origin, { ...box, membership: 4 }, "kinematic");
    const changes = app.world.resource(Physics3DChanges).lastUnstable;
    const revisions = () => [changes.get(0), changes.get(1), changes.get(2), changes.get(3)];
    app.step();
    expect(revisions()).toEqual([1, 0, 1, 0]);
    app.step();
    expect(revisions()).toEqual([1, 0, 2, 0]);
    const stable = app.world.snapshot();
    physics.teleport(wall, { ...right, x: 7 }, "clear");
    expect(revisions()).toEqual([1, 0, 2, 0]);
    app.step();
    expect(revisions()).toEqual([3, 0, 3, 0]);
    app.world.restore(stable);
    expect(revisions()).toEqual([1, 0, 2, 0]);
    app.world.set(block, Collider3D, { membership: 8 });
    app.step();
    expect(revisions()).toEqual([3, 0, 3, 3]);
    app.world.destroyImmediate(block);
    app.step();
    expect(revisions()).toEqual([3, 0, 4, 4]);
    app.step();
    expect(revisions()).toEqual([3, 0, 5, 4]);
  }));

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

test("casts report the committed child surface and clear reusable misses across restore", () =>
  scenario((app, physics) => {
    const owner = body(app, { ...origin, x: 3 }, null);
    const id = child(app, owner, { ...box, surface: 65535 });
    const hit = createHitBuffer3D();
    app.step();
    const saved = app.world.snapshot();
    app.world.set(id, Collider3D, { surface: 31 });
    expect(physics.ray(origin, right, 5)[0]?.surface).toBe(65535);
    expect(physics.sweepFirst(sphere, origin, right, 5, hit)).toBeTrue();
    expect(hit.surface).toBe(65535);
    app.step();
    expect(physics.rayFirst(origin, right, 5, hit)).toBeTrue();
    expect(hit.surface).toBe(31);
    const kept = spatialHitFromCast3D(hit);
    expect(physics.rayFirst(origin, right, 1, hit)).toBeFalse();
    expect(hit.surface).toBe(0);
    expect(spatialHitFromCast3D(hit)).toBeUndefined();
    app.world.restore(saved);
    const inside = { ...origin, x: 3 };
    const overlap = physics.sweep(sphere, inside, right, 1)[0]!;
    expect(overlap.surface).toBe(65535);
    expect(physics.sweepFirst(sphere, inside, right, 1, hit)).toBeTrue();
    expect(spatialHitFromCast3D(hit)).toEqual(spatialHitFromCast3D(overlap));
    expect(spatialHitFromCast3D(hit)).toEqual({
      initialOverlap: true,
      part: id,
      material: 65535,
      distance: 0,
    });
    expect(kept).toEqual({
      initialOverlap: false,
      part: id,
      material: 31,
      distance: 2.5,
      point: { x: 2.5, y: 0, z: 0 },
      normal: { x: -1, y: 0, z: 0 },
    });
  }));

test("the capsule keeps its skin while walking and snaps down to a lower floor", () =>
  scenario((app, physics) => {
    const player = character(app, { ...origin, y: 0.81 }, { snap: 0.25 });
    const floor = body(app, { ...origin, y: -0.2 }, { ...box, hx: 3, hy: 0.2, hz: 2 });
    const step = body(app, { x: 4, y: -0.34, z: 0 }, { ...box, hx: 1, hy: 0.2, hz: 2 });
    app.step();
    app.world.set(floor, Collider3D, { surface: 17 });
    app.world.set(step, Collider3D, { surface: 49152 });
    physics.displace(player, { x: 0.25, y: -0.05, z: 0 });
    app.step();
    expect(app.world.get(player, Transform3D).y).toBeCloseTo(0.81, 2);
    expect(physics.character(player)!.support).toBe(floor);
    const surface = () => app.world.get(player, CharacterController3D).groundSurface;
    expect(surface()).toBe(17);
    physics.displace(player, { x: 3.25, y: -0.02, z: 0 });
    app.step();
    expect(app.world.get(player, Transform3D).y).toBeCloseTo(0.67, 2);
    expect(physics.character(player)!.support).toBe(step);
    expect(surface()).toBe(49152);
    const saved = app.world.snapshot();
    physics.displace(player, { ...origin, y: 2 });
    app.step();
    expect(physics.character(player)).toMatchObject({ grounded: false, groundSurface: 0 });
    expect(surface()).toBe(0);
    app.world.restore(saved);
    expect(surface()).toBe(49152);
    expect(physics.character(player)?.groundSurface).toBe(49152);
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
        {
          collider: self,
          body: self,
          sensor: false,
          surface: 0,
          distance: 0,
          initialOverlap: true,
        },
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
  scenario(
    (app, physics) => {
      const player = character(app, { x: -0.6, y: 0.81, z: 0 });
      app.world.add(player, CharacterMotor3D);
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
      expect(app.world.get(player, CharacterMotor3D)).toMatchObject({
        support: other,
        landed: false,
      });
      physics.target(other, { x: 1, y: -0.2, z: 1 });
      app.step();
      expect(physics.character(player)!.carry.z).toBeCloseTo(0.5, 5);
      app.world.destroyImmediate(other);
      const replacement = body(app, { x: 1, y: -0.2, z: 1 }, floor, "kinematic");
      physics.target(replacement, { x: 1, y: -0.2, z: 5 });
      app.step();
      expect(physics.character(player)!.carry).toEqual(origin);
      expect(physics.character(player)!.grounded).toBe(false);
      expect(app.world.get(player, CharacterMotor3D)).toMatchObject({ support: 0, gait: 0 });
      const lower = body(app, { x: 1, y: -1, z: 1 }, floor);
      app.world.resource(Physics3DSettings).gravityY = -18;
      let landings = 0;
      for (let i = 0; i < 40; i++) {
        app.step();
        if (app.world.get(player, CharacterMotor3D).landed) landings++;
      }
      expect(landings).toBe(1);
      expect(app.world.get(player, CharacterMotor3D).support).toBe(lower);
    },
    1,
    true,
  ));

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

test("reattaching a capsule motor revokes earlier writers across rollback", () =>
  scenario(
    (app) => {
      const { world } = app;
      const id = character(app, origin);
      world.add(id, CharacterMotor3D);
      const initial = world.getField(id, CharacterMotor3D, "generation");
      const other = character(app, { ...origin, z: 4 });
      world.add(other, CharacterMotor3D);
      expect(driveMotor3D(world, other, initial, origin)).toBeFalse();
      const route = claimMotor3D(world, id, 2);
      world.remove(id, CharacterMotor3D);
      const detached = world.snapshot();
      const remount = () => {
        world.add(id, CharacterMotor3D, { buffered: 2, vy: 4 });
        const mounted = world.get(id, CharacterMotor3D);
        expect(mounted).toMatchObject({ buffered: 2, vy: 4 });
        expect(mounted.generation).toBeGreaterThan(route);
        expect(releaseMotor3D(world, id, initial)).toBeFalse();
        expect(driveMotor3D(world, id, route, origin)).toBeFalse();
        const manual = claimMotor3D(world, id, 1);
        expect(driveMotor3D(world, id, manual, { x: 3, z: 0 })).toBeTrue();
        expect(driveMotor3D(world, id, route, { x: 0, z: 2 })).toBeFalse();
        expect(releaseMotor3D(world, id, mounted.generation)).toBeFalse();
        return [mounted.generation, manual];
      };
      const current = remount();
      world.restore(detached);
      expect(releaseMotor3D(world, id, route)).toBeFalse();
      expect(driveMotor3D(world, id, route, origin)).toBeFalse();
      expect(remount()).toEqual(current);
    },
    1,
    true,
  ));

for (const subdivisions of [1, 4]) {
  test(`motor accepts one owner, sums movement once and pushes once at ${subdivisions} subdivisions`, () =>
    scenario(
      (app, physics) => {
        const { world } = app;
        const actor = character(app, origin, { mass: 1 });
        const free = character(app, { ...origin, z: 4 });
        const direct = character(app, { ...origin, z: 8 });
        const crate = body(app, { ...origin, x: 1 }, null, "dynamic");
        child(app, crate, { ...box, hz: 0.25, z: -0.25 });
        child(app, crate, { ...box, hz: 0.25, z: 0.25 });
        for (const id of [actor, free]) world.add(id, CharacterMotor3D);
        app.step();
        physics.move(direct, { ...origin, x: 3 });
        for (const id of [actor, free]) {
          const old = claimMotor3D(world, id, 2);
          driveMotor3D(world, id, old, { x: -6, z: 0, jump: true });
          const current = claimMotor3D(world, id, 3);
          driveMotor3D(world, id, current, { x: 3, z: 0, heading: 1 });
          expect(driveMotor3D(world, id, old, { x: 0, z: 0 })).toBeFalse();
          expect(releaseMotor3D(world, id, old)).toBeFalse();
          expect(() => driveMotor3D(world, id, current, { x: 1, z: 0 })).toThrow(
            /duplicate.*owner 3/,
          );
          expect(() => physics.move(id, origin)).toThrow(/direct move.*owner 3/);
          physics.displace(id, { ...origin, x: 0.1 });
          physics.displace(id, { ...origin, x: 0.1 });
        }
        app.step();
        expect(physics.character(direct)!.achieved.x).toBeCloseTo(0.05, 5);
        expect(physics.character(free)!.achieved.x).toBeCloseTo(0.25, 5);
        expect(world.get(free, CharacterMotor3D)).toMatchObject({
          heading: 1,
          buffered: 0,
          owner: 3,
        });
        expect(world.get(free, Transform3D).qy).toBe(0);
        expect(world.get(crate, Velocity3D).x).toBeCloseTo(1.8, 2);
        app.step();
        expect(physics.character(free)!.achieved.x).toBe(0);
      },
      subdivisions,
      true,
    ));
}

test("a motor requires a kinematic controller", () =>
  scenario(
    (app) => {
      const id = body(app, origin, box);
      app.world.add(id, CharacterMotor3D);
      expect(() => app.step()).toThrow(/CharacterMotor3D requires a kinematic/);
    },
    1,
    true,
  ));

test("bounded steering, launch, ceiling cancellation, descent and one landing", () =>
  scenario(
    (app, physics) => {
      const { world } = app;
      world.resource(Physics3DSettings).gravityY = -18;
      const id = character(app, { ...origin, y: 0.81 });
      world.add(id, CharacterMotor3D, { jumpSpeed: 6, acceleration: 120, braking: 60 });
      const generation = world.getField(id, CharacterMotor3D, "generation");
      const floor = body(app, { ...origin, y: -0.5 }, { ...box, hx: 5 });
      body(app, { ...origin, y: 2.3 }, { ...box, hx: 5 });
      const read = () => world.get(id, CharacterMotor3D);
      app.step();
      driveMotor3D(world, id, generation, { x: 4, z: 0 });
      app.step();
      expect(read().vx).toBeCloseTo(2);
      driveMotor3D(world, id, generation, { x: 0, z: 0, jump: true });
      app.step();
      expect(read()).toMatchObject({ phase: "rising", takeoff: true, vy: 6 });
      expect(read().vx).toBeCloseTo(1);
      app.step();
      expect(physics.character(id)!.normals.some((n) => n.y < -0.9)).toBeTrue();
      expect(read()).toMatchObject({ phase: "falling", vy: 0 });
      app.step();
      expect(read().vy).toBeLessThan(0);
      let landings = 0;
      for (let i = 0; i < 40; i++) {
        app.step();
        if (read().landed) landings++;
      }
      expect(landings).toBe(1);
      expect(read()).toMatchObject({ phase: "supported", vy: 0, support: floor });
    },
    1,
    true,
  ));

test("replacing the capsule defers a buffered jump until the first move, including after restore", () =>
  scenario(
    (app, physics) => {
      const { world } = app;
      const id = character(app, { ...origin, y: 0.81 });
      world.add(id, CharacterMotor3D, { jumpSpeed: 6, bufferSteps: 2 });
      const generation = world.getField(id, CharacterMotor3D, "generation");
      body(app, { ...origin, y: -0.5 }, box);
      app.stepN(2);
      expect(world.get(id, CharacterMotor3D).phase).toBe("supported");
      world.remove(id, Collider3D);
      child(app, id, { shape: "capsule", radius: 0.3, halfHeight: 0.5 });
      driveMotor3D(world, id, generation, { x: 3, z: 0, jump: true });
      physics.displace(id, { ...origin, z: 0.2 });
      const pending = world.snapshot();
      app.step();
      expect(world.get(id, CharacterMotor3D)).toMatchObject({
        phase: "placement",
        buffered: 3,
        takeoff: false,
        vx: 0,
        vy: 0,
      });
      expect(physics.character(id)!.pending.z).toBeCloseTo(0.2);
      const checkpoint = world.snapshot();
      const launch = () => {
        app.step();
        expect(world.get(id, CharacterMotor3D)).toMatchObject({
          phase: "rising",
          buffered: 0,
          takeoff: true,
          vy: 6,
        });
        const { achieved } = physics.character(id)!;
        expect(achieved.y).toBeCloseTo(0.1, 4);
        expect(achieved.z).toBeCloseTo(0.2, 4);
        const first = world.stateHash();
        app.step();
        expect(world.get(id, CharacterMotor3D).takeoff).toBeFalse();
        expect(physics.character(id)!.displacement).toEqual(origin);
        return [first, world.stateHash()];
      };
      const hash = launch();
      world.restore(checkpoint);
      expect(launch()).toEqual(hash);
      world.restore(pending);
      app.step();
      expect(launch()).toEqual(hash);
    },
    1,
    true,
  ));

test("an inactive physics step preserves the jump and a retired support cannot launch it", () =>
  scenario(
    (app) => {
      const { world } = app;
      const id = character(app, { ...origin, y: 0.81 });
      world.add(id, CharacterMotor3D, { jumpSpeed: 6, bufferSteps: 2 });
      const generation = world.getField(id, CharacterMotor3D, "generation");
      const floor = body(app, { ...origin, y: -0.5 }, box);
      app.stepN(2);
      app.setSystemEnabled("physics", "physics3d.step", false);
      driveMotor3D(world, id, generation, { x: 0, z: 0, jump: true });
      app.stepN(3);
      expect(world.get(id, CharacterMotor3D)).toMatchObject({ buffered: 3, takeoff: false });
      app.setSystemEnabled("physics", "physics3d.step", true);
      world.remove(floor, Collider3D);
      app.step();
      expect(world.get(id, CharacterMotor3D)).toMatchObject({
        phase: "falling",
        buffered: 2,
        takeoff: false,
      });
    },
    1,
    true,
  ));

test("teleport cancels old support and jump, preserves displacement and follows its velocity policy", () =>
  scenario(
    (app, physics) => {
      const { world } = app;
      const id = character(app, { ...origin, y: 0.81 });
      world.add(id, CharacterMotor3D, { jumpSpeed: 6, bufferSteps: 3, graceSteps: 2, braking: 60 });
      const generation = world.getField(id, CharacterMotor3D, "generation");
      body(app, { ...origin, y: -0.5 }, box);
      app.step();
      driveMotor3D(world, id, generation, { x: 3, z: 0 });
      app.step();
      const checkpoint = world.snapshot();
      for (const policy of ["keep", "clear"] as const) {
        world.restore(checkpoint);
        driveMotor3D(world, id, generation, { x: 0, z: 0, jump: true });
        physics.displace(id, { ...origin, x: 0.6 });
        physics.teleport(id, { ...origin, y: 3 }, policy);
        const next = claimMotor3D(world, id, 7);
        driveMotor3D(world, id, next, { x: -3, z: 0 });
        app.step();
        expect(world.get(id, CharacterMotor3D)).toMatchObject({
          phase: "placement",
          support: 0,
          grace: 0,
          buffered: 0,
          owner: 7,
          vx: policy === "keep" ? 3 : 0,
        });
        expect(physics.character(id)!.pending.x).toBeCloseTo(0.6);
        app.step();
        expect(physics.character(id)!.achieved.x).toBeCloseTo(
          0.6 + (policy === "keep" ? 2 / 60 : 0),
        );
        app.step();
        expect(physics.character(id)!.displacement).toEqual(origin);
      }
    },
    1,
    true,
  ));

test("turning deck, clipped carry and relative gait replay from the same anchor", () =>
  scenario(
    (app, physics) => {
      const { world } = app;
      const id = character(app, { x: 1, y: 0.81, z: 0 });
      world.add(id, CharacterMotor3D);
      const generation = world.getField(id, CharacterMotor3D, "generation");
      const platform = body(
        app,
        { ...origin, y: -0.2 },
        { ...box, hx: 3, hy: 0.2, hz: 3 },
        "kinematic",
      );
      body(app, { ...origin, x: -1.5 }, { ...box, hy: 3, hz: 3 });
      app.step();
      physics.target(platform, { ...origin, y: -0.2, qy: Math.SQRT1_2, qw: Math.SQRT1_2 });
      app.step();
      expect(Math.abs(physics.character(id)!.carry.x + 1)).toBeLessThan(0.001);
      expect(world.get(id, CharacterMotor3D).gait).toBeCloseTo(0);
      const snapshot = world.snapshot();
      const ride = () => {
        driveMotor3D(world, id, generation, { x: 0, z: 3 });
        physics.target(platform, { ...origin, y: -0.2, qy: 1, qw: 0 });
        app.step();
        const result = physics.character(id)!;
        expect(result.requestedCarry.x).toBeLessThan(-0.95);
        expect(result.carry.x).toBeCloseTo(-0.69, 2);
        expect(world.get(id, CharacterMotor3D).gait).toBeCloseTo(3, 2);
        const first = world.stateHash();
        physics.target(platform, { ...origin, x: -0.5, y: -0.2, qy: 1, qw: 0 });
        app.step();
        expect(world.get(id, CharacterMotor3D).gait).toBeCloseTo(0);
        return [first, world.stateHash()];
      };
      const hashes = ride();
      world.restore(snapshot);
      expect(ride()).toEqual(hashes);
    },
    4,
    true,
  ));

test("a capsule can jump on its last grace step when a platform disappears on landing", () =>
  scenario(
    (app) => {
      const { world } = app;
      world.resource(Physics3DSettings).gravityY = -18;
      const id = character(app, { ...origin, y: 2 });
      world.add(id, CharacterMotor3D, { graceSteps: 2, jumpSpeed: 6 });
      const generation = world.getField(id, CharacterMotor3D, "generation");
      const deck = body(app, { ...origin, y: -0.5 }, box, "kinematic");
      for (let i = 0; i < 60 && !world.getField(id, CharacterMotor3D, "landed"); i++) app.step();
      expect(world.get(id, CharacterMotor3D)).toMatchObject({ landed: true, support: deck });
      const landing = world.snapshot();
      for (const age of [1, 2, 3]) {
        if (age > 1) world.restore(landing);
        world.destroyImmediate(deck);
        app.stepN(age - 1);
        driveMotor3D(world, id, generation, { x: 0, z: 0, jump: true });
        app.step();
        expect(world.get(id, CharacterMotor3D)).toMatchObject({ takeoff: age <= 2, grace: 0 });
      }
    },
    1,
    true,
  ));

for (const age of [2, 3]) {
  test(`capsule jump at grace decision ${age} survives a frozen step and rewind`, () =>
    scenario(
      (app, physics) => {
        const { world } = app;
        const id = character(app, { ...origin, y: 0.81 });
        world.add(id, CharacterMotor3D, { graceSteps: 2, jumpSpeed: 6, releaseSpeed: 2 });
        const generation = world.getField(id, CharacterMotor3D, "generation");
        body(app, { ...origin, y: -0.5 }, box);
        app.step();
        physics.displace(id, right);
        app.step();
        expect(physics.character(id)!.grounded).toBeFalse();
        app.stepN(age - 1);
        const snapshot = world.snapshot();
        const decide = () => {
          world.set(id, CharacterMotor3D, { frozen: true });
          app.stepN(3);
          world.set(id, CharacterMotor3D, { frozen: false });
          driveMotor3D(world, id, generation, { x: 0, z: 0, jump: true });
          app.step();
          expect(world.get(id, CharacterMotor3D).takeoff).toBe(age === 2);
          app.step();
          expect(world.get(id, CharacterMotor3D).vy).toBe(age === 2 ? 2 : 0);
          return world.stateHash();
        };
        const hash = decide();
        world.restore(snapshot);
        expect(decide()).toBe(hash);
      },
      1,
      true,
    ));
}

test("a capsule buffers through placement and landing and releases a held jump only once", () =>
  scenario(
    (app, physics) => {
      const { world } = app;
      const id = character(app, { ...origin, y: 0.93 });
      world.add(id, CharacterMotor3D, { bufferSteps: 2, jumpSpeed: 6 });
      const generation = world.getField(id, CharacterMotor3D, "generation");
      body(app, { ...origin, y: -0.5 }, { ...box, hx: 4 });
      body(app, { ...origin, y: 2.3 }, { ...box, hx: 4 });
      const held = () => driveMotor3D(world, id, generation, { x: 0, z: 0, jump: true });
      held();
      app.step();
      expect(world.get(id, CharacterMotor3D).buffered).toBe(3);
      held();
      physics.displace(id, { ...origin, y: -0.2 });
      app.step();
      expect(physics.character(id)!.grounded).toBeTrue();
      const checkpoint = world.snapshot();
      const rise = () => {
        held();
        app.step();
        expect(world.get(id, CharacterMotor3D).takeoff).toBeTrue();
        held();
        app.step();
        expect(world.get(id, CharacterMotor3D)).toMatchObject({
          takeoff: false,
          vy: 0,
          buffered: 0,
        });
        return world.stateHash();
      };
      const hash = rise();
      world.restore(checkpoint);
      expect(rise()).toBe(hash);
    },
    1,
    true,
  ));

test("a queued kinematic target conflicts with a newly attached character controller", () =>
  scenario(
    (app, physics) => {
      const id = body(app, origin, { shape: "capsule", radius: 0.3, halfHeight: 0.5 }, "kinematic");
      physics.target(id, right);
      app.world.add(id, CharacterController3D);
      app.world.add(id, CharacterMotor3D);
      expect(() => app.step()).toThrow(new RegExp(`${id}.*target.*CharacterController3D`));
    },
    1,
    true,
  ));

test("adding a motor after a direct move rejects the competing request before physics", () =>
  scenario(
    (app, physics) => {
      const id = character(app, origin);
      physics.move(id, right);
      app.world.add(id, CharacterMotor3D);
      expect(() => app.step()).toThrow(/direct move.*CharacterMotor3D owner 1/);
    },
    1,
    true,
  ));
