import { expect, test } from "bun:test";

import type { EntityId } from "@takten/ecs";
import { Assets, assetsPlugin } from "@takten/assets";
import {
  EditSession,
  parseData,
  type CommandError,
  type DataRoot,
  type DataValue,
} from "@takten/commands";
import { buildApp, createApp } from "@takten/core";
import { buildTestApp, runTest } from "@takten/core/testing";
import { Deferred, Effect } from "effect";
import { ComponentRegistry, buildScene, parseDocument } from "@takten/scene";
import {
  currentScene,
  enterScene,
  prepareScene,
  provideScenes,
  requestScene,
  sceneEntity,
  scenesPlugin,
} from "@takten/scene/runtime";
import { Transform2D, transformPlugin } from "@takten/transform";
import { authoring as transformAuthoring } from "@takten/transform/authoring";

import { authoring, behaviorTreeKind } from "./authoring";
import {
  Ai,
  AiAgent,
  aiPlugin,
  cooldown,
  defineBrain,
  machine,
  parallel,
  priority,
  repeat,
  sequence,
  timeout,
  wait,
  type NodeDoc,
} from "./index";

/** What the actions did, outside the Arena, so a test can see the order. */
const log: string[] = [];

const guard = defineBrain({
  name: "guard",
  board: { alarm: false, walked: 0, home: { x: 3, y: 4 }, target: "entity" },
  actions: {
    walk: {
      params: { steps: 5 },
      tick({ board, elapsed }, { steps }) {
        if (elapsed === 0) log.push("walk");
        board.set("walked", board.get("walked") + 1);
        return elapsed >= steps ? "success" : "running";
      },
      stop: () => void log.push("stop walk"),
    },
    attack: {
      tick({ board, world }) {
        log.push("attack");
        board.set("walked", board.get("walked") + world.rng.nextFloat());
        return "success";
      },
    },
  },
  checks: { alarm: { test: ({ board }) => board.get("alarm") } },
});
const { act, check } = guard;

function setup(root: NodeDoc, agents = 1, every = 1) {
  log.length = 0;
  const app = buildTestApp(
    createApp({ rollback: true, deterministic: true, seed: 7 })
      .use(assetsPlugin)
      .use(aiPlugin({ brains: [guard] })),
  );
  const ai = app.get(Ai);
  const tree = ai.define("test", guard, root);
  const entities = Array.from({ length: agents }, (): EntityId => {
    const e = app.world.spawn();
    app.world.add(e, AiAgent, { tree, every });
    return e;
  });
  return { app, ai, entities, e: entities[0] as EntityId };
}

const attack = cooldown(10, sequence(check("alarm"), act("attack")));
const walkAbout = sequence(act("walk", { steps: 8 }), wait(4));
const patrol = priority(attack, walkAbout);

test("a higher priority interrupts what runs, its cooldown holds, and the rest starts over", () => {
  const { app, ai, e } = setup(patrol);
  app.stepN(4);
  ai.board(e, guard).set("alarm", true);
  app.stepN(3);
  // The failed attempts of the first branch started no attack and no walk was finished.
  expect(log).toEqual(["walk", "attack", "stop walk", "walk"]);
  app.stepN(10);
  expect(log.filter((l) => l === "attack")).toHaveLength(2);
});

test("a tree that is interrupted and restored in the middle continues identically", () => {
  const { app, ai, entities } = setup(patrol, 20, 3);
  app.stepN(10);
  entities.forEach((e, i) => ai.board(e, guard).set("alarm", i % 3 === 0));
  app.stepN(2);
  const middle = app.world.snapshot();
  const run = () => {
    log.length = 0;
    const hashes: number[] = [];
    for (let i = 0; i < 60; i++) {
      app.step();
      hashes.push(app.world.stateHash());
    }
    return { hashes, log: [...log] };
  };
  const first = run();
  expect(first.log).toContain("stop walk");
  app.world.restore(middle);
  expect(run()).toEqual(first);
});

test("agents take turns, and each thinks once per interval", () => {
  const { app, ai, entities } = setup(act("walk", { steps: 1000 }), 12, 4);
  app.step();
  const thoughts = () => entities.map((e) => ai.board(e, guard).get("walked"));
  const before = thoughts();
  app.step();
  expect(thoughts().filter((n, i) => n !== before[i])).toHaveLength(3);
  app.stepN(3);
  expect(thoughts().map((n, i) => n - (before[i] as number))).toEqual(entities.map(() => 1));
});

test("parallel, timeout and repeat stop and count what they run", () => {
  const { app, ai, e } = setup(
    parallel("one", timeout(3, act("walk", { steps: 50 })), repeat(2, act("walk", { steps: 1 }))),
  );
  app.stepN(4);
  expect(log).toEqual(["walk", "walk", "walk", "stop walk"]);
  expect(ai.explain(e)).toEqual([
    { path: "", type: "parallel", name: undefined, result: "success", score: undefined },
    { path: "0", type: "timeout", name: undefined, result: "failure", score: undefined },
    { path: "0.0", type: "act", name: "walk", result: "running", score: undefined },
    { path: "1", type: "repeat", name: undefined, result: "success", score: undefined },
    { path: "1.0", type: "act", name: "walk", result: "success", score: undefined },
  ]);
});

test("a state machine stops the old state, follows how a state ends, and restores in the middle", () => {
  const root = machine(
    "patrol",
    {
      patrol: { child: act("walk", { steps: 50 }) },
      fight: { child: act("attack") },
      rest: { child: wait(20) },
    },
    [
      { from: "*", to: "fight", when: check("alarm"), after: 3 },
      { from: "fight", to: "rest", on: "success" },
      { from: "rest", to: "patrol", on: "success" },
    ],
  );
  const { app, ai, e } = setup(root);
  const state = () => ai.explain(e)[0]?.name;
  app.step();
  ai.board(e, guard).set("alarm", true);
  app.stepN(2);
  expect([state(), ...log]).toEqual(["patrol", "walk"]);
  app.step();
  // It attacked and went on to rest within one thought.
  expect([state(), ...log]).toEqual(["rest", "walk", "stop walk", "attack"]);
  ai.board(e, guard).set("alarm", false);
  app.stepN(5);
  const middle = app.world.snapshot();
  app.stepN(30);
  expect(state()).toBe("patrol");
  const hash = app.world.stateHash();
  app.world.restore(middle);
  expect(state()).toBe("rest");
  app.stepN(30);
  expect(app.world.stateHash()).toBe(hash);
  // @ts-expect-error no such state
  const wrong = machine("patrl", { patrol: { child: wait(1) } }, []);
  expect(() => ai.define("wrong", guard, wrong)).toThrow();
});

test("a tree file behaves like the same tree in code, and a mistake is reported with its place", async () => {
  const files: Record<string, unknown> = {
    "good.tree.json": { brain: "guard", root: patrol },
    "bad.tree.json": {
      brain: "guard",
      root: { type: "sequence", children: [{ type: "act", name: "walk", with: { steps: "8" } }] },
    },
  };
  await runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(
        createApp({ seed: 7 })
          .use(assetsPlugin)
          .use(
            aiPlugin({
              brains: [guard],
              readText: (path) => Effect.succeed(JSON.stringify(files[path])),
            }),
          ),
      );
      const e = app.world.spawn();
      const tree = app.get(Ai).file("good.tree.json");
      const assets = app.get(Assets);
      // What a scene switch asks for. A tree in code can be used at once.
      const handles = [tree, app.get(Ai).define("in code", guard, patrol)];
      expect(assets.missingInSteps(handles)).toMatchObject([{ path: "good.tree.json" }]);
      app.world.add(e, AiAgent, { tree, every: 1 });
      yield* assets.whenLoaded();
      expect(assets.missingInSteps(handles)).toEqual([]);
      app.stepN(20);
      const inCode = setup(patrol);
      inCode.app.stepN(20);
      expect(app.get(Ai).explain(e)).toEqual(inCode.ai.explain(inCode.e));
      app.get(Ai).file("bad.tree.json");
      const error = yield* Effect.flip(app.get(Assets).whenLoaded());
      expect(error.message).toMatch(/children\[0\]\.with\.steps: expected a number/);
    }),
  );
});

test("a scene whose behaviour tree has not loaded is not entered: the old scene stays, and the switch works afterwards", async () => {
  await runTest(
    Effect.gen(function* () {
      const file = yield* Deferred.make<string>();
      const app = yield* buildApp(
        createApp({ seed: 7, rollback: true })
          .use(scenesPlugin)
          .use(transformPlugin)
          .use(assetsPlugin)
          .use(aiPlugin({ brains: [guard], readText: () => Deferred.await(file) })),
      );
      const { world } = app;
      const registry = new ComponentRegistry({ names: { physics: ["wall"] } }).use(
        transformAuthoring,
        authoring,
      );
      const scene = (name: string, entities: object) =>
        parseDocument(JSON.stringify({ entities }), name, registry);
      const documents = new Map([
        ["hall.scene", scene("hall.scene", { door: { Transform2D: { x: 5 } } })],
        [
          "cave.scene",
          scene("cave.scene", {
            bat: { Transform2D: {}, AiAgent: { tree: "bat.tree.json", every: 1 } },
          }),
        ],
      ]);
      const scenes = [...documents.keys()].map((name) => buildScene(name, { documents, registry }));
      provideScenes(app, scenes, { resolveAsset: app.get(Assets).byPath });
      enterScene(world, "hall.scene");
      app.step();
      const door = sceneEntity(world, "door") as EntityId;

      requestScene(world, "cave.scene");
      const before = world.stateHash();
      expect(() => app.step()).toThrow(
        /cannot switch to cave\.scene without "bat\.tree\.json" \(it is still loading\)/,
      );
      expect(world.stateHash()).toBe(before);
      expect(currentScene(world)).toEqual({ file: "hall.scene", switches: 1 });
      expect(world.getField(door, Transform2D, "x")).toBe(5);

      yield* Deferred.succeed(file, JSON.stringify({ brain: "guard", root: patrol }));
      yield* prepareScene(app, "cave.scene");
      app.stepN(10);
      expect(currentScene(world).file).toBe("cave.scene");
      expect(world.isAlive(door)).toBe(false);
      expect(
        app
          .get(Ai)
          .board(sceneEntity(world, "bat") as EntityId, guard)
          .get("walked"),
      ).toBeGreaterThan(0);
    }),
  );
});

test("a file can be part of others, and files that contain each other are refused with the way", async () => {
  const part = { type: "tree", file: "attack.tree.json" };
  const tree = (root: unknown) => ({ brain: "guard", root });
  const files: Record<string, unknown> = {
    "main.tree.json": tree({ type: "priority", children: [part, walkAbout] }),
    "attack.tree.json": tree(attack),
    "a.tree.json": tree({ type: "succeed", child: { type: "tree", file: "b.tree.json" } }),
    "b.tree.json": tree({ type: "tree", file: "a.tree.json" }),
  };
  await runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(
        createApp({ seed: 7 })
          .use(assetsPlugin)
          .use(
            aiPlugin({
              brains: [guard],
              readText: (path) => Effect.succeed(JSON.stringify(files[path])),
            }),
          ),
      );
      const ai = app.get(Ai);
      const e = app.world.spawn();
      app.world.add(e, AiAgent, { tree: ai.file("main.tree.json"), every: 1 });
      yield* app.get(Assets).whenLoaded();
      app.stepN(20);
      const inCode = setup(patrol);
      inCode.app.stepN(20);
      expect(ai.explain(e)).toEqual(inCode.ai.explain(inCode.e));
      ai.file("a.tree.json");
      const error = yield* Effect.flip(app.get(Assets).whenLoaded());
      expect(error.message).toMatch(/a\.tree\.json > b\.tree\.json > a\.tree\.json/);
    }),
  );
});

test("the log of a watched agent shows which check changed its mind, also after a rollback", () => {
  const { app, ai, e } = setup(
    priority(guard.guard("alarm", act("attack")), act("walk", { steps: 99 })),
  );
  const watched = ai.watch(e, 5);
  app.stepN(8);
  const before = app.world.snapshot();
  ai.board(e, guard).set("alarm", true);
  app.step();
  const { thoughts } = watched;
  expect(thoughts).toHaveLength(5);
  const nodes = (i: number) =>
    thoughts.at(i)?.nodes.map((n) => `${n.type} ${n.name ?? ""} ${n.result}`);
  expect(nodes(-2)).toEqual(["priority  running", "guard alarm failure", "act walk running"]);
  expect(nodes(-1)).toEqual(["priority  success", "guard alarm success", "act attack success"]);
  app.world.restore(before);
  app.step();
  expect(thoughts.map((t) => t.step)).toEqual([4, 5, 6, 7, 8]);
  expect(nodes(-1)).toEqual(["priority  running", "guard alarm failure", "act walk running"]);
  watched.stop();
  app.step();
  expect(thoughts.at(-1)?.step).toBe(8);
});

test("an edit that makes a tree file invalid is refused with its place, and a valid one can be undone", () => {
  const file = "guard.tree.json";
  const kind = behaviorTreeKind([guard]);
  const text = JSON.stringify({ brain: "guard", root: patrol });
  const session = new EditSession({
    registry: new ComponentRegistry(),
    documents: new Map(),
    kinds: [kind],
    data: new Map([[file, parseData(kind, text, file)]]),
  });
  const before = session.data.get(file) as DataRoot;
  const set = (path: string[], value: DataValue) =>
    session.run("data.set", { file, path, value }, "user:a");
  const problem = (run: () => unknown) => {
    try {
      run();
    } catch (error) {
      return (error as CommandError).issues[0]?.path;
    }
    throw new Error("the edit was accepted");
  };
  expect(problem(() => set(["root", "children", "1", "children", "1", "steps"], 0))).toBe(
    "/root/children/1/children/1/steps",
  );
  // Too large for the Arena: no mistake in any one node.
  const many = Array.from({ length: 70 }, () => ({ type: "wait", steps: 1 }));
  expect(problem(() => set(["root"], { type: "sequence", children: many }))).toBe("/root");
  expect(session.data.get(file)).toEqual(before);
  set(["root", "children", "1", "children", "1", "steps"], 9);
  session.undo("user:a");
  expect(session.data.get(file)).toEqual(before);
});

test("wrong names and types do not compile", () => {
  const { app, ai, e } = setup(act("walk"));
  app.step();
  const board = ai.board(e, guard);
  expect(board.get("home")).toEqual({ x: 3, y: 4 });
  // @ts-expect-error no such key
  expect(() => board.get("alarmed")).toThrow();
  // @ts-expect-error a number, not a string
  act("walk", { steps: "8" });
  // @ts-expect-error no such action
  act("wlak");
  // @ts-expect-error `alarm` is a flag
  board.set("alarm", 3);
});

test("a tree file lists the trees it inserts, and no parameters that look like one", () => {
  const brain = defineBrain({
    name: "singer",
    board: {},
    actions: { sing: { params: { file: "song" }, tick: () => "success" } },
    checks: {},
  });
  const file = "part.tree.json";
  const sings = {
    type: "machine",
    start: "with",
    states: { with: { child: { type: "tree", file } } },
    transitions: [],
  };
  const sing = { type: "act", name: "sing", with: { file: "other" } };
  const kind = behaviorTreeKind([brain]);
  const assets = (root: DataValue) =>
    kind.assets?.(parseData(kind, JSON.stringify({ brain: "singer", root }), "a.tree.json"));
  expect(assets(sings)).toEqual([
    { path: ["root", "states", "with", "child", "file"], asset: file },
  ]);
  expect(assets(sing)).toEqual([]);
});
