import { expect, test } from "bun:test";
import type { EntityId } from "@takten/ecs";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { BodyType, Collider2D, RigidBody2D, Velocity2D, physics2dPlugin } from "@takten/physics2d";
import { box2dForTests } from "@takten/physics2d-box2d/testing";
import { compileScene, decodeDocument, spawnScene } from "@takten/scene";
import { GlobalTransform2D, Transform2D, addTransform, transformPlugin } from "@takten/transform";

import {
  AnimationPlayer,
  Animations,
  PhysicalBone2D,
  animationPlugin,
  play,
  spawnBone,
} from "./index";
import { addPhysicalBone, animationPhysicsPlugin, setPhysicalBones } from "./physics";
import { clip, registry, trace } from "./testing";

/** An arm of two bones that a clip swings up at one radian per second, below a body at (0, 0). */
function arm() {
  const app = buildTestApp(
    createApp({ stepRate: 60, rollback: true, deterministic: true, maxEntities: 64 })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(physics2dPlugin({ backend: box2dForTests() }))
      .use(animationPlugin())
      .use(animationPhysicsPlugin),
  );
  const { world } = app;
  const body = world.spawn();
  addTransform(world, body);
  const upper = spawnBone(world, { name: "upper", parent: body, length: 40 });
  const limits = { minAngle: -0.5, maxAngle: 0.5 };
  const lower = spawnBone(world, { name: "lower", parent: upper, x: 40, length: 40, ...limits });
  for (const bone of [upper, lower]) addPhysicalBone(world, bone, { radius: 4 });
  const swing = app.get(Animations).defineClip(
    "swing",
    clip({
      tracks: {
        "upper:Transform2D.rotation": { keys: { 0: 0, 10: -10 } },
        "lower:Transform2D.rotation": { keys: { 0: 0 } },
      },
    }),
  );
  world.add(body, AnimationPlayer, { clip: swing });
  const rotation = (e: EntityId) => world.getField(e, Transform2D, "rotation");
  const place = (e: EntityId) => world.get(e, GlobalTransform2D);
  return { app, world, body, upper, lower, swing, rotation, place };
}

test("a ragdoll falls on with the speed of the animation, holds together and obeys its limits", () => {
  const { app, world, body, upper, lower, rotation, place } = arm();
  app.stepN(30);
  const before = place(lower);
  setPhysicalBones(world, body, true);
  app.step();
  const after = place(lower);
  // The elbow is 40 away from the shoulder, which turns at one radian per second; gravity adds up to 980 / 60.
  const vx = (after.tx - before.tx) * 60;
  const vy = (after.ty - before.ty) * 60;
  const angle = rotation(upper);
  // The speed is that over the last whole step, hence not exact.
  expect(Math.abs(vx - 40 * Math.sin(angle))).toBeLessThan(2);
  expect(vy).toBeGreaterThan(-40 * Math.cos(angle));
  expect(vy).toBeLessThan(-40 * Math.cos(angle) + 980 / 60 + 1);
  for (let i = 0; i < 120; i++) {
    app.step();
    const u = place(upper);
    const l = place(lower);
    const elbow = { x: u.tx + u.a * 40, y: u.ty + u.b * 40 };
    expect(Math.hypot(elbow.x - l.tx, elbow.y - l.ty)).toBeLessThan(1);
    expect(Math.abs(rotation(lower))).toBeLessThan(0.6);
  }
  // The clip is still playing, but no longer holds it up.
  expect(place(upper).ty).toBeGreaterThan(500);
});

test("it gets up from where it lies, and rolling back repeats the fall", () => {
  const { app, world, body, upper, swing, rotation } = arm();
  app.stepN(10);
  setPhysicalBones(world, body, true);
  const snapshot = world.snapshot();
  const first = trace(app, 30);
  world.restore(snapshot);
  expect(trace(app, 30)).toEqual(first);

  const lying = rotation(upper);
  setPhysicalBones(world, body, false);
  play(app, body, swing, { restart: true, fade: 0.5, capture: true });
  app.step();
  expect(rotation(upper)).toBeCloseTo(lying * (29 / 30), 2);
  app.stepN(29);
  expect(rotation(upper)).toBeCloseTo(-29 / 60, 9);
});

test("bones from a scene get their bodies in the first step and fall when let go", () => {
  const { app, world } = arm();
  const scene = {
    entities: {
      tail: { Transform2D: { x: 200 } },
      base: {
        parent: "tail",
        Transform2D: {},
        Bone2D: { length: 20 },
        PhysicalBone2D: { radius: 3 },
      },
      tip: {
        parent: "base",
        Transform2D: { x: 20 },
        Bone2D: { length: 20, minAngle: -0.5, maxAngle: 0.5 },
        PhysicalBone2D: { radius: 2 },
      },
    },
  };
  const file = "tail.scene";
  const documents = new Map([[file, decodeDocument(scene, file, registry)]]);
  const { resolveAsset } = app.get(Animations);
  const { entities } = spawnScene(world, compileScene(file, { documents, registry, resolveAsset }));
  const [tail, base, tip] = ["tail", "base", "tip"].map((id) => entities.get(id) as EntityId) as [
    EntityId,
    EntityId,
    EntityId,
  ];
  app.step();
  expect(world.get(tip, Collider2D)).toMatchObject({ halfWidth: 10, halfHeight: 2, offsetX: 10 });
  expect(world.getField(base, RigidBody2D, "type")).toBe(BodyType.Kinematic);
  app.stepN(10);
  expect(world.get(tip, GlobalTransform2D).ty).toBe(0);
  setPhysicalBones(world, tail, true);
  app.stepN(30);
  const b = world.get(base, GlobalTransform2D);
  const t = world.get(tip, GlobalTransform2D);
  // Held together at the joint while falling.
  expect(b.ty).toBeGreaterThan(50);
  expect(Math.hypot(b.tx + b.a * 20 - t.tx, b.ty + b.b * 20 - t.ty)).toBeLessThan(1);
});

test("a falling bone with `follow` turns back to its animated angle, a limp one does not", () => {
  const { app, world, body, lower, rotation } = arm();
  app.stepN(5);
  setPhysicalBones(world, body, true);
  const knock = () => world.setField(lower, Velocity2D, "angular", 20);
  const settle = (follow: number) => {
    world.setField(lower, PhysicalBone2D, "follow", follow);
    knock();
    app.stepN(20);
    return rotation(lower);
  };
  // The clip holds the lower bone at 0 against its parent; the knock turns it to its limit of 0.5.
  expect(Math.abs(settle(0))).toBeGreaterThan(0.3);
  expect(Math.abs(settle(1))).toBeLessThan(0.01);
});

test("equal-depth unbuilt physical bones build bodies and joints in deterministic entitySlot order regardless of sparse swap-remove history", () => {
  const runScenario = (swapFirst: boolean) => {
    const app = buildTestApp(
      createApp({ stepRate: 60, rollback: true, deterministic: true, maxEntities: 64 })
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(physics2dPlugin({ backend: box2dForTests() }))
        .use(animationPlugin())
        .use(animationPhysicsPlugin),
    );
    const { world } = app;
    const root = world.spawn();
    addTransform(world, root);
    const trunk = spawnBone(world, { name: "trunk", parent: root, length: 30 });
    addPhysicalBone(world, trunk, { radius: 4 });
    const left = spawnBone(world, { name: "left", parent: trunk, x: 30, y: -10, length: 20 });
    const right = spawnBone(world, { name: "right", parent: trunk, x: 30, y: 10, length: 20 });

    if (swapFirst) {
      const dummy = spawnBone(world, { name: "dummy", parent: root, length: 10 });
      world.add(dummy, PhysicalBone2D, { radius: 3 });
      world.add(left, PhysicalBone2D, { radius: 3 });
      world.add(right, PhysicalBone2D, { radius: 3 });
      world.remove(dummy, PhysicalBone2D);
      world.destroyImmediate(dummy);
    } else {
      world.add(left, PhysicalBone2D, { radius: 3 });
      world.add(right, PhysicalBone2D, { radius: 3 });
    }

    app.step();
    setPhysicalBones(world, root, true);
    app.stepN(10);
    return {
      left: world.get(left, GlobalTransform2D),
      right: world.get(right, GlobalTransform2D),
    };
  };

  expect(runScenario(true)).toEqual(runScenario(false));
});
