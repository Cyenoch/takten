import { expect, test } from "bun:test";
import { AnimationPlayer, Animations, animationPlugin } from "@takten/animation";
import { clipBuilder, compileClip } from "@takten/animation/documents";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { Collider2D, SensorEnter2D, physics2dPlugin } from "@takten/physics2d";
import { authoring } from "@takten/physics2d/authoring";
import { ComponentRegistry, compileScene, parseDocument, spawnScene } from "@takten/scene";
import { Transform2D, transformPlugin } from "@takten/transform";
import { authoring as transformAuthoring } from "@takten/transform/authoring";

import { builtinPhysics2d } from "./index";

const registry = new ComponentRegistry({ names: { physics: ["world", "crate", "ghost"] } }).use(
  transformAuthoring,
  authoring,
);

function load(content: Record<string, unknown>) {
  const app = buildTestApp(
    createApp({ stepRate: 60, rollback: true, deterministic: true, maxEntities: 64 })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(physics2dPlugin({ backend: builtinPhysics2d() }))
      .use(animationPlugin()),
  );
  const file = "room.scene";
  const documents = new Map([
    [file, parseDocument(JSON.stringify({ entities: content }), file, registry)],
  ]);
  const scene = compileScene(file, { documents, registry, resolveAsset: () => 1 });
  expect(scene.diagnostics).toEqual([]);
  const { entities } = spawnScene(app.world, scene);
  return { app, world: app.world, entity: (id: string) => entities.get(id)! };
}

const body = { RigidBody2D: {}, Velocity2D: {} };
const floor = {
  Transform2D: { y: 100 },
  Collider2D: { halfWidth: 200, halfHeight: 10, layer: "world", mask: "crate" },
};

test("a box from a scene file lands on the floor whose layer it names, and falls through without it", () => {
  const crate = (x: number, mask: string) => ({
    Transform2D: { x, y: 60 },
    Collider2D: { halfWidth: 10, halfHeight: 10, layer: "crate", mask },
    ...body,
  });
  const { app, world, entity } = load({
    floor,
    crate: crate(0, "world"),
    ghost: crate(100, "ghost"),
  });
  app.stepN(60);
  expect(world.getField(entity("crate"), Transform2D, "y")).toBeCloseTo(80, 0);
  expect(world.getField(entity("ghost"), Transform2D, "y")).toBeGreaterThan(200);
});

test("an animation turns a collider into a sensor, and the next physics step reports the overlap", () => {
  const { app, world, entity } = load({
    trap: { Transform2D: {}, Collider2D: { halfWidth: 20, halfHeight: 20 } },
    crate: {
      Transform2D: {},
      Collider2D: { halfWidth: 5, halfHeight: 5 },
      RigidBody2D: { gravityScale: 0, type: "kinematic" },
      Velocity2D: {},
    },
  });
  const clip = clipBuilder({ components: [Collider2D], events: [] });
  const arm = app.get(Animations).defineClip(
    "arm",
    compileClip(
      clip({
        loop: "none",
        length: 1,
        tracks: { "Collider2D.isSensor": { keys: { 0: false, 0.5: true } } },
      }),
      "arm.clip.json",
      { registry },
    ),
  );
  world.add(entity("trap"), AnimationPlayer, { clip: arm });
  let step = 0;
  const switched: number[] = [];
  const entered: number[] = [];
  app.onStepEvent(SensorEnter2D, () => entered.push(step));
  for (step = 1; step <= 60; step++) {
    app.step();
    if (world.getField(entity("trap"), Collider2D, "isSensor")) switched.push(step);
  }
  expect(switched[0]).toBeGreaterThanOrEqual(30);
  expect(switched[0]).toBeLessThanOrEqual(31);
  // Animation writes after physics has run.
  expect(entered).toEqual([switched[0]! + 1]);
});
