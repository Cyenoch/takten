import { expect, test } from "bun:test";

import {
  defineComponent,
  defineRawResource,
  eid,
  u32,
  type EntityId,
  type World,
} from "@takten/ecs";
import { createAssets } from "@takten/assets";
import { createApp, type App } from "@takten/core";
import { buildTestApp, runTest } from "@takten/core/testing";
import { hashString } from "@takten/math";
import { ReplayPlayer, createRecorder, replayPlugin, type Recorder } from "@takten/replay";
import {
  ChildOf,
  GlobalTransform2D,
  Transform2D,
  addTransform,
  transformPlugin,
} from "@takten/transform";
import { Effect } from "effect";

import { ComponentRegistry, buildScene, parseDocument } from "./index";
import {
  KeepOnSceneSwitch,
  SceneInput,
  SceneMember,
  currentScene,
  enterScene,
  loadPrefab,
  provideScenes,
  providedScene,
  requestScene,
  requestSceneChange,
  sceneEntity,
  sceneIdOf,
  sceneAssets,
  scenesPlugin,
  spawnPrefab,
  type ResolveAsset,
  type SceneInstance,
} from "./runtime";

const Input = defineRawResource("TestInput", 4);
/** Texts in the state, like those of `@takten/text`. */
const Texts = defineRawResource("Texts", 64);
const Look = defineComponent("Look", { picture: u32(0), sound: u32(0), frames: u32(0) });
const Sign = defineComponent("Sign", { text: u32(0) });
const Walker = defineComponent("Walker", { to: eid() });
const registry = new ComponentRegistry()
  .register(Transform2D)
  .register(KeepOnSceneSwitch)
  .register(Walker)
  .register(Sign, { fields: { text: { asset: "string" } } })
  .register(Look, {
    fields: {
      picture: { asset: "texture", inSteps: false },
      sound: { asset: "sound", inSteps: false },
      frames: { asset: "sequence", inSteps: false },
    },
  });

const HALL = "hall.scene";
const CAVE = "cave.scene";
const BAT = "bat.prefab";
const files = {
  [HALL]: {
    entities: {
      door: { Transform2D: { x: 60 }, Look: { picture: "door.png", sound: "creak.mp3" } },
      hero: { Transform2D: {}, KeepOnSceneSwitch: {}, Walker: { to: "door" } },
      lamp: { parent: "hero", Transform2D: { y: -8 }, Look: { picture: "lamp.png" } },
    },
  },
  [CAVE]: {
    entities: {
      exit: { Transform2D: { x: 90 }, Look: { picture: "door.png" } },
      sign: { Transform2D: { x: 5 }, Sign: { text: "Mind the bats" } },
      water: { Look: { frames: "water" } },
    },
  },
  [BAT]: { root: "bat", entities: { bat: { Transform2D: {}, Look: { picture: "bat.png" } } } },
};
const documents = new Map(
  Object.entries(files).map(([file, raw]) => [
    file,
    parseDocument(JSON.stringify(raw), file, registry),
  ]),
);
const built = (file: string) => buildScene(file, { documents, registry });

function pinText(world: World, text: string): number {
  const words = new Uint32Array(
    world.rawResource(Texts).buffer,
    world.rawResource(Texts).byteOffset,
    16,
  );
  const hash = hashString(text);
  const free = words.findIndex((word, i) => i % 2 === 0 && (word === 0 || word === hash));
  words[free] = hash;
  words[free + 1] = world.tick;
  return hash;
}

/** A hero walks to the right and spawns bats; input 1 asks for the cave, 2 for the hall. */
function start(recorder?: Recorder): { app: App; hall: SceneInstance } {
  const b = createApp({ maxEntities: 64, seed: 5, rollback: true })
    .use(scenesPlugin)
    .use(transformPlugin)
    .use(replayPlugin)
    .component(Look, Sign, Walker)
    .resource(Input, Texts);
  b.beforeStep("input.sample", ({ world }) => (app) => {
    world.rawResource(Input)[0] = { 20: 1, 40: 2, 41: 1, 60: 1 }[app.stepIndex] ?? 0;
  });
  if (recorder) b.use(recorder.plugin);
  const bat = built(BAT);
  b.system("update", "play", (app) => {
    const { world } = app;
    const prefab = loadPrefab(bat, {
      components: app.components,
      relations: app.relations,
      resolveAsset: () => 9,
    });
    const walkers = world.query(Walker, Transform2D);
    return () => {
      const asked = world.rawResource(Input)[0];
      if (asked === 1) requestScene(world, CAVE);
      if (asked === 2) requestScene(world, HALL);
      walkers.each((_, __, t) => void (t.x += 1 + world.rng.nextFloat()));
      if (app.stepIndex % 7 === 0)
        spawnPrefab(app, prefab, { bat: { Transform2D: { x: app.stepIndex } } });
    };
  });
  const app = buildTestApp(b);
  const resolveAsset: ResolveAsset = (kind, path) =>
    kind === "string" ? pinText(app.world, path) : hashString(path);
  provideScenes(app, [built(HALL), built(CAVE)], { resolveAsset });
  return { app, hall: enterScene(app.world, HALL) };
}
const game = (recorder?: Recorder): App => start(recorder).app;

test("a game-owned prefab matches incremental spawn in a deterministic step", () => {
  const Score = defineComponent("Score", { points: u32(0) }, { storage: "sparse", capacity: 8 });
  const Reward = defineComponent("Reward", { value: u32(0) });
  const file = "reward.prefab";
  const registry = new ComponentRegistry().register(Score).register(Reward);
  const doc = parseDocument(
    JSON.stringify({
      root: "z",
      entities: {
        a: { parent: "z", Score: { points: 10 } },
        z: { Reward: { value: 5 }, Score: { points: 20 } },
      },
    }),
    file,
    registry,
  );
  const data = buildScene(file, { documents: new Map([[file, doc]]), registry });
  const play = (mode: "incremental" | "game-owned" | "scene-owned") => {
    let parts: readonly EntityId[] = [];
    const app = buildTestApp(
      createApp({ maxEntities: 8, rollback: true })
        .use(scenesPlugin)
        .component(Score, Reward)
        .system("update", "spawn-reward", (app) => {
          const { commands } = app.world;
          const prefab = loadPrefab(data, {
            components: app.components,
            relations: app.relations,
            resolveAsset: () => 0,
          });
          return () => {
            if (mode === "incremental") {
              const a = commands.spawn();
              const z = commands.spawn();
              commands.add(a, Score, { points: 10 });
              commands.add(z, Reward, { value: 5 });
              commands.add(z, Score, { points: 30 });
              commands.relate(a, ChildOf, z);

              parts = [a, z];
            } else {
              const { root, entities } = spawnPrefab(
                app,
                prefab,
                { z: { Score: { points: 30 } } },
                undefined,
                {
                  ownership: mode === "scene-owned" ? "scene" : "caller",
                },
              );
              parts = [entities.get("a")!, root];
            }
          };
        }),
    );
    const { world } = app;
    const retired = world.spawn();
    const earlier = world.spawn();
    world.add(earlier, Score, { points: 1 });
    world.destroyImmediate(retired);
    app.step();
    const scores: [EntityId, number][] = [];
    world.query(Score).each((id, score) => scores.push([id, score.points]));
    return {
      parts,
      scores,
      hash: world.stateHash(),
      members: parts.filter((id) => world.has(id, SceneMember)),
    };
  };
  expect(play("game-owned")).toEqual(play("incremental"));
  expect(play("scene-owned").members).toHaveLength(2);
});

test("a switch happens at the start of the next step, and only what is kept stays", () => {
  const { app, hall } = start();
  const { world } = app;
  const [hero, lamp, door] = ["hero", "lamp", "door"].map((id) => hall.entities.get(id)!);
  app.stepN(20);
  app.step();
  expect(currentScene(world)).toEqual({ file: HALL, switches: 1 });
  expect(world.query(Sign).count()).toBe(0);
  const { x } = world.get(hero!, Transform2D);

  app.step();
  expect(currentScene(world)).toEqual({ file: CAVE, switches: 2 });
  // The hero with what it carries and the cave, but neither the door nor the bats of the hall.
  expect(world.aliveCount).toBe(2 + built(CAVE).entities.length + 1);
  expect([hero, lamp, door].map((e) => world.isAlive(e!))).toEqual([true, true, false]);
  expect(world.get(hero!, Transform2D).x).toBeGreaterThan(x);
  expect(world.isAlive(world.get(hero!, Walker).to)).toBe(false);
  expect(world.get(lamp!, GlobalTransform2D).tx).toBe(world.get(hero!, Transform2D).x);
});

test("only scene-owned entities go on switch; caller-owned and persistent entities stay", () => {
  const { app, hall } = start();
  const { world } = app;
  const bullet = world.spawn();
  addTransform(world, bullet, { x: 3 });
  world.addTag(bullet, SceneMember);
  const callerHud = world.spawn();
  addTransform(world, callerHud, { x: 10 });
  const sword = world.spawn();
  addTransform(world, sword);
  world.relate(sword, ChildOf, hall.entities.get("hero")!);
  const score = world.spawn();
  world.add(score, Sign, { text: 7 });
  const alive = () => [bullet, callerHud, sword, score].map((e) => world.isAlive(e));

  const cave = enterScene(world, CAVE);
  expect(alive()).toEqual([false, true, true, true]);
  expect(world.getTarget(sword, ChildOf)).toBe(hall.entities.get("hero")!);

  // An entity of a scene goes with it, also without a transform; caller-owned entities stay.
  enterScene(world, HALL);
  expect(world.isAlive(cave.entities.get("water")!)).toBe(false);
  expect(alive()).toEqual([false, true, true, true]);
});

test("caller-owned entities spawned before the first scene survive subsequent scene switches", () => {
  const app = buildTestApp(
    createApp().use(scenesPlugin).use(transformPlugin).component(Look, Sign, Walker),
  );
  const camera = app.world.spawn();
  addTransform(app.world, camera);
  provideScenes(app, [built(HALL), built(CAVE)], { resolveAsset: () => 0 });
  enterScene(app.world, HALL);
  expect(app.world.isAlive(camera)).toBe(true);
  enterScene(app.world, CAVE);
  expect(app.world.isAlive(camera)).toBe(true);
});

test("a recording with switches replays, also from a snapshot between request and switch", () => {
  const same = { inputs: [Input], contentHash: "c", codeHash: "c" };
  const recorder = createRecorder(same);
  const live = game(recorder);
  const snapshots = new Map<number, Uint8Array>();
  for (let step = 0; step < 100; step++) {
    live.step();
    snapshots.set(step + 1, live.world.snapshot());
  }
  expect(currentScene(live.world)).toEqual({ file: CAVE, switches: 5 });
  const recording = recorder.recording();
  expect(new ReplayPlayer(game(), recording, same).run()).toBeNull();

  // Another App, which has never seen the cave: what the scene needs of the World has to come with the switch.
  for (const start of [10, 20, 21, 22, 41, 42, 61]) {
    const app = game();
    app.world.restore(snapshots.get(start)!);
    for (let step = start; step < 100; step++) {
      app.step();
      expect(app.world.stateHash(), `from ${start}, step ${step}`).toBe(
        recording.steps[step]!.hash,
      );
    }
  }
  // Back in the same one, which has.
  live.world.restore(snapshots.get(21)!);
  for (let step = 21; step < 100; step++) {
    live.step();
    expect(live.world.stateHash()).toBe(recording.steps[step]!.hash);
  }
});

test("what cannot work is an error that says so", () => {
  const app = game();
  expect(() => requestScene(app.world, "attic.scene")).toThrow("attic.scene was not provided");

  const { app: other, hall } = start();
  const key = other.world.spawn();
  other.world.relate(key, ChildOf, hall.entities.get("door")!);
  other.world.addTag(key, KeepOnSceneSwitch);
  requestScene(other.world, CAVE);
  expect(() => other.step()).toThrow(`entity ${key} has KeepOnSceneSwitch`);
});

test("a scene can be requested once it is loaded, and until then the error says what is missing", () => {
  const { app } = start();
  const { world } = app;
  const options = { resolveAsset: () => 0, notLoaded: new Map([[CAVE, "load the cave first"]]) };
  const add = provideScenes(app, [built(HALL)], options);
  requestScene(world, HALL);
  expect(() => requestScene(world, CAVE)).toThrow(`${CAVE}: load the cave first`);
  app.step();
  expect(currentScene(world)).toEqual({ file: HALL, switches: 2 });

  expect(() => providedScene(world, CAVE)).toThrow("load the cave first");
  add(built(CAVE));
  expect(providedScene(world, CAVE)).toEqual(built(CAVE));
  requestScene(world, CAVE);
  app.step();
  expect(currentScene(world).file).toBe(CAVE);
});

test("entities are found by their id in the scene, after switches and in a restored World", () => {
  const { app, hall } = start();
  const { world } = app;
  const hero = hall.entities.get("hero")!;
  const door = hall.entities.get("door")!;
  expect(sceneEntity(world, "door")).toBe(door);
  expect(sceneIdOf(world, door)).toBe("door");

  // What is kept keeps its name; what the new scene has in the slot of something old has its own.
  const cave = enterScene(world, CAVE);
  expect(sceneEntity(world, "hero")).toBe(hero);
  expect(sceneEntity(world, "door")).toBeUndefined();
  expect(sceneEntity(world, "exit")).toBe(cave.entities.get("exit")!);
  for (const [id, entity] of cave.entities) expect(sceneIdOf(world, entity)).toBe(id);

  const again = enterScene(world, HALL);
  expect(world.isAlive(hero)).toBe(true);
  expect(sceneEntity(world, "hero")).toBe(again.entities.get("hero")!);
  expect(sceneIdOf(world, hero)).toBe("hero");
  expect(sceneIdOf(world, world.spawn())).toBeUndefined();

  const other = game().world;
  other.restore(world.snapshot());
  expect(sceneEntity(other, "door")).toBe(again.entities.get("door")!);
  other.destroyImmediate(again.entities.get("door")!);
  expect(sceneEntity(other, "door")).toBeUndefined();
  other.destroyImmediate(again.entities.get("hero")!);
  expect(sceneEntity(other, "hero")).toBe(hero);
});

test("the asset list of two rooms is what they load when they run", async () => {
  const requested: string[] = [];
  await runTest(
    Effect.gen(function* () {
      const assets = yield* createAssets;
      for (const kind of ["texture", "sound"]) {
        assets.setLoader(kind, {
          load: (path) => Effect.sync(() => void requested.push(`${kind} ${path}`)),
          unload: () => {},
        });
      }
      const frames = ["water1.png", "water2.png"];
      const app = game();
      const prefab = built(BAT);
      const scenes = [built(HALL), built(CAVE), prefab];
      const list = sceneAssets(scenes, ({ asset }) => {
        if (asset === "string") return [];
        return asset === "sequence"
          ? frames.map((path) => ({ asset: "texture", path }))
          : undefined;
      }).map(({ asset, path }) => `${asset} ${path}`);

      const resolveAsset: ResolveAsset = (kind, path) => {
        if (kind === "string") return pinText(app.world, path);
        return kind === "sequence"
          ? assets.defineSequence(path, frames)
          : assets.byPath(kind, path);
      };
      provideScenes(app, scenes, { resolveAsset });
      for (const file of [HALL, CAVE]) enterScene(app.world, file);
      loadPrefab(prefab, { components: app.components, relations: app.relations, resolveAsset });
      yield* assets.whenLoaded();
      expect(list).toEqual(requested.sort());
      expect(sceneAssets([built(CAVE)]).map(({ path }) => path)).toEqual([
        "water",
        "Mind the bats",
        "door.png",
      ]);
    }),
  );
});

test("ReplayPlayer auto-disables scenes.sample so live requestSceneChange() cannot corrupt non-scrub replay", () => {
  const inputs = [Input, SceneInput];
  const makeApp = (recorder?: Recorder) => {
    const app = game(recorder);
    provideScenes(app, [built(HALL), built(CAVE)], { resolveAsset: () => 0 });
    enterScene(app.world, HALL);
    return app;
  };

  const recorder = createRecorder({ inputs, contentHash: "c", codeHash: "k" });
  const recorded = makeApp(recorder);
  recorded.stepN(4);
  expect(currentScene(recorded.world).file).toBe(HALL);

  const replayed = makeApp();
  const player = new ReplayPlayer(replayed, recorder.recording(), {
    inputs,
    contentHash: "c",
    codeHash: "k",
  });

  // Trigger a live host/UI transition during non-scrub replay: scenes.sample is disabled so it must not overwrite SceneInput.
  requestSceneChange(replayed.world, CAVE);
  expect(player.run({ stopAtDivergence: true })).toBeNull();
  expect(currentScene(replayed.world).file).toBe(HALL);
  expect(replayed.world.stateHash()).toBe(recorded.world.stateHash());
});
