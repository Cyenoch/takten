import { expect, test } from "bun:test";

import { defineComponent, defineRelation, f32, isNullEntity, type EntityId } from "@takten/ecs";
import { createApp, type App } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { transformPlugin } from "@takten/transform";

import {
  ComponentRegistry,
  buildScene,
  compileChanges,
  compileScene,
  defineAuthoring,
  generateJsonSchema,
  generatePrefabTypes,
  loadPrefab,
  loadScene,
  parseDocument,
  patchScene,
  resolveDocument,
  spawnPrefab,
  spawnScene,
  type SceneInstance,
} from "./index";

/** A spring on an entity of its own holds one entity, and another one or the world. */
const Spring = defineComponent("Spring", { length: f32(1) });
const From = defineRelation("From", { onDeleteTarget: "cascade" });
const To = defineRelation("To", { onDeleteTarget: "cascade" });
const registry = new ComponentRegistry().use(
  defineAuthoring({
    relations: [[From], [To, { optional: true }]],
    components: [[Spring, { needs: [From] }]],
  }),
);

const ROOM = "room.scene";
const PREFAB = "swing.prefab";
const swing = {
  root: "seat",
  entities: {
    seat: {},
    rope: { parent: "seat", Spring: {}, From: { target: "seat" }, To: {} },
  },
};
const documentsOf = (entities: object, prefab: object = swing) =>
  new Map(
    Object.entries({ [ROOM]: { entities }, [PREFAB]: prefab }).map(([file, raw]) => [
      file,
      parseDocument(JSON.stringify(raw), file, registry),
    ]),
  );
const options = { registry, resolveAsset: () => 0 };
const createGame = (): App =>
  buildTestApp(
    createApp()
      .use(transformPlugin)
      .use({ name: "test", build: (b) => void b.component(Spring).relation(From, To) }),
  );

/** Who every spring holds, by stable id. */
function edges({ world }: App, { entities, stableIds }: SceneInstance): Record<string, unknown> {
  const nameOf = (id: EntityId) => (isNullEntity(id) ? null : (stableIds.get(id) ?? "?"));
  return Object.fromEntries(
    [...entities]
      .filter(([, entity]) => world.has(entity, Spring))
      .map(([id, entity]) => [
        id,
        [nameOf(world.getTarget(entity, From)), nameOf(world.getTarget(entity, To))],
      ]),
  );
}

test("a relation names its target like an entity field, also inside and across prefab instances", () => {
  const documents = documentsOf({
    hook: {},
    left: { prefab: "swing" },
    right: { prefab: "swing", overrides: { rope: { To: { target: "hook" } } } },
    // An instance stands for its root.
    chain: { Spring: {}, From: { target: "left" }, To: { target: "right" } },
  });
  const app = createGame();
  const { components, relations } = app;
  const shipped = JSON.parse(JSON.stringify(buildScene(ROOM, { documents, registry })));
  const scene = loadScene(shipped, { components, relations, resolveAsset: () => 0 });
  const instance = spawnScene(app.world, scene);
  expect(edges(app, instance)).toEqual({
    chain: ["left/seat", "right/seat"],
    "left/rope": ["left/seat", null],
    "right/rope": ["right/seat", "hook"],
  });
  app.world.destroyImmediate(instance.entities.get("hook")!);
  expect(app.world.isAlive(instance.entities.get("right/rope")!)).toBe(false);

  expect(() =>
    loadScene(shipped, { components, relations: new Map(), resolveAsset: () => 0 }),
  ).toThrow('the App has no relation "From"');
});

test("code that spawns a prefab can give a relation its target", () => {
  const app = createGame();
  const { world, components, relations } = app;
  const documents = documentsOf({});
  const data = buildScene(PREFAB, { documents, registry });
  const prefab = loadPrefab(data, { components, relations, resolveAsset: () => 0 });
  const hook = world.spawn();
  const seats = [
    spawnPrefab(app, prefab, { rope: { To: { target: hook } } }),
    spawnPrefab(app, prefab),
  ];
  world.flush();
  const held: unknown[] = [];
  world.query(Spring).each((rope) => {
    held.push([world.getTarget(rope, From), world.getTarget(rope, To)]);
  });
  expect(held).toEqual([
    [seats[0]!.root, hook],
    [seats[1]!.root, 0],
  ]);
  expect(() => spawnPrefab(app, prefab, { rope: { To: { other: hook } } })).toThrow(
    'To has no field "other"',
  );
  expect(generatePrefabTypes(documents, registry)).toContain("To: {\n    target: EntityId;\n  };");
});

test("a relation that cannot be made is an error of the document", () => {
  const problems = (entities: object, prefab?: object) =>
    resolveDocument(documentsOf(entities, prefab), registry, ROOM).diagnostics.map(
      (d) => `${d.severity} ${d.code}: ${d.message}`,
    );
  const broken = (entity: object) => problems({ a: entity, b: {} });
  const error = (message: string) => [`error missing-relation: ${message}`];

  expect(broken({ Spring: {} })).toEqual(
    error('Spring of "a" needs From, which names the other entity in "target"'),
  );
  expect(broken({ Spring: {}, From: {} })).toEqual(error('From of "a" needs a target'));
  expect(broken({ From: { target: "gone" } })).toEqual(
    error('From.target of "a" refers to "gone", which does not exist'),
  );
  // Not the same as none at all: something was meant to be there.
  expect(broken({ From: { target: "b" }, To: { target: "gone" } })).toEqual(
    error('To.target of "a" refers to "gone", which does not exist'),
  );
  expect(broken({ From: { target: "b" }, To: { target: "a" } })).toEqual(
    error('To.target of "a" refers to "a", which is the same entity'),
  );
  expect(broken({ From: { target: "b" }, To: {} })).toEqual([]);

  // An instance can break it, and what is wrong in the prefab is said once.
  const instance = (layer: object) => problems({ a: { prefab: "swing", ...layer } });
  expect(instance({ removed: { rope: { From: true } } })).toHaveLength(1);
  const { seat } = swing.entities;
  const bad = { root: "seat", entities: { seat, rope: { parent: "seat", Spring: {} } } };
  expect(problems({ a: { prefab: "swing" }, b: { prefab: "swing" } }, bad)).toHaveLength(1);
});

test("a patch moves a relation before its old target goes, so its entity keeps its id", () => {
  const before = documentsOf({
    old: {},
    wall: {},
    moved: { Spring: {}, From: { target: "old" }, To: { target: "wall" } },
    freed: { Spring: {}, From: { target: "wall" }, To: { target: "old" } },
    dropped: { From: { target: "old" } },
  });
  const after = documentsOf({
    new: {},
    wall: {},
    moved: { Spring: {}, From: { target: "new" }, To: { target: "wall" } },
    freed: { Spring: {}, From: { target: "wall" } },
    dropped: {},
  });
  const app = createGame();
  const old = spawnScene(app.world, compileScene(ROOM, { ...options, documents: before }));
  const resolved = resolveDocument(before, registry, ROOM);
  const next = resolveDocument(after, registry, ROOM, resolved);
  const instance = patchScene(app.world, old, compileChanges(resolved, next, options));
  expect(edges(app, instance)).toEqual({ freed: ["wall", null], moved: ["new", "wall"] });
  for (const id of ["moved", "freed", "dropped"]) {
    expect(instance.entities.get(id)).toBe(old.entities.get(id)!);
    expect(app.world.isAlive(instance.entities.get(id)!)).toBe(true);
  }
});

test("the JSON schema asks for a target where there has to be one", () => {
  const { $defs } = JSON.parse(generateJsonSchema("scene", registry));
  expect($defs["full.From"].required).toEqual(["target"]);
  expect($defs["full.To"].required).toBeUndefined();
});

test("buildScene and compileChanges fail with component context rather than crashing on type.relation when a component is missing from registry", () => {
  const docs = documentsOf({
    box: { Spring: {}, From: { target: "post" } },
    post: {},
  });
  const emptyRegistry = new ComponentRegistry();
  expect(() => buildScene(ROOM, { documents: docs, registry: emptyRegistry })).toThrow(
    /room\.scene.*entity "box": unknown component "From"/,
  );

  const before = resolveDocument(docs, registry, ROOM);
  const after = resolveDocument(documentsOf({ box: {}, post: {} }), registry, ROOM, before);
  expect(() =>
    compileChanges(before, after, { registry: emptyRegistry, resolveAsset: () => 0 }),
  ).toThrow(/room\.scene.*entity "box": unknown component/);
});
