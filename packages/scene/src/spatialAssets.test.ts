import { expect, test } from "bun:test";
import { Assets, assetsPlugin } from "@takten/assets";
import { createApp, ROLLBACK_WINDOW } from "@takten/core";
import { buildTestApp, runTest } from "@takten/core/testing";
import { GlobalTransform3D, Transform3D, transform3D } from "@takten/transform";
import { Effect } from "effect";

import { EditSession, assetUses } from "../../commands/src/index";
import { Model3D } from "../../features/graphics3d/src/index";
import { authoring } from "../../features/graphics3d/src/authoring";
import { Camera3D } from "../../features/camera/src/index";
import {
  buildScene,
  compilePrefab,
  ComponentRegistry,
  enterScene,
  parseDocument,
  prepareScene,
  provideScenes,
  requestScene,
  sceneAssets,
  scenesPlugin,
  spawnPrefab,
} from "./index";

const registry = new ComponentRegistry({ names: { layer: ["world"] } })
  .register(Transform3D)
  .register(Camera3D)
  .use(authoring);
const prefab = "actor.prefab";
const stage = "stage.scene";
const empty = "empty.scene";
const next = "next.scene";
const files = {
  [prefab]: {
    root: "body",
    entities: { body: { Transform3D: { x: 2 }, Model3D: { source: "actor.glb" } } },
  },
  [stage]: {
    entities: {
      stand: { Transform3D: { x: 3 } },
      fox: {
        parent: "stand",
        prefab: "actor",
        overrides: { body: { Model3D: { source: "Fox.glb" } } },
      },
    },
  },
  [empty]: { entities: {} },
  [next]: { entities: {} },
};
const documents = new Map(
  Object.entries(files).map(([file, raw]) => [
    file,
    parseDocument(JSON.stringify(raw), file, registry),
  ]),
);

test("model rename previews and undo track only the overridden source", () => {
  const session = new EditSession({ registry, documents });
  const input = { from: "assets/Fox.glb", to: "assets/models/fox.glb" };
  const sources = () =>
    sceneAssets([buildScene(stage, { documents: session.documents, registry })]);
  const before = [{ asset: "model3d", path: "Fox.glb" }];
  const preview = session.dryRun("asset.rename", input, "user:artist");
  expect(preview.affectedFiles).toContain(stage);
  expect(sources()).toEqual(before);
  session.run("asset.rename", input, "user:artist");
  expect(assetUses(session, input.from)).toHaveLength(0);
  expect(assetUses(session, input.to)).toMatchObject([
    { file: stage, path: "/entities/fox/overrides/body/Model3D/source" },
  ]);
  expect(sources()).toEqual([{ asset: "model3d", path: "models/fox.glb" }]);
  session.undo("user:artist");
  expect(sources()).toEqual(before);
  expect(assetUses(session, "assets/actor.glb")).toMatchObject([{ file: prefab }]);
});

test("after the rollback window a persistent prefab keeps its model and the departed instance releases its override", async () => {
  const app = buildTestApp(
    createApp({ maxEntities: 16, presentationEntities: 8, rollback: true })
      .use(scenesPlugin)
      .use(transform3D())
      .use(assetsPlugin)
      .component(Model3D),
  );
  const world = app.world;
  const assets = app.get(Assets);
  const released: string[] = [];
  assets.setLoader("model3d", {
    load: (path) => Effect.succeed(path),
    unload: (path: string) => {
      released.push(path);
    },
    inUse: () => false,
  });
  const options = { documents, registry, resolveAsset: assets.byPath, names: registry.nameLists };
  provideScenes(
    app,
    [stage, empty, next].map((file) => buildScene(file, options)),
    options,
  );
  await runTest(prepareScene(app, stage, [buildScene(prefab, options)]));
  const view = enterScene(app, stage);
  const fox = view.entities.get("fox/body")!;
  expect(world.get(fox, GlobalTransform3D).m03).toBe(5);
  expect(assets.nameOf(world.get(fox, Model3D).source)).toBe("Fox.glb");
  const kept = spawnPrefab(app, compilePrefab(prefab, options), undefined, undefined, {
    ownership: "persistent",
  });
  world.flush();
  const handle = world.get(kept.root, Model3D).source;
  app.frame(app.stepDt);
  requestScene(world, empty);
  for (let i = 0; i < ROLLBACK_WINDOW; i++) app.frame(app.stepDt);
  expect(released).toEqual([]);
  for (let i = 0; i < 4; i++) app.frame(app.stepDt);
  expect(world.isAlive(fox)).toBe(false);
  expect(world.isAlive(kept.root)).toBe(true);
  expect(assets.status(handle).state).toBe("loaded");
  expect(released).toEqual(["Fox.glb"]);

  const preview = spawnPrefab({ world: app.presentation }, compilePrefab(prefab, options));
  app.presentation.flush();
  world.destroyImmediate(kept.root);
  requestScene(world, next);
  for (let i = 0; i < ROLLBACK_WINDOW + 4; i++) app.frame(app.stepDt);
  expect(app.presentation.get(preview.root, Model3D).source).toBe(handle);
  expect(assets.status(handle).state).toBe("loaded");
  app.presentation.destroyImmediate(preview.root);
  requestScene(world, empty);
  for (let i = 0; i < ROLLBACK_WINDOW + 4; i++) app.frame(app.stepDt);
  expect(released).toEqual(["Fox.glb", "actor.glb"]);
});
