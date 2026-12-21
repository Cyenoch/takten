import { expect, test } from "bun:test";
import { createWorld, defineComponent, fixedArray, u32, type EntityId } from "@takten/ecs";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import {
  compilePrefab,
  ComponentRegistry,
  isPersistent,
  isSceneOwned,
  parseDocument,
  preparePrefabSpawn,
  spawnPrefabPart,
} from "./index";
import { SceneMember, scenesPlugin } from "./runtime";

const Score = defineComponent(
  "Score",
  { points: u32(), bonus: u32() },
  { storage: "sparse", capacity: 8 },
);
const Trail = defineComponent("Trail", { colors: fixedArray(u32(9), 2) });
const components = [Score, Trail];
const registry = new ComponentRegistry().register(Score).register(Trail);
const file = "reward.prefab";
const source = { root: "reward", entities: { reward: { Score: { bonus: 5 }, Trail: {} } } };
const prefab = compilePrefab(file, {
  documents: new Map([[file, parseDocument(JSON.stringify(source), file, registry)]]),
  registry,
  resolveAsset: () => 0,
});

test("prepared spawns capture reused overrides and preserve incremental add order", () => {
  function run(prepared: boolean) {
    const world = createWorld({ maxEntities: 8, components });
    const retired = world.spawn();
    const earlier = world.spawn();
    world.add(earlier, Score, { points: 1 });
    world.destroyImmediate(retired);
    const overrides = { reward: { Score: { points: 0 }, Trail: { colors: [0] } } };
    const spawn = prepared
      ? preparePrefabSpawn({ world }, prefab, overrides, { ownership: "caller" })
      : () => {
          const id = world.commands.spawn();
          world.commands.add(id, Score, { points: overrides.reward.Score.points, bonus: 5 });
          world.commands.add(id, Trail, { colors: [...overrides.reward.Trail.colors] });
          return id;
        };
    const observed: [EntityId, number, number][] = [];
    const trails: [EntityId, number, number][] = [];
    world.onAdd(Score, (w, id) => {
      const { points, bonus } = w.get(id, Score);
      observed.push([id, points, bonus]);
    });
    world.onAdd(Trail, (w, id) => {
      const { colors } = w.get(id, Trail);
      trails.push([id, colors[0]!, colors[1]!]);
    });
    overrides.reward.Score.points = 11;
    overrides.reward.Trail.colors[0] = 4;
    const first = spawn();
    overrides.reward.Score.points = 22;
    overrides.reward.Trail.colors[0] = 7;
    const second = spawn();
    expect(observed).toHaveLength(0);
    world.flush();
    const order: EntityId[] = [];
    world.query(Score).each((id) => order.push(id));
    return { ids: [first, second], observed, trails, order, hash: world.stateHash() };
  }
  expect(run(true)).toEqual(run(false));
});

test("prepared spawns honor scene membership and check fields before reserving entities", () => {
  const { world } = buildTestApp(
    createApp({ maxEntities: 8 })
      .use(scenesPlugin)
      .component(...components),
  );
  expect(() => preparePrefabSpawn({ world }, prefab, { reward: { Score: { point: 1 } } })).toThrow(
    /reward\.prefab.*Score has no field "point"/,
  );
  expect(world.aliveCount).toBe(0);
  const sceneOwned = preparePrefabSpawn({ world }, prefab)();
  const gameOwned = preparePrefabSpawn({ world }, prefab, undefined, { ownership: "caller" })();
  world.flush();
  expect(world.has(sceneOwned, SceneMember)).toBe(true);
  expect(world.has(gameOwned, SceneMember)).toBe(false);
});

test("prepared spawns reject replacing component inputs or selecting another field in development", () => {
  const world = createWorld({ maxEntities: 8, components });
  const overrides: { reward: { Score: { points: number; bonus?: number } } } = {
    reward: { Score: { points: 0 } },
  };
  const first = overrides.reward.Score;
  const spawn = preparePrefabSpawn({ world }, prefab, overrides);
  overrides.reward.Score = { points: 10 };
  expect(spawn).toThrow(/reward\.prefab.*override layout.*reward\.Score/);
  overrides.reward.Score = first;
  first.bonus = 7;
  expect(spawn).toThrow(/reward\.prefab.*override layout.*reward\.Score/);
  expect(world.aliveCount).toBe(0);
});

test("prepared spawns record queued ownership so pre-flush spawnPrefabPart inherits scene/persistent ownership in O(1)", () => {
  const partFile = "kit.prefab";
  const partSource = {
    root: "kit",
    entities: {
      kit: { Score: { bonus: 1 } },
      gem: { parent: "kit", Score: { points: 7 } },
    },
  };
  const kitPrefab = compilePrefab(partFile, {
    documents: new Map([[partFile, parseDocument(JSON.stringify(partSource), partFile, registry)]]),
    registry,
    resolveAsset: () => 0,
  });

  const app = buildTestApp(
    createApp({ maxEntities: 64 })
      .use(scenesPlugin)
      .component(...components),
  );
  const { world } = app;

  const spawnSceneRoot = preparePrefabSpawn(app, prefab, undefined, { ownership: "scene" });
  const spawnPersistentRoot = preparePrefabSpawn(app, prefab, undefined, {
    ownership: "persistent",
  });
  const spawnCallerRoot = preparePrefabSpawn(app, prefab, undefined, { ownership: "caller" });

  // Spawn roots and immediately attach prefab parts BEFORE world.flush().
  const sceneRoot = spawnSceneRoot();
  const persistentRoot = spawnPersistentRoot();
  const callerRoot = spawnCallerRoot();

  const underScene = spawnPrefabPart(app, kitPrefab, "gem", undefined, sceneRoot);
  const underPersistent = spawnPrefabPart(app, kitPrefab, "gem", undefined, persistentRoot);
  const underCaller = spawnPrefabPart(app, kitPrefab, "gem", undefined, callerRoot);

  world.flush();

  expect(isSceneOwned(world, sceneRoot)).toBe(true);
  expect(isSceneOwned(world, underScene.root)).toBe(true);
  expect(isPersistent(world, persistentRoot)).toBe(true);
  expect(isPersistent(world, underPersistent.root)).toBe(true);
  expect(isSceneOwned(world, callerRoot)).toBe(false);
  expect(isSceneOwned(world, underCaller.root)).toBe(false);
  expect(isPersistent(world, underCaller.root)).toBe(false);
});
