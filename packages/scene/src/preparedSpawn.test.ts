import { expect, test } from "bun:test";
import { createWorld, defineComponent, fixedArray, u32, type EntityId } from "@takten/ecs";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { compilePrefab, ComponentRegistry, parseDocument, preparePrefabSpawn } from "./index";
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
      ? preparePrefabSpawn({ world }, prefab, overrides, { sceneMember: false })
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
  const gameOwned = preparePrefabSpawn({ world }, prefab, undefined, { sceneMember: false })();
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
