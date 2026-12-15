import { expect, test } from "bun:test";

import { defineComponent, defineTag, eid, fixedArray, i32, type EntityId } from "@takten/ecs";
import { createApp, type App } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import {
  ChildOf,
  GlobalTransform2D,
  Inherit2D,
  Transform2D,
  addTransform,
  transformPlugin,
} from "@takten/transform";

import {
  ComponentRegistry,
  compileChanges,
  compilePrefab,
  compileScene,
  parseDocument,
  patchScene,
  resolveDocument,
  spawnPrefab,
  spawnScene,
  type SceneInstance,
} from "./index";

const FILE = "a.scene";
const Follow = defineComponent("Follow", { target: eid(), path: fixedArray(i32(7), 3) });
const Marked = defineTag("Marked");
const registry = new ComponentRegistry()
  .register(Transform2D)
  .register(Inherit2D)
  .register(Follow)
  .register(Marked);

function createWorld(maxEntities = 64): App {
  return buildTestApp(
    createApp({ maxEntities })
      .use(transformPlugin)
      .use({ name: "test", build: (b) => void b.component(Follow, Marked) }),
  );
}

const documentsOf = (entities: object) =>
  new Map([[FILE, parseDocument(JSON.stringify({ entities }), FILE, registry)]]);

/** Everything about every entity, with stable ids instead of runtime ids. */
function contents({ world }: App, { entities, stableIds }: SceneInstance): unknown {
  const name = (id: EntityId) => stableIds.get(id) ?? null;
  return [...entities].map(([id, entity]) => {
    const { components, tags } = world.inspect(entity)!;
    const follow = components.Follow && {
      ...components.Follow,
      target: name(components.Follow.target as EntityId),
    };
    const parent = name(world.getTarget(entity, ChildOf));
    return { id, parent, tags, components: { ...components, Follow: follow } };
  });
}

test("a patched World is what spawning the new document gives, and what stays keeps its id", () => {
  const before = documentsOf({
    house: { Transform2D: { x: 100, scaleX: 2 } },
    door: { parent: "house", Transform2D: { x: 5 }, Follow: { path: { a: 1, b: 2 } } },
    handle: { parent: "door", Transform2D: { y: 1 }, Follow: { target: "house" } },
    inner: { parent: "outer", Transform2D: { x: 1 } },
    outer: { Transform2D: { x: 10 }, Marked: {} },
    stray: { Follow: { target: "outer" } },
    watcher: { Follow: { target: "door" } },
  });
  // The house goes but its door stays, under something new; two entities swap places.
  const after = documentsOf({
    annex: { Transform2D: { x: -50, rotation: 1 } },
    door: {
      parent: "annex",
      Transform2D: { x: 5 },
      Follow: { target: "annex", path: { "slot-2": 2 } },
    },
    handle: { parent: "door", Transform2D: { y: 1 } },
    inner: { Transform2D: { x: 1 }, Marked: {} },
    outer: { parent: "inner", Transform2D: { x: 10 } },
    stray: { Follow: {} },
    watcher: { Follow: { target: "door" } },
  });
  const options = { registry, resolveAsset: () => 0 };
  const app = createWorld();
  const old = spawnScene(app.world, compileScene(FILE, { ...options, documents: before }));
  const resolved = resolveDocument(before, registry, FILE);
  const next = resolveDocument(after, registry, FILE, resolved);
  const patch = compileChanges(resolved, next, options);
  expect(patch.changed.map((e) => e.id)).not.toContain("watcher");
  const instance = patchScene(app.world, old, patch);
  expect(app.world.get(instance.entities.get("door")!, Follow).path).toEqual([7, 7, 2]);

  const fresh = createWorld();
  const spawned = spawnScene(fresh.world, compileScene(FILE, { ...options, documents: after }));
  expect(contents(app, instance)).toEqual(contents(fresh, spawned));
  expect(app.world.aliveCount).toBe(fresh.world.aliveCount);
  for (const id of ["door", "handle", "inner", "outer", "stray", "watcher"]) {
    expect(instance.entities.get(id)).toBe(old.entities.get(id)!);
  }
});

test("moving a parent moves the matrices of children that did not change", () => {
  const scene = (x: number) =>
    documentsOf({ a: { Transform2D: { x } }, b: { parent: "a", Transform2D: { x: 1 } } });
  const app = createWorld();
  const options = { registry, resolveAsset: () => 0 };
  const old = spawnScene(app.world, compileScene(FILE, { ...options, documents: scene(10) }));
  const before = resolveDocument(scene(10), registry, FILE);
  const documents = scene(20);
  const doc = documents.get(FILE)!;
  // As after an edit: only what changed is a new object.
  const after = resolveDocument(new Map([[FILE, doc]]), registry, FILE, before);
  const instance = patchScene(app.world, old, compileChanges(before, after, options));
  expect(instance).toBe(old);
  expect(app.world.getField(instance.entities.get("b")!, GlobalTransform2D, "tx")).toBe(21);
});

test("a child that does not inherit everything has its place before the first step, spawned or patched", () => {
  const scene = (rotation: number) =>
    documentsOf({
      hero: { Transform2D: { x: 10, rotation: 1, scaleX: -2 } },
      leg: { parent: "hero", Transform2D: { y: 3, rotation, scaleX: 3 } },
      foot: {
        parent: "leg",
        Transform2D: { x: 4, rotation: 0.2 },
        Inherit2D: { rotation: false, scale: false, within: "hero" },
      },
    });
  const options = { registry, resolveAsset: () => 0 };
  const [before, after] = [0.5, 0.9].map(scene) as [
    ReturnType<typeof scene>,
    ReturnType<typeof scene>,
  ];
  const app = createWorld();
  const foot = ({ entities }: SceneInstance) => {
    const matrix = app.world.get(entities.get("foot")!, GlobalTransform2D);
    app.step();
    const stepped = Object.values(app.world.get(entities.get("foot")!, GlobalTransform2D));
    Object.values(matrix).forEach((value, i) => expect(value).toBeCloseTo(stepped[i]!, 12));
    return matrix.tx;
  };
  const old = spawnScene(app.world, compileScene(FILE, { ...options, documents: before }));
  const first = foot(old);
  const [a, b] = [before, after].map((documents) => resolveDocument(documents, registry, FILE));
  expect(foot(patchScene(app.world, old, compileChanges(a!, b!, options)))).not.toBe(first);
});

test("what follows something further up by Inherit2D is patched with it, even if what is between stays", () => {
  const scene = (x: number) =>
    documentsOf({
      hero: { Transform2D: { x } },
      fixed: {
        parent: "hero",
        Transform2D: { x: 5 },
        Inherit2D: { position: false, rotation: false, scale: false },
      },
      tag: {
        parent: "fixed",
        Transform2D: { x: 1 },
        Inherit2D: { position: false, within: "hero" },
      },
    });
  const options = { registry, resolveAsset: () => 0 };
  const [before, after] = [scene(10), scene(100)];
  const { world } = createWorld();
  const old = spawnScene(world, compileScene(FILE, { ...options, documents: before }));
  const resolved = resolveDocument(before, registry, FILE);
  const next = resolveDocument(after, registry, FILE, resolved);
  const { entities } = patchScene(world, old, compileChanges(resolved, next, options));
  expect(world.get(entities.get("tag")!, GlobalTransform2D).tx).toBe(101);
});

test("Inherit2D.within can be overridden with an entity of the World, and has to be above", () => {
  const file = "bar.prefab";
  const bar = { Transform2D: { x: 10 }, Inherit2D: { rotation: false } };
  const doc = JSON.stringify({ root: "bar", entities: { bar } });
  const prefab = compilePrefab(file, {
    documents: new Map([[file, parseDocument(doc, file, registry)]]),
    registry,
    resolveAsset: () => 0,
  });
  const app = createWorld();
  const hero = app.world.spawn();
  addTransform(app.world, hero, { x: 100, rotation: Math.PI / 2 });
  const { root: spawned } = spawnPrefab(
    app,
    prefab,
    { bar: { Inherit2D: { within: hero } } },
    hero,
  );
  app.world.flush();
  const before = app.world.get(spawned, GlobalTransform2D);
  app.step();
  expect(before).toEqual(app.world.get(spawned, GlobalTransform2D));

  for (const within of ["foot", "toe", "other"]) {
    const documents = documentsOf({
      hero: { Transform2D: {} },
      other: { Transform2D: {} },
      foot: { parent: "hero", Transform2D: {}, Inherit2D: { within } },
      toe: { parent: "foot", Transform2D: {} },
    });
    const scene = compileScene(FILE, { documents, registry, resolveAsset: () => 0 });
    expect(() => spawnScene(createWorld().world, scene)).toThrow(
      `entity "foot": Inherit2D.within is "${within}", which is not above it`,
    );
  }
});

test("a full World has room for a new entity in the place of a removed one", () => {
  const before = documentsOf({ a: {}, b: {} });
  const after = documentsOf({ b: {}, c: {} });
  const options = { registry, resolveAsset: () => 0 };
  const app = createWorld(2);
  const old = spawnScene(app.world, compileScene(FILE, { ...options, documents: before }));
  const resolved = resolveDocument(before, registry, FILE);
  const next = resolveDocument(after, registry, FILE, resolved);
  const instance = patchScene(app.world, old, compileChanges(resolved, next, options));
  expect([...instance.entities.keys()]).toEqual(["b", "c"]);
  expect(instance.entities.get("b")).toBe(old.entities.get("b")!);
});
