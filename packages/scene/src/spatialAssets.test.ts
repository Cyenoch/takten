import { expect, test } from "bun:test";
import { Assets, assetsPlugin } from "@takten/assets";
import { buildApp, createApp, ROLLBACK_WINDOW } from "@takten/core";
import { buildTestApp, runTest } from "@takten/core/testing";
import { headlessPlatform } from "@takten/platform/headless";
import { GlobalTransform3D, Transform3D, transform3D, transformPlugin } from "@takten/transform";
import { Deferred, Effect } from "effect";

import { rapierPhysics3d } from "../../backends/physics3d-rapier/src/index";
import { EditSession, assetUses } from "../../commands/src/index";
import {
  Physics3D,
  PhysicsTransition3D,
  type PhysicsEvent3D,
  physics3dPlugin,
} from "../../features/physics3d/src/index";
import { physics3dAuthoring } from "../../features/physics3d/src/authoring";
import { Model3D, VisibilityRange3D } from "../../features/graphics3d/src/index";
import { authoring } from "../../features/graphics3d/src/authoring";
import { Camera3D } from "../../features/camera/src/index";
import {
  buildScene,
  compilePrefab,
  ComponentRegistry,
  enterScene,
  markPersistent,
  parseDocument,
  prepareScene,
  provideScenes,
  requestScene,
  SceneInput,
  presentationPart,
  sceneAssets,
  scenesPlugin,
  spawnPrefab,
} from "./index";

const registry = new ComponentRegistry({ names: { layer: ["world"], physics3d: ["world"] } })
  .register(Transform3D)
  .register(Camera3D)
  .use(authoring, physics3dAuthoring());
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

test("scene retirement follows live skins and base models in both Worlds without reloading them", async () => {
  const app = buildTestApp(
    createApp({ maxEntities: 16, presentationEntities: 8, rollback: true })
      .use(scenesPlugin)
      .use(transform3D())
      .use(assetsPlugin)
      .component(Model3D)
      .presentationComponent(VisibilityRange3D),
  );
  const { world, presentation } = app;
  const assets = app.get(Assets);
  const reads: string[] = [];
  const freed: string[] = [];
  assets.setLoader("model3d", {
    load: (path) =>
      Effect.sync(() => {
        reads.push(path);
        return path;
      }),
    unload: (path) => void freed.push(path),
    inUse: () => false,
  });
  const entities = {
    hero: { Transform3D: {}, Model3D: { source: "body.glb", skin: "armor.glb" } },
    prop: { Transform3D: {}, Model3D: { source: "prop.glb", skin: "paint.glb" } },
    base: {
      domain: "presentation",
      parent: "leaving",
      Transform3D: {},
      Model3D: { source: "detail.glb" },
      VisibilityRange3D: { base: "base.glb", deviation: 0.01 },
    },
    leaving: { Transform3D: {}, Model3D: { source: "old.glb" } },
  };
  const scenes = new Map(documents);
  scenes.set(stage, parseDocument(JSON.stringify({ entities }), stage, registry));
  const options = {
    documents: scenes,
    registry,
    resolveAsset: assets.byPath,
    names: registry.nameLists,
  };
  provideScenes(
    app,
    [stage, empty, next].map((file) => buildScene(file, options)),
    options,
  );
  await runTest(prepareScene(app, stage));
  const visit = enterScene(app, stage);
  const hero = visit.entities.get("hero")!;
  markPersistent(world, hero);
  const prop = presentation.spawn();
  presentation.add(prop, Model3D, world.get(visit.entities.get("prop")!, Model3D));
  const base = assets.declare("model3d", "base.glb");
  presentation.add(prop, VisibilityRange3D, { base, deviation: 0.01 });
  app.frame(0);
  const switchTo = (scene: string) => {
    requestScene(world, scene);
    for (let i = 0; i < ROLLBACK_WINDOW + 4; i++) app.frame(app.stepDt);
  };
  switchTo(empty);
  expect(assets.status(assets.declare("model3d", "detail.glb")).state).toBe("released");
  expect(freed).toEqual(["old.glb"]);
  expect(world.isAlive(hero)).toBe(true);
  expect(assets.status(base).state).toBe("loaded");

  world.setField(hero, Model3D, "skin", 0);
  presentation.destroyImmediate(prop);
  switchTo(next);
  expect(freed.toSorted()).toEqual(["armor.glb", "base.glb", "old.glb", "paint.glb", "prop.glb"]);
  world.destroyImmediate(hero);
  switchTo(empty);
  expect(freed.toSorted()).toEqual(reads.toSorted());
  expect(reads).toHaveLength(6);
});

test("900 recorded steps agree through preloaded, delayed, cancelled, restored and stripped presentation levels", () =>
  runTest(
    Effect.gen(function* () {
      const document = parseDocument(
        JSON.stringify({
          entities: {
            floor: {
              Transform3D: { y: -0.5 },
              RigidBody3D: { type: "fixed" },
              Collider3D: { hx: 4, hz: 4 },
            },
            anchor: { Transform3D: { x: 1, y: 3 }, RigidBody3D: {}, Collider3D: {} },
            panel: {
              domain: "presentation",
              parent: "anchor",
              Transform3D: {},
              Model3D: { source: "panel.glb" },
              VisibilityRange3D: { base: "base.glb", deviation: 0.01 },
            },
          },
        }),
        stage,
        registry,
      );
      const data = buildScene(stage, { registry, documents: new Map([[stage, document]]) });
      const modes = ["preloaded", "delayed", "cancelled", "restored", "stripped"] as const;
      const runs = yield* Effect.forEach(modes, (mode) =>
        Effect.gen(function* () {
          const stripped = mode === "stripped";
          const app = yield* buildApp(
            createApp({
              seed: 71,
              deterministic: true,
              maxEntities: 16,
              rollback: true,
              ...(!stripped && { presentationEntities: 16 }),
            })
              .use(scenesPlugin)
              .use(transformPlugin)
              .use(physics3dPlugin({ backend: rapierPhysics3d() }))
              .use(assetsPlugin)
              .presentationComponent(Model3D, VisibilityRange3D),
          );
          const assets = app.get(Assets);
          const gate = Deferred.makeUnsafe<string>();
          const loaded: string[] = [];
          assets.setLoader("model3d", {
            load: (path) =>
              Effect.suspend(() => {
                loaded.push(path);
                return path === "base.glb" || mode === "preloaded"
                  ? Effect.succeed(path)
                  : Deferred.await(gate);
              }),
            unload() {},
            inUse: () => false,
          });
          provideScenes(app, [data, buildScene(empty, { registry, documents })], {
            names: registry.nameLists,
            resolveAsset: assets.byPath,
            ...(stripped && { presentationComponents: null }),
          });
          const fine = assets.declare("model3d", "panel.glb");
          if (mode === "preloaded") yield* assets.whenLoaded([fine]);
          yield* prepareScene(app, stage);
          const visit = enterScene(app, stage);
          app.frame(0);
          if (stripped) expect(loaded).toEqual([]);
          else {
            const id = presentationPart(app, visit, "panel")!;
            expect(app.presentation.getField(id, Model3D, "source")).toBe(fine);
            expect(loaded).toEqual(mode === "preloaded" ? ["panel.glb", "base.glb"] : ["base.glb"]);
          }
          const physics = app.get(Physics3D);
          const events: PhysicsEvent3D[] = [];
          app.onStepEvent(PhysicsTransition3D, (event) => events.push(structuredClone(event)));
          return {
            app,
            assets,
            gate,
            mode,
            fine,
            loaded,
            anchor: visit.entities.get("anchor")!,
            floor: visit.entities.get("floor")!,
            physics,
            events,
          };
        }),
      );
      const transitions = new Set<string>();
      const release = runs[2]!.assets.retain([runs[2]!.fine], { priority: "speculative" });
      yield* Effect.yieldNow;
      for (let step = 0; step < 900; step++) {
        if (step === 21) yield* Effect.yieldNow;
        if (step === 60) release();
        if (step === 340) {
          for (const run of runs.slice(1, 4)) {
            if (run.mode === "cancelled") {
              expect(run.assets.status(run.fine).state).toBe("released");
              continue;
            }
            yield* Deferred.succeed(run.gate, "panel.glb");
            yield* run.assets.whenLoaded([run.fine]);
          }
        }
        const samples = runs.map(({ app, assets, mode, fine, anchor, floor, physics, events }) => {
          const { world } = app;
          if (step === 20 && (mode === "restored" || mode === "delayed"))
            assets.byPath("model3d", "panel.glb");
          if (step === 175 && mode === "restored") world.restore(world.snapshot());
          const input = world.rawResource(SceneInput);
          input[511] = step % 256;
          const bytes = input.slice();
          events.length = 0;
          if (input[511] === 90) physics.impulse(anchor, { x: 0, y: 4, z: 0 });
          app.step();
          app.frame(0);
          if (step === 360 && mode !== "stripped" && mode !== "cancelled")
            expect(assets.status(fine).state).toBe("loaded");
          return {
            anchor,
            floor,
            bytes,
            contacts: physics.pairs(),
            events,
            hash: world.stateHash(),
            snapshot: world.snapshot(),
          };
        });
        const first = samples[0]!;
        for (const event of first.events) transitions.add(event.kind);
        if (step === 175) expect(first.contacts).toHaveLength(1);
        for (const sample of samples.slice(1)) expect(sample).toEqual(first);
      }
      expect(transitions).toEqual(new Set(["contactBegin", "contactEnd"]));
      const { app, assets, fine, loaded } = runs[2]!;
      const base = assets.declare("model3d", "base.glb");
      expect(assets.status(base).state).toBe("loaded");
      const reads = loaded.length;
      requestScene(app.world, empty);
      for (let i = 0; i < ROLLBACK_WINDOW + 4; i++) {
        app.frame(app.stepDt);
        yield* Effect.yieldNow;
      }
      expect(loaded.slice(reads)).toEqual([]);
      expect(assets.status(base).state).toBe("released");
      yield* prepareScene(app, stage);
      const visit = enterScene(app, stage);
      app.frame(0);
      expect(loaded.slice(reads)).toEqual(["base.glb"]);
      expect(assets.status(base).state).toBe("loaded");
      expect(assets.status(fine).state).toBe("released");
      const panel = presentationPart(app, visit, "panel")!;
      expect(app.presentation.getField(panel, VisibilityRange3D, "base")).toBe(base);
    }),
    headlessPlatform({ readFile: (path) => Bun.file(path).bytes() }),
  ));
