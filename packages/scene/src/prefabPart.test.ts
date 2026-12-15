import { expect, test } from "bun:test";

import {
  NULL_ENTITY,
  defineComponent,
  defineRelation,
  defineTag,
  eid,
  f32,
  i32,
  u32,
} from "@takten/ecs";
import { Assets, assetsPlugin } from "@takten/assets";
import { Effect } from "effect";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import {
  ChildOf,
  GlobalTransform2D,
  PrevGlobalTransform2D,
  Transform2D,
  addTransform,
  transformPlugin,
} from "@takten/transform";

import { prefabFiles } from "./fixtures/prefabs.gen";
import { prefabDocuments, registry as fixtureRegistry } from "./fixtures/registry";
import {
  ComponentRegistry,
  KeepOnSceneSwitch,
  SceneMember,
  buildScene,
  compilePrefab,
  compilePrefabs,
  despawnInstance,
  enterScene,
  isPersistent,
  isSceneOwned,
  parseDocument,
  prefabPart,
  provideScenes,
  requestScene,
  scenesPlugin,
  spawnPrefab,
  spawnPrefabPart,
  type DocumentSet,
} from "./index";
import { queuedOwnershipSize } from "./spawn";

const Health = defineComponent("Health", { max: i32(10) });
const Follow = defineComponent("Follow", { target: eid(), speed: f32(1) });
const Prop = defineComponent("Prop", { map: u32(0) });
const Solid = defineTag("Solid");
const AimAt = defineRelation("AimAt");

const makeRegistry = () =>
  new ComponentRegistry()
    .register(Transform2D)
    .register(Health, { fields: { max: { min: 1 } } })
    .register(Follow)
    .register(Prop, { fields: { map: { asset: "map", inSteps: true } } })
    .register(Solid)
    .relation(AimAt);

const resolveAsset = (kind: string, path: string) => kind.length * 1000 + path.length;

const docsFrom = (reg: ComponentRegistry, files: Record<string, unknown>): DocumentSet =>
  new Map(
    Object.entries(files).map(([file, raw]) => [
      file,
      parseDocument(JSON.stringify(raw), file, reg),
    ]),
  );

test("#19 prefabPart and spawnPrefabPart spawn nested prefab sub-trees with overrides, transforms, and internal links", () => {
  const reg = makeRegistry();
  const file = "palette.prefab";
  const docs = docsFrom(reg, {
    "slime.prefab": {
      root: "body",
      entities: {
        body: { Transform2D: { x: 12 }, Health: { max: 30 } },
        eye: {
          parent: "body",
          Transform2D: { y: -6 },
          Follow: { target: "body" },
          AimAt: { target: "body" },
        },
      },
    },
    [file]: {
      root: "palette",
      entities: {
        palette: { Transform2D: { x: 100 } },
        slime: {
          parent: "palette",
          prefab: "slime",
          overrides: { body: { Health: { max: 40 } } },
        },
        other: { parent: "palette", Follow: { target: "palette" } },
      },
    },
  });

  const prefab = compilePrefab(file, { documents: docs, registry: reg, resolveAsset });
  const app = buildTestApp(
    createApp({ maxEntities: 32 })
      .use(transformPlugin)
      .component(Health, Follow, Prop, Solid)
      .relation(AimAt),
  );
  const { world } = app;

  const parent = world.spawn();
  addTransform(world, parent, { x: 20, y: 10 });
  world.add(parent, GlobalTransform2D, { a: 1, b: 0, c: 0, d: 1, tx: 20, ty: 10 });

  // Direct spawnPrefabPart attaches nested branch under parent with local overrides and transforms.
  const spawned = spawnPrefabPart(
    app,
    prefab,
    "slime/body",
    { "slime/body": { Transform2D: { x: 3 } } },
    parent,
  );
  world.flush();

  expect([...spawned.entities.keys()]).toEqual(["slime/body", "slime/eye"]);
  const eye = spawned.entities.get("slime/eye")!;
  expect(world.getTarget(spawned.root, ChildOf)).toBe(parent);
  expect(world.getTarget(eye, ChildOf)).toBe(spawned.root);
  expect(world.getField(eye, Follow, "target")).toBe(spawned.root);
  expect(world.getTarget(eye, AimAt)).toBe(spawned.root);
  expect(world.getField(spawned.root, Health, "max")).toBe(40);
  expect(world.get(spawned.root, GlobalTransform2D)).toMatchObject({ tx: 23, ty: 10 });
  expect(world.get(eye, PrevGlobalTransform2D)).toMatchObject({ tx: 23, ty: 4 });
  expect(world.aliveCount).toBe(3);

  // Reusable extracted branch via prefabPart + spawnPrefab as root (no parent).
  const part = prefabPart(prefab, "slime/body");
  const rootOnly = spawnPrefab(app, part);
  world.flush();
  expect(world.getTarget(rootOnly.root, ChildOf)).toBe(NULL_ENTITY);
  expect(world.get(rootOnly.root, GlobalTransform2D)).toMatchObject({ tx: 12, ty: 0 });
  expect(world.aliveCount).toBe(5);
});

test("#19 prefabPart and spawnPrefabPart throw contextual errors on missing part, cross-branch links, dead parent, or bad overrides", () => {
  const reg = makeRegistry();
  const file = "palette.prefab";
  const docs = docsFrom(reg, {
    "slime.prefab": {
      root: "body",
      entities: {
        body: { Transform2D: { x: 12 }, Health: { max: 30 } },
        eye: { parent: "body", Transform2D: { y: -6 }, Follow: { target: "body" } },
      },
    },
    [file]: {
      root: "palette",
      entities: {
        palette: { Transform2D: { x: 100 } },
        slime: { parent: "palette", prefab: "slime" },
        other: { parent: "palette", Follow: { target: "palette" } },
      },
    },
  });
  const prefab = compilePrefab(file, { documents: docs, registry: reg, resolveAsset });
  const app = buildTestApp(
    createApp({ maxEntities: 16 })
      .use(transformPlugin)
      .component(Health, Follow, Prop, Solid)
      .relation(AimAt),
  );

  expect(() => prefabPart(prefab, "missing")).toThrow(/palette\.prefab.*missing/);
  expect(() => prefabPart(prefab, "other")).toThrow(
    /palette\.prefab.*other.*Follow\.target.*palette/,
  );
  expect(() => spawnPrefabPart(app, prefab, "missing")).toThrow(/palette\.prefab.*missing/);
  expect(() =>
    spawnPrefabPart(app, prefab, "slime/body", { palette: { Transform2D: { x: 1 } } }),
  ).toThrow(/spawnPrefabPart\(palette\.prefab\).*no entity "palette"/);

  const dead = app.world.spawn();
  app.world.destroyImmediate(dead);
  expect(() => spawnPrefabPart(app, prefab, "slime/body", undefined, dead)).toThrow(
    /parent entity.*not alive/,
  );
  expect(app.world.aliveCount).toBe(0);
});

test("#19 spawnPrefabPart inherits scene ownership from parent and supports clean replacement without rebuilding parent", () => {
  const reg = makeRegistry();
  const docs = docsFrom(reg, {
    "sceneA.scene": { entities: { anchor: { Transform2D: { x: 10 } } } },
    "sceneB.scene": { entities: { nextFloor: { Transform2D: {} } } },
    "kit.prefab": {
      root: "kit",
      entities: {
        kit: { Transform2D: {} },
        sword: { parent: "kit", Transform2D: { x: 5 }, Solid: {} },
        gem: { parent: "sword", Transform2D: { y: -2 } },
        shield: { parent: "kit", Transform2D: { x: -4 }, Health: { max: 25 } },
      },
    },
  });
  const builtA = buildScene("sceneA.scene", { documents: docs, registry: reg });
  const builtB = buildScene("sceneB.scene", { documents: docs, registry: reg });
  const kitPrefab = compilePrefab("kit.prefab", { documents: docs, registry: reg, resolveAsset });

  const app = buildTestApp(
    createApp({ maxEntities: 32 })
      .use(scenesPlugin)
      .use(transformPlugin)
      .component(Health, Follow, Prop, Solid)
      .relation(AimAt),
  );
  const { world } = app;
  provideScenes(app, [builtA, builtB], { resolveAsset: () => 0 });
  const sceneA = enterScene(world, "sceneA.scene");
  const sceneAnchor = sceneA.entities.get("anchor")!;

  // Caller-owned parent and persistent parent.
  const callerParent = world.spawn();
  addTransform(world, callerParent, { x: 50 });
  const persistentParent = world.spawn();
  addTransform(world, persistentParent, { x: 100 });
  world.addTag(persistentParent, KeepOnSceneSwitch);

  // Also test queued (pre-flush) scene-owned parent inheritance.
  const queuedSceneHost = spawnPrefab(app, kitPrefab, undefined, undefined, { ownership: "scene" });
  const underQueuedScene = spawnPrefabPart(
    app,
    kitPrefab,
    "sword",
    undefined,
    queuedSceneHost.root,
  );

  const underScene = spawnPrefabPart(app, kitPrefab, "sword", undefined, sceneAnchor);
  const underCaller = spawnPrefabPart(app, kitPrefab, "sword", undefined, callerParent);
  const underPersistent = spawnPrefabPart(app, kitPrefab, "sword", undefined, persistentParent);
  world.flush();

  expect(isSceneOwned(world, underScene.root)).toBe(true);
  expect(isSceneOwned(world, underQueuedScene.root)).toBe(true);
  expect(isSceneOwned(world, underCaller.root)).toBe(false);
  expect(isPersistent(world, underCaller.root)).toBe(false);
  expect(isPersistent(world, underPersistent.root)).toBe(true);

  // Clean replacement of attached part under callerParent without rebuilding callerParent.
  const replaced = spawnPrefabPart(
    app,
    kitPrefab,
    "shield",
    { shield: { Health: { max: 99 } } },
    callerParent,
    { replace: underCaller },
  );
  world.flush();

  expect(world.isAlive(callerParent)).toBe(true);
  expect(world.isAlive(underCaller.root)).toBe(false);
  expect(world.isAlive(underCaller.entities.get("gem")!)).toBe(false);
  expect(world.isAlive(replaced.root)).toBe(true);
  expect(world.getTarget(replaced.root, ChildOf)).toBe(callerParent);
  expect(world.getField(replaced.root, Health, "max")).toBe(99);
  expect(isSceneOwned(world, replaced.root)).toBe(false);

  // Switch scene: scene-owned parts despawn, caller-owned & persistent parts survive.
  requestScene(world, "sceneB.scene");
  app.step();

  expect(world.isAlive(underScene.root)).toBe(false);
  expect(world.isAlive(underQueuedScene.root)).toBe(false);
  expect(world.isAlive(callerParent)).toBe(true);
  expect(world.isAlive(replaced.root)).toBe(true);
  expect(world.isAlive(persistentParent)).toBe(true);
  expect(world.isAlive(underPersistent.root)).toBe(true);

  // Standalone despawn of remaining part leaves its parent alive.
  despawnInstance(replaced);
  world.flush();
  expect(world.isAlive(replaced.root)).toBe(false);
  expect(world.isAlive(callerParent)).toBe(true);
});

test("#19 prefabPart scopes development asset checks to the selected branch", () => {
  const reg = makeRegistry();
  const docs = docsFrom(reg, {
    "mixed.prefab": {
      root: "root",
      entities: {
        root: { Transform2D: {} },
        okBranch: { parent: "root", Solid: {} },
        mapBranch: { parent: "root", Prop: { map: "maps/cave.map" } },
      },
    },
  });

  const app = buildTestApp(
    createApp({ maxEntities: 16 })
      .use(assetsPlugin)
      .use(transformPlugin)
      .component(Health, Follow, Prop, Solid),
  );
  const assets = app.get(Assets);
  assets.setLoader("map", {
    load: (path) => Effect.succeed(path),
    unload() {},
  });
  const resolveWithAssets = (kind: string, path: string) =>
    path === "" ? 0 : assets.byPath(kind, path);
  const prefab = compilePrefab("mixed.prefab", {
    documents: docs,
    registry: reg,
    resolveAsset: resolveWithAssets,
  });

  // Unrelated sibling branch has an unloaded map asset, so okBranch spawns cleanly.
  const ok = spawnPrefabPart(app, prefab, "okBranch");
  app.world.flush();
  expect(app.world.isAlive(ok.root)).toBe(true);

  // Selected branch with unloaded inSteps asset rejects before spawning.
  expect(() => spawnPrefabPart(app, prefab, "mapBranch")).toThrow(/maps\/cave\.map/);
});

test("#19 generated prefab types constrain spawnPrefabPart and prefabPart to valid part IDs", () => {
  const prefabs = compilePrefabs(prefabFiles, {
    documents: prefabDocuments,
    registry: fixtureRegistry,
    resolveAsset,
  });
  const app = buildTestApp(
    createApp({ maxEntities: 16 }).use(transformPlugin).component(Health, Follow, Solid),
  );

  const checkTypes = () => {
    prefabPart(prefabs["enemies/nest"], "slime-1/body");
    spawnPrefabPart(app, prefabs["enemies/nest"], "slime-1/eye");
    // @ts-expect-error unknown part ID
    prefabPart(prefabs["enemies/nest"], "slime-1/missing");
    // @ts-expect-error unknown part ID
    spawnPrefabPart(app, prefabs["enemies/nest"], "slime-1/missing");
  };
  expect(checkTypes).toBeFunction();
});

test("#19 queuedOwnership clears on flush, world.remove(SceneMember), destroy-before-flush, and snapshot rollback", () => {
  const reg = makeRegistry();
  const docs = docsFrom(reg, {
    "sceneA.scene": { entities: {} },
    "sceneB.scene": { entities: {} },
    "kit.prefab": {
      root: "kit",
      entities: {
        kit: { Transform2D: {} },
        sword: { parent: "kit", Transform2D: { x: 5 }, Health: { max: 10 } },
      },
    },
  });
  const builtA = buildScene("sceneA.scene", { documents: docs, registry: reg });
  const builtB = buildScene("sceneB.scene", { documents: docs, registry: reg });
  const kitPrefab = compilePrefab("kit.prefab", { documents: docs, registry: reg, resolveAsset });

  const app = buildTestApp(
    createApp({ maxEntities: 32, rollback: true })
      .use(scenesPlugin)
      .use(transformPlugin)
      .component(Health, Follow, Prop, Solid)
      .relation(AimAt),
  );
  const { world } = app;
  provideScenes(app, [builtA, builtB], { resolveAsset: () => 0 });
  enterScene(world, "sceneA.scene");

  // 1. Repeated spawn + flush never grows queuedOwnership unboundedly.
  for (let i = 0; i < 10; i++) {
    const inst = spawnPrefab(app, kitPrefab);
    expect(queuedOwnershipSize(world)).toBe(2);
    world.flush();
    expect(queuedOwnershipSize(world)).toBe(0);
    despawnInstance(inst);
    world.flush();
  }

  // 2. Removing SceneMember directly after flush does not inherit stale "scene" ownership even when other commands are pending.
  const host = spawnPrefab(app, kitPrefab);
  world.flush();
  world.remove(host.root, SceneMember);
  world.commands.add(host.root, Health, { max: 42 }); // pendingCount > 0 without another spawnPrefab
  const attached = spawnPrefabPart(app, kitPrefab, "sword", undefined, host.root);
  world.flush();
  expect(isSceneOwned(world, attached.root)).toBe(false);

  // 3. Unflushed spawn + snapshot rollback does not leak stale ownership to reused EntityId.
  const snap = world.snapshot();
  const pendingSceneHost = spawnPrefab(app, kitPrefab, undefined, undefined, {
    ownership: "scene",
  });
  const leakedId = pendingSceneHost.root;
  expect(queuedOwnershipSize(world)).toBe(2);
  world.commands.clear();
  world.restore(snap);
  expect(queuedOwnershipSize(world)).toBe(0);

  const reusedCaller = spawnPrefab(app, kitPrefab, undefined, undefined, { ownership: "caller" });
  expect(reusedCaller.root).toBe(leakedId);
  const childUnderReused = spawnPrefabPart(app, kitPrefab, "sword", undefined, reusedCaller.root);
  world.flush();
  expect(isSceneOwned(world, childUnderReused.root)).toBe(false);

  // 4. Destroy-before-flush prunes dead entries on subsequent spawns.
  const doomed = spawnPrefab(app, kitPrefab);
  for (const id of doomed.entities.values()) world.destroyImmediate(id);
  const fresh = spawnPrefab(app, kitPrefab);
  expect(queuedOwnershipSize(world)).toBe(2);
  world.flush();
  expect(world.isAlive(fresh.root)).toBe(true);
  expect(queuedOwnershipSize(world)).toBe(0);
});
