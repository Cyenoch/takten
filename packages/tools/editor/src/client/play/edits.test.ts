import { defineComponent, enumField, i32, shortString } from "@takten/ecs";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import {
  buildScene,
  ComponentRegistry,
  enterScene,
  parseDocument,
  provideScenes,
  resolveDocument,
  scenesPlugin,
  type JsonValue,
} from "@takten/scene";
import { transformPlugin } from "@takten/transform";
import { expect, test } from "bun:test";

import { Store } from "../store";
import { latestEdits, RunEdits, type PlayEdit } from "./edits";
import { liveDocument } from "./live";
import { spawnedName } from "./spawned";
import { Timeline } from "./timeline";

const Health = defineComponent("Health", {
  hp: i32(10),
  armor: i32(0),
  hits: i32(0),
  total: i32(0),
});
const registry = new ComponentRegistry().register(Health, {
  fields: {
    armor: { hidden: true },
    hits: { state: true, debug: true },
    total: { role: "derived" },
  },
});

/** Something that loses one hp in each step. */
async function game(list: readonly PlayEdit[] = [], beforeEdit = () => {}, keepSteps = 1000) {
  const timeline = new Timeline({ inputs: [], contentHash: "a", codeHash: "b", keepSteps });
  const builder = createApp()
    .use(transformPlugin)
    .component(Health)
    .beforeStep("input.sample", () => () => {})
    .system("update", "hurt", ({ world }) => () => {
      world.query(Health).each((e) => world.setField(e, Health, "hp", world.get(e, Health).hp - 1));
    });
  for (const plugin of timeline.plugins) builder.use(plugin);
  const app = buildTestApp(builder);
  const { world } = app;
  const entity = world.spawn();
  world.add(entity, Health);
  timeline.begin(app);
  const edits = new Store({ list });
  const source = {
    file: "a.scene",
    entities: new Map(),
    instances: new Map(),
    root: null,
    diagnostics: [],
  };
  const run = new RunEdits({
    beforeEdit,
    world,
    registry,
    timeline,
    edits,
    resolveAsset: () => 0,
    live: () => liveDocument(app, registry, new Map(), source),
    isPaused: () => true,
    changed: () => {},
  });
  // It has no scene, so EntityRef identifies it deterministically by (spawnerSceneId, spawnStep, spawnOrdinal).
  const id = spawnedName(entity, world);
  const set = (fields: Readonly<Record<string, JsonValue>>) => [
    { entity: id, component: "Health", fields },
  ];
  const kept = () =>
    latestEdits(edits.state.list).map(({ field, value, rewound }) => [field, value, rewound]);
  return { timeline, run, set, kept, edits, world, entity, hp: () => world.get(entity, Health).hp };
}

type Game = Awaited<ReturnType<typeof game>>;

test("a retained recording starting after zero blocks initial writes and entity operations before opening an attempt", async () => {
  let attempts = 0;
  const { timeline, run, set, edits, hp } = await game(
    [],
    () => {
      attempts++;
    },
    10,
  );
  for (let i = 0; i < 25; i++) timeline.next();
  expect(timeline.first).toBeGreaterThan(0);
  const previous = hp();
  const offset = new RegExp(`step 0.*${timeline.first}`);
  expect(run.canSet("Health", "hp")).toBe(false);
  expect(() => run.set(set({ hp: 8 }), { kind: "retroactive-initial" })).toThrow(offset);
  expect(() =>
    run.createInitialEntity({ file: "a.scene", entity: "extra", components: { Health: {} } }),
  ).toThrow(offset);
  expect(() => run.deleteInitialEntity({ file: "a.scene", entity: "hero" })).toThrow(offset);
  expect(attempts).toBe(0);
  expect(hp()).toBe(previous);
  expect(edits.state.list).toEqual([]);
  expect(timeline.initialEntityOps()).toEqual([]);
  run.setScope("step-override");
  expect(run.canSet("Health", "hp")).toBe(true);
  run.set(set({ hp: 9 }));
  expect(hp()).toBe(9);
});

test("only an explicit debug step can change state, and invalid gestures never open an attempt", async () => {
  let attempts = 0;
  const { timeline, world, run, set, entity, edits } = await game([], () => {
    attempts++;
  });
  expect(run.canSet("Health", "hits")).toBe(false);
  expect(run.canSet("Health", "armor")).toBe(true);
  expect(() => run.set(set({ hits: 3 }), { kind: "retroactive-initial" })).toThrow(
    /Health.hits.*state/,
  );
  expect(() =>
    run.createInitialEntity({
      file: "a.scene",
      entity: "extra",
      components: { Health: { hits: 0 } },
    }),
  ).toThrow(/hits.*state/);
  run.setScope("step-override");
  expect(run.canSet("Health", "hits")).toBe(true);
  expect(run.canSet("Health", "total")).toBe(false);
  expect(() => run.set(set({ hp: 8, total: 1 }))).toThrow(/Health.total.*derived/);
  expect(world.get(entity, Health).hp).toBe(10);
  expect(edits.state.list).toEqual([]);
  expect(attempts).toBe(0);
  timeline.next();
  run.set(set({ hits: 7 }));
  expect(attempts).toBe(1);
  expect(world.get(entity, Health).hits).toBe(7);
  expect(edits.state.list[0]?.scope).toEqual({ kind: "step-override", step: 1 });
  run.undo();
  expect(world.get(entity, Health).hits).toBe(0);
});
const steps = ({ timeline }: Game, count: number) => {
  for (let i = 0; i < count; i++) timeline.next();
};

test("what was set is kept as it was set, whatever the game does with it then", async () => {
  const of = await game();
  of.run.set(of.set({ hp: 50 }));
  expect(of.hp()).toBe(50);
  steps(of, 5);
  expect(of.hp()).toBe(45);
  expect(of.kept()).toEqual([["hp", 50, false]]);
});

test("undo and redo go through what was set, in the game and in what is kept", async () => {
  const of = await game();
  of.run.set(of.set({ hp: 50 }));
  steps(of, 1);
  const drag = of.run.drag();
  drag.update(of.set({ hp: 60, armor: 1 }));
  drag.update(of.set({ hp: 80, armor: 2 }));
  drag.commit();
  expect(of.hp()).toBe(80);
  of.run.undo();
  expect([of.hp(), of.kept()]).toEqual([49, [["hp", 50, false]]]);
  of.run.redo();
  expect(of.hp()).toBe(80);
  expect(of.kept()).toEqual([
    ["hp", 80, false],
    ["armor", 2, false],
  ]);
  of.run.undo();
  of.run.undo();
  expect([of.kept(), of.run.canUndo, of.run.canRedo]).toEqual([[], false, true]);
});

test("undo and redo keep earlier overrides and continue live after replaying a watched field", async () => {
  const of = await game();
  const { timeline, run, set, hp, world } = of;
  timeline.setGhostWatchedEntities([spawnedName(of.entity, world)]);
  steps(of, 2);
  run.set(set({ hp: 50 }));
  run.set(set({ hp: 80, armor: 2 }));
  steps(of, 3);
  const edited = world.stateHash();
  run.undo();
  expect([timeline.step, hp(), timeline.overrideSteps()]).toEqual([5, 47, [2]]);
  expect(world.get(of.entity, Health).armor).toBe(0);
  run.undo();
  expect([hp(), timeline.overrideSteps(), of.kept()]).toEqual([5, [], []]);
  run.redo();
  run.redo();
  expect(world.stateHash()).toBe(edited);
  expect(timeline.next()).toBeNull();
  expect([timeline.step, hp()]).toEqual([6, 76]);
});

test("a drag that is given up leaves nothing behind", async () => {
  const of = await game();
  of.run.set(of.set({ hp: 50 }));
  const drag = of.run.drag();
  drag.update(of.set({ hp: 70 }));
  drag.bail();
  expect([of.hp(), of.kept()]).toEqual([50, [["hp", 50, false]]]);
});

test("a value is still there to keep after the run went back to before it", async () => {
  const of = await game();
  of.run.set(of.set({ armor: 1 }));
  steps(of, 10);
  of.run.set(of.set({ armor: 3, hp: 99 }));
  steps(of, 10);
  of.timeline.seek(5);
  expect(of.run.canUndo).toBe(false);
  expect(of.kept().map(([, value]) => value)).toEqual([3, 99]);
  of.timeline.takeOver();
  expect(of.kept()).toEqual([
    ["armor", 1, false],
    ["hp", 99, true],
  ]);
  expect(of.run.canUndo).toBe(true);
});

test("what comes to the place of something that is gone has not been set", async () => {
  const { run, set, world, entity } = await game();
  run.set(set({ hp: 50 }));
  world.destroyImmediate(entity);
  const next = world.spawn();
  world.add(next, Health);
  expect(world.slotOf(next)).toBe(world.slotOf(entity));
  const isSet = (of: typeof entity) => run.isSet(spawnedName(of, world), "Health", "hp");
  expect([isSet(entity), isSet(next)]).toEqual([true, false]);
  run.undo();
  expect(world.get(next, Health).hp).toBe(10);
});

test("what an earlier run left is neither part of this one nor lost in it", async () => {
  const before = await game();
  steps(before, 8);
  before.run.set(before.set({ hp: 50 }));
  const of = await game(before.edits.state.list);
  const [edit] = of.edits.state.list;
  expect(of.run.isSet(edit?.entity ?? "", "Health", "hp")).toBe(false);
  steps(of, 4);
  of.timeline.seek(1);
  of.timeline.takeOver();
  expect(of.kept()).toEqual([["hp", 50, false]]);
});

test("scene entity edits default to retroactive-initial with step-0 undo baseline", async () => {
  const timeline = new Timeline({ inputs: [], contentHash: "a", codeHash: "b" });
  const documents = new Map([
    [
      "a.scene",
      parseDocument(
        JSON.stringify({ entities: { hero: { Health: { hp: 10, armor: 0 } } } }),
        "a.scene",
        registry,
      ),
    ],
  ]);
  const initialDoc = resolveDocument(documents, registry, "a.scene");
  const builtScene = buildScene("a.scene", { documents, registry });
  const builder = createApp()
    .use(scenesPlugin)
    .use(transformPlugin)
    .component(Health)
    .beforeStep("input.sample", () => () => {})
    .system("update", "hurt", ({ world }) => () => {
      world.query(Health).each((e) => world.setField(e, Health, "hp", world.get(e, Health).hp - 1));
    });
  for (const plugin of timeline.plugins) builder.use(plugin);
  const app = buildTestApp(builder);
  provideScenes(app, [builtScene], { resolveAsset: () => 0 });
  const { world } = app;
  const instance = enterScene(world, "a.scene");
  const hero = instance.entities.get("hero")!;
  world.flush();
  timeline.begin(app);

  const edits = new Store({ list: [] as readonly PlayEdit[] });
  const run = new RunEdits({
    world,
    registry,
    timeline,
    edits,
    resolveAsset: () => 0,
    initialDocument: () => initialDoc,
    live: () => liveDocument(app, registry, new Map([[hero, "hero"]]), initialDoc),
    isPaused: () => true,
    changed: () => {},
  });

  // Advance 5 steps: hero loses 5 hp (now 5).
  for (let i = 0; i < 5; i++) timeline.next();
  expect(world.get(hero, Health).hp).toBe(5);

  // Default edit on scene entity is retroactive-initial (sets step 0 hp=20 and replays 5 steps -> 15).
  run.set([{ entity: "hero", component: "Health", fields: { hp: 20 } }]);
  expect(edits.state.list[0]?.scope).toEqual({ kind: "retroactive-initial" });
  expect(world.get(hero, Health).hp).toBe(15);
  expect(timeline.end).toBe(5);

  // Undo restores step 0 baseline (10), replaying 5 steps -> 5.
  run.undo();
  expect(world.get(hero, Health).hp).toBe(5);
  expect(edits.state.list).toEqual([]);
});

test("enumField and shortString (ScalarLogicalValue) round-trip through RunEdits, Timeline, and liveDocument", async () => {
  const RouteState = defineComponent("RouteState", {
    screen: enumField(["lobby", "run", "results"], "lobby"),
    subroute: shortString(12, "entry"),
  });
  const localRegistry = new ComponentRegistry().register(RouteState);
  const documents = new Map([
    [
      "a.scene",
      parseDocument(
        JSON.stringify({
          entities: { router: { RouteState: { screen: "lobby", subroute: "entry" } } },
        }),
        "a.scene",
        localRegistry,
      ),
    ],
  ]);
  const initialDoc = resolveDocument(documents, localRegistry, "a.scene");
  const builtScene = buildScene("a.scene", { documents, registry: localRegistry });

  const timeline = new Timeline({ inputs: [], contentHash: "a", codeHash: "b" });
  const builder = createApp()
    .use(scenesPlugin)
    .use(transformPlugin)
    .component(RouteState)
    .beforeStep("input.sample", () => () => {});
  for (const plugin of timeline.plugins) builder.use(plugin);
  const app = buildTestApp(builder);
  provideScenes(app, [builtScene], { resolveAsset: () => 0 });
  const { world } = app;
  const instance = enterScene(world, "a.scene");
  const router = instance.entities.get("router")!;
  world.flush();
  timeline.begin(app);

  const edits = new Store({ list: [] as readonly PlayEdit[] });
  const run = new RunEdits({
    world,
    registry: localRegistry,
    timeline,
    edits,
    resolveAsset: () => 0,
    initialDocument: () => initialDoc,
    live: () => liveDocument(app, localRegistry, new Map([[router, "router"]]), initialDoc),
    isPaused: () => true,
    changed: () => {},
  });

  expect(run.canSet("RouteState", "screen")).toBe(true);
  expect(run.canSet("RouteState", "subroute")).toBe(true);

  timeline.next();
  run.set([
    { entity: "router", component: "RouteState", fields: { screen: "run", subroute: "boss-1" } },
  ]);

  expect(world.get(router, RouteState)).toEqual({ screen: "run", subroute: "boss-1" });
  const liveAfterRetro = liveDocument(
    app,
    localRegistry,
    new Map([[router, "router"]]),
    initialDoc,
  );
  expect(liveAfterRetro.entities.get("router")?.components.RouteState).toEqual({
    screen: "run",
    subroute: "boss-1",
  });

  // Step-override edits also round-trip and undo cleanly.
  timeline.next();
  run.set(
    [{ entity: "router", component: "RouteState", fields: { screen: "results", subroute: "end" } }],
    { kind: "step-override", step: timeline.step },
  );
  expect(world.get(router, RouteState)).toEqual({ screen: "results", subroute: "end" });
  expect(() =>
    run.set([
      {
        entity: "router",
        component: "RouteState",
        fields: { subroute: "too-many-utf8-bytes" },
      },
    ]),
  ).toThrow(/maxBytes/);

  run.undo();
  expect(world.get(router, RouteState)).toEqual({ screen: "run", subroute: "boss-1" });
  run.undo();
  expect(world.get(router, RouteState)).toEqual({ screen: "lobby", subroute: "entry" });
});
