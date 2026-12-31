import { describe, expect, test } from "bun:test";
import { Ai, AiAgent, aiPlugin, defineBrain } from "@takten/ai";
import { animationPlugin } from "@takten/animation";
import { Assets, assetsPlugin } from "@takten/assets";
import {
  CapacityError,
  buildApp,
  createApp,
  FRAME_ORDER,
  startLoop,
  withCapacity,
  type BudgetWarning,
  type Plugin,
} from "@takten/core";
import { buildTestApp, runTest } from "@takten/core/testing";
import {
  defineComponent,
  defineBinaryResource,
  defineRuntimeResource,
  defineTag,
  defineEvent,
  defineRawResource,
  defineRelation,
  f32,
  shortString,
  u32,
  type EntityId,
} from "@takten/ecs";
import { configureLogging, ringSink } from "@takten/log";
import { gridNavigation, navigationPlugin } from "@takten/navigation";
import { defineEffect, Particles, particlesPlugin } from "@takten/particles";
import {
  CharacterController2D,
  CharacterMotor2D,
  Frames,
  frame,
  physics2dPlugin,
} from "@takten/physics2d";
import { box2dForTests } from "@takten/physics2d-box2d/testing";
import { headlessForTests } from "@takten/platform/testing";
import {
  emptyStats,
  GpuTimingCorrelator,
  headlessRender,
  PhysicalResourceLedger,
  Render,
  summarizeRenderDiagnostic,
  targetTexture,
  view2D,
  type LifetimeSample,
  type RenderFrameDiagnostic,
  type RenderPassRecord,
} from "@takten/render";
import { spritePlugin } from "@takten/sprite";
import {
  addTransform,
  addTransform3D,
  GlobalTransform2D,
  PrevGlobalTransform2D,
  GlobalTransform3D,
  PrevTransform3D,
  Transform2D,
  Transform3D,
  transform3D,
  transformPlugin,
} from "@takten/transform";
import { Effect } from "effect";
import { createMockDiagnosticWebGPU } from "../../../backends/render-pixi/src/diagnosticHarness";
import {
  makePixiRenderPlugin,
  withHeadlessDomAdapter,
} from "../../../backends/render-pixi/src/renderTestHarness";
import { loadWebGPU } from "../../../backends/render-pixi/src/programs";

import { runRound } from "../bench/spatial.bench";
import { SPATIAL_RECIPE } from "./benchmark";
import {
  compareBenchmarkReports,
  createBenchmarkReport,
  Debug,
  debugPlugin,
  evaluateMobileIntervals,
  compareMobileRepetitions,
  type MobileRepetition,
  FRAME_HISTORY,
  FrameHistory,
  summarizeWindow,
  type BenchmarkRun,
} from "./index";

describe("Spatial frame provenance (H3, BUG-010)", () => {
  test("attributes driver callback, orientation refresh, catch-up steps, offscreen writes, and duplicate drivers at one timestamp", () => {
    const platform = headlessForTests({ viewport: { width: 1280, height: 720 } });
    const app = buildTestApp(
      createApp({ seed: 7, stepRate: 60 })
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(headlessRender({ size: { width: 1280, height: 720, pixelRatio: 1 } }))
        .use(debugPlugin({ platform })),
    );
    const render = app.get(Render);
    const debug = app.get(Debug);

    // Configure two offscreen targets alongside the screen view.
    const assets = app.get(Assets);
    const t1 = targetTexture(assets, "minimap");
    const t2 = targetTexture(assets, "portrait");
    const mainView = view2D({
      x: 0,
      y: 0,
      zoom: 1,
      rotation: 0,
      viewport: { x: 0, y: 0, width: 1280, height: 720 },
      clearColor: 0,
    });
    const offView1 = view2D({
      x: 0,
      y: 0,
      zoom: 1,
      rotation: 0,
      viewport: { x: 0, y: 0, width: 256, height: 256 },
      clearColor: 0,
    });
    const offView2 = view2D({
      x: 0,
      y: 0,
      zoom: 1,
      rotation: 0,
      viewport: { x: 0, y: 0, width: 128, height: 128 },
      clearColor: 0,
    });
    render.setViews(
      [mainView],
      [
        { texture: t1, view: offView1, clearAlpha: 1, everyFrames: 1 },
        { texture: t2, view: offView2, clearAlpha: 1, everyFrames: 1 },
      ],
    );

    const stopMain = startLoop(app, platform.clock, "loop.main");
    let orientationRuns = 0;
    platform.clock.requestFrame(() => {
      orientationRuns++;
    }, "platform.orientation");

    // Advance 50 ms (~3 fixed steps at 60 Hz): both callbacks execute at timestamp 50 ms.
    platform.clock.advance(50.01);
    expect(orientationRuns).toBe(1);

    const first = debug.frame3D();
    expect(first).toBeDefined();
    expect(first!.owner).toBe("loop.main");
    expect(first!.stepCount).toBe(3);
    expect(first!.step).toBe(3);
    expect(first!.appFrames).toBe(1);
    expect(first!.presents).toBe(1);
    expect(first!.offscreenWrites).toBe(2);
    expect(first!.frameRequests).toBeGreaterThanOrEqual(2);
    // Both callbacks ran in the same display cycle even though orientation was registered AFTER loop.main!
    expect(first!.callbackOwners).toContain("loop.main");
    expect(first!.callbackOwners).toContain("platform.orientation");

    // Pause recording, schedule 20 requests during pause, then resume: zero paused requests bleed in.
    debug.timings.recording = false;
    const pausedHandles: number[] = [];
    for (let i = 0; i < 20; i++) {
      pausedHandles.push(platform.clock.requestFrame(() => {}, "paused.noise"));
    }
    for (const h of pausedHandles) platform.clock.cancelFrame(h);
    debug.timings.recording = true;

    platform.clock.requestFrame(() => {
      orientationRuns++;
    }, "platform.orientation");
    // Add a deliberate duplicate driver firing in the same display interval!
    const stopDup = startLoop(app, platform.clock, "loop.duplicate");
    platform.clock.advance(16.7);

    const atTimestamp = debug.timings.frames.frameIdsAtTimestamp(platform.clock.now());
    expect(atTimestamp).toHaveLength(2);
    const recA = debug.frame3D(atTimestamp[0]!);
    const recB = debug.frame3D(atTimestamp[1]!);
    expect(recA?.owner).toBe("loop.main");
    expect(recB?.owner).toBe("loop.duplicate");
    expect(recA?.appFrames).toBe(1);
    expect(recB?.appFrames).toBe(2);
    expect(recA?.presents).toBe(1);
    expect(recB?.presents).toBe(1);
    expect(recA?.frameRequests).toBeLessThan(10);
    expect(recA?.callbackOwners).toContain("platform.orientation");
    expect(recB?.callbackOwners).toContain("platform.orientation");
    expect(recB?.callbackOwners).toContain("loop.main");
    expect(recB?.callbackOwners).toContain("loop.duplicate");

    stopDup();
    stopMain();
  });

  test("shared display clocks isolate Apps and omit cancelled requests by handle", () => {
    const platform = headlessForTests();
    const build = () =>
      buildTestApp(
        createApp()
          .use(transformPlugin)
          .use(assetsPlugin)
          .use(headlessRender())
          .use(debugPlugin({ platform })),
      );
    const a = build(),
      b = build();
    const stopA = startLoop(a, platform.clock, "loop-A");
    const stopB = startLoop(b, platform.clock, "loop-B");
    const cancelled = platform.clock.requestFrame(() => {}, "cancelled");
    platform.clock.cancelFrame(cancelled);
    for (let i = 0; i < 2; i++) {
      platform.clock.advance(17);
      for (const [app, owner] of [
        [a, "loop-A"],
        [b, "loop-B"],
      ] as const) {
        const frame = app.get(Debug).frame3D()!;
        expect(frame.frameRequests).toBe(1);
        expect(frame.requestOwners).toEqual([owner]);
        expect(frame.callbackOwners).toEqual([owner]);
      }
    }
    stopB();
    platform.clock.requestFrame(() => {}, "platform.orientation");
    platform.clock.advance(17);
    expect(a.get(Debug).frame3D()?.requestOwners).toEqual(["loop-A", "platform.orientation"]);
    expect(b.get(Debug).frame3D()?.requestOwners).toEqual(["loop-B"]);
    stopA();
  });

  test("rewind 10 steps, wrap 600-entry history, pause, stop and restart preserve epochs, expired IDs, hashes, RNG and clean disposal", async () => {
    const Pos = defineComponent("SpatialPos", { x: f32(0), y: f32(0) });
    const makePair = (withDebug: boolean) => {
      const platform = headlessForTests({ viewport: { width: 640, height: 360 } });
      const builder = createApp({ seed: 42, rollback: true })
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(headlessRender({ size: { width: 640, height: 360, pixelRatio: 1 } }))
        .component(Pos)
        .system("update", "drift", (app) => {
          const q = app.world.query(Pos);
          return (world) => {
            for (let i = 0, n = q.count(); i < n; i++) {
              const e = q.seek(i);
              world.setField(e, Pos, "x", world.getField(e, Pos, "x") + world.rng.nextFloat());
            }
          };
        });
      if (withDebug) builder.use(debugPlugin({ platform }));
      return { builder, platform };
    };

    const plainSetup = makePair(false);
    const plain = buildTestApp(plainSetup.builder);
    const debugSetup = makePair(true);
    const profiled = buildTestApp(debugSetup.builder);

    for (const app of [plain, profiled]) {
      const e = app.world.spawn();
      addTransform(app.world, e, { x: 0, y: 0 });
      app.world.add(e, Pos, { x: 1, y: 2 });
      app.world.flush();
    }

    const debug = profiled.get(Debug);
    let snapAt10: Uint8Array | undefined;
    let plainSnapAt10: Uint8Array | undefined;

    for (let i = 1; i <= 20; i++) {
      plainSetup.platform.clock.advance(1000 / 60);
      debugSetup.platform.clock.advance(1000 / 60);
      plain.frame(1 / 60 + 1e-9);
      profiled.frame(1 / 60 + 1e-9);
      if (i === 10) {
        snapAt10 = profiled.world.snapshot();
        plainSnapAt10 = plain.world.snapshot();
      }
      expect(profiled.world.stateHash()).toBe(plain.world.stateHash());
    }

    // Pause, rewind 10 steps, replay identical input.
    debug.timings.recording = false;
    profiled.world.restore(snapAt10!);
    profiled.notifyTimelineSeek(-10);
    plain.world.restore(plainSnapAt10!);
    plain.notifyTimelineSeek(-10);

    // Idle paused frames do not record.
    const totalBeforePause = debug.timings.frames.total;
    for (let i = 0; i < 3; i++) {
      debugSetup.platform.clock.advance(100);
      profiled.frame(0);
    }
    expect(debug.timings.frames.total).toBe(totalBeforePause);

    debug.timings.recording = true;
    for (let i = 0; i < 10; i++) {
      plainSetup.platform.clock.advance(1000 / 60);
      debugSetup.platform.clock.advance(1000 / 60);
      plain.frame(1 / 60 + 1e-9);
      profiled.frame(1 / 60 + 1e-9);
      expect(profiled.world.stateHash()).toBe(plain.world.stateHash());
    }

    // Both old (epoch 0, stale) and new (epoch 1, live) frames at step 15 are retained and distinct!
    const step15Ids = debug.timings.frames.frameIdsForStep(15);
    expect(step15Ids).toHaveLength(2);
    const oldFrame = debug.frame3D(step15Ids[0]!);
    const newFrame = debug.frame3D(step15Ids[1]!);
    expect(oldFrame?.epoch).toBe(0);
    expect(oldFrame?.stale).toBe(true);
    expect(newFrame?.epoch).toBe(1);
    expect(newFrame?.stale).toBe(false);

    // Wrap the 600-entry ring buffer and confirm expired IDs return undefined.
    for (let i = 0; i < FRAME_HISTORY + 10; i++) {
      plainSetup.platform.clock.advance(1000 / 60);
      debugSetup.platform.clock.advance(1000 / 60);
      plain.frame(1 / 60 + 1e-9);
      profiled.frame(1 / 60 + 1e-9);
    }
    expect(debug.frame3D(0)).toBeUndefined();
    expect(debug.frame3D(-1)).toBeUndefined();
    expect(debug.frame3D()?.step).toBe(profiled.stepIndex);
    expect(profiled.world.stateHash()).toBe(plain.world.stateHash());
    expect(profiled.world.rng.nextU32()).toBe(plain.world.rng.nextU32());

    // Scoped disposal and clean restart leave zero active subscriptions (awaited!).
    let traceCallsBeforeDispose = 0;
    let traceCallsAfterDispose = 0;
    let disposedPhase = false;
    await runTest(
      Effect.gen(function* () {
        const platform = headlessForTests({ viewport: { width: 320, height: 240 } });
        let capturedRender: { readonly ledger: PhysicalResourceLedger } | undefined;
        const app1 = yield* Effect.scoped(
          Effect.gen(function* () {
            const app = yield* buildApp(
              createApp({ seed: 3 })
                .use(transformPlugin)
                .use(assetsPlugin)
                .use(headlessRender({ size: { width: 320, height: 240, pixelRatio: 1 } }))
                .use(debugPlugin({ platform })),
            );
            const dbg = app.get(Debug);
            const render = app.get(Render) as unknown as {
              readonly ledger: PhysicalResourceLedger;
            };
            capturedRender = render;
            dbg.traceResources(() => {
              if (disposedPhase) traceCallsAfterDispose++;
              else traceCallsBeforeDispose++;
            });
            // Trigger an observable resource event before scope disposal.
            const liveId = render.ledger.create({
              resourceClass: "target",
              owner: "test.scope",
              bytes: 128,
            });
            render.ledger.release(liveId);
            app.frame(1 / 60);
            expect(dbg.frame3D()?.frame).toBe(0);
            return app;
          }),
        );
        // After scope close, advancing clock and emitting ledger events trigger zero disposed listeners.
        disposedPhase = true;
        const afterId = capturedRender!.ledger.create({
          resourceClass: "target",
          owner: "test.after",
          bytes: 128,
        });
        capturedRender!.ledger.release(afterId);
        platform.clock.advance(16);
        expect(app1.world.disposed).toBe(true);
        expect(traceCallsBeforeDispose).toBe(2);
        expect(traceCallsAfterDispose).toBe(0);

        // Restart a fresh App on the same platform cleanly.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const app2 = yield* buildApp(
              createApp({ seed: 3 })
                .use(transformPlugin)
                .use(assetsPlugin)
                .use(headlessRender({ size: { width: 320, height: 240, pixelRatio: 1 } }))
                .use(debugPlugin({ platform })),
            );
            app2.frame(1 / 60);
            expect(app2.get(Debug).frame3D()?.frame).toBe(0);
          }),
        );
      }),
    );
  });
});

describe("Capacity pressure by owner (A4, PAIN-004)", () => {
  test("warning latches fire at 80% (85.9%) and 95%, rearm independently at 75% and 90%, and collect all owners", () => {
    const platform = headlessForTests({ viewport: { width: 640, height: 360 } });
    const sink = ringSink();
    configureLogging({ sinks: [sink], level: "debug" });
    const guard = defineBrain({
      name: "capGuard",
      board: { n: 0 },
      actions: { idle: { tick: () => "running" } },
      checks: { ok: { test: () => false } },
    });
    const puff = defineEffect("capPuff", {
      max: 64,
      lifetime: 1,
      rate: 100,
      bursts: [{ at: 0, count: 50 }],
    });
    const app = buildTestApp(
      createApp({ maxEntities: 1280, seed: 1 })
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(headlessRender({ size: { width: 640, height: 360, pixelRatio: 1 } }))
        .use(physics2dPlugin({ backend: box2dForTests() }))
        .use(
          navigationPlugin({
            backend: gridNavigation({ cols: 8, rows: 8, cellSize: 32 }),
          }),
        )
        .use(aiPlugin({ brains: [guard] }))
        .use(animationPlugin())
        .use(particlesPlugin({ effects: [puff], budget: { low: 10, medium: 10, high: 10 } }))
        .use(debugPlugin({ platform, log: sink })),
    );

    const debug = app.get(Debug);
    const warnings: BudgetWarning[] = [];
    const unsubWarn = app.onBudgetWarning((w) => {
      if (w.owner === "ecs" && w.resource === "entities") warnings.push(w);
    });

    const spawned: EntityId[] = [];
    const setEntities = (target: number) => {
      while (spawned.length < target) spawned.push(app.world.spawn());
      while (spawned.length > target) app.world.destroyImmediate(spawned.pop()!);
      app.world.flush();
      app.frame(1 / 60);
    };

    // 1. Reach 1,100 of 1,280 (85.9375% -> 85.9%)
    setEntities(1100);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.threshold).toBe(80);
    expect(warnings[0]!.percent).toBeCloseTo(85.9375, 3);
    expect(warnings[0]!.percent.toFixed(1)).toBe("85.9");

    // 2. Stay at 1,100 -> no repeat warning
    setEntities(1100);
    expect(warnings).toHaveLength(1);

    // 3. Rise to 96% (1,229 / 1,280) -> higher threshold fires once, lower stays latched
    setEntities(1229);
    expect(warnings).toHaveLength(2);
    expect(warnings[1]!.threshold).toBe(95);

    // 4. Drop to 89% (1,139 / 1,280) -> rearms 95% (<= 90%), keeps 80% latched (> 75%)
    setEntities(1139);
    expect(warnings).toHaveLength(2);

    // 5. Return to 96% (1,229 / 1,280) -> 95% fires a SECOND time, 80% stays latched!
    setEntities(1229);
    expect(warnings).toHaveLength(3);
    expect(warnings[2]!.threshold).toBe(95);
    expect(warnings.filter((w) => w.threshold === 80)).toHaveLength(1);
    expect(warnings.filter((w) => w.threshold === 95)).toHaveLength(2);

    // Verify structured @takten/log aggregation captured the threshold crossings.
    const capLogs = sink.records().filter((r) => r.rawMessage.includes("capacity threshold"));
    expect(capLogs.length).toBeGreaterThanOrEqual(3);
    configureLogging({ level: "warning" });

    // Verify all expected owners publish budgets.
    const owners = new Set<string>();
    debug.forEachBudget((u) => owners.add(u.owner));
    expect(owners.has("ecs")).toBe(true);
    expect(owners.has("navigation")).toBe(true);
    expect(owners.has("ai")).toBe(true);
    expect(owners.has("physics2d")).toBe(true);
    expect(owners.has("animation")).toBe(true);
    expect(owners.has("particles")).toBe(true);

    unsubWarn();
  });

  test.each(["2d", "3d", "ai"] as const)(
    "a failed step after cached %s writes requires explicit recovery",
    (kind) => {
      const brain = defineBrain({
        name: "walk",
        board: { steps: 0 },
        checks: {},
        actions: {
          walk: {
            tick({ board }) {
              board.set("steps", board.get("steps") + 1);
              return "running";
            },
          },
        },
      });
      let failAt = "";
      const app = buildTestApp(
        createApp({ maxEntities: 8 })
          .use(transformPlugin)
          .use(transform3D())
          .use(assetsPlugin)
          .use(aiPlugin({ brains: [brain] }))
          .system("update", "fail-early", () => () => {
            if (failAt === "update") throw new Error("abort update");
          })
          .system("last", "fail-late", () => () => {
            if (failAt === "last") throw new Error("abort last");
          }),
      );
      const { world } = app;
      failAt = "last";
      expect(() => app.step()).toThrow("abort last");
      expect(world.restoreStatus).toBe("ready");
      failAt = "";
      const entity = world.spawn();
      if (kind === "2d") addTransform(world, entity);
      if (kind === "3d") addTransform3D(world, entity);
      if (kind === "ai") {
        const tree = app.get(Ai).define("walk", brain, brain.act("walk"));
        world.add(entity, AiAgent, { tree, every: 1 });
      }
      app.step();
      const failAfterWrite = (phase: "update" | "last") => {
        const before = world.snapshot();
        const hash = world.stateHash();
        failAt = phase;
        expect(() => app.step()).toThrow("abort " + phase);
        expect(world.stateHash()).not.toBe(hash);
        expect(world.restoreStatus).toBe("faulted");
        expect(() => world.snapshot()).toThrow(/faulted/);
        expect(() => app.step()).toThrow(/faulted/);
        world.restore(before);
        expect(world.stateHash()).toBe(hash);
        failAt = "";
      };
      if (kind !== "ai") {
        failAt = "last";
        expect(() => app.step()).toThrow("abort last");
        expect(world.restoreStatus).toBe("ready");
      }
      if (kind === "2d") {
        world.setField(entity, GlobalTransform2D, "tx", 12);
        failAfterWrite("update");
        world.setField(entity, PrevGlobalTransform2D, "tx", 12);
        world.setField(entity, Transform2D, "x", 20);
        failAfterWrite("last");
      } else if (kind === "3d") {
        world.setField(entity, Transform3D, "x", 12);
        failAfterWrite("update");
        world.setField(entity, PrevTransform3D, "x", 12);
        world.setField(entity, GlobalTransform3D, "m03", 20);
        failAfterWrite("last");
      } else failAfterWrite("update");
      app.step();
    },
  );

  test.each(["tag", "string"])(
    "a throwing remove hook cannot publish partial %s teardown",
    (kind) => {
      const Tag = defineTag("ProbeTag");
      const Word = defineComponent(
        "Word",
        { value: shortString(8) },
        { storage: "sparse", capacity: 4 },
      );
      const Last = defineTag("Last");
      const app = buildTestApp(
        createApp({ maxEntities: 8 })
          .component(Tag, Word, Last)
          .system("update", "teardown", () => (world) => {
            world.destroyImmediate(entity);
          }),
      );
      const { world } = app;
      const entity = world.spawn();
      if (kind === "tag") world.addTag(entity, Tag);
      else {
        world.add(entity, Word, { value: "a" });
        world.add(world.spawn(), Word, { value: "b" });
      }
      world.addTag(entity, Last);
      world.markDestroy(entity);
      const before = world.snapshot();
      const stop = world.onRemove(Last, () => {
        throw new Error("teardown");
      });
      expect(() => app.step()).toThrow("teardown");
      expect(world.has(entity, kind === "tag" ? Tag : Word)).toBe(false);
      expect(world.restoreStatus).toBe("faulted");
      expect(() => world.snapshot()).toThrow(/faulted/);
      expect(() => app.step()).toThrow(/faulted/);
      stop();
      world.restore(before);
      app.step();
      expect(world.isAlive(entity)).toBe(false);
    },
  );

  test.each(["layout", "budgets", "body pose"])(
    "reading %s before a failure permits retry",
    (read) => {
      const Data = defineRawResource("Data", 64, { resizable: true });
      let fail = true;
      const app = buildTestApp(
        createApp({ maxEntities: 8 })
          .use(transformPlugin)
          .resource(Data)
          .system("update", "inspect", (app) => () => {
            if (!fail) return;
            if (read === "layout") expect(app.layoutHash).toHaveLength(8);
            else if (read === "budgets") app.forEachBudget(() => {});
            else {
              const pose = frame();
              new Frames(app.world).of(entity, pose);
              expect(pose.x).toBe(8);
            }
            throw new Error("read-only");
          }),
      );
      const entity = app.world.spawn();
      addTransform(app.world, entity, { x: 8 });
      const before = app.world.snapshot();
      expect(() => app.step()).toThrow("read-only");
      expect(app.world.restoreStatus).toBe("ready");
      expect(app.world.snapshot()).toEqual(before);
      fail = false;
      app.step();
      expect(app.stepIndex).toBe(1);
    },
  );

  test("failed authoritative steps cannot publish partial rows, wrapped rejections or Ping events", () => {
    const Ping = defineEvent("Ping", () => ({ value: 0 }));
    const Count = defineComponent("Count", { value: u32(0) });
    const limit = new CapacityError({
      owner: "test",
      resource: "queue",
      unit: "count",
      capacity: 1,
      required: 2,
      available: 1,
      step: 0,
      message: "queue full",
    });
    const failure = new Error("aborted");
    let restoring = false;
    let notifications = 0;
    const Observer = defineRuntimeResource("Observer", {
      create: () => ({}),
      onRestore: () => {
        notifications++;
        if (!restoring) throw new Error("unexpected restore");
      },
    });
    const Raw = defineRawResource("Raw", 32);
    const State = defineBinaryResource("State", { n: u32(0) });
    let mode = "spawn";
    const app = buildTestApp(
      createApp({ maxEntities: 8, rollback: false })
        .event(Ping)
        .resource(Observer, Raw, State)
        .component(Count)
        .beforeStep("history", () => ({ world }) => {
          if (mode === "spawn") expect(world.snapshot()).toEqual(clean);
        })
        .system("update", "abort", () => (world) => {
          if (mode === "ok") return;
          if (mode === "read-only") {
            expect(world.readRawResource(Raw)[0]).toBe(0);
            expect(world.resource(State).n).toBe(0);
            expect(field.get(entity)).toBe(0);
          }
          if (mode === "direct") throw limit;
          if (mode === "wrapped")
            throw new Error("aborted", { cause: new Error("work", { cause: limit }) });
          if (mode === "spawn") {
            world.spawn();
            expect(() => world.snapshot()).toThrow("uncommitted");
          }
          if (mode === "mutate")
            world.mutate(entity, Count, (c) => {
              c.value++;
            });
          if (mode === "rng") world.rng.nextU32();
          if (mode === "raw") world.rawResource(Raw)[0] = 4;
          if (mode === "columns") world.columns(Count).value[world.indexOf(entity, Count)] = 7;
          if (mode === "cursor")
            query.each((_id, count) => {
              count.value++;
            });
          if (mode === "field") field.set(entity, 9);
          if (mode === "binary") state.n++;
          if (mode === "queued") world.commands.remove(entity, Count);
          if (mode === "ping") world.events.alloc(Ping).value = 5;
          if (mode === "drain") world.events.drain(Ping, () => {});
          if (mode === "reserve") {
            world.commands.spawn();
            world.events.alloc(Ping).value = 6;
          }
          throw failure;
        }),
    );
    const entity = app.world.spawn();
    app.world.add(entity, Count);
    const query = app.world.query(Count);
    const field = app.world.field(Count, "value");
    const state = app.world.resource(State);
    const received: number[] = [];
    app.onStepEvent(Ping, (ev) => received.push(ev.value));
    const clean = app.world.snapshot();
    const hash = app.world.stateHash();
    for (mode of [
      "spawn",
      "mutate",
      "rng",
      "raw",
      "columns",
      "cursor",
      "field",
      "binary",
      "queued",
      "ping",
      "drain",
      "reserve",
      "direct",
      "wrapped",
    ]) {
      if (mode === "drain") app.world.events.alloc(Ping).value = 8;
      const restores = app.world.restoreCount;
      let thrown: unknown;
      try {
        app.step();
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBe(mode === "wrapped" || mode === "direct" ? limit : failure);
      expect(app.world.events.pendingCount()).toBe(0);
      expect(app.world.restoreStatus).toBe("faulted");
      expect(app.world.restoreCount).toBe(restores);
      expect(notifications).toBe(restores);
      expect(() => app.world.snapshot()).toThrow(/faulted/);
      expect(() => app.step()).toThrow(/faulted/);
      restoring = true;
      app.world.restore(clean);
      restoring = false;
      expect(notifications).toBe(restores + 1);
      expect(app.world.stateHash()).toBe(hash);
      expect(app.world.aliveCount).toBe(1);
    }
    mode = "read-only";
    app.world.events.alloc(Ping).value = 7;
    expect(() => app.step()).toThrow("aborted");
    expect(app.world.restoreStatus).toBe("ready");
    mode = "ok";
    app.step();
    expect(received).toEqual([7]);
    expect(app.stepIndex).toBe(1);
    let rejected = 0;
    app.forEachBudget((b) => {
      if (b.owner === "test" && b.resource === "queue") rejected = b.rejected;
    });
    expect(rejected).toBe(2);
  });

  test("same-name ECS budgets remain distinct across rejections, restores and recorded frames", () => {
    const Link = defineComponent("Link", { n: u32(0) }, { storage: "sparse", capacity: 1 });
    const rel = defineRelation("Link", { exclusive: false, capacity: 3 });
    const Tag = defineComponent("Tag", { name: shortString(2) });
    const Label = defineComponent("Label", { name: shortString(4) });
    const platform = headlessForTests();
    let operation = "";
    const app = buildTestApp(
      createApp({ maxEntities: 16 })
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(headlessRender())
        .use(debugPlugin({ platform }))
        .component(Link, Tag, Label)
        .relation(rel)
        .system("update", "reject", () => (world) => {
          if (operation === "component:Link") world.add(world.spawn(), Link);
          if (operation === "relation:Link")
            for (let i = 0; i < 4; i++) world.relate(entity, rel, world.spawn());
          if (operation === "field:Tag.name") world.setField(entity, Tag, "name", "long");
          if (operation === "field:Label.name")
            world.mutate(entity, Label, (c) => {
              c.name = "longer";
            });
        }),
    );
    const entity = app.world.spawn();
    app.world.add(entity, Link);
    app.world.add(entity, Tag);
    app.world.add(entity, Label);
    const clean = app.world.snapshot();
    const limits = {
      "component:Link": 1,
      "relation:Link": 3,
      "field:Tag.name": 2,
      "field:Label.name": 4,
    };
    for (operation of Object.keys(limits)) {
      expect(() => app.step()).toThrow("resource=" + operation);
      app.world.restore(clean);
    }
    app.frame(0);
    const rows = app.get(Debug).frame3D()!.capacities;
    for (const [resource, capacity] of Object.entries(limits)) {
      expect(rows.find((b) => b.resource === resource)).toMatchObject({
        owner: "ecs",
        capacity,
        rejected: 1,
      });
    }
    expect(rows.find((b) => b.resource === "component:Link")?.used).toBe(1);
    expect(rows.find((b) => b.resource === "relation:Link")?.used).toBe(0);
  });

  test("authoritative capacity rejection keeps failed step unpublished while presentation pool sheds optional work, and snapshotCost reconciles", () => {
    const platform = headlessForTests({ viewport: { width: 640, height: 360 } });
    const Slot = defineComponent("AuthSlot", { value: u32(0) }, { storage: "sparse", capacity: 2 });
    const Blob = defineRawResource("VarBlob", 256, { resizable: true });
    const StepPing = defineEvent("AuthStepPing", () => ({ n: 0 }));
    const puff = defineEffect("shedPuff", {
      max: 64,
      loop: false,
      duration: 1,
      lifetime: 2,
      rate: 0,
      bursts: [{ at: 0, count: 25 }],
    });

    let shouldOverflow = false;
    const authPlugin: Plugin = {
      name: "auth",
      build(b) {
        b.component(withCapacity("auth", "slots", Slot, 2))
          .resource(Blob)
          .event(StepPing);
        b.system("update", "auth.work", () => (world) => {
          if (!shouldOverflow) return;
          // Queue partial work (command spawn + direct spawn + event) before overflowing authoritative capacity.
          world.commands.spawn();
          const extra = world.spawn();
          world.events.emit(StepPing, (ev) => {
            ev.n = 1;
          });
          world.add(extra, Slot, { value: 99 });
        });
      },
    };

    const app = buildTestApp(
      createApp({ maxEntities: 32, seed: 9, rollback: true })
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(headlessRender({ size: { width: 640, height: 360, pixelRatio: 1 } }))
        .use(particlesPlugin({ effects: [puff], budget: { low: 5, medium: 5, high: 5 } }))
        .use(authPlugin)
        .use(debugPlugin({ platform })),
    );

    const debug = app.get(Debug);
    // Fill authoritative slots to capacity (2/2) and write variable raw resource bytes.
    for (let i = 0; i < 2; i++) {
      const e = app.world.spawn();
      app.world.add(e, Slot, { value: i + 1 });
    }
    app.world.resizeRawResource(Blob, 37).fill(7);
    app.world.flush();

    // Trigger presentation particle shedding (burst 25 into budget of 5 -> sheds 20 particles!).
    const particles = app.get(Particles);
    particles.burst(particles.effects.handle("shedPuff"), { x: 0, y: 0 });
    app.frame(1 / 60 + 1e-9);
    const publishedStep = app.stepIndex;
    expect(publishedStep).toBe(1);

    // Capture a clean checkpoint before the failing step.
    const cleanSnapshot = app.world.snapshot();
    const cleanArena = app.world.arenaBytes.slice();
    const cleanHash = app.world.stateHash();
    const cleanAlive = app.world.aliveCount;

    // Now trigger authoritative rejection on the next step.
    shouldOverflow = true;
    let caught: unknown;
    try {
      app.step();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(CapacityError);
    const capErr = caught as CapacityError;
    expect(capErr.owner).toBe("auth");
    expect(capErr.resource).toBe("slots");
    expect(capErr.step).toBe(publishedStep);
    expect(capErr.required).toBe(3);
    expect(capErr.available).toBe(2);
    // Failed simulation step stayed unpublished AND faulted the World so contaminated state cannot be snapshotted or stepped!
    expect(app.stepIndex).toBe(publishedStep);
    expect(app.world.restoreStatus).toBe("faulted");
    expect(() => app.world.snapshot()).toThrow(/faulted/);
    expect(() => app.step()).toThrow(/faulted/);

    // Restoring from the known-good checkpoint cleanly eliminates partial writes, commands, and events.
    shouldOverflow = false;
    app.world.restore(cleanSnapshot);
    expect(app.world.restoreStatus).toBe("ready");
    expect(app.world.arenaBytes).toEqual(cleanArena);
    expect(app.world.stateHash()).toBe(cleanHash);
    expect(app.world.aliveCount).toBe(cleanAlive);
    expect(app.world.commands.pendingCount).toBe(0);
    expect(app.world.events.pendingCount()).toBe(0);

    // Inspection distinguishes both owners and their separate rejection counts.
    const budgets = new Map<string, { rejected: number; used: number; capacity: number }>();
    debug.forEachBudget((u) => {
      budgets.set(`${u.owner}.${u.resource}`, {
        rejected: u.rejected,
        used: u.used,
        capacity: u.capacity,
      });
    });
    expect(budgets.get("auth.slots")?.rejected).toBe(1);
    expect(budgets.get("particles.particles")?.rejected).toBeGreaterThan(0);

    // Snapshot contributors reconcile cleanly with complete captured snapshot size, and retry stepping succeeds!
    const report = debug.snapshotCost();
    const rawSnap = app.world.snapshot();
    const tableSum = report.tables.reduce((sum, t) => sum + t.bytes, 0);
    expect(report.fixedBytes + tableSum).toBe(report.totalBytes);
    expect(report.totalBytes).toBe(rawSnap.byteLength);
    expect(report.tables.some((t) => t.owner === "component:AuthSlot" && t.rows === 2)).toBe(true);
    expect(report.tables.some((t) => t.owner === "resource:VarBlob" && t.rows === 37)).toBe(true);
    app.step();
    expect(app.stepIndex).toBe(publishedStep + 1);
  });

  test("structured capacity attribution handles multi-relations and shared plugin capacity options without regex parsing", () => {
    const Knows = defineRelation("Knows", { exclusive: false, capacity: 1 });
    let overflowRel = false;
    const relApp = buildTestApp(
      createApp({ maxEntities: 16, seed: 1, rollback: true })
        .relation(Knows)
        .system("update", "rel.overflow", () => (world) => {
          if (!overflowRel) return;
          const a = world.spawn();
          const b = world.spawn();
          const c = world.spawn();
          world.relate(a, Knows, b);
          world.relate(a, Knows, c);
        }),
    );
    overflowRel = true;
    let relErr: unknown;
    try {
      relApp.step();
    } catch (e) {
      relErr = e;
    }
    expect(relErr).toBeInstanceOf(CapacityError);
    expect((relErr as CapacityError).owner).toBe("ecs");
    expect((relErr as CapacityError).resource).toBe("relation:Knows");
    expect((relErr as CapacityError).required).toBe(2);
    expect((relErr as CapacityError).available).toBe(1);
    let knowsRejected = 0;
    relApp.forEachBudget((u) => {
      if (u.owner === "ecs" && u.resource === "relation:Knows") knowsRejected = u.rejected;
    });
    expect(knowsRejected).toBe(1);

    // Dual components sharing physics2d.characters (CharacterController2D + CharacterMotor2D):
    // overflowing CharacterMotor2D attributes rejection to its exact registered budget ID.
    let overflowMotor = false;
    const physApp = buildTestApp(
      createApp({ maxEntities: 16, seed: 2, rollback: true })
        .use(transformPlugin)
        .use(
          physics2dPlugin({
            backend: box2dForTests(),
            motors: true,
            capacity: { characters: 1 },
          }),
        )
        .system("update", "motor.overflow", () => (world) => {
          if (!overflowMotor) return;
          const e1 = world.spawn();
          const e2 = world.spawn();
          world.add(e1, CharacterController2D);
          world.add(e1, CharacterMotor2D);
          world.add(e2, CharacterMotor2D);
        }),
    );
    overflowMotor = true;
    let motorErr: unknown;
    try {
      physApp.step();
    } catch (e) {
      motorErr = e;
    }
    expect(motorErr).toBeInstanceOf(CapacityError);
    expect((motorErr as CapacityError).owner).toBe("physics2d");
    expect((motorErr as CapacityError).resource).toBe("component:CharacterMotor2D");
    const physBudgets = new Map<string, number>();
    physApp.forEachBudget((u) => physBudgets.set(`${u.owner}.${u.resource}`, u.rejected));
    expect(physBudgets.get("physics2d.component:CharacterMotor2D")).toBe(1);
    expect(physBudgets.get("physics2d.characters")).toBe(0);
  });

  test("budget sampling runs 0x/frame when disabled, 1x/frame when Debug is active, and evicts deregistered columns on wrap", () => {
    // 1. Disabled: zero per-frame budget reader calls, while explicit rejection counts still record.
    const plainApp = buildTestApp(
      createApp({ maxEntities: 16, seed: 1 })
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(headlessRender({ size: { width: 320, height: 240, pixelRatio: 1 } })),
    );
    let plainReads = 0;
    plainApp.registerBudget("custom", "pool", "count", 10, () => {
      plainReads++;
      return { used: 2, capacity: 10 };
    });
    for (let i = 0; i < 10; i++) plainApp.frame(1 / 60);
    expect(plainReads).toBe(0);
    plainApp.recordBudgetRejection("custom", "pool", 3);
    let seenRej = 0;
    plainApp.forEachBudget((u) => {
      if (u.owner === "custom" && u.resource === "pool") seenRej = u.rejected;
    });
    expect(seenRej).toBe(3);

    // 2. Active Debug: reader invoked exactly 1x per frame, and deregistered budgets disappear immediately and evict on wrap.
    const platform = headlessForTests({ viewport: { width: 320, height: 240 } });
    const debugApp = buildTestApp(
      createApp({ maxEntities: 16, seed: 1 })
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(headlessRender({ size: { width: 320, height: 240, pixelRatio: 1 } }))
        .use(debugPlugin({ platform })),
    );
    const debug = debugApp.get(Debug);
    let readsA = 0;
    const unregA = debugApp.registerBudget("test", "budgetA", "count", 10, () => {
      readsA++;
      return { used: 4, capacity: 10 };
    });
    debugApp.registerBudget("test", "budgetB", "count", 10, () => ({ used: 7, capacity: 10 }));

    debugApp.frame(1 / 60);
    expect(readsA).toBe(1);
    const f0 = debug.frame3D(0)!;
    expect(f0.capacities.some((c) => c.resource === "budgetA" && c.used === 4)).toBe(true);
    expect(f0.capacities.some((c) => c.resource === "budgetB" && c.used === 7)).toBe(true);
    const colsWithA = debug.timings.frames.activeBudgetColumns;

    // Deregister A -> next frame must NOT emit all-zero A, while f0 still preserves A!
    unregA();
    debugApp.frame(1 / 60);
    expect(readsA).toBe(1);
    const f1 = debug.frame3D(1)!;
    expect(f1.capacities.some((c) => c.resource === "budgetA")).toBe(false);
    expect(f1.capacities.some((c) => c.resource === "budgetB" && c.used === 7)).toBe(true);
    expect(debug.frame3D(0)!.capacities.some((c) => c.resource === "budgetA")).toBe(true);

    // Advance past 600 frames until f0 is evicted -> column A is reclaimed!
    for (let i = 0; i < FRAME_HISTORY; i++) debugApp.frame(1 / 60);
    expect(debug.timings.frames.activeBudgetColumns).toBe(colsWithA - 1);
  });
});

describe("Physical resource attribution & async GPU timing (BUG-001)", () => {
  test("shared attachment counted once across two cameras and UI group, temporary attachment site traced over 600 frames", () => {
    const ledger = new PhysicalResourceLedger(1);
    const traceEvents: LifetimeSample[] = [];
    const unsub = ledger.trace((entry) => traceEvents.push(entry));

    const sharedBytes = 1280 * 720 * 4;
    const tempBytes = 640 * 360 * 4;
    const sharedId = ledger.create({
      resourceClass: "target",
      owner: "shared.attachment",
      bytes: sharedBytes,
      pass: "cameraA.draw",
      frame: 0,
    });
    ledger.addReader(sharedId, "camera:1");
    ledger.addReader(sharedId, "camera:2");
    ledger.addReader(sharedId, "ui:hud");

    let lastDiagnostic: RenderFrameDiagnostic | undefined;
    for (let frame = 0; frame < 600; frame++) {
      ledger.setFrame(frame);
      const tempId = ledger.create({
        resourceClass: "target",
        owner: "temp.post",
        bytes: tempBytes,
        pass: "post.temp",
        frame,
      });
      const passes: RenderPassRecord[] = [
        {
          id: "cameraA.draw",
          targetName: "shared-camA",
          targetFormat: "rgba8unorm",
          width: 1280,
          height: 720,
          draws: 4,
          vertices: 120,
          cpuMs: 0.4,
          gpuMs: 0.5,
          deviceGeneration: 1,
          physicalId: sharedId,
          view: { world: "game", entity: 1 as EntityId },
          instances: 4,
          triangles: 40,
          copies: 0,
          resolves: 1,
          readers: ledger.readersOf(sharedId),
          targetBytes: sharedBytes,
        },
        {
          id: "cameraB.draw",
          targetName: "shared-camB",
          targetFormat: "rgba8unorm",
          width: 1280,
          height: 720,
          draws: 3,
          vertices: 90,
          cpuMs: 0.3,
          gpuMs: 0.4,
          deviceGeneration: 1,
          physicalId: sharedId,
          view: { world: "game", entity: 2 as EntityId },
          instances: 3,
          triangles: 30,
          copies: 1,
          resolves: 0,
          readers: ledger.readersOf(sharedId),
          targetBytes: sharedBytes,
        },
        {
          id: "post.temp",
          targetName: "temp-pass",
          targetFormat: "rgba8unorm",
          width: 640,
          height: 360,
          draws: 1,
          vertices: 6,
          cpuMs: 0.1,
          gpuMs: 0.1,
          deviceGeneration: 1,
          physicalId: tempId,
          targetBytes: tempBytes,
        },
        {
          id: "ui.hud",
          targetName: "shared-ui",
          targetFormat: "rgba8unorm",
          width: 1280,
          height: 720,
          draws: 2,
          vertices: 24,
          cpuMs: 0.1,
          gpuMs: 0.1,
          deviceGeneration: 1,
          physicalId: sharedId,
          uiGroup: "hud",
          readers: ledger.readersOf(sharedId),
          targetBytes: sharedBytes,
        },
      ];
      lastDiagnostic = {
        backend: "webgl2",
        tier: "high",
        deviceGeneration: 1,
        stats: { ...emptyStats(), draws: 10, vertices: 240, passes: 4 },
        passes,
        batchBreaks: [],
        ui: {
          sdfDraws: 1,
          textDraws: 1,
          stencilMasks: 0,
          canvasGroups: 0,
          backdropBlurs: 0,
          backdropBlurPasses: 0,
          placements: 2,
          syncMs: 0.05,
          groups: ["hud"],
        },
        resources: ledger.snapshot(),
      };
      ledger.release(tempId, frame);
    }

    const summary = summarizeRenderDiagnostic(lastDiagnostic!);
    // Shared bytes charged ONCE across cameraA, cameraB, and UI group + tempBytes once.
    expect(summary.uniquePhysicalTargetBytes).toBe(sharedBytes + tempBytes);

    const tempCreates = traceEvents.filter((e) => e.owner === "temp.post" && e.kind === "create");
    const tempReleases = traceEvents.filter((e) => e.owner === "temp.post" && e.kind === "release");
    expect(tempCreates).toHaveLength(600);
    expect(tempReleases).toHaveLength(600);
    expect(tempCreates[0]!.stackId).toBeDefined();
    expect(ledger.stackOf(tempCreates[0]!.stackId!)).toContain("spatialMetrics.test.ts");

    unsub();
    // With trace unsubscribed, zero new events or stack captures occur, and unreferenced interned stacks are evicted.
    const countAfterUnsub = traceEvents.length;
    const silentId = ledger.create({ resourceClass: "buffer", owner: "silent", bytes: 64 });
    ledger.release(silentId);
    expect(traceEvents).toHaveLength(countAfterUnsub);
    ledger.release(sharedId);
    expect(ledger.internedStackCount).toBe(0);
    ledger.dispose();
  });

  test("controlled reader surviving scene exit is identified until release across 50 open/close cycles", () => {
    const ledger = new PhysicalResourceLedger(1);
    const events: LifetimeSample[] = [];
    const unsub = ledger.trace((e) => events.push(e));

    let heldId: number | undefined;
    for (let cycle = 0; cycle < 50; cycle++) {
      ledger.setFrame(cycle);
      const texId = ledger.create({
        resourceClass: "texture",
        owner: "scene.tex",
        bytes: 4096,
        frame: cycle,
      });
      if (cycle === 10) {
        heldId = texId;
        ledger.addReader(heldId, "controlled.reader");
        ledger.retire(heldId, cycle);
        // Retired allocation stays counted as live with its surviving reader!
        const mid = ledger.reconcile();
        expect(mid.live).toBe(1);
        expect(mid.retired).toBe(1);
        expect(mid.outstandingReaders.get(heldId)).toEqual(["controlled.reader"]);
        continue;
      }
      ledger.release(texId, cycle);
      if (cycle === 35 && heldId !== undefined) {
        ledger.removeReader(heldId, "controlled.reader");
        ledger.release(heldId, cycle);
        heldId = undefined;
      }
    }

    const retireEvent = events.find((e) => e.kind === "retire");
    expect(retireEvent?.readers).toEqual(["controlled.reader"]);

    const final = ledger.reconcile();
    expect(final.created).toBe(50);
    expect(final.released).toBe(50);
    expect(final.lost).toBe(0);
    expect(final.live).toBe(0);
    expect(final.retired).toBe(0);
    expect(final.liveBytes).toBe(0);
    expect(final.outstandingReaders.size).toBe(0);

    unsub();
    ledger.dispose();
  });

  test("async GPU timing handles out-of-order completion, disjoint intervals, unsupported timing, ring overwrite, and device loss", () => {
    const history = new FrameHistory(4);
    const correlator = new GpuTimingCorrelator(1);
    history.setOverwriteHandler((expiredId) => correlator.expire(expiredId));
    const unsub = correlator.subscribe((sample) => {
      history.attachGpuTiming(
        sample.frame,
        sample.deviceGeneration,
        sample.gpuMs,
        sample.unavailable,
      );
    });

    const emptySys = new Float32Array(0);
    const pushFrame = (step: number, gen: number, supported: boolean) => {
      const id = history.push(step, 1, 16.6, 1.0, emptySys, {
        epoch: 0,
        timestampMs: step * 16.6,
        owner: "loop",
        frameRequests: 1,
        appFrames: 1,
        presents: 1,
        offscreenWrites: 0,
        deviceGeneration: gen,
        gpuUnavailable: supported ? "pending" : "unsupported",
      });
      correlator.beginFrame(id, gen, supported);
      return id;
    };

    const f0 = pushFrame(1, 1, true);
    const f1 = pushFrame(2, 1, true);
    const f2 = pushFrame(3, 1, true);
    const f3 = pushFrame(4, 1, false);

    // Out-of-order: f1 completes BEFORE f0!
    expect(correlator.complete(f1, 1, { gpuMs: 3.25 })).toBe(true);
    expect(history.frame3D(f1)?.gpuMs).toBeCloseTo(3.25, 4);
    expect(history.frame3D(f0)?.gpuUnavailable).toBe("pending");

    expect(correlator.complete(f0, 1, { gpuMs: 1.75 })).toBe(true);
    expect(history.frame3D(f0)?.gpuMs).toBeCloseTo(1.75, 4);

    // Disjoint interval on f2, unsupported on f3.
    expect(correlator.complete(f2, 1, { disjoint: true })).toBe(true);
    expect(history.frame3D(f2)?.gpuMs).toBeUndefined();
    expect(history.frame3D(f2)?.gpuUnavailable).toBe("disjoint");
    expect(history.frame3D(f3)?.gpuUnavailable).toBe("unsupported");

    // Push f4 (gen 1, pending), then trigger device loss (gen 1 -> gen 2).
    const f4 = pushFrame(5, 1, true);
    correlator.onDeviceLoss(2);
    expect(history.frame3D(f4)?.gpuUnavailable).toBe("loss");
    // Late completion from generation 1 is rejected and never pollutes generation 2!
    expect(correlator.complete(f4, 1, { gpuMs: 99 })).toBe(false);
    expect(history.frame3D(f4)?.gpuMs).toBeUndefined();

    // Generation 2 starts fresh; ring overwrite expires pending f5.
    const f5 = pushFrame(6, 2, true);
    for (let i = 0; i < 4; i++) pushFrame(7 + i, 2, true);
    expect(history.frame3D(f5)).toBeUndefined();
    expect(correlator.complete(f5, 2, { gpuMs: 2.0 })).toBe(false);

    unsub();
    correlator.dispose();
  });

  test("GPU queries without a history consumer expire at the retention limit", () => {
    const timings = new GpuTimingCorrelator();
    for (let seq = 1; seq <= FRAME_HISTORY + 2; seq++) timings.beginFrame(seq, 0, true);
    expect(timings.pendingCount).toBe(FRAME_HISTORY);
    expect(timings.complete(1, 0, { gpuMs: 2.5 })).toBe(false);
    timings.dispose();
    expect(timings.pendingCount).toBe(0);
  });

  test("Debug history and consumed Pixi reports settle together through pause, busy and aborted frames", async () => {
    await loadWebGPU();
    await withHeadlessDomAdapter(async () => {
      const mock = createMockDiagnosticWebGPU({ supportsTimestampQuery: true });
      let abort = false;
      await runTest(
        Effect.scoped(
          Effect.gen(function* () {
            const app = yield* buildApp(
              createApp({ maxEntities: 16 })
                .use(transformPlugin)
                .use(assetsPlugin)
                .use(spritePlugin)
                .use(
                  makePixiRenderPlugin({
                    platform: mock.platform,
                    withFrame: true,
                    open: async () => mock.opened,
                  }),
                )
                .presentationFrame(
                  "after.draw",
                  () => () => {
                    if (abort) throw new Error("after draw");
                  },
                  FRAME_ORDER.draw + 0.5,
                )
                .use(debugPlugin({ platform: mock.basePlatform })),
            );
            const render = app.get(Render);
            const debug = app.get(Debug);
            const capture = () => {
              render.requestFrameDiagnostic();
              app.frame(1 / 60);
              return render.consumeFrameDiagnostic()!;
            };
            app.frame(1 / 60);
            expect(debug.frame3D()?.gpuUnavailable).toBe("not_requested");
            expect(debug.frame3D()?.resources.views.length).toBeGreaterThan(0);
            const pending = capture();
            expect(debug.frame3D()?.gpuUnavailable).toBe("pending");
            expect(capture().gpuUnavailable).toBe("pending");
            expect(capture().gpuUnavailable).toBe("pending");
            const skipped = capture();
            expect(skipped.gpuUnavailable).toBe("busy_skipped");
            expect(debug.frame3D()?.gpuUnavailable).toBe("busy_skipped");
            debug.timings.recording = false;
            expect(pending.gpuUnavailable).toBe("expired");
            expect(debug.frame3D(1)?.gpuUnavailable).toBe("expired");
            debug.timings.recording = true;
            const resumed = capture();
            expect(resumed.gpuUnavailable).toBe("pending");
            yield* Effect.promise(() => Promise.resolve());
            expect(debug.frame3D()?.gpuMs).toBeGreaterThan(0);
            expect(resumed.gpuMs).toBe(debug.frame3D()?.gpuMs);
            expect(pending.gpuMs).toBeUndefined();
            abort = true;
            expect(capture).toThrow("after draw");
            const interrupted = render.consumeFrameDiagnostic()!;
            abort = false;
            app.frame(1 / 60);
            expect(interrupted.gpuUnavailable).toBe("expired");
            expect(debug.frame3D()?.gpuUnavailable).toBe("not_requested");
          }),
        ),
      );
    });
  });
});

describe("Comparable spatial workload measurements (PERF-001..PERF-010)", () => {
  test("sustained playback retains stalls, separates explicit gaps and requires comparable warmed endpoints", () => {
    const workload = {
      scene: "control",
      seed: 42,
      units: 32,
      steps: 60,
      quality: "medium" as const,
      actionDigest: "actions",
      layoutHash: "layout",
      stateHash: "state",
      visibleCount: 32,
      eventCount: 2,
      collisionCount: 1,
      resolution: { width: 1280, height: 720, dpr: 1 },
    };
    const early: MobileRepetition = { phase: "complete", workload, intervals: [16, 16, 16, 16] };
    const late: MobileRepetition = { ...early, intervals: [18, 18, 40] };
    const loss = { reason: "device-loss" as const, gapMs: 200, reentryMs: 27 };
    const pause = { reason: "background" as const, gapMs: 9000, reentryMs: 43 };
    const partial: MobileRepetition = { ...early, intervals: [12, 125, pause, loss, 17] };
    const report = compareMobileRepetitions([
      { ...early, phase: "warmup", intervals: [1000] },
      early,
      partial,
      late,
      { ...early, phase: "incomplete", intervals: [20] },
    ]);
    expect(report.active).toMatchObject({ samples: 11, max: 125, missedPeriodsShare: 2 / 11 });
    expect(report.windows.map((w) => w.samples)).toEqual([4, 3, 3, 1]);
    expect(report.incomplete).toEqual([3, 5]);
    expect(report.interruptions).toEqual([
      { ...pause, repetition: 3, afterSamples: 2 },
      { ...loss, repetition: 3, afterSamples: 2 },
    ]);
    expect(report.comparison).toEqual({
      status: "compared",
      first: 2,
      last: 4,
      p95DeltaMs: 24,
      missedShareDelta: 1 / 3,
      temperature: "unavailable",
    });
    expect(compareMobileRepetitions([early, partial]).comparison.status).toBe("inconclusive");
    expect(
      compareMobileRepetitions([
        early,
        { ...partial, workload: { ...workload, quality: "low" } },
        late,
      ]).comparison.status,
    ).toBe("inconclusive");
    for (const change of [
      { quality: "low" as const },
      { resolution: { ...workload.resolution, dpr: 2 } },
      { actionDigest: "different" },
      { visibleCount: 31 },
    ]) {
      expect(
        compareMobileRepetitions([early, { ...late, workload: { ...workload, ...change } }])
          .comparison.status,
      ).toBe("inconclusive");
    }
    const warmedRuns: BenchmarkRun[] = [
      {
        round: 1,
        coldSamples: 0,
        warmedSamples: 60,
        workload,
        step: summarizeWindow([1]),
        frame: summarizeWindow([2]),
        unavailable: [],
      },
    ];
    const result = createBenchmarkReport({
      recipe: "mobile",
      environment: {
        host: "test",
        os: "test",
        arch: "test",
        runtime: "test",
        build: "test",
        revision: "test",
        canvasWidth: 1280,
        canvasHeight: 720,
        dpr: 1,
        viewWidth: 1280,
        viewHeight: 720,
      },
      coldRuns: [],
      warmedRuns,
      mobileRepetitions: [
        { ...early, temperatureC: 30 },
        { ...late, temperatureC: 35 },
      ],
    });
    expect(result.playback?.comparison).toMatchObject({
      status: "compared",
      temperature: "measured",
    });
    expect(result.playback?.windows.map((w) => w.temperatureC)).toEqual([30, 35]);
  });

  test("computes nearest-rank ceil(p * samples), compares 5 warmed rounds of 32-unit seed 42 workload, and rejects degraded comparisons", async () => {
    // Verify nearest-rank ceil(p * samples) directly on 100 values [1..100].
    const seq = Array.from({ length: 100 }, (_, i) => i + 1);
    const win = summarizeWindow(seq);
    expect(win.samples).toBe(100);
    expect(win.mean).toBeCloseTo(50.5, 6);
    expect(win.p50).toBe(50);
    expect(win.p95).toBe(95);
    expect(win.p99).toBe(99);
    expect(win.max).toBe(100);

    const env = {
      host: "headless",
      os: process.platform,
      arch: process.arch,
      runtime: "bun-" + Bun.version,
      build: "test",
      revision: "HEAD",
      canvasWidth: 1280,
      canvasHeight: 720,
      dpr: 1,
      viewWidth: 1280,
      viewHeight: 720,
    };

    const baselineRuns: BenchmarkRun[] = [];
    const candidateRuns: BenchmarkRun[] = [];
    await loadWebGPU();
    await withHeadlessDomAdapter(async () => {
      for (let round = 0; round < SPATIAL_RECIPE.rounds; round++) {
        baselineRuns.push(await runTest(Effect.scoped(runRound(round, false, false))));
        candidateRuns.push(await runTest(Effect.scoped(runRound(round, true, false))));
      }
    });
    const baseline = createBenchmarkReport({
      recipe: SPATIAL_RECIPE.name,
      environment: env,
      coldRuns: [],
      warmedRuns: baselineRuns,
    });
    const candidate = createBenchmarkReport({
      recipe: SPATIAL_RECIPE.name,
      environment: env,
      coldRuns: [],
      warmedRuns: candidateRuns,
    });

    // The standalone production benchmark measures the 0.10 ms budget. Test the
    // comparator at its boundary using the same recorded work, even on a busy host.
    const ok = compareBenchmarkReports(baseline, candidate);
    expect(ok.comparable).toBe(true);
    expect(ok.mismatches).toEqual([]);
    expect(ok.passed).toBe(true);
    const added = candidate.medianRun.frame.p50 - baseline.medianRun.frame.p50;
    expect(ok.addedMedianFrameMs).toBe(added);
    expect(
      compareBenchmarkReports(baseline, candidate, { maxAddedMedianFrameMs: added }).passed,
    ).toBe(true);
    expect(
      compareBenchmarkReports(baseline, candidate, { maxAddedMedianFrameMs: added - 0.01 }).passed,
    ).toBe(false);

    for (const runs of [
      candidateRuns.slice(0, 1),
      candidateRuns.map((r) => ({ ...r, step: summarizeWindow([1]), frame: summarizeWindow([1]) })),
    ]) {
      const undersampled = createBenchmarkReport({ ...candidate, warmedRuns: runs });
      expect(compareBenchmarkReports(baseline, undersampled)).toMatchObject({
        comparable: false,
        passed: false,
      });
    }
    for (const key of ["step", "frame", "checkpoint"] as const) {
      const runs = candidateRuns.slice();
      const run = runs[2]!;
      const window = run[key]!;
      runs[2] = { ...run, [key]: { ...window, samples: window.samples - 1 } };
      const short = createBenchmarkReport({ ...candidate, warmedRuns: runs });
      expect(compareBenchmarkReports(short, short)).toMatchObject({
        comparable: false,
        passed: false,
      });
    }

    // Degraded workloads (skipped units, missing collisions, reduced resolution) fail the gate!
    const degraded = createBenchmarkReport({
      recipe: SPATIAL_RECIPE.name,
      environment: env,
      coldRuns: [],
      warmedRuns: candidateRuns.map((r) => ({
        ...r,
        workload: {
          ...r.workload,
          units: 16,
          collisionCount: r.workload.collisionCount - 5,
          resolution: { width: 640, height: 360, dpr: 1 },
        },
      })),
    });
    const bad = compareBenchmarkReports(baseline, degraded, { maxAddedMedianFrameMs: 0.1 });
    expect(bad.comparable).toBe(false);
    expect(bad.passed).toBe(false);
    expect(bad.mismatches.some((m) => m.includes("units mismatch"))).toBe(true);
    expect(bad.mismatches.some((m) => m.includes("collisionCount mismatch"))).toBe(true);
    expect(bad.mismatches.some((m) => m.includes("resolution mismatch"))).toBe(true);

    // Single degraded round (1 of 5) must STILL fail comparison!
    const singleRoundDegraded = createBenchmarkReport({
      recipe: SPATIAL_RECIPE.name,
      environment: env,
      coldRuns: [],
      warmedRuns: candidateRuns.map((r, idx) =>
        idx === 0
          ? {
              ...r,
              workload: {
                ...r.workload,
                units: 16,
                collisionCount: 0,
              },
            }
          : r,
      ),
    });
    const badSingle = compareBenchmarkReports(baseline, singleRoundDegraded, {
      maxAddedMedianFrameMs: 0.1,
    });
    expect(badSingle.comparable).toBe(false);
    expect(badSingle.passed).toBe(false);
    expect(badSingle.mismatches.some((m) => m.includes("candidate round 0 units mismatch"))).toBe(
      true,
    );

    // Environment mismatch (e.g. build or dpr) must fail comparison!
    const envMismatch = createBenchmarkReport({
      recipe: SPATIAL_RECIPE.name,
      environment: { ...env, build: "development", dpr: 2 },
      coldRuns: [],
      warmedRuns: candidateRuns,
    });
    const badEnv = compareBenchmarkReports(baseline, envMismatch, { maxAddedMedianFrameMs: 0.1 });
    expect(badEnv.comparable).toBe(false);
    expect(badEnv.passed).toBe(false);
    expect(badEnv.mismatches.some((m) => m.includes("build mismatch"))).toBe(true);
    expect(badEnv.mismatches.some((m) => m.includes("viewport mismatch"))).toBe(true);

    // Mobile interval evaluation checks low (33.34 ms), medium (16.67 ms), and rejects empty arrays.
    expect(evaluateMobileIntervals([], "low").passed).toBe(false);
    expect(evaluateMobileIntervals([], "medium").passed).toBe(false);
    const goodMed = evaluateMobileIntervals(Array(100).fill(16.0), "medium");
    expect(goodMed.passed).toBe(true);
    const badLow = evaluateMobileIntervals([...Array(97).fill(20), 70, 72, 75], "low");
    expect(badLow.missedSharePassed).toBe(false);
    expect(badLow.passed).toBe(false);
  });
});
