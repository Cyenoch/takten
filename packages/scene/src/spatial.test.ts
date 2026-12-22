import { expect, test } from "bun:test";
import { createApp, FRAME_ORDER } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import type { EntityId } from "@takten/ecs";
import {
  addTransform,
  addTransform3D,
  GlobalTransform3D,
  PrevTransform3D,
  sampleTransform3D,
  transform3D,
  transformPlugin,
  Transform2D,
  Transform3D,
} from "@takten/transform";

import {
  ComponentRegistry,
  compilePrefab,
  compileScene,
  parseDocument,
  preparePrefabSpawn,
  spawnPrefab,
  spawnPrefabPart,
  spawnScene,
} from "./index";

const registry = new ComponentRegistry().register(Transform2D).register(Transform3D);
const files = {
  "hud.prefab": { root: "hud", entities: { hud: { Transform2D: {} } } },
  "piece.prefab": { root: "piece", entities: { piece: { Transform3D: { x: 1 } } } },
  "rig.prefab": {
    root: "rig",
    entities: {
      rig: { Transform3D: { x: 2 } },
      folder: { parent: "rig" },
      arm: { parent: "folder", prefab: "piece" },
    },
  },
  "room.scene": {
    entities: {
      base: { Transform3D: { x: 8, scaleX: 2 } },
      first: { prefab: "rig", parent: "base", overrides: { rig: { Transform3D: { x: 4 } } } },
    },
  },
};
const documents = new Map(
  Object.entries(files).map(([file, raw]) => [
    file,
    parseDocument(JSON.stringify(raw), file, registry),
  ]),
);
const options = { registry, documents, resolveAsset: () => 0 };
const piece = compilePrefab("piece.prefab", options);
const rig = compilePrefab("rig.prefab", options);

test("scene, deferred prefab and attached branch seed the same first spatial sample", () => {
  const app = buildTestApp(createApp({ maxEntities: 32 }).use(transform3D()));
  const { world } = app;
  const scene = spawnScene(world, compileScene("room.scene", options));
  const clean = scene.entities.get("first/arm/piece")!;
  expect(world.get(clean, GlobalTransform3D).m03).toBe(18);

  const base = world.spawn();
  addTransform3D(world, base, { scaleX: 2 });
  world.set(base, Transform3D, { x: 8 });
  const spawned = spawnPrefab(app, rig, { rig: { Transform3D: { x: 4 } } }, base);
  const branch = spawnPrefabPart(app, rig, "arm/piece", undefined, spawned.entities.get("folder"));
  world.flush();
  for (const id of [clean, spawned.entities.get("arm/piece")!, branch.root]) {
    expect(world.get(id, PrevTransform3D).x).toBe(1);
    expect(world.get(id, GlobalTransform3D).m03).toBe(18);
    expect(sampleTransform3D(world, id, 0).m03).toBe(18);
  }
  app.frame(app.stepDt);
  expect(sampleTransform3D(world, branch.root, 0.5).m03).toBe(18);
});

test("ineligible prepared spawns and invalid overrides fail before reserving or replacing parts", () => {
  const app = buildTestApp(createApp({ maxEntities: 16 }).use(transformPlugin).use(transform3D()));
  const { world } = app;
  const hud = world.spawn();
  addTransform(world, hud);
  const existing = spawnPrefab(app, piece);
  world.flush();
  expect(() => preparePrefabSpawn(app, piece)).toThrow(/transformless/);
  expect(() => spawnPrefab(app, piece, { piece: { Transform3D: { qw: 0 } } })).toThrow(
    /piece.*quaternion/,
  );
  expect(() =>
    spawnPrefabPart(app, rig, "arm/piece", undefined, hud, { replace: existing }),
  ).toThrow(/Transform2D/);
  expect(world.commands.pendingCount).toBe(0);
  expect(world.aliveCount).toBe(2);
  expect(world.isActive(existing.root)).toBe(true);

  const planar = compilePrefab("hud.prefab", options);
  const next = spawnPrefab(app, planar);
  const branch = spawnPrefab(app, rig);
  const queued = world.commands.pendingCount;
  expect(() =>
    spawnPrefabPart(app, rig, "arm/piece", undefined, next.root, { replace: existing }),
  ).toThrow(/Transform2D/);
  expect(() => spawnPrefab(app, planar, undefined, branch.entities.get("folder"))).toThrow(
    /Transform3D/,
  );
  expect(world.commands.pendingCount).toBe(queued);
  world.flush();
  expect(world.isActive(existing.root)).toBe(true);
  const replacement = spawnPrefabPart(app, rig, "arm/piece", undefined, branch.root, {
    replace: existing,
  });
  world.flush();
  expect(world.isAlive(existing.root)).toBe(false);
  expect(world.get(replacement.root, GlobalTransform3D).m03).toBe(3);
});

test("a restored scene displays the saved pose and resumes interpolation on the next step", () => {
  let base: EntityId;
  const app = buildTestApp(
    createApp({ maxEntities: 16 })
      .use(transform3D())
      .system("update", "move stand", ({ world }) => () => {
        world.set(base, Transform3D, { x: world.getField(base, Transform3D, "x") + 4 });
      }),
  );
  const { world } = app;
  const scene = spawnScene(world, compileScene("room.scene", options));
  base = scene.entities.get("base")!;
  const child = scene.entities.get("first/arm/piece")!;
  app.step();
  const saved = world.snapshot();
  app.step();
  expect(sampleTransform3D(world, child, 0.5).m03).toBe(24);
  world.restore(saved);
  expect(sampleTransform3D(world, child, 0.5).m03).toBe(22);
  expect(world.snapshot()).toEqual(saved);
  app.step();
  expect(sampleTransform3D(world, child, 0.5).m03).toBe(24);
});

test("a presentation prefab picks up writes on both sides of the camera callback", () => {
  const seen: number[] = [];
  let root: EntityId;
  let child: EntityId;
  const app = buildTestApp(
    createApp({ maxEntities: 8, presentationEntities: 8 })
      .use(transform3D({ storage: "presentation" }))
      .presentationFrame(
        "move",
        ({ presentation }) =>
          () => {
            presentation.set(root, Transform3D, { x: 4 });
          },
        FRAME_ORDER.views - 2,
      )
      .presentationFrame(
        "camera",
        ({ presentation }) =>
          () => {
            seen.push(sampleTransform3D(presentation, child, 0).m03);
            presentation.set(root, Transform3D, { x: 9 });
          },
        FRAME_ORDER.views,
      )
      .presentationFrame(
        "draw",
        ({ presentation }) =>
          () => {
            seen.push(sampleTransform3D(presentation, child, 0).m03);
          },
        FRAME_ORDER.draw,
      ),
  );
  const saved = app.world.snapshot();
  const instance = spawnPrefab({ world: app.presentation }, rig);
  root = instance.root;
  child = instance.entities.get("arm/piece")!;
  app.presentation.flush();
  expect(sampleTransform3D(app.presentation, child, 0).m03).toBe(3);
  app.frame(0);
  expect(seen).toEqual([5, 10]);
  expect(app.world.snapshot()).toEqual(saved);
});
