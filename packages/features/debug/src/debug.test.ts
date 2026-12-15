import { expect, test } from "bun:test";
import { Ai, AiAgent, aiPlugin, defineBrain, selector } from "@takten/ai";
import { aiDebug } from "@takten/ai/debug";
import { assetsPlugin } from "@takten/assets";
import { createApp, type Plugin } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { button, defineActions, inputPlugin } from "@takten/input";
import { inputDebug } from "@takten/input/debug";
import { ringSink } from "@takten/log";
import { traceRing, type TraceRecord } from "@takten/log/effect";
import { Collider2D, physics2dPlugin } from "@takten/physics2d";
import { box2dForTests } from "@takten/physics2d-box2d/testing";
import { physicsDebug } from "@takten/physics2d/debug";
import { uiDebug } from "@takten/ui/debug";
import { headlessForTests } from "@takten/platform/testing";
import { headlessRender, Render } from "@takten/render";
import { Primitive2D, shapesPlugin } from "@takten/shapes";
import { spritePlugin } from "@takten/sprite";
import { textPlugin } from "@takten/text";
import { addTransform, Transform2D, transformPlugin } from "@takten/transform";
import { inspect, UiApi, uiPlugin, type InspectedNode } from "@takten/ui";

import { Deferred, Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";

import { Debug, debugPlugin, slowestSpans } from "./index";
import { debugOverlay } from "./overlay";

const actions = defineActions({ jump: button({ keys: ["Space"] }) });
const guard = defineBrain({
  name: "guard",
  board: { seen: 0 },
  actions: {
    wander: {
      tick({ board, world }) {
        board.set("seen", board.get("seen") + world.rng.nextFloat());
        return "running";
      },
    },
  },
  checks: { alarm: { test: ({ board }) => board.get("seen") > 1e9 } },
});

function setup(withDebug: boolean, traces?: { records(): readonly TraceRecord[] }) {
  const platform = headlessForTests({ viewport: { width: 400, height: 800 } });
  const ui = uiPlugin({ platform });
  const mover: Plugin = {
    name: "mover",
    requires: ["transform"],
    build(b) {
      b.system("update", "mover", (app) => {
        const q = app.world.query(Primitive2D);
        return (world) => {
          for (let i = 0, n = q.count(); i < n; i++) {
            world.setField(q.seek(i), Transform2D, "y", world.rng.nextFloat() * 4);
          }
        };
      });
    },
  };
  const builder = createApp({ seed: 5 })
    .use(transformPlugin)
    .use(assetsPlugin)
    .use(spritePlugin)
    .use(shapesPlugin())
    .use(headlessRender({ size: { width: 400, height: 800, pixelRatio: 1 } }))
    .use(textPlugin())
    .use(ui)
    .use(inputPlugin(actions, ui.input));
  const log = ringSink();
  if (withDebug)
    builder
      .use(
        debugPlugin({
          platform,
          log,
          ...(traces ? { traces } : {}),
          layers: [physicsDebug, inputDebug(actions), aiDebug],
        }),
      )
      .use(debugOverlay);
  const app = buildTestApp(
    builder
      .use(physics2dPlugin({ backend: box2dForTests() }))
      .use(aiPlugin({ brains: [guard] }))
      .use(mover),
  );
  const { world } = app;
  const spawn = (x: number) => {
    const e = world.spawn();
    addTransform(world, e, { x, y: 0 });
    return e;
  };
  let name = "";
  for (let i = 0; i < 3; i++) {
    const e = spawn(i * 60);
    world.add(e, Primitive2D, { width: 50, height: 50, zIndex: i });
    world.add(e, Collider2D, {});
    name = `#${world.slotOf(e)}`;
  }
  const tree = app
    .get(Ai)
    .define("guard", guard, selector(guard.check("alarm"), guard.act("wander")));
  const agent = spawn(-100);
  world.add(agent, AiAgent, { tree, every: 1 });
  world.flush();
  const frames = (n = 1) => {
    for (let i = 0; i < n; i++) {
      platform.clock.advance(1000 / 60);
      app.frame(1 / 60 + 1e-9);
    }
  };
  const tap = (x: number, y: number) => {
    for (const type of ["pointerdown", "pointerup"] as const) {
      const buttons = type === "pointerdown" ? 1 : 0;
      platform.input.emit({ type, id: 1, pointerType: "touch", x, y, buttons });
    }
    frames(20);
  };
  const nodes = (): InspectedNode[] => {
    const all = (n: InspectedNode): InspectedNode[] => [n, ...n.children.flatMap(all)];
    return all(inspect(app.get(UiApi).root));
  };
  /** Taps what carries this label or contains this text. */
  const tapOn = (what: string) => {
    const found = nodes().find((n) => n.label === what || n.text === what);
    if (!found) throw new Error(`no "${what}" on the screen`);
    const { x, y, width, height } = found.rect;
    tap(x + width / 2, y + height / 2);
  };
  const texts = () => nodes().flatMap((n) => (n.text ? [n.text] : []));
  return { app, platform, agent, log, world, spawn, frames, tap, tapOn, texts, lastBody: name };
}

test("the overlay, its outlines and picking leave the state hash as it is", () => {
  const plain = setup(false);
  const used = setup(true);
  const same = () => {
    expect(used.app.stepIndex).toBeGreaterThan(0);
    plain.frames(used.app.stepIndex - plain.app.stepIndex);
    expect(used.app.stepIndex).toBe(plain.app.stepIndex);
    expect(used.world.stateHash()).toBe(plain.world.stateHash());
  };
  used.frames(20);
  same();
  used.tapOn("Debug");
  used.tapOn("Layers");
  used.tapOn("physics");
  used.tapOn("input");
  expect(used.app.get(Debug).layers.map((l) => [l.name, l.enabled])).toEqual([
    ["physics", true],
    ["input", true],
    ["ai", false],
  ]);
  same();
  for (const t of [used, plain]) {
    t.platform.input.emit({ type: "keydown", code: "Space" });
    t.frames(20);
  }
  same();
  used.tapOn("Entity");
  used.tapOn("Pick");
  used.tap(320, 400);
  expect(used.app.get(Debug).selected).toBeDefined();
  same();
  used.tap(100, 400);
  expect(used.app.get(Debug).selected).toBe(used.agent);
  used.tapOn("Done");
  expect(used.texts()).toContain("act wander");
  same();
});

test("tapping an entity shows its components, tapping again the one below", () => {
  const t = setup(true);
  const debug = t.app.get(Debug);
  const behind = t.spawn(120);
  t.world.add(behind, Primitive2D, { width: 300, height: 300, zIndex: -1 });
  t.world.flush();
  t.frames(20);
  t.tapOn("Debug");
  t.tapOn("Entity");
  t.tapOn("Pick");
  // World (120, 0) in the middle of a canvas of 400 x 800.
  t.tap(320, 400);
  expect(`#${t.world.slotOf(debug.selected!)}`).toBe(t.lastBody);
  t.tap(320, 400);
  expect(debug.selected).toBe(behind);
  t.tapOn("Done");
  expect(t.texts()).toEqual(expect.arrayContaining(["Primitive2D", "width", "300"]));
  t.world.destroyImmediate(behind);
  t.frames(30);
  expect(t.texts()).not.toContain("Primitive2D");
});

test("the input layer shows actions while it is on, the AI layer the tree of the picked agent", () => {
  const t = setup(true);
  const debug = t.app.get(Debug);
  t.frames(20);
  t.tapOn("Debug");
  t.tapOn("Layers");
  t.tapOn("input");
  t.platform.input.emit({ type: "keydown", code: "Space" });
  t.frames(30);
  expect(t.texts()).toEqual(expect.arrayContaining(["jump", "key:Space  1.00"]));
  expect(t.texts().some((text) => text.endsWith("  keydown"))).toBe(true);
  const input = debug.layers.find((l) => l.name === "input")!;
  expect(input.rows()[0]!.timeline).toHaveLength(60);
  expect(input.rows()[0]!.timeline!.at(-1)).toBe(1);
  t.tapOn("input");
  expect(t.texts()).not.toContain("jump");

  t.tapOn("Entity");
  t.tapOn("Pick");
  // The agent shows nothing and is found by its position.
  t.tap(100, 400);
  expect(debug.selected).toBe(t.agent);
  t.tapOn("Done");
  const tree = ["ai", "check alarm", "failure", "act wander", "running"];
  expect(t.texts()).toEqual(expect.arrayContaining(tree));
});

test("a channel the game draws on can be turned off in the overlay", () => {
  const t = setup(true);
  const paths = t.app.get(Render).debug.channel("paths");
  t.frames(20);
  t.tapOn("Debug");
  t.tapOn("Layers");
  t.tapOn("paths");
  expect(paths.enabled).toBe(false);
});

test("times of systems and steps are measured, and the last log records are shown by level", () => {
  const t = setup(true);
  t.frames(30);
  const { timings } = t.app.get(Debug);
  expect(timings.interval.mean()).toBeCloseTo(1000 / 60);
  expect(timings.step.length).toBe(30);
  expect(timings.list().map((i) => i.name)).toEqual(expect.arrayContaining(["mover", "ui.update"]));
  t.log({
    category: ["game"],
    level: "warning",
    message: ["wave ", 3, " is empty"],
    rawMessage: "wave {n} is empty",
    timestamp: 0,
    properties: { step: 12 },
  });
  t.log({
    category: ["game"],
    level: "info",
    message: ["wave 4"],
    rawMessage: "wave 4",
    timestamp: 0,
    properties: {},
  });
  t.tapOn("Debug");
  t.tapOn("Log");
  expect(t.texts()).toEqual(expect.arrayContaining(["12 game: wave 3 is empty", "game: wave 4"]));
  t.tapOn("Warnings");
  expect(t.texts()).toContain("12 game: wave 3 is empty");
  expect(t.texts()).not.toContain("game: wave 4");
});

test("slowestSpans orders startup/loading spans slowest-first and honors limit", () => {
  const records: readonly TraceRecord[] = [
    { name: "Assets.load", start: 100, ms: 4.5, outcome: "done", attributes: {} },
    { name: "Scene.prepare", start: 200, ms: 28.4, outcome: "done", attributes: {} },
    { name: "Save.open", start: 150, ms: 12.1, outcome: "failed", attributes: {} },
    { name: "Audio.decode", start: 300, ms: 12.1, outcome: "interrupted", attributes: {} },
  ];
  expect(slowestSpans(records, 3)).toEqual([
    { name: "Scene.prepare", start: 200, ms: 28.4, outcome: "done" },
    { name: "Audio.decode", start: 300, ms: 12.1, outcome: "interrupted" },
    { name: "Save.open", start: 150, ms: 12.1, outcome: "failed" },
  ]);
  expect(slowestSpans([], 5)).toEqual([]);
  expect(slowestSpans(records, 0)).toEqual([]);
});

test("Time page shows Startup & Load slowest spans from @takten/log/effect traceRing with status markers", async () => {
  const ring = traceRing(32);

  // Record real done, failed, and interrupted Effect spans into the traceRing.
  const loadOk = Effect.fn("Assets.load")(function* () {
    return yield* Effect.succeed("ok");
  });
  const loadFail = Effect.fn("Scene.prepare")(function* () {
    return yield* Effect.fail(new Error("missing atlas"));
  });
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* loadOk();
      yield* Effect.exit(loadFail());
      const entered = yield* Deferred.make<void>();
      const fiber = yield* Effect.forkChild(
        Effect.gen(function* () {
          yield* Deferred.succeed(entered, undefined);
          yield* Effect.never;
        }).pipe(Effect.withSpan("Tables.load")),
      );
      yield* Deferred.await(entered);
      yield* Fiber.interrupt(fiber);
    }).pipe(Effect.provide(ring.layer)),
  );
  expect(ring.records().map((r) => [r.name, r.outcome])).toEqual([
    ["Assets.load", "done"],
    ["Scene.prepare", "failed"],
    ["Tables.load", "interrupted"],
  ]);

  // Also test deterministic formatted durations & ordering in the Time overlay.
  const deterministicRecords: readonly TraceRecord[] = [
    { name: "Assets.load", start: 10, ms: 3.25, outcome: "done", attributes: {} },
    { name: "Scene.prepare", start: 20, ms: 42.6, outcome: "failed", attributes: {} },
    { name: "Tables.load", start: 30, ms: 8.5, outcome: "interrupted", attributes: {} },
  ];
  const t = setup(true, { records: () => deterministicRecords });
  t.frames(20);
  const debug = t.app.get(Debug);
  expect(debug.timings.spans().map((s) => s.name)).toEqual([
    "Scene.prepare",
    "Tables.load",
    "Assets.load",
  ]);
  t.tapOn("Debug");
  const shown = t.texts();
  expect(shown).toContain("Startup & Load");
  expect(shown).toContain("Scene.prepare");
  expect(shown).toContain("42.6 ms failed");
  expect(shown).toContain("Tables.load");
  expect(shown).toContain("8.50 ms interrupted");
  expect(shown).toContain("Assets.load");
  expect(shown).toContain("3.25 ms");
});

test("Time page renders concurrent spans with identical name and TestClock start timestamp without duplicate-key error", async () => {
  const ring = traceRing(32);

  await Effect.runPromise(
    Effect.gen(function* () {
      const first = yield* Effect.forkChild(
        Effect.sleep("12 millis").pipe(Effect.withSpan("Assets.load")),
      );
      const second = yield* Effect.forkChild(
        Effect.sleep("5 millis").pipe(
          Effect.andThen(Effect.fail(new Error("decode failed"))),
          Effect.withSpan("Assets.load"),
          Effect.exit,
        ),
      );
      yield* TestClock.adjust("5 millis");
      yield* Fiber.await(second);
      yield* TestClock.adjust("7 millis");
      yield* Fiber.await(first);
    }).pipe(Effect.provide(Layer.merge(ring.layer, TestClock.layer()))),
  );

  const recorded = ring.records();
  expect(recorded).toHaveLength(2);
  expect(recorded.every((r) => r.name === "Assets.load" && r.start === 0)).toBe(true);

  const t = setup(true, ring);
  t.frames(20);
  t.tapOn("Debug");
  t.frames(20);
  const shown = t.texts();
  expect(shown).toContain("Startup & Load");
  expect(shown.filter((text) => text === "Assets.load")).toHaveLength(2);
  expect(shown).toContain("12.0 ms");
  expect(shown).toContain("5.00 ms failed");
});

test("debugPlugin registers @takten/ui/debug uiDebug layer cleanly", () => {
  const platform = headlessForTests({
    viewport: { width: 800, height: 600, safeArea: { top: 20, right: 0, bottom: 0, left: 0 } },
  });
  const app = buildTestApp(
    createApp()
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(headlessRender())
      .use(textPlugin())
      .use(uiPlugin({ platform }))
      .use(debugPlugin({ platform, layers: [uiDebug] })),
  );
  const debug = app.get(Debug);
  const uiLayer = debug.layers.find((l) => l.name === "ui");
  expect(uiLayer).toBeDefined();
  uiLayer!.enabled = true;
  expect(() => app.frame(1 / 60)).not.toThrow();
});
