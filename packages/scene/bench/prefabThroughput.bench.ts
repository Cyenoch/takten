import { createWorld, defineComponent, f32, u32, type EntityId, type World } from "@takten/ecs";
import {
  compilePrefab,
  ComponentRegistry,
  parseDocument,
  preparePrefabSpawn,
  spawnPrefab,
} from "@takten/scene";

const Location = defineComponent("Location", { x: f32(), y: f32() });
const Previous = defineComponent("Previous", { x: f32(), y: f32() });
const Motion = defineComponent("Motion", { x: f32(), y: f32() });
const Lifetime = defineComponent("Lifetime", { owner: u32(), age: u32(), duration: u32(2) });
const components = [Location, Previous, Motion, Lifetime];
const registry = new ComponentRegistry()
  .register(Location)
  .register(Previous)
  .register(Motion)
  .register(Lifetime);
const file = "effect.prefab";
const source = {
  root: "effect",
  entities: {
    effect: {
      Location: {},
      Previous: {},
      Motion: {},
      Lifetime: { duration: 60 },
    },
  },
};
const prefab = compilePrefab(file, {
  documents: new Map([[file, parseDocument(JSON.stringify(source), file, registry)]]),
  registry,
  resolveAsset: () => 0,
});

const world = createWorld({ maxEntities: 256, components });
const app = { world };
const options = { ownership: "caller" as const };
const ids = new Uint32Array(60);
const overrides = {
  effect: {
    Location: { x: 0, y: 0 },
    Previous: { x: 0, y: 0 },
    Motion: { x: 0, y: 0 },
    Lifetime: { owner: 0 },
  },
};
const spawnPrepared = preparePrefabSpawn(app, prefab, overrides, options);
const cases = {
  manual(i: number) {
    const id = world.commands.spawn();
    world.commands.add(id, Location, { x: i, y: -i });
    world.commands.add(id, Previous, { x: i, y: -i });
    world.commands.add(id, Motion, { x: -i, y: i });
    world.commands.add(id, Lifetime, { owner: i, duration: 60 });
    return id;
  },
  prepared(i: number) {
    const { Location, Previous, Motion, Lifetime } = overrides.effect;
    Location.x = Previous.x = Motion.y = i;
    Location.y = Previous.y = Motion.x = -i;
    Lifetime.owner = i;
    return spawnPrepared();
  },
  prefab(i: number) {
    return spawnPrefab(
      app,
      prefab,
      {
        effect: {
          Location: { x: i, y: -i },
          Previous: { x: i, y: -i },
          Motion: { x: -i, y: i },
          Lifetime: { owner: i },
        },
      },
      undefined,
      options,
    ).root;
  },
};

function run(world: World, spawn: (i: number) => EntityId) {
  const start = performance.now();
  for (let batch = 0; batch < 1000; batch++) {
    for (let i = 0; i < ids.length; i++) ids[i] = spawn(i + batch);
    world.flush();
    for (let i = 0; i < ids.length; i++) world.commands.destroy(ids[i] as EntityId);
    world.flush();
  }
  return ((performance.now() - start) * 1000) / (1000 * ids.length);
}

for (const [name, spawn] of Object.entries(cases)) {
  for (let i = 0; i < 3; i++) run(world, spawn);
  const times = Array.from({ length: 9 }, () => run(world, spawn)).sort((a, b) => a - b);
  console.log(`${name}: ${times[4]!.toFixed(3)} μs/entity (median)`);
}
