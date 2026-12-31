import { expect, test } from "bun:test";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { createWorld, SnapshotRing, defineComponent, entitySlot, u32 } from "@takten/ecs";
import {
  currentSceneContext,
  sceneIdOf,
  onSceneEnter,
  onSceneLeave,
  requestSceneChange,
  defineScene,
  markPersistent,
  sceneEntity,
  enterScene,
  provideScenes,
  requestScene,
  scenesPlugin,
  type SceneData,
} from "@takten/scene/runtime";
import { Schema } from "effect";

import { memoryStorage, openTestSaves, runSave } from "./testing";
import {
  captureWorld,
  defineSave,
  readSave,
  restoreWorld,
  worldSnapshot,
  writeSave,
  type WorldSnapshot,
} from "./index";

// Exported by @takten/save and @takten/ecs 0.1.0-alpha.7 with @takten/scene 0.1.0-alpha.9.
const plainV2 =
  '{"hash":3284252957,"body":{"save":"harbor","rev":0,"version":1,"time":0,"label":"","data":{"world":{"version":2,"byteLength":72,"bytes":"AAQBAQcYAgAAAMExJVjKcue9esbY0kgyGRdgREbuBgcBAAEAAQABCwECCw=="}},"removed":[]}}';
const dockV2 =
  '{"hash":1415262050,"body":{"save":"harbor","rev":0,"version":1,"time":0,"label":"","data":{"world":{"version":2,"byteLength":1792,"bytes":"AAQBAQcYAgAAAMExJVjKcue9esbY0kgyGReMBh0yBgcBAAEAAQABCwECBwECBwECCwgRERERERGRPwgEEPO74AQBAcsMBBDzu+AsAQET"}},"removed":[]}}';
const Current = defineSave("harbor", 2, Schema.Struct({ world: worldSnapshot }));
const Harbor = defineSave("harbor", 1, Schema.Struct({ world: worldSnapshot }));
const options = { maxEntities: 4, seed: 5 };
function dock(...ids: string[]): SceneData {
  return {
    formatVersion: 1,
    file: "dock.scene",
    fields: {},
    entities: ids.map((id) => ({ id, parent: -1, components: {} })),
  };
}

test("a released scene-free World can still resume", () => {
  const old = readSave(Harbor, plainV2);
  if (old.status !== "ok") throw new Error(old.status);
  const world = createWorld(options);
  restoreWorld(world, old.value.world);
  expect(world.aliveCount).toBe(1);
  expect(captureWorld(world).bytes).toBe(old.value.world.bytes);
});

test("two different part names produced the same released v2 image and neither proves its origin", () => {
  const old = readSave(Harbor, dockV2);
  if (old.status !== "ok") throw new Error(old.status);
  for (const part of ["locker", "barrel"]) {
    const app = buildTestApp(createApp(options).use(scenesPlugin));
    provideScenes(app, [dock(part)]);
    enterScene(app, "dock.scene");
    expect(captureWorld(app.world).bytes).toBe(old.value.world.bytes);
    expect(() => restoreWorld(app.world, old.value.world)).toThrow(/WORLD_LAYOUT.*v2/);
    expect(app.world.restoreCount).toBe(0);
  }
});

test("a v3 image cannot lose or exchange scene metadata during save repair or direct restore", () => {
  const app = buildTestApp(createApp(options).use(scenesPlugin));
  provideScenes(app, [dock("locker"), { ...dock(), file: "next.scene" }]);
  enterScene(app, "dock.scene");
  requestScene(app.world, "next.scene");
  const image = captureWorld(app.world);
  expect(image.version).toBe(3);
  if (!image.scenes) throw new Error("expected scene metadata");
  const text = writeSave(Current, { world: image }, { time: 0 });
  expect(readSave(Harbor, text)).toEqual({ status: "newer", version: 2 });
  const { targets } = image.scenes;
  expect(targets).toHaveLength(2);
  for (const scenes of [
    undefined,
    null,
    { ...image.scenes, targets: [] },
    { ...image.scenes, targets: targets.slice(1) },
    { ...image.scenes, targets: [targets[0], { ...targets[1], revision: 9 }] },
    { ...image.scenes, targets: [...targets, { name: "broken" }] },
    { ...image.scenes, targets: [{ ...targets[0], unrecognized: true }, targets[1]] },
  ]) {
    const changed = { ...image, scenes };
    const body = JSON.parse(text);
    body.body.data.world = changed;
    const result = readSave(Current, JSON.stringify(body));
    if (result.status !== "unreadable") {
      if (result.status === "newer") throw new Error(result.status);
      expect(() => restoreWorld(app.world, result.value.world)).toThrow();
    }
    expect(() => restoreWorld(app.world, changed as WorldSnapshot)).toThrow();
  }
  app.step();
  const next = captureWorld(app.world);
  expect(() => restoreWorld(app.world, { ...next, scenes: image.scenes })).toThrow(/CORRUPT/);
  expect(app.world.restoreCount).toBe(0);
});

test("a conflicting part insertion preserves the running game, pending work and original slot", async () => {
  const app = () => buildTestApp(createApp(options).use(scenesPlugin));
  const source = app();
  const original = dock("locker", "wall");
  provideScenes(source, [original]);
  const visit = enterScene(source, original.file);
  source.world.destroyImmediate(visit.entities.get("wall")!);
  const memory = memoryStorage();
  const open = () =>
    openTestSaves(memory, "device", {
      now: () => 0,
      onError(error) {
        throw error;
      },
    });
  await runSave(open().save(Current, "delta", { world: captureWorld(source.world) }));
  const before = new Map(memory.texts);
  const loaded = await runSave(open().load(Current, "delta"));
  if (loaded.status !== "ok") throw new Error(loaded.status);
  const target = app();
  const { world } = target;
  const title = defineScene({ id: "title" });
  provideScenes(target, [title, dock("alley", "locker", "wall")]);
  enterScene(target, title);
  const scope = currentSceneContext(target)!;
  const events: string[] = [];
  scope.onCleanup(() => events.push("cleanup"));
  onSceneLeave(target, () => events.push("leave"));
  onSceneEnter(target, () => events.push("enter"));
  const transition = requestSceneChange(target, original.file);
  const pending = world.commands.spawn();
  const live = world.arenaBytes.slice();
  expect(() => restoreWorld(world, loaded.value.world)).toThrow(
    /WORLD_LAYOUT.*dock.scene.*revision/,
  );
  expect(world.arenaBytes).toEqual(live);
  expect(world.restoreCount).toBe(0);
  expect(currentSceneContext(target)).toBe(scope);
  expect(scope.disposed).toBe(false);
  expect(events).toEqual([]);
  expect(memory.texts).toEqual(before);
  expect(transition.status).toBe("pending");
  world.flush();
  expect(world.isAlive(pending)).toBe(true);
  target.step();
  expect(transition.status).toBe("completed");
  expect(sceneEntity(world, "alley")).toBeDefined();
});

test("a missing deferred typed layout can be provided and the exact same image retried", () => {
  const Label = defineComponent("Label", { text: u32(0) });
  const create = () => buildTestApp(createApp(options).use(scenesPlugin).component(Label));
  const source = create();
  const mode = defineScene({ id: "play", layout: "dock.scene" });
  const layout: SceneData = {
    ...dock(),
    fields: { Label: { text: "u32" } },
    entities: [
      {
        id: "locker",
        parent: -1,
        components: { Label: { text: { asset: "string", path: "Storage" } } },
      },
    ],
  };
  provideScenes(source, [layout, mode]);
  const locker = enterScene(source, mode).entities.get("locker")!;
  const text = writeSave(Current, { world: captureWorld(source.world) }, { time: 0 });
  const record = readSave(Current, text);
  if (record.status !== "ok") throw new Error(record.status);
  const target = create();
  const add = provideScenes(target, [mode], {
    resolveAsset() {
      throw new Error("unneeded resolver");
    },
    notLoaded: new Map([[layout.file, "load docks"]]),
  });
  expect(() => restoreWorld(target.world, record.value.world)).toThrow(
    /WORLD_LAYOUT.*play.*dock.scene/,
  );
  expect(target.world.restoreCount).toBe(0);
  add(layout);
  restoreWorld(target.world, record.value.world);
  expect(sceneIdOf(target.world, locker)).toBe("locker");
  expect(currentSceneContext(target)?.instance?.entities.get("locker")).toBe(locker);
  expect(record.value.world).toEqual(captureWorld(target.world));
});

test("the same scene and visit number in another App can have different live part IDs", () => {
  const create = () => buildTestApp(createApp(options).use(scenesPlugin));
  const layout = dock("locker");
  const source = create();
  provideScenes(source, [layout]);
  source.world.spawn();
  const locker = enterScene(source, layout.file).entities.get("locker")!;
  const target = create();
  provideScenes(target, [layout]);
  const old = enterScene(target, layout.file).entities.get("locker")!;
  expect(old).not.toBe(locker);
  restoreWorld(target.world, captureWorld(source.world));
  expect(currentSceneContext(target)?.instance?.entities.get("locker")).toBe(locker);
  expect(sceneEntity(target.world, "locker")).toBe(locker);
});

test("a presented App resumes a headless save across switches and rollback for 120 steps", () => {
  const create = (presented: boolean) => {
    const app = buildTestApp(
      createApp({ ...options, rollback: true, ...(presented && { presentationEntities: 8 }) }).use(
        scenesPlugin,
      ),
    );
    const first = dock("locker");
    const port = { ...dock("boat"), file: "port.scene" };
    const empty = defineScene({ id: "empty" });
    const later = defineScene({ id: "voyage", layout: port.file });
    const visual: SceneData = {
      ...port,
      ui: [{ id: "stats", key: "hud", order: 1, props: {} }],
      presentation: {
        revision: "paint",
        fields: {},
        entities: [{ id: "sky", parent: -1, components: {} }],
        links: [{ kind: "scene", part: "sky" }],
      },
    };
    provideScenes(
      app,
      presented
        ? [{ ...dock("extra"), file: "extra.scene" }, later, visual, empty, first]
        : [first, empty, port, later],
    );
    return { app, first, later, empty };
  };
  const source = create(false);
  const { world } = source.app;
  const locker = enterScene(source.app, source.first.file).entities.get("locker")!;
  markPersistent(world, locker);
  enterScene(source.app, source.empty);
  requestScene(world, source.later);
  const bytes = world.snapshot();
  const ring = new SnapshotRing(world, 2, { storage: "pages" });
  ring.capture(world);
  const saved = captureWorld(world);
  const record = readSave(Current, writeSave(Current, { world: saved }, { time: 0 }));
  if (record.status !== "ok") throw new Error(record.status);
  const target = create(true);
  restoreWorld(target.app.world, record.value.world);
  expect(target.app.world.snapshot()).toEqual(bytes);
  expect(captureWorld(target.app.world)).toEqual(saved);
  expect(sceneIdOf(target.app.world, locker)).toBe("locker");
  for (let step = 0; step < 120; step++) {
    for (const { app, empty, later } of [source, target]) {
      if (step === 35) requestSceneChange(app, empty);
      if (step === 72) requestScene(app.world, later);
      app.step();
      app.frame(0);
    }
    if (step === 0) {
      expect(target.app.presentation.aliveCount).toBe(1);
      expect(sceneEntity(target.app.world, "boat")).toBeDefined();
    }
    expect(target.app.world.stateHash(), "step " + step).toBe(world.stateHash());
  }
  expect(ring.restore(world, 0)).toBe(true);
  expect(world.snapshot()).toEqual(bytes);
  expect(captureWorld(world)).toEqual(saved);
});

test("rolling back a broken wall and its reused slot keeps the same visit and scope", () => {
  const app = buildTestApp(createApp({ ...options, rollback: true }).use(scenesPlugin));
  const { world } = app;
  const layout = dock("locker", "wall");
  provideScenes(app, [layout]);
  const visit = enterScene(app, layout.file);
  const wall = visit.entities.get("wall")!;
  const context = currentSceneContext(app)!;
  const events: string[] = [];
  context.onCleanup(() => events.push("cleanup"));
  onSceneLeave(app, () => events.push("leave"));
  onSceneEnter(app, () => events.push("enter"));
  const ring = new SnapshotRing(world, 2);
  ring.capture(world);
  world.destroyImmediate(wall);
  app.step();
  const broken = captureWorld(world);
  ring.capture(world);
  const replacement = world.spawn();
  expect(entitySlot(replacement)).toBe(entitySlot(wall));
  expect(replacement).not.toBe(wall);
  restoreWorld(world, captureWorld(world));
  expect(currentSceneContext(app)).toBe(context);
  expect(ring.restore(world, 1)).toBe(true);
  expect(world.isAlive(wall)).toBe(false);
  restoreWorld(world, broken);
  expect(currentSceneContext(app)).toBe(context);
  expect(ring.restore(world, 0)).toBe(true);
  expect(world.isActive(wall)).toBe(true);
  expect(sceneEntity(world, "wall")).toBe(wall);
  expect(events).toEqual([]);
  expect(currentSceneContext(app)).toBe(context);
  expect(context.disposed).toBe(false);
});

test("a foreign non-scene entity cannot inherit a destroyed part's identity", () => {
  const create = () => buildTestApp(createApp(options).use(scenesPlugin));
  const source = create();
  const target = create();
  const layout = dock("locker");
  provideScenes(source, [layout]);
  provideScenes(target, [layout]);
  const stranger = source.world.spawn();
  const locker = enterScene(source, layout.file).entities.get("locker")!;
  source.world.destroyImmediate(locker);
  const previous = enterScene(target, layout.file);
  expect(previous.entities.get("locker")).toBe(stranger);
  restoreWorld(target.world, captureWorld(source.world));
  expect(target.world.isActive(stranger)).toBe(true);
  expect(currentSceneContext(target)?.instance?.entities.has("locker")).toBe(false);
  expect(sceneIdOf(target.world, stranger)).toBeUndefined();
});

test("an atomic image in nested union branches cannot be repaired field by field", () => {
  const app = buildTestApp(createApp(options).use(scenesPlugin));
  provideScenes(app, [dock("locker")]);
  enterScene(app, "dock.scene");
  const image = captureWorld(app.world);
  const state = Schema.Union([Schema.Literal("none"), worldSnapshot]);
  const kind = defineSave(
    "checkpoint",
    1,
    Schema.Struct({
      slots: Schema.Array(
        Schema.Union([
          Schema.Struct({ tag: Schema.Literal("empty") }),
          Schema.Struct({ tag: Schema.Literal("run"), state }),
        ]),
      ),
    }),
  );
  const text = writeSave(kind, { slots: [{ tag: "run", state: image }] }, { time: 0 });
  expect(readSave(kind, text).status).toBe("ok");
  for (const nested of [false, true]) {
    const parsed = JSON.parse(text);
    const snapshot = parsed.body.data.slots[0].state;
    const field = nested ? snapshot.scenes.targets[0] : snapshot;
    field.extra = 1;
    expect(readSave(kind, JSON.stringify(parsed)).status).toBe("unreadable");
  }
  const sibling = JSON.parse(text);
  sibling.body.data.slots[0].extra = 1;
  expect(readSave(kind, JSON.stringify(sibling)).status).toBe("repaired");
});
