import { expect, test } from "bun:test";

import { defineComponent, eid, f32, type AnyComponentDef } from "@takten/ecs";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { transformPlugin } from "@takten/transform";

import { prefabFiles } from "./fixtures/prefabs.gen";
import {
  Follow,
  Health,
  Path,
  Solid,
  Sprite,
  prefabDocuments,
  registry,
} from "./fixtures/registry";
import { buildScene, compilePrefabs, compileScene, parseDocument } from "./index";
import { loadPrefabs, loadScene, spawnPrefab, spawnScene, type SceneData } from "./runtime";

const ROOM = "room.scene";
const room = {
  entities: {
    pet: { parent: "s/eye", Follow: { target: "s" }, Transform2D: { x: 1 } },
    s: {
      prefab: "prefabs/slime",
      overrides: { body: { Sprite: { blend: "add", texture: "" } }, eye: { Follow: { speed: 3 } } },
    },
    wall: { Solid: {}, Sprite: { texture: "wall.png" } },
  },
};
const documents = new Map(prefabDocuments).set(
  ROOM,
  parseDocument(JSON.stringify(room), ROOM, registry),
);
const resolveAsset = (kind: string, path: string) => kind.length * 1000 + path.length;

const makeApp = () =>
  buildTestApp(
    createApp({ maxEntities: 64 })
      .use(transformPlugin)
      .component(Health, Sprite, Follow, Path, Solid),
  );
const { components } = makeApp();

/** As it arrives in a shipped game. */
const shipped = (file: string): SceneData =>
  JSON.parse(JSON.stringify(buildScene(file, { documents, registry })));

test("a shipped scene and shipped prefabs spawn the same World as the documents", () => {
  const direct = makeApp().world;
  spawnScene(direct, compileScene(ROOM, { documents, registry, resolveAsset }));
  const loaded = makeApp().world;
  const { entities } = spawnScene(
    loaded,
    loadScene(shipped(ROOM), { components, relations: new Map(), resolveAsset }),
  );
  expect(loaded.stateHash()).toBe(direct.stateHash());
  const wall = entities.get("wall") ?? (0 as never);
  expect(loaded.get(wall, Sprite).texture).toBe(resolveAsset("texture", "wall.png"));

  const built = Object.fromEntries(Object.values(prefabFiles).map((f) => [f, shipped(f)]));
  const overrides = { "slime-1/eye": { Transform2D: { y: 5 } } };
  const hashes = [
    compilePrefabs(prefabFiles, { documents, registry, resolveAsset }),
    loadPrefabs(prefabFiles, built, { components, relations: new Map(), resolveAsset }),
  ].map((prefabs) => {
    const app = makeApp();
    spawnPrefab(app, prefabs["enemies/nest"], overrides);
    app.stepN(3);
    return app.world.stateHash();
  });
  expect(hashes[1]).toBe(hashes[0] as number);
});

test("the same content in another order builds the same text", () => {
  const { pet, s, wall } = room.entities;
  const other = { entities: { wall, s, pet } };
  const reordered = new Map([...documents].reverse()).set(
    ROOM,
    parseDocument(JSON.stringify(other), ROOM, registry),
  );
  expect(JSON.stringify(buildScene(ROOM, { documents: reordered, registry }))).toBe(
    JSON.stringify(shipped(ROOM)),
  );
});

test("data that does not fit the App is refused, naming scene, entity and component", () => {
  const load = (change: (map: Map<string, AnyComponentDef>) => void, data = shipped(ROOM)) => {
    const changed = new Map(components);
    change(changed);
    return () => loadScene(data, { components: changed, relations: new Map(), resolveAsset });
  };
  expect(load((map) => map.delete("Solid"))).toThrow(
    /room\.scene: entity "s\/shell": the App has no component "Solid"/,
  );
  // Same name, but the field is another type or gone.
  expect(load((map) => map.set("Health", defineComponent("Health", { max: f32(10) })))).toThrow(
    /room\.scene: entity "s\/body": Health\.max was built as i32, but is f32 here/,
  );
  expect(load((map) => map.set("Health", defineComponent("Health", { hp: f32(10) })))).toThrow(
    /Health\.hp is not in the built scene/,
  );
  const old = { ...shipped(ROOM), formatVersion: 0 } as unknown as SceneData;
  expect(load(() => {}, old)).toThrow(/room\.scene: built in format 0/);
});

test("a default that changed in code does not change a built scene", () => {
  const Faster = defineComponent("Follow", { target: eid(), speed: f32(5) });
  const app = buildTestApp(
    createApp({ maxEntities: 64 })
      .use(transformPlugin)
      .component(Health, Sprite, Faster, Path, Solid),
  );
  const { entities } = spawnScene(
    app.world,
    loadScene(shipped(ROOM), {
      components: app.components,
      relations: app.relations,
      resolveAsset,
    }),
  );
  expect(app.world.get(entities.get("pet") ?? (0 as never), Faster).speed).toBe(1);
});

test("the runtime entry brings no registry, parser or editor hints into a game", async () => {
  const entry = new URL("./runtime.ts", import.meta.url).pathname;
  const bundle = await Bun.build({ entrypoints: [entry], metafile: true });
  const inputs = Object.keys(bundle.metafile?.inputs ?? {});
  const own = inputs.filter((path) => path.includes("scene/src/")).map((p) => p.split("/").at(-1));
  expect(own.sort()).toEqual([
    "bindings.ts",
    "defineScene.ts",
    "dynamic.ts",
    "identity.ts",
    "json.ts",
    "launch.ts",
    "library.ts",
    "load.ts",
    "loading.ts",
    "members.ts",
    "revision.ts",
    "runtime.ts",
    "sceneAssets.ts",
    "scenes.ts",
    "spawn.ts",
    "timelineAdapter.ts",
  ]);
  expect(inputs.filter((path) => /authoring/.test(path))).toEqual([]);
});
