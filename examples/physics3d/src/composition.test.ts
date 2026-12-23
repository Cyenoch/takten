import { expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { cameraPlugin } from "@takten/camera";
import { buildApp, createApp } from "@takten/core";
import { runTest } from "@takten/core/testing";
import { graphics3D, Model3D, Primitive3D } from "@takten/graphics3d";
import { ComponentRegistry, buildScene, parseDocument } from "@takten/scene";
import {
  scenesPlugin,
  provideScenes,
  enterScene,
  markPersistent,
  markSceneOwned,
} from "@takten/scene/runtime";
import { Collider3D, Physics3D, RigidBody3D, physics3dPlugin } from "@takten/physics3d";
import { rapierPhysics3d } from "@takten/physics3d-rapier";
import { headlessPlatform } from "@takten/platform/headless";
import { spritePlugin } from "@takten/sprite";
import {
  ChildOf,
  GlobalTransform3D,
  Transform3D,
  addTransform3D,
  transform3D,
  transformPlugin,
} from "@takten/transform";
import { Effect } from "effect";

function scene(
  first: "physics" | "graphics",
  storage: "presentation" | "simulation",
  preview: boolean,
) {
  const solver = physics3dPlugin({ backend: rapierPhysics3d() });
  const views = graphics3D({ storage });
  const builder = createApp({
    maxEntities: 24,
    ...(preview ? {} : { presentationEntities: 24 }),
    deterministic: true,
    rollback: true,
    defaultPlugins: [transform3D()],
  })
    .use(transformPlugin)
    .use(assetsPlugin)
    .use(spritePlugin)
    .use(cameraPlugin);
  if (preview) builder.includePresentationComponentsInPreview();
  if (first === "physics") builder.use(solver).use(views);
  else builder.use(views).use(solver);
  builder.use(transform3D());
  builder.system("update", "beforePhysics", () => () => {});
  return buildApp(builder);
}

for (const storage of ["presentation", "simulation"] as const) {
  test(`one transform pass with ${storage} graphics, deferred registration and a paused gameplay reload`, () =>
    runTest(
      Effect.gen(function* () {
        for (const order of ["physics", "graphics"] as const)
          for (const preview of [false, true]) {
            const app = yield* scene(order, storage, preview);
            const { world } = app;
            const body = world.spawn();
            addTransform3D(world, body, { y: 3 });
            world.add(body, RigidBody3D);
            world.add(body, Collider3D);
            const service = app.get(Physics3D);
            const separate = storage === "presentation" && !preview;
            const visual = separate ? app.presentation : world;
            const mesh = visual.spawn();
            if (!separate) visual.relate(mesh, ChildOf, body);
            addTransform3D(visual, mesh, { x: 1 });
            visual.add(mesh, Primitive3D);
            app.stepN(2);
            const before = world.stateHash();
            visual.setField(mesh, Primitive3D, "kind", "sphere");
            expect(world.stateHash() === before).toBe(separate);
            const pose = service.debug().colliders[0]!.pose;
            expect(pose.y).toBeLessThan(3);
            if (!separate) expect(world.get(mesh, GlobalTransform3D).m13).toBeCloseTo(pose.y);
            app.setExecutionPhase("paused_idle");
            service.impulse(body, { x: 1, y: 0, z: 0 });
            const checkpoint = world.snapshot();
            const reload = app.hotSwapSystems([
              { phase: "update", name: "beforePhysics", factory: () => () => {} },
            ]);
            expect(reload.swapped).toBe(true);
            app.frame(0.25);
            expect(world.snapshot()).toEqual(checkpoint);
            expect(service.debug().colliders[0]!.pose).toEqual(pose);
            app.setExecutionPhase("playing");
            app.step();
            const expected = world.stateHash();
            expect(service.debug().colliders[0]!.pose.x).toBeCloseTo(app.stepDt, 5);
            world.restore(checkpoint);
            app.step();
            expect(world.stateHash()).toBe(expected);
          }
      }),
      headlessPlatform({ readFile: (path) => Bun.file(path).bytes() }),
    ));
}

test("unloading a scene retires its contacts while a persistent body keeps moving", () =>
  runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(
        createApp({ maxEntities: 24, deterministic: true, rollback: true })
          .use(transformPlugin)
          .use(scenesPlugin)
          .use(physics3dPlugin({ backend: rapierPhysics3d() })),
      );
      const { world } = app;
      const registry = new ComponentRegistry();
      const path = "next.scene";
      const documents = new Map([
        [path, parseDocument('{"entities":{"marker":{}}}', path, registry)],
      ]);
      provideScenes(app, [buildScene(path, { documents, registry })], { resolveAsset: () => 0 });
      enterScene(world, path);
      const floor = world.spawn();
      addTransform3D(world, floor, { y: -0.5 });
      world.add(floor, RigidBody3D, { type: "fixed" });
      world.add(floor, Collider3D);
      markSceneOwned(world, floor);
      const box = world.spawn();
      addTransform3D(world, box, { y: 0.5 });
      world.add(box, RigidBody3D);
      world.add(box, Collider3D);
      markPersistent(world, box);
      app.stepN(180);
      const physics = app.get(Physics3D);
      expect(physics.pairs()).toHaveLength(1);
      enterScene(world, path);
      expect(world.isAlive(floor)).toBeFalse();
      expect(physics.pairs()).toHaveLength(1);
      app.stepN(30);
      expect(physics.pairs()).toHaveLength(0);
      expect(physics.stats()).toMatchObject({ bodies: 1, colliders: 1 });
      expect(world.get(box, Transform3D).y).toBeLessThan(0);
    }),
    headlessPlatform({ readFile: (path) => Bun.file(path).bytes() }),
  ));

for (const storage of ["presentation", "simulation"] as const) {
  test(`model identity in ${storage} storage leaves physical contacts and motion intact across a paused reload`, () =>
    runTest(
      Effect.gen(function* () {
        const app = yield* scene("graphics", storage, false);
        const { world } = app;
        const floor = world.spawn();
        addTransform3D(world, floor, { y: -0.5 });
        world.add(floor, RigidBody3D, { type: "fixed" });
        world.add(floor, Collider3D, { hx: 5, hz: 5 });
        const box = world.spawn();
        addTransform3D(world, box, { y: 1 });
        world.add(box, RigidBody3D);
        world.add(box, Collider3D);
        const physics = app.get(Physics3D);
        const visual = storage === "simulation" ? world : app.presentation;
        const mesh = visual.spawn();
        addTransform3D(visual, mesh);
        if (visual === world) visual.relate(mesh, ChildOf, box);
        visual.add(mesh, Model3D, { source: 1 });
        app.stepN(200);
        expect(physics.pairs()).toHaveLength(1);
        physics.impulse(box, { x: 1, y: 0, z: 0 });
        const checkpoint = world.snapshot();
        const suffix = () =>
          Array.from({ length: 30 }, () => {
            app.step();
            return { hash: world.stateHash(), debug: physics.debug() };
          });
        const first = suffix();
        world.restore(checkpoint);
        app.setExecutionPhase("paused_idle");
        const swap = app.hotSwapSystems([
          { phase: "update", name: "beforePhysics", factory: () => () => {} },
        ]);
        expect(swap.swapped).toBeTrue();
        expect(world.snapshot()).toEqual(checkpoint);
        expect(physics.pairs()).toHaveLength(1);
        visual.setField(mesh, Model3D, "source", 2);
        app.setExecutionPhase("playing");
        const second = suffix();
        expect(second.map((x) => x.debug)).toEqual(first.map((x) => x.debug));
        expect(second.every((x, i) => x.hash === first[i]!.hash)).toBe(storage === "presentation");
      }),
      headlessPlatform({ readFile: (path) => Bun.file(path).bytes() }),
    ));
}
