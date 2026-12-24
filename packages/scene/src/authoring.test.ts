import { expect, test } from "bun:test";

import { bool, createWorld, defineComponent, f32, u8, type EntityId } from "@takten/ecs";
import { ChildOf, GlobalTransform2D, PrevGlobalTransform2D, Transform2D } from "@takten/transform";
import { JsonSchema, Option, Schema, SchemaRepresentation } from "effect";

import {
  Follow,
  Health,
  Path,
  PREFABS,
  Solid,
  Sprite,
  authoring,
  prefabDocuments,
  registry,
  transformAuthoring,
} from "./fixtures/registry";
import { prefabFiles, sceneEntities, type PresentationParts } from "./fixtures/prefabs.gen";
import {
  ComponentRegistry,
  buildScene,
  compilePrefabs,
  compileScene,
  defineAuthoring,
  definePreset,
  fieldApplies,
  fieldWriteError,
  normalizePlayField,
  generateJsonSchema,
  generatePrefabTypes,
  migrateDocuments,
  parseDocument,
  serializeDocument,
  spawnPrefab,
  spawnScene,
  type ComponentAuthoring,
  type ComponentType,
  type JsonObject,
} from "./index";

const makeWorld = () =>
  createWorld({
    maxEntities: 64,
    components: [
      Transform2D,
      GlobalTransform2D,
      PrevGlobalTransform2D,
      Health,
      Sprite,
      Follow,
      Path,
      Solid,
    ],
    relations: [ChildOf],
  });

const options = { documents: prefabDocuments, registry, resolveAsset: () => 7 };

test("migrates only supplied settings before checking state, including sparse overrides and explicit defaults", async () => {
  const Lamp = defineComponent("Lamp", { enabled: bool(true), lit: bool(false), watts: f32(10) });
  const registry = new ComponentRegistry().register(Lamp, {
    version: 2,
    migrations: {
      1: ({ wasOn, ...rest }) => (wasOn === undefined ? rest : { ...rest, enabled: wasOn }),
    },
    fields: { lit: { state: true } },
  });
  const source = { root: "lamp", entities: { lamp: { Lamp: { wasOn: false, watts: 12 } } } };
  const instance = (fields: JsonObject) => ({
    entities: { night: { prefab: "lamp", overrides: { lamp: { Lamp: fields } } } },
  });
  const prefab = parseDocument(JSON.stringify(source), "lamp.prefab", registry);
  const scene = parseDocument(JSON.stringify(instance({ wasOn: true })), "room.scene", registry);
  expect(scene).toEqual(instance({ enabled: true }));
  const documents = new Map([
    ["lamp.prefab", prefab],
    ["room.scene", scene],
  ]);
  expect(buildScene("room.scene", { documents, registry }).entities[0]?.components["Lamp"]).toEqual(
    { enabled: true, lit: false, watts: 12 },
  );
  const saved = serializeDocument(scene, "room.scene", registry);
  expect(parseDocument(saved, "room.scene", registry)).toEqual(scene);
  const disk: Record<string, string> = {
    "lamp.prefab": JSON.stringify(source),
    "room.scene": JSON.stringify(instance({ lit: false })),
  };
  const files = {
    readText: async (file: string) => disk[file]!,
    writeText: async (file: string, value: string) => {
      disk[file] = value;
    },
  };
  const before = { ...disk };
  await expect(migrateDocuments(files, registry, Object.keys(disk))).rejects.toThrow(
    /room.scene#\/entities\/night\/overrides\/lamp\/Lamp\/lit.*state.*migration/,
  );
  expect(disk).toEqual(before);
  const bad = { entities: { desk: { Lamp: { lit: false } } } };
  expect(() => parseDocument(JSON.stringify(bad), "desk.scene", registry)).toThrow(
    /desk.scene#\/entities\/desk\/Lamp\/lit.*state/,
  );
  expect(() =>
    buildScene("desk.scene", { documents: new Map([["desk.scene", bad]]), registry }),
  ).toThrow(/desk.scene#\/entities\/desk\/Lamp\/lit.*state/);
  expect(() =>
    new ComponentRegistry().use(
      defineAuthoring({
        components: [[Lamp, { fields: { lit: { state: true } } }]],
        presets: [
          definePreset({
            id: "lights/on",
            category: "lights",
            components: [[Lamp, { lit: false }]],
          }),
        ],
      }),
    ),
  ).toThrow(/preset "lights\/on".*Lamp.lit.*state/);
});

test("visibility, system ownership, debug writes and internal definitions are independent", () => {
  const Motor = defineComponent("Motor", {
    speed: f32(5, { authoring: { hidden: true, min: 1, max: 50 } }),
    started: bool(false, { authoring: { role: "state" } }),
    output: f32(0, { authoring: { role: "derived" } }),
  });
  const registry = new ComponentRegistry().register(Motor, {
    fields: { started: { state: true, debug: true } },
  });
  const type = registry.get("Motor")!;
  expect(type.labels.get("speed")).toMatchObject({ hidden: true, role: "authored" });
  const doc = { entities: { car: { Motor: { speed: 12 } } } };
  expect(parseDocument(JSON.stringify(doc), "road.scene", registry)).toEqual(doc);
  expect(normalizePlayField(type, "started", true, "step", "car")).toBe(true);
  expect(() => normalizePlayField(type, "started", true, "initial", "car")).toThrow(
    /car.*Motor.started.*state/,
  );
  expect(() => normalizePlayField(type, "speed", 51, "step", "car")).toThrow(/1 and 50/);
  expect(fieldWriteError(type, "started", "promotion")).toContain("state");
  expect(fieldWriteError(type, "output", "step")).toContain("derived");
  expect(() => registry.register(Motor, { fields: { started: { role: "authored" } } })).toThrow(
    /Motor.started.*roles/,
  );
  expect(() => registry.register(Motor, { fields: { speed: { max: 0 } } })).toThrow(
    /Motor.speed.*50.*0/,
  );
  const Bounds = defineComponent("Bounds", { low: f32(8, { authoring: { min: 5 } }) });
  expect(() => new ComponentRegistry().register(Bounds, { fields: { low: { max: 3 } } })).toThrow(
    /Bounds.low.*inline.*explicit.*5.*3/,
  );
  const internal = defineAuthoring({ components: [], internal: ["Motor"] });
  const excluded = new ComponentRegistry().use(internal);
  excluded.discover(Motor);
  expect(excluded.get("Motor")).toBeUndefined();
  const early = new ComponentRegistry();
  early.discover(Motor);
  early.use(internal);
  expect(early.get("Motor")).toBeUndefined();
});

test("generated types let overrides name only what the prefab has", async () => {
  const gen = new URL("./fixtures/prefabs.gen.ts", import.meta.url);
  const documents = new Map(prefabDocuments).set(
    "level.scene",
    parseDocument(
      JSON.stringify({
        entities: { p: { prefab: "prefabs/slime" }, sky: { domain: "presentation", Sprite: {} } },
      }),
      "level.scene",
      registry,
    ),
  );
  expect(await Bun.file(gen).text()).toBe(generatePrefabTypes(documents, registry));

  const prefabs = compilePrefabs(prefabFiles, options);
  const app = { world: makeWorld() };
  const target = app.world.spawn();
  const nest = spawnPrefab(app, prefabs["enemies/nest"], {
    "slime-1/body": { Health: { max: 50 } },
  });
  spawnPrefab(app, prefabs.slime, { body: { Sprite: { blend: 1 } }, eye: { Follow: { target } } });
  app.world.flush();
  expect(nest.root).toBe(nest.entities.get("base")!);
  expect(app.world.get(nest.entities.get("slime-1/body")!, Health).max).toBe(50);
  expect(app.world.has(nest.entities.get("slime-1/shell")!, Solid)).toBe(true);
  const followed: EntityId[] = [];
  app.world.query(Follow).each((_, follow) => followed.push(follow.target));
  expect(followed).toContain(target);

  // Never called: the compiler checks these.
  const wrong = (parent: EntityId) => {
    const lookup = sceneEntities["level.scene"](nest);
    lookup.get(app.world, "p/shell");
    const sky: PresentationParts["level.scene"] = "sky";
    // @ts-expect-error a visual part cannot address a game entity
    lookup.require(app.world, sky);
    // @ts-expect-error this prefab has no such part
    nest.entities.get("body");
    // @ts-expect-error there is no such prefab
    spawnPrefab(app, prefabs.slim);
    // @ts-expect-error there is no such entity
    spawnPrefab(app, prefabs.slime, { tail: { Health: { max: 50 } } });
    // @ts-expect-error the eye has no Health
    spawnPrefab(app, prefabs.slime, { eye: { Health: { max: 50 } } });
    // @ts-expect-error Health has no such field
    spawnPrefab(app, prefabs.slime, { body: { Health: { maximum: 50 } } }, parent);
    // @ts-expect-error not a number
    spawnPrefab(app, prefabs.slime, { body: { Health: { max: "50" } } });
    // @ts-expect-error not a value of the enum
    spawnPrefab(app, prefabs.slime, { body: { Sprite: { blend: 2 } } });
    // @ts-expect-error a wall has nothing to override
    spawnPrefab(app, prefabs.wall, { wall: { Solid: {} } });
  };
  void wrong;
});

test("overriding a child from code gives the same World as overriding it in a scene", () => {
  const overrides = { body: { Transform2D: { x: 3 } }, eye: { Transform2D: { y: 5 } } };
  const file = "a.scene";
  const scene = { entities: { s: { prefab: "prefabs/slime", overrides } } };
  const documents = new Map(prefabDocuments).set(
    file,
    parseDocument(JSON.stringify(scene), file, registry),
  );
  const fromScene = makeWorld();
  spawnScene(fromScene, compileScene(file, { ...options, documents }));
  const fromCode = makeWorld();
  spawnPrefab({ world: fromCode }, compilePrefabs(prefabFiles, options).slime, overrides);
  fromCode.flush();
  expect(fromCode.stateHash()).toBe(fromScene.stateHash());
});

test("presets, fields and groups have names in both languages, also without hints", () => {
  const names = new ComponentRegistry().use(
    transformAuthoring,
    defineAuthoring({
      components: [
        [
          Health,
          { fields: { max: { title: { "zh-CN": "上限", en: "Limit" }, group: "life-points" } } },
        ],
        [
          Follow,
          {
            title: { "zh-CN": "跟随" },
            fields: { speed: { title: { "zh-CN": "速度" }, unit: "px/s", advanced: true } },
          },
        ],
        [Solid, { title: { "zh-CN": "实心" } }],
      ],
      presets: [
        definePreset({
          id: "game/red-slime",
          title: { "zh-CN": "红史莱姆" },
          category: "logic",
          components: [[Health, {}]],
        }),
        definePreset({ id: "game/nine-slice", category: "enemies", components: [] }),
      ],
      groups: { "life-points": { "zh-CN": "生命" } },
    }),
  );
  expect(names.preset("game/red-slime")?.title).toEqual({ en: "Red slime", "zh-CN": "红史莱姆" });
  expect(names.preset("game/nine-slice")?.title).toEqual({
    en: "Nine slice",
    "zh-CN": "nine-slice",
  });
  expect(names.get("Health")?.labels.get("max")).toMatchObject({
    title: { en: "Limit", "zh-CN": "上限" },
    group: "life-points",
  });
  expect(names.get("Follow")?.title).toEqual({ en: "Follow", "zh-CN": "跟随" });
  expect(names.get("Follow")?.labels.get("speed")).toEqual({
    title: { en: "Speed", "zh-CN": "速度" },
    group: null,
    unit: { en: "px/s", "zh-CN": "px/s" },
    advanced: true,
    role: "authored",
    description: null,
    debug: false,
    hidden: false,
    countOf: null,
    enumTitles: new Map(),
    onlyFor: null,
  });
  expect(names.get("Solid")?.title["zh-CN"]).toBe("实心");
  expect(names.get("Transform2D")?.title).toEqual({ en: "Transform 2D", "zh-CN": "Transform2D" });
  expect(names.get("Transform2D")?.labels.get("scaleX")).toMatchObject({
    title: { en: "Scale X", "zh-CN": "缩放 X" },
    group: null,
  });
  expect(names.groupTitle("life-points")).toEqual({ en: "Life points", "zh-CN": "生命" });
  expect(names.groupTitle("logic")).toEqual({ en: "Logic", "zh-CN": "逻辑" });
  expect(names.groupTitle("enemies")).toEqual({ en: "Enemies", "zh-CN": "enemies" });
});

const Shape = defineComponent("Shape", {
  size: f32(1),
  kind: u8(0),
  soft: bool(false),
  blur: f32(1),
  layer: u8(0),
});
const shapes = (fields: ComponentAuthoring<(typeof Shape)["schema"]>["fields"]) =>
  new ComponentRegistry({ names: { layer: ["back", "none"] } }).register(Shape, { fields });
const kind = { enum: { none: 0, "wide-box": 1, disc: 2 } };

test("the values of an enum have names, and those of a project's list are the project's", () => {
  const registry = new ComponentRegistry({ names: { layer: ["back", "none"] } }).use(
    defineAuthoring({
      components: [
        [
          Shape,
          {
            fields: {
              kind: { ...kind, enumTitles: { "wide-box": { "zh-CN": "宽矩形" } } },
              layer: { names: "layer", enumTitles: { back: { "zh-CN": "背景" } } },
            },
          },
        ],
      ],
    }),
  );
  const labels = registry.get("Shape")?.labels;
  expect(Object.fromEntries(labels?.get("kind")?.enumTitles ?? [])).toEqual({
    none: { en: "None", "zh-CN": "无" },
    "wide-box": { en: "Wide box", "zh-CN": "宽矩形" },
    disc: { en: "Disc", "zh-CN": "disc" },
  });
  expect(Object.fromEntries(labels?.get("layer")?.enumTitles ?? [])).toEqual({
    back: { en: "Back", "zh-CN": "背景" },
    none: { en: "none", "zh-CN": "none" },
  });

  const misspelled = defineAuthoring({
    // @ts-expect-error the enum has no such value
    components: [[Shape, { fields: { kind: { ...kind, enumTitles: { disk: {} } } } }]],
  });
  expect(() => new ComponentRegistry().use(misspelled)).toThrow(/Shape\.kind .*"disk"/);
});

test("a field applies only next to the values it is for, also if the field it depends on does not apply", () => {
  const type = shapes({
    kind,
    soft: { onlyFor: { field: "kind", values: ["wide-box", "disc"] } },
    blur: { onlyFor: { field: "soft", values: [true] } },
  }).get("Shape") as ComponentType;
  const applies = (values: JsonObject) =>
    ["size", "soft", "blur"].filter((field) => fieldApplies(type, field, values));
  expect(applies({})).toEqual(["size"]);
  expect(applies({ kind: "disc" })).toEqual(["size", "soft"]);
  expect(applies({ kind: "disc", soft: true })).toEqual(["size", "soft", "blur"]);
  expect(applies({ kind: "none", soft: true })).toEqual(["size"]);

  // An integer, e.g. a count: the size of a circle only matters without points.
  const counted = shapes({ size: { onlyFor: { field: "layer", values: [0] } } }).get("Shape");
  expect(fieldApplies(counted as ComponentType, "size", {})).toBe(true);
  expect(fieldApplies(counted as ComponentType, "size", { layer: 3 })).toBe(false);
});

test("a condition that can never be decided is rejected with the component and field", () => {
  const blur = (field: string, values: (string | boolean | number)[]) => () =>
    shapes({ kind, blur: { onlyFor: { field, values } } });
  expect(blur("sort", ["disc"])).toThrow(/Shape\.blur .*"sort"/);
  expect(blur("size", ["1"])).toThrow(/Shape\.blur .*"size"/);
  expect(blur("kind", ["disk"])).toThrow(/Shape\.blur .*"kind", which cannot be "disk"/);
  expect(blur("soft", ["true"])).toThrow(/Shape\.blur .*"soft", which cannot be "true"/);
  expect(blur("layer", [256])).toThrow(/Shape\.blur .*"layer", which cannot be 256/);
  expect(blur("layer", [0.5])).toThrow(/Shape\.blur .*"layer", which cannot be 0\.5/);
  expect(() =>
    shapes({
      kind: { ...kind, onlyFor: { field: "soft", values: [true] } },
      soft: { onlyFor: { field: "kind", values: ["disc"] } },
    }),
  ).toThrow(/Shape\.kind .*depends on it/);
});

test("a preset with a wrong name or value, or an unregistered component, is rejected", () => {
  const add = (preset: ReturnType<typeof definePreset>) => () =>
    new ComponentRegistry().use(
      defineAuthoring({ components: [], presets: [preset] }),
      authoring,
      transformAuthoring,
    );
  const base = { id: "a/b", category: "test" };
  // @ts-expect-error Health has no such field
  const misspelled = definePreset({ ...base, components: [[Health, { maximum: 1 }]] });
  expect(add(misspelled)).toThrow(/preset "a\/b", Health\.maximum: no such field/);
  const children = { c: [[Sprite, { blend: "screen" }] as const] };
  expect(add(definePreset({ ...base, components: [], children }))).toThrow(
    /child "c", Sprite\.blend: expected one of add, normal/,
  );
  // `authoring` itself has a preset with a Transform2D.
  expect(() => new ComponentRegistry().use(authoring)).toThrow(
    /Transform2D, which is not registered/,
  );
});

test("the JSON Schemas accept what the parser accepts and reject misspelled names", () => {
  const schemaOf = (kind: "scene" | "prefab") => {
    const doc = JsonSchema.fromSchemaDraft2020_12(JSON.parse(generateJsonSchema(kind, registry)));
    const schema = SchemaRepresentation.fromJsonSchemaDocument(doc, {
      patterns: "apply",
    }) as Schema.Decoder<unknown>;
    const decode = Schema.decodeUnknownOption(schema);
    return (value: unknown) => Option.isSome(decode(value, { onExcessProperty: "error" }));
  };
  const prefab = schemaOf("prefab");
  for (const value of Object.values(PREFABS)) expect(prefab(value)).toBe(true);
  expect(prefab({ base: "prefabs/slime", removed: { "a/eye": true } })).toBe(true);
  expect(prefab({ entities: {} })).toBe(false);

  const scene = schemaOf("scene");
  const instance = {
    prefab: "prefabs/slime",
    overrides: { eye: { Path: { xs: { a: null } } } },
    added: { body: { Solid: {} }, hat: { parent: "eye", Transform2D: {} } },
    removed: { body: { Health: true } },
  };
  expect(scene({ entities: { s: instance }, versions: { Health: 1 } })).toBe(true);
  const bad: unknown[] = [
    { a: { Helth: {} } },
    { a: { Health: { maximum: 1 } } },
    { a: { Health: { max: 0 } } },
    { a: { Sprite: { blend: "screen" } } },
    { a: { Path: { xs: [1] } } },
    { a: { prefab: "prefabs/slime", Health: {} } },
    { a: { prefab: "prefabs/slime", overrides: { body: { Health: { max: "1" } } } } },
  ];
  for (const entities of bad) expect(scene({ entities })).toBe(false);
});

test("migration rewrites outdated files with their prefabs, says why, and then has nothing left to do", async () => {
  const current = new ComponentRegistry().use(
    defineAuthoring({
      components: [
        [Health, { version: 3, migrations: { 1: ({ hp = 10 }) => ({ max: hp }), 2: (f) => f } }],
        [Solid],
      ],
    }),
  );
  const canonical = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
  const disk: Record<string, string> = {
    "a.scene": canonical({ entities: { s: { prefab: "p" } } }),
    "b.scene": `{"entities":{"w":{"Solid":{}}}}`,
    "p.prefab": canonical({ entities: { r: { Health: { hp: 5 } } }, root: "r" }),
  };
  const written: string[] = [];
  const files = {
    readText: async (path: string) => disk[path] as string,
    writeText: async (path: string, text: string) => {
      written.push(path);
      disk[path] = text;
    },
  };
  const scenes = ["a.scene", "b.scene"];
  expect(await migrateDocuments(files, current, scenes)).toEqual([
    { file: "b.scene", components: [] },
    { file: "p.prefab", components: [{ name: "Health", from: 1, to: 3 }] },
  ]);
  expect(JSON.parse(disk["p.prefab"] as string)).toEqual({
    entities: { r: { Health: { max: 5 } } },
    root: "r",
    versions: { Health: 3 },
  });
  written.length = 0;
  expect(await migrateDocuments(files, current, scenes)).toEqual([]);

  disk["b.scene"] = `{"entities":{"w":{"Nope":{}}}}`;
  disk["p.prefab"] = `{"root":"r","entities":{"r":{}}}`;
  await expect(migrateDocuments(files, current, scenes)).rejects.toThrow(/unknown component/);
  expect(written).toEqual([]);
});
