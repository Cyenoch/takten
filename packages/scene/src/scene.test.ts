import { expect, test } from "bun:test";

import {
  bool,
  createWorld,
  defineComponent,
  defineTag,
  eid,
  f32,
  fixedArray,
  i32,
  NULL_ENTITY,
  u32,
  u8,
  type World,
} from "@takten/ecs";
import { createApp, withCapacity } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import {
  ChildOf,
  GlobalTransform2D,
  PrevGlobalTransform2D,
  Transform2D,
  transformPlugin,
} from "@takten/transform";

import {
  ComponentRegistry,
  DocumentError,
  compilePrefab,
  compileScene,
  despawnInstance,
  loadDocuments,
  parseDocument,
  resolveDocument,
  serializeDocument,
  spawnPrefab,
  spawnScene,
  type DocumentSet,
} from "./index";

const Health = defineComponent("Health", { max: i32(10) });
const Sprite = defineComponent("Sprite", { texture: u32(0), blend: u8(0) });
const Follow = defineComponent("Follow", { target: eid(), speed: f32(1) });
const Path = defineComponent("Path", { xs: fixedArray(f32(0), 4) });
const Channels = defineComponent("Channels", {
  levels: fixedArray(i32(7), 12),
  enabled: fixedArray(bool(true), 3),
  targets: fixedArray(eid(), 3),
});
const Solid = defineTag("Solid");
const COMPONENTS = [Health, Sprite, Follow, Path, Solid];

const registry = new ComponentRegistry()
  .register(Transform2D)
  .register(Health, { fields: { max: { min: 1 } } })
  .register(Sprite, {
    fields: {
      texture: { asset: "texture", inSteps: false },
      blend: { enum: { normal: 0, add: 1 } },
    },
  })
  .register(Follow)
  .register(Path)
  .register(Channels)
  .register(Solid);

const resolveAsset = (kind: string, path: string) => kind.length * 1000 + path.length;

const documents = (files: Record<string, unknown>): DocumentSet =>
  new Map(
    Object.entries(files).map(([file, raw]) => [
      file,
      parseDocument(JSON.stringify(raw), file, registry),
    ]),
  );

const makeWorld = (): World =>
  createWorld({
    maxEntities: 64,
    components: [Transform2D, GlobalTransform2D, PrevGlobalTransform2D, ...COMPONENTS],
    relations: [ChildOf],
  });

const slime = {
  root: "body",
  entities: {
    body: { Transform2D: { x: 12 }, Health: { max: 30 }, Sprite: { texture: "slime/body" } },
    eye: {
      parent: "body",
      Transform2D: { y: -6 },
      Follow: { target: "body" },
      Path: { xs: { a: 1, b: 2 } },
    },
  },
};

const thrown = (fn: () => unknown): DocumentError => {
  try {
    fn();
  } catch (error) {
    if (error instanceof DocumentError) return error;
    throw error;
  }
  throw new Error("expected a DocumentError");
};

test("positional fixed arrays preserve typed defaults and remap references after an omitted slot", () => {
  const file = "channels.prefab";
  const prefab = compilePrefab(file, {
    documents: documents({
      [file]: {
        root: "channels",
        entities: {
          channels: {
            Channels: {
              levels: { "slot-10": 50, "slot-2": 30 },
              enabled: { "slot-1": false },
              targets: { "slot-2": "target" },
            },
          },
          target: { parent: "channels", Solid: {} },
        },
      },
    }),
    registry,
    resolveAsset,
  });
  const world = createWorld({ components: [Channels, Solid], relations: [ChildOf] });
  const { root, entities } = spawnPrefab({ world }, prefab);
  world.flush();
  expect(world.get(root, Channels)).toEqual({
    levels: [7, 7, 30, 7, 7, 7, 7, 7, 7, 7, 50, 7],
    enabled: [true, false, true],
    targets: [NULL_ENTITY, NULL_ENTITY, entities.get("target")!],
  });
});

test.each([
  [{ "slot-4": 1 }, /outside/],
  [{ p0x: 1, "slot-0": 2 }, /same slot/],
  [{ p0x: 1, a: 2 }, /cannot mix/],
])("reports an invalid fixed-array layout at its field (%j)", (xs, message) => {
  const file = "path.scene";
  const issue = thrown(() =>
    compileScene(file, {
      documents: documents({ [file]: { entities: { path: { Path: { xs } } } } }),
      registry,
      resolveAsset,
    }),
  ).issues[0];
  expect(issue).toMatchObject({
    file,
    path: "/entities/path/Path/xs",
    message: expect.stringMatching(message),
  });
});

test("canonical text survives a round trip byte for byte, and any other spelling becomes canonical", () => {
  const canonical = `{
  "entities": {
    "slime-a": {
      "overrides": {
        "body": {
          "Transform2D": {
            "x": 0
          }
        }
      },
      "prefab": "prefabs/slime"
    },
    "wall": {
      "Solid": {},
      "Transform2D": {
        "x": 0.1,
        "y": 1e-7
      }
    }
  }
}
`;
  const file = "a.scene";
  expect(serializeDocument(parseDocument(canonical, file, registry), file, registry)).toBe(
    canonical,
  );

  // Different order, a default value, -0, empty sections. The override that equals the default stays.
  const messy = `{"entities":{"wall":{"Transform2D":{"y":0.0000001,"x":0.10,"rotation":-0,"scaleX":1},"Solid":{}},
    "slime-a":{"prefab":"prefabs/slime","added":{},"removed":{"eye":{}},"overrides":{"eye":{},"body":{"Transform2D":{"x":0}}}}}}`;
  expect(serializeDocument(parseDocument(messy, file, registry), file, registry)).toBe(canonical);
});

test("an invalid document reports every problem with file and path", () => {
  const raw = {
    entities: {
      a: { Health: { max: 0 }, Nope: {}, Path: { xs: [1, 2] } },
      b: { Sprite: { blend: "screen", size: 2 } },
      c: { prefab: "prefabs/slime", Health: {} },
    },
  };
  const error = thrown(() => parseDocument(JSON.stringify(raw), "bad.scene", registry));
  expect(error.issues.map((i) => `${i.file} ${i.path}`)).toEqual([
    "bad.scene /entities/a/Health/max",
    "bad.scene /entities/a/Nope",
    "bad.scene /entities/a/Path/xs",
    "bad.scene /entities/b/Sprite/blend",
    "bad.scene /entities/b/Sprite/size",
    "bad.scene /entities/c/Health",
  ]);
});

test("values come from the prefab, then the variant, then the instance, through nested prefabs", () => {
  const docs = documents({
    "prefabs/slime.prefab": slime,
    "prefabs/big.prefab": {
      base: "prefabs/slime",
      overrides: { body: { Health: { max: 80 }, Transform2D: { x: 5 } } },
      added: { body: { Solid: {} }, hat: { parent: "eye", Transform2D: { y: -9 } } },
    },
    "prefabs/nest.prefab": {
      root: "base",
      entities: {
        base: { Transform2D: { x: 100 } },
        boss: {
          parent: "base",
          prefab: "prefabs/big",
          overrides: { eye: { Path: { xs: { a: null, c: 3 } } } },
        },
      },
    },
    "a.scene": {
      entities: {
        nest: {
          prefab: "prefabs/nest",
          overrides: { "boss/body": { Transform2D: { x: 0 } } },
          removed: { "boss/hat": true },
        },
        pet: { parent: "nest", Follow: { target: "nest/boss/eye" } },
      },
    },
  });
  const { entities, diagnostics } = resolveDocument(docs, registry, "a.scene");
  expect(diagnostics).toEqual([]);
  expect([...entities.keys()]).toEqual(["nest/base", "nest/boss/body", "nest/boss/eye", "pet"]);
  const body = entities.get("nest/boss/body");
  expect(body?.parent).toBe("nest/base");
  expect(body?.components["Health"]).toEqual({ max: 80 });
  expect(body?.components["Transform2D"]).toEqual({ x: 0 });
  expect(body?.inherited?.["Transform2D"]).toEqual({ x: 5 });
  expect(body?.components["Solid"]).toEqual({});
  const eye = entities.get("nest/boss/eye");
  expect(eye?.components["Path"]).toEqual({ xs: { b: 2, c: 3 } });
  expect(eye?.components["Follow"]).toEqual({ target: "nest/boss/body" });
  expect(entities.get("pet")?.parent).toBe("nest/base");
});

test("the same documents spawn bit-identical Worlds, with resolved references and world matrices", () => {
  const build = (entities: object) => {
    const docs = documents({ "prefabs/slime.prefab": slime, "a.scene": { entities } });
    const scene = compileScene("a.scene", { documents: docs, registry, resolveAsset });
    const world = makeWorld();
    return { world, spawned: spawnScene(world, scene) };
  };
  const instance = { prefab: "prefabs/slime", overrides: { body: { Transform2D: { x: 50 } } } };
  const pet = { parent: "s/eye", Transform2D: { x: 1 }, Follow: { target: "s" } };
  const a = build({ s: instance, pet });
  const b = build({ pet, s: instance });
  expect(a.world.stateHash()).toBe(b.world.stateHash());

  const id = (name: string) => a.spawned.entities.get(name) ?? (0 as never);
  expect(a.spawned.stableIds.get(id("s/eye"))).toBe("s/eye");
  expect(a.world.getTarget(id("s/eye"), ChildOf)).toBe(id("s/body"));
  expect(a.world.get(id("s/eye"), Follow).target).toBe(id("s/body"));
  expect(a.world.get(id("pet"), Follow).target).toBe(id("s/body"));
  expect(a.world.get(id("s/eye"), Path).xs).toEqual([1, 2, 0, 0]);
  expect(a.world.get(id("s/body"), Sprite).texture).toBe(resolveAsset("texture", "slime/body"));
  // A renderer that interpolates from the previous matrix must not start at the origin.
  expect(a.world.get(id("pet"), PrevGlobalTransform2D)).toMatchObject({ tx: 51, ty: -6 });
});

test("a prefab spawned at runtime has the same components as an instance in a scene", () => {
  const docs = documents({
    "prefabs/slime.prefab": slime,
    "a.scene": {
      entities: { s: { prefab: "prefabs/slime", overrides: { body: { Transform2D: { x: 7 } } } } },
    },
  });
  const options = { documents: docs, registry, resolveAsset };
  const build = () =>
    buildTestApp(
      createApp({ maxEntities: 64 })
        .use(transformPlugin)
        .component(...COMPONENTS),
    );

  const fromScene = build();
  spawnScene(fromScene.world, compileScene("a.scene", options));
  const fromCode = build();
  const prefab = compilePrefab("prefabs/slime.prefab", options);
  const { root } = spawnPrefab(fromCode, prefab, { body: { Transform2D: { x: 7 } } });
  fromCode.world.flush();
  expect(fromCode.world.get(root, Health).max).toBe(30);
  expect(fromCode.world.stateHash()).toBe(fromScene.world.stateHash());

  const entities = fromCode.world.aliveCount;
  expect(() => spawnPrefab(fromCode, prefab, { body: { Transform2D: { z: 7 } } })).toThrow(
    /Transform2D has no field "z"/,
  );
  expect(() => spawnPrefab(fromCode, prefab, { tail: {} })).toThrow(/has no entity "tail"/);
  fromCode.world.flush();
  expect(fromCode.world.aliveCount).toBe(entities);
});

test("a rejected scene spawn preserves the existing instance and the next entity ID", () => {
  const scene = compileScene("room.scene", {
    documents: documents({
      "room.scene": { entities: { locker: { Health: { max: 6 } }, wall: {} } },
    }),
    registry,
    resolveAsset,
  });
  const config = { maxEntities: 3, components: [Health] };
  const world = createWorld(config);
  const spawn = () => spawnScene(world, scene, { ownership: "caller" });
  const first = spawn();
  const locker = first.entities.get("locker")!;
  world.setField(locker, Health, "max", 2);
  const before = world.snapshot();
  const control = createWorld(config);
  control.restore(before);

  expect(spawn).toThrow(expect.objectContaining({ code: "CAPACITY_EXCEEDED" }));
  expect(world.aliveCount).toBe(2);
  expect(world.getField(locker, Health, "max")).toBe(2);
  expect(world.isAlive(first.entities.get("wall")!)).toBe(true);
  expect(world.snapshot()).toEqual(before);
  expect(world.restoreCount).toBe(0);
  expect(world.spawn()).toBe(control.spawn());
});

test("a scene checks all sparse rows against the receiving World before adding any part", () => {
  const Item = defineComponent("Item", { count: u32() }, { storage: "sparse", capacity: 3 });
  const registry = new ComponentRegistry().register(Item);
  const file = "items.scene";
  const room = { entities: { right: { Item: { count: 2 } }, left: { Item: { count: 1 } } } };
  const scene = compileScene(file, {
    documents: new Map([[file, parseDocument(JSON.stringify(room), file, registry)]]),
    registry,
    resolveAsset,
  });
  const world = createWorld({
    maxEntities: 3,
    components: [withCapacity("inventory", "items", Item, 2)],
  });
  const held = world.spawn();
  world.add(held, Item);
  const before = world.snapshot();
  const added: number[] = [];
  world.onAdd(Item, (w, id) => added.push(w.getField(id, Item, "count")));

  expect(() => spawnScene(world, scene)).toThrow(
    expect.objectContaining({
      code: "CAPACITY_EXCEEDED",
      message: expect.stringMatching(/items\.scene.*right/),
      capacity: expect.objectContaining({
        kind: "component",
        name: "Item",
        required: 3,
        available: 2,
      }),
    }),
  );
  expect(added).toEqual([]);
  expect(world.snapshot()).toEqual(before);

  world.remove(held, Item);
  const spawned = spawnScene(world, scene);
  expect(added).toEqual([1, 2]);
  const larger = createWorld({ maxEntities: 3, components: [Item] });
  larger.add(larger.spawn(), Item);
  expect(spawnScene(larger, scene).entities).toEqual(spawned.entities);
});

test("scene and prefab teardown follows their members even after a part is reparented", () => {
  const docs = documents({
    "display.scene": { entities: { left: {}, right: {} } },
    "prefabs/slime.prefab": slime,
  });
  const options = { documents: docs, registry, resolveAsset };
  const app = buildTestApp(
    createApp({ maxEntities: 8, presentationEntities: 8 })
      .use(transformPlugin)
      .component(...COMPONENTS),
  );
  const world = app.presentation;
  const scene = spawnScene(world, compileScene("display.scene", options));
  const unrelated = world.spawn();
  const sim = app.world.spawn();
  const prefab = spawnPrefab({ world }, compilePrefab("prefabs/slime.prefab", options));
  world.flush();
  world.relate(prefab.entities.get("eye")!, ChildOf, unrelated);

  despawnInstance(scene);
  despawnInstance(prefab);
  world.flush();

  expect(world.aliveCount).toBe(1);
  expect(world.isAlive(unrelated)).toBe(true);
  expect(app.world.isAlive(sim)).toBe(true);
});

test("prefabs that contain each other are rejected on load with the chain of files", async () => {
  const child = (prefab: string) => ({
    root: "r",
    entities: { r: {}, c: { parent: "r", prefab } },
  });
  const files: Record<string, unknown> = {
    "room.scene": { entities: { a: { prefab: "a" } } },
    "a.prefab": child("b"),
    "b.prefab": { base: "c" },
    "c.prefab": child("a"),
  };
  const readText = async (path: string) => JSON.stringify(files[path]);
  await expect(loadDocuments({ readText }, registry, ["room.scene"])).rejects.toThrow(
    "a.prefab -> b.prefab -> c.prefab -> a.prefab",
  );
});

test("changes to things a prefab no longer has are reported and kept in the file", () => {
  const scene = {
    entities: {
      s: {
        prefab: "prefabs/slime",
        overrides: { tail: { Transform2D: { x: 1 } }, body: { Follow: { speed: 2 } } },
        added: { tail: { Solid: {} } },
        removed: { body: { Solid: true }, wing: true },
      },
    },
  };
  const docs = documents({ "prefabs/slime.prefab": slime, "a.scene": scene });
  const { diagnostics } = compileScene("a.scene", { documents: docs, registry, resolveAsset });
  expect(diagnostics.map((d) => `${d.code} ${d.path}`).sort()).toEqual([
    "orphan-added /entities/s/added/tail",
    "orphan-override /entities/s/overrides/body/Follow/speed",
    "orphan-override /entities/s/overrides/tail/Transform2D/x",
    "orphan-removed /entities/s/removed/body/Solid",
    "orphan-removed /entities/s/removed/wing",
  ]);
  const doc = docs.get("a.scene") ?? {};
  expect(JSON.parse(serializeDocument(doc, "a.scene", registry))).toEqual(scene);
});

test("an entity of the scene below a removed part of an instance is an error and not dropped, whatever its name", () => {
  const scene = {
    entities: {
      a: { parent: "s/eye", Health: {} },
      s: { prefab: "prefabs/slime", removed: { eye: true } },
      z: { parent: "s/eye", Health: {} },
    },
  };
  const docs = documents({ "prefabs/slime.prefab": slime, "a.scene": scene });
  const { diagnostics, entities } = resolveDocument(docs, registry, "a.scene");
  expect(diagnostics.map((d) => `${d.severity} ${d.code} ${d.path}`)).toEqual([
    "error dangling-parent /entities/a",
    "error dangling-parent /entities/z",
  ]);
  expect([...entities.keys()]).toEqual(expect.arrayContaining(["a", "z"]));
  expect(entities.has("s/eye")).toBe(false);
});

test("a renamed field is migrated in full components and in overrides, once", () => {
  const Life = defineComponent("Life", { maximum: i32(10) });
  const renamed = new ComponentRegistry().register(Life, {
    version: 2,
    migrations: {
      1: ({ max, ...rest }) => (max === undefined ? rest : { ...rest, maximum: max }),
    },
  });
  const old = {
    entities: {
      a: { Life: { max: 5 } },
      b: { prefab: "p", overrides: { r: { Life: { max: 10 } } } },
    },
  };
  const file = "a.scene";
  const text = serializeDocument(parseDocument(JSON.stringify(old), file, renamed), file, renamed);
  expect(JSON.parse(text)).toEqual({
    entities: {
      a: { Life: { maximum: 5 } },
      b: { prefab: "p", overrides: { r: { Life: { maximum: 10 } } } },
    },
    versions: { Life: 2 },
  });
  expect(serializeDocument(parseDocument(text, file, renamed), file, renamed)).toBe(text);
  const newer = text.replace(`"Life": 2`, `"Life": 3`);
  expect(() => parseDocument(newer, file, renamed)).toThrow(/versions\/Life: written by a newer/);
});

test("incremental resolveDocument updates memo.uses when nested added.*.prefab refs change", () => {
  const reg = new ComponentRegistry().register(Transform2D);
  const basePrefab = parseDocument(
    JSON.stringify({ root: "body", entities: { body: { Transform2D: {} } } }),
    "base.prefab",
    reg,
  );
  const sceneV1 = parseDocument(
    JSON.stringify({
      entities: {
        hero: {
          prefab: "base",
          added: {
            hat: { parent: "body", prefab: "missing-a" },
          },
        },
      },
    }),
    "room.scene",
    reg,
  );
  const sceneV2 = parseDocument(
    JSON.stringify({
      entities: {
        hero: {
          prefab: "base",
          added: {
            hat: { parent: "body", prefab: "missing-b" },
          },
        },
      },
    }),
    "room.scene",
    reg,
  );

  const docs1 = new Map([
    ["base.prefab", basePrefab],
    ["room.scene", sceneV1],
  ]);
  const res1 = resolveDocument(docs1, reg, "room.scene");
  expect(res1.diagnostics.map((d) => d.code)).toEqual(["missing-prefab"]);
  expect(res1.diagnostics[0]?.message).toContain("missing-a");

  // Incremental edit swaps nested added.hat.prefab from "missing-a" to "missing-b".
  const docs2 = new Map([
    ["base.prefab", basePrefab],
    ["room.scene", sceneV2],
  ]);
  const res2 = resolveDocument(docs2, reg, "room.scene", res1);
  expect(res2.diagnostics.map((d) => d.code)).toEqual(["missing-prefab"]);
  expect(res2.diagnostics[0]?.message).toContain("missing-b");

  // Now create "missing-b.prefab": memo.uses MUST track it so incremental resolve clears the diagnostic!
  const missingBPrefab = parseDocument(
    JSON.stringify({ root: "cap", entities: { cap: { Transform2D: { y: 4 } } } }),
    "missing-b.prefab",
    reg,
  );
  const docs3 = new Map([
    ["base.prefab", basePrefab],
    ["missing-b.prefab", missingBPrefab],
    ["room.scene", sceneV2],
  ]);
  const res3 = resolveDocument(docs3, reg, "room.scene", res2);
  expect(res3.diagnostics).toEqual([]);
  expect(res3.entities.has("hero/hat/cap")).toBe(true);
});
