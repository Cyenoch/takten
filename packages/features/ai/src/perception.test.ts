import { expect, test } from "bun:test";

import type { EntityId } from "@takten/ecs";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { Collider2D, physics2dPlugin, ShapeKind } from "@takten/physics2d";
import { box2dForTests } from "@takten/physics2d-box2d/testing";
import { addTransform, Transform2D, transformPlugin } from "@takten/transform";

import {
  Ai,
  AiAgent,
  aiPlugin,
  defineBrain,
  makeNoise,
  option,
  perceptionPlugin,
  Senses,
  utility,
} from "./index";

function setup() {
  const app = buildTestApp(
    createApp({ rollback: true })
      .use(transformPlugin)
      .use(physics2dPlugin({ backend: box2dForTests(), settings: { gravityY: 0 } }))
      .use(perceptionPlugin()),
  );
  const { world } = app;
  const spawn = (x: number, y: number, layer: number, radius = 5): EntityId => {
    const e = world.spawn();
    addTransform(world, e, { x, y });
    world.add(e, Collider2D, { shape: ShapeKind.Circle, radius, layer });
    return e;
  };
  const guard = spawn(0, 0, 4);
  world.add(guard, Senses, { every: 1, sightRange: 100, sightAngle: 0.8, memory: 10 });
  return { app, world, spawn, guard, senses: () => world.get(guard, Senses) };
}

test("a guard sees what is in its cone and not behind a wall, and forgets where it was last", () => {
  const { app, world, spawn, senses } = setup();
  const thief = spawn(50, 0, 2);
  app.stepN(2);
  expect(senses()).toMatchObject({ visible: true, target: thief, lastX: 50 });
  // Behind the guard.
  world.set(thief, Transform2D, { x: -50 });
  app.stepN(3);
  expect(senses()).toMatchObject({ visible: false, known: true, target: thief, lastX: 50 });
  app.stepN(12);
  expect(senses()).toMatchObject({ known: false });
  spawn(30, 0, 1, 10);
  world.set(thief, Transform2D, { x: 60 });
  app.stepN(3);
  expect(senses().known).toBe(false);
});

test("a guard whose picture stays upright looks where it is told to", () => {
  const { app, world, spawn, guard, senses } = setup();
  // A mirrored picture does not turn the view.
  world.set(guard, Transform2D, { scaleX: -1 });
  world.set(guard, Senses, { lookX: 0, lookY: 30 });
  const behind = spawn(-50, 0, 2);
  const below = spawn(0, 60, 2);
  app.stepN(2);
  expect(senses()).toMatchObject({ visible: true, target: below });
  world.set(guard, Senses, { lookX: 0, lookY: 0 });
  app.stepN(2);
  expect(senses()).toMatchObject({ visible: true, target: behind });
});

test("a noise within its radius gives a position, and the one who made it does not hear it", () => {
  const { app, world, spawn, guard, senses } = setup();
  const thief = spawn(-50, 0, 2);
  app.stepN(2);
  const noisy = (radius: number, source: EntityId) => {
    // Events live for one step, so it is made by a system.
    made = () => makeNoise(world, -50, 0, radius, source);
    app.step();
  };
  let made: (() => void) | undefined;
  app.schedule.addSystem("update", "noise", () => {
    made?.();
    made = undefined;
  });
  noisy(40, thief);
  noisy(80, guard);
  expect(senses().known).toBe(false);
  noisy(80, thief);
  expect(senses()).toMatchObject({ known: true, visible: false, target: thief, lastX: -50 });
});

test("unbudgeted hearing wakes a guard only on acquiring memory", () => {
  const app = buildTestApp(
    createApp()
      .use(transformPlugin)
      .use(physics2dPlugin({ backend: box2dForTests(), settings: { gravityY: 0 } }))
      .use(perceptionPlugin())
      .use(assetsPlugin)
      .use(aiPlugin({ brains: [] })),
  );
  const { world } = app;
  const guard = world.spawn();
  addTransform(world, guard, {});
  world.add(guard, Senses, { sightRange: 0 });
  world.add(guard, AiAgent, { every: 60 });
  const a = world.spawn(),
    b = world.spawn();
  app.schedule.addSystem("update", "bell", () => makeNoise(world, 1, 0, 4, app.stepIndex ? b : a));
  app.step();
  expect(world.getField(guard, AiAgent, "wake")).toBe(true);
  app.step();
  expect(world.get(guard, Senses)).toMatchObject({ known: true, target: b, lastStep: 1 });
  expect(world.getField(guard, AiAgent, "wake")).toBe(false);
});

test("a utility node does what scores highest and sticks to it within its momentum", () => {
  const brain = defineBrain({
    name: "eater",
    board: { hunger: 0.4 },
    actions: { eat: { tick: () => "running" }, sleep: { tick: () => "running" } },
    checks: {},
    scores: { hunger: { value: ({ board }) => board.get("hunger") } },
  });
  const app = buildTestApp(
    createApp()
      .use(assetsPlugin)
      .use(aiPlugin({ brains: [brain] })),
  );
  const ai = app.get(Ai);
  const root = utility(
    0.5,
    option(brain.act("eat"), [brain.consider("hunger", 0, 1)]),
    option(brain.act("sleep"), [brain.consider("hunger", 1, 0)]),
  );
  const e = app.world.spawn();
  app.world.add(e, AiAgent, { tree: ai.define("eater", brain, root), every: 1 });
  const doing = (hunger?: number) => {
    if (hunger !== undefined) ai.board(e, brain).set("hunger", hunger);
    app.step();
    const cell = app.world.get(e, AiAgent).cells[0];
    return cell === 1 ? "eat" : "sleep";
  };
  expect([doing(), doing(0.55), doing(0.7), doing(0.45), doing(0.3)]).toEqual([
    "sleep",
    "sleep",
    "eat",
    "eat",
    "sleep",
  ]);
  expect(ai.explain(e).map((n) => n.score)).toEqual([undefined, 0.3, 0.7]);
  // Three good reasons beat one that is a little worse.
  const hunger = brain.consider("hunger", 0, 1);
  const many = utility(
    0,
    option(brain.act("sleep"), [hunger], 0.8 / 0.9),
    option(brain.act("eat"), [hunger, hunger, hunger]),
  );
  app.world.set(e, AiAgent, { tree: ai.define("many", brain, many) });
  app.step();
  ai.board(e, brain).set("hunger", 0.9);
  app.step();
  const [, one, three] = ai.explain(e);
  expect(one?.score).toBeCloseTo(0.8, 10);
  expect(three).toMatchObject({ name: "eat", result: "running" });
  // @ts-expect-error no such score
  brain.consider("thirst", 0, 1);
});
