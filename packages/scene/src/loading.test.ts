import { expect, spyOn, test } from "bun:test";

import { defineComponent, defineRawResource, u32 } from "@takten/ecs";
import { Assets, assetsPlugin } from "@takten/assets";
import { ROLLBACK_WINDOW, createApp } from "@takten/core";
import { buildTestApp, runTest } from "@takten/core/testing";
import { Transform2D, transformPlugin } from "@takten/transform";
import { Deferred, Effect, Fiber } from "effect";

import { ComponentRegistry, buildScene, compilePrefab, parseDocument } from "./index";
import {
  KeepOnSceneSwitch,
  currentScene,
  enterScene,
  loadPrefab,
  missingInSteps,
  preparePrefabSpawn,
  prepareScene,
  prepareSceneAssets,
  provideScenes,
  requestScene,
  scenesPlugin,
  spawnPrefab,
} from "./runtime";

const Input = defineRawResource("TestInput", 4);
const Look = defineComponent("Look", { picture: u32(0) });
const Ground = defineComponent("Ground", { map: u32(0) });
/** Systems read its effect; that of `Smoke`, a file of the same kind, is only seen. */
const Spell = defineComponent("Spell", { effect: u32(0) });
const Smoke = defineComponent("Smoke", { effect: u32(0) });
const registry = new ComponentRegistry()
  .register(Transform2D)
  .register(KeepOnSceneSwitch)
  .register(Look, { fields: { picture: { asset: "texture", inSteps: false } } })
  .register(Ground, { fields: { map: { asset: "map", inSteps: true } } })
  .register(Spell, { fields: { effect: { asset: "effect", inSteps: true } } })
  .register(Smoke, { fields: { effect: { asset: "effect", inSteps: false } } });

const HALL = "hall.scene";
const CAVE = "cave.scene";
const MINE = "mine.scene";
const FOREST = "forest.scene";
const TOWER = "tower.scene";
const BAT = "bat.prefab";
const SIGN = "sign.prefab";
const look = (picture: string) => ({ Transform2D: {}, Look: { picture } });
const files = {
  [HALL]: {
    entities: {
      door: look("door.png"),
      fire: look("fire.png"),
      hero: { Transform2D: {}, KeepOnSceneSwitch: {} },
      lamp: { parent: "hero", ...look("lamp.png") },
    },
  },
  [CAVE]: { entities: { exit: look("door.png"), water: look("water.png") } },
  [MINE]: { entities: { ground: { Ground: { map: "mine.map" } } } },
  [FOREST]: { entities: { fog: { Smoke: { effect: "fog.effect" } } } },
  [TOWER]: {
    entities: {
      fog: { Smoke: { effect: "fog.effect" } },
      mage: { Spell: { effect: "fog.effect" } },
    },
  },
  [BAT]: { root: "bat", entities: { bat: look("bat.png") } },
  [SIGN]: { root: "sign", entities: { sign: { Look: { picture: "bat.png" } } } },
};
const documents = new Map(
  Object.entries(files).map(([file, raw]) => [
    file,
    parseDocument(JSON.stringify(raw), file, registry),
  ]),
);
const built = (file: string) => buildScene(file, { documents, registry });

/** A game in the hall that nobody draws, so only what is asked to stay stays. Input 1 asks for the cave, 2 for the mine. */
async function start(broken: readonly string[] = [], kinds = ["map", "effect"]) {
  const app = buildTestApp(
    createApp({ maxEntities: 64, rollback: true })
      .use(scenesPlugin)
      .use(transformPlugin)
      .use(assetsPlugin)
      .component(Look, Ground, Spell, Smoke)
      .resource(Input)
      .system("update", "play", ({ world }) => () => {
        const asked = world.readRawResource(Input)[0];
        if (asked === 1) requestScene(world, CAVE);
        if (asked === 2) requestScene(world, MINE);
        world.rawResource(Input)[0] = 0;
      }),
  );
  const { world } = app;
  const assets = app.get(Assets);
  const there = new Set<string>();
  assets.setLoader("texture", {
    load: (path) =>
      broken.includes(path)
        ? Effect.fail(new Error(`no file ${path}`))
        : Effect.sync(() => {
            there.add(path);
            return path;
          }),
    unload: (path: string) => void there.delete(path),
    inUse: () => false,
  });
  for (const kind of kinds) {
    assets.setLoader(kind, {
      load: (path) =>
        broken.includes(path)
          ? Effect.fail(new Error(`no file ${path}`))
          : Effect.sync(() => {
              there.add(path);
              return path;
            }),
      unload() {},
    });
  }
  provideScenes(app, [HALL, CAVE, MINE, FOREST, TOWER].map(built), { resolveAsset: assets.byPath });
  enterScene(world, HALL);
  await runTest(assets.whenLoaded());
  const frames = async (count: number) => {
    for (let i = 0; i < count; i++) {
      app.frame(app.stepDt);
      await Bun.sleep(0);
    }
  };
  await frames(1);
  const ask = (what = 1) => void (world.rawResource(Input)[0] = what);
  return { app, world, frames, ask, loaded: () => [...there].sort() };
}

test("a prepared scene has its files, and those of what code spawns, before the switch", async () => {
  const { app, world, loaded } = await start();
  const before = world.stateHash();
  await runTest(prepareScene(app, CAVE, [built(BAT)]));
  expect(loaded()).toEqual(["bat.png", "door.png", "fire.png", "lamp.png", "water.png"]);
  expect(world.stateHash()).toBe(before);

  const other = await start(["water.png"]);
  const failed = runTest(prepareScene(other.app, CAVE));
  await expect(failed).rejects.toThrow(/cave\.scene cannot be prepared: .*water\.png/);
});

test("standalone scene and prefab preparation loads only their assets and dependencies", async () => {
  const app = buildTestApp(createApp({ presentationEntities: 8 }).use(assetsPlugin));
  const assets = app.get(Assets);
  const loaded: string[] = [];
  assets.setLoader("texture", {
    load: (path) => Effect.sync(() => loaded.push(path)),
    unload() {},
  });
  assets.setLoader("map", {
    load: (path, needs) =>
      Effect.sync(() => {
        needs(() => assets.texture("ground.png"));
        loaded.push(path);
      }),
    unload() {},
  });

  const before = app.world.stateHash();
  await runTest(prepareSceneAssets(app, [built(MINE), built(BAT)]));
  expect(loaded.sort()).toEqual(["bat.png", "ground.png", "mine.map"]);
  expect(app.world.stateHash()).toBe(before);
  expect(app.presentation.aliveCount).toBe(0);
});

test("dev prefab spawn names unprepared assets before reserving entities", async () => {
  const app = buildTestApp(
    createApp({ maxEntities: 16, presentationEntities: 16 })
      .use(assetsPlugin)
      .use(transformPlugin)
      .component(Look),
  );
  const assets = app.get(Assets);
  const ready = Deferred.makeUnsafe<string>();
  assets.setLoader("texture", { load: () => Deferred.await(ready), unload() {} });
  const data = built(BAT);
  const prefab = loadPrefab(data, {
    components: app.components,
    relations: app.relations,
    resolveAsset: assets.byPath,
  });
  const sign = built(SIGN);
  const spawnSign = preparePrefabSpawn(
    { world: app.presentation },
    compilePrefab(SIGN, {
      documents,
      registry,
      resolveAsset: assets.byPath,
    }),
  );

  expect(() => spawnPrefab(app, prefab)).toThrow(/bat\.prefab.*bat\.png.*prepareSceneAssets/);
  expect(() => spawnPrefab({ world: app.world }, prefab)).toThrow(/bat\.prefab.*bat\.png/);
  expect(() => spawnPrefab({ world: app.presentation }, prefab)).toThrow(/bat\.prefab.*bat\.png/);
  expect(spawnSign).toThrow(/sign\.prefab.*bat\.png/);
  app.world.flush();
  expect(app.world.aliveCount).toBe(0);
  expect(app.presentation.aliveCount).toBe(0);

  await runTest(Deferred.succeed(ready, "bat"));
  await runTest(prepareSceneAssets(app, [data, sign]));
  const { root } = spawnPrefab({ world: app.world }, prefab);
  app.world.flush();
  expect(app.world.getField(root, Look, "picture")).toBe(assets.byPath("texture", "bat.png"));
  const signId = spawnSign();
  app.presentation.flush();
  expect(app.presentation.getField(signId, Look, "picture")).toBe(
    assets.byPath("texture", "bat.png"),
  );
});

test("files of the old scene go once no rollback can undo the switch, except what is still needed", async () => {
  const { app, world, frames, ask, loaded } = await start();
  await runTest(prepareScene(app, CAVE, [built(BAT)]));
  ask();
  await frames(ROLLBACK_WINDOW);
  expect(currentScene(world).file).toBe(CAVE);
  expect(loaded()).toContain("fire.png");
  await frames(10);
  // The door is in both scenes, the lamp came along with the hero, and bats are spawned later.
  expect(loaded()).toEqual(["bat.png", "door.png", "lamp.png", "water.png"]);
});

test("when a rollback undoes the switch, the old scene keeps its files", async () => {
  const { app, world, frames, ask, loaded } = await start();
  await runTest(prepareScene(app, CAVE));
  const snapshot = world.snapshot();
  ask();
  await frames(ROLLBACK_WINDOW - 5);
  expect(currentScene(world).file).toBe(CAVE);
  world.restore(snapshot);
  await frames(3 * ROLLBACK_WINDOW);
  expect(currentScene(world).file).toBe(HALL);
  expect(loaded()).toEqual(["door.png", "fire.png", "lamp.png"]);
});

test("entering a scene again loads what was freed, also what code spawns there", async () => {
  const { app, world, frames, ask, loaded } = await start();
  await runTest(prepareScene(app, CAVE, [built(BAT)]));
  ask();
  await frames(2);
  requestScene(world, HALL);
  await frames(2 * ROLLBACK_WINDOW);
  expect(loaded()).toEqual(["door.png", "fire.png", "lamp.png"]);
  ask();
  await frames(5);
  expect(loaded()).toEqual(["bat.png", "door.png", "fire.png", "lamp.png", "water.png"]);
});

test("a switch without a file that steps read throws and leaves the old scene whole", async () => {
  const { app, world, ask } = await start();
  const assets = app.get(Assets);
  const map = assets.declare("map", "mine.map");
  expect(missingInSteps(app, MINE).map((asset) => asset.path)).toEqual(["mine.map"]);
  expect(assets.status(map).state).toBe("released");
  const entities = world.aliveCount;
  ask(2);
  app.step();
  expect(() => app.step()).toThrow(
    /cannot switch to mine\.scene without "mine\.map" \(it is still loading\); await prepareScene/,
  );
  expect(currentScene(world).file).toBe(HALL);
  expect(world.aliveCount).toBe(entities);
  expect(assets.status(map).state).toBe("released");

  const prepared = await start();
  await runTest(prepareScene(prepared.app, MINE));
  prepared.ask(2);
  prepared.app.stepN(2);
  expect(currentScene(prepared.world).file).toBe(MINE);
});

test("a file that is only seen does not hold up a switch, unless steps read it for another component", async () => {
  const seen = await start();
  requestScene(seen.world, FOREST);
  seen.app.step();
  expect(currentScene(seen.world).file).toBe(FOREST);

  const read = await start();
  requestScene(read.world, TOWER);
  expect(() => read.app.step()).toThrow(/cannot switch to tower\.scene without "fog\.effect"/);
});

test("only a broken file that steps read is missing in steps, and a wrong scene name is an error", async () => {
  const { app } = await start(["water.png", "mine.map"]);
  for (const scene of [CAVE, MINE]) await runTest(prepareScene(app, scene).pipe(Effect.ignore));
  expect(missingInSteps(app, CAVE)).toEqual([]);
  expect(missingInSteps(app, MINE)).toEqual([
    { path: "mine.map", reason: expect.stringContaining("no file mine.map") },
  ]);
  expect(() => missingInSteps(app, "cav.scene")).toThrow("cav.scene was not provided");
});

test("after a switch the log names a file that no plugin loads, with its scene", async () => {
  const { world, frames } = await start([], ["map"]);
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    requestScene(world, FOREST);
    await frames(2);
    expect(currentScene(world).file).toBe(FOREST);
    expect(errors).toHaveBeenCalledTimes(1);
    const text = Bun.inspect(errors.mock.calls[0]);
    for (const part of [FOREST, "fog.effect", "no backend loads assets of kind"]) {
      expect(text).toContain(part);
    }
  } finally {
    errors.mockRestore();
  }
});

test("a scene that was prepared keeps its files until the next switch, also right after it was left", async () => {
  const { app, world, frames, loaded } = await start();
  await runTest(prepareScene(app, CAVE));
  requestScene(world, CAVE);
  await frames(2);
  await runTest(prepareScene(app, HALL));
  await frames(3 * ROLLBACK_WINDOW);
  expect(loaded()).toEqual(["door.png", "fire.png", "lamp.png", "water.png"]);
  // It leads elsewhere, so nothing needs the hall any more.
  requestScene(world, FOREST);
  await frames(2 * ROLLBACK_WINDOW);
  expect(loaded()).toEqual(["fog.effect", "lamp.png"]);
});

test("the first scene can be prepared from startup before the scenes are provided", async () => {
  let fiber!: Fiber.Fiber<void, unknown>;
  const app = buildTestApp(
    createApp({ maxEntities: 16 })
      .use(scenesPlugin)
      .use(transformPlugin)
      .use(assetsPlugin)
      .component(Look, KeepOnSceneSwitch)
      .startup((a) => {
        fiber = a.fork(prepareScene(a, CAVE));
      }),
  );
  const loaded: string[] = [];
  const { byPath, setLoader } = app.get(Assets);
  setLoader("texture", {
    load: (path) => Effect.sync(() => void loaded.push(path)),
    unload() {},
  });
  provideScenes(app, [built(CAVE)], { resolveAsset: byPath });
  await runTest(Fiber.join(fiber));
  expect(loaded.sort()).toEqual(["door.png", "water.png"]);
});

test("R-9: Editor Play asset pinning keeps Scene A textures resident across 80+ steps in Scene B for 0-reload scrubbing, while respecting the byte budget", async () => {
  const { app, world, frames, ask, loaded } = await start();
  const unpin = app.pinSceneAssets();

  await runTest(prepareScene(app, CAVE));
  const snapHall = world.snapshot();
  const stepHall = app.stepIndex;

  // Switch from HALL (Scene A) to CAVE (Scene B) and run 80 steps (> ROLLBACK_WINDOW = 40).
  ask(1);
  await frames(80);
  expect(currentScene(world).file).toBe(CAVE);
  // Scene A's exclusive "fire.png" remains pinned in memory!
  expect(loaded()).toContain("fire.png");

  // Scrub back to Scene A: "fire.png" is immediately present with zero unload/reload flicker.
  const prevStep = app.stepIndex;
  world.restore(snapHall);
  app.setExecutionPhase("paused_idle");
  app.notifyTimelineSeek(stepHall - prevStep);
  app.frame(app.stepDt);
  expect(currentScene(world).file).toBe(HALL);
  expect(loaded()).toContain("fire.png");

  // Resume play, switch to CAVE again for 80 steps, then unpin -> old scene textures release cleanly on next frame.
  app.setExecutionPhase("playing");
  ask(1);
  await frames(80);
  expect(loaded()).toContain("fire.png");
  unpin();
  await frames(2);
  expect(loaded()).toEqual(["door.png", "lamp.png", "water.png"]);
});
