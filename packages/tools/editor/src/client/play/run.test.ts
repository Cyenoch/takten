import { join, resolve } from "node:path";
import { createGameApp, getSubpackage, type GameModule } from "@takten/build/runtime";
import { createTestGame } from "@takten/build/testing";
import { Animations, animationPlugin } from "@takten/animation";
import { compileSkinSet } from "@takten/animation/documents";
import { Assets, assetsPlugin } from "@takten/assets";
import {
  buildApp,
  createApp,
  DEFAULT_PIN_SCENE_ASSETS_MAX_BYTES,
  SandboxRegistry,
  type App,
  type Plugin,
} from "@takten/core";
import { Debug, FRAME_HISTORY } from "@takten/debug";
import { defineComponent, i32 } from "@takten/ecs";
import { mat2d } from "@takten/math";
import {
  createSandboxClipboard,
  createSandboxFileStore,
  createSandboxStorage,
  Platform,
  wrapPlatformWithSandbox,
} from "@takten/platform";
import { headlessForTests } from "@takten/platform/testing";
import { headlessRender } from "@takten/render";
import {
  buildScene,
  ComponentRegistry,
  defineScene,
  enterScene,
  parseDocument,
  provideScenes,
  registerSceneUiHost,
  requestScene,
  resolveDocument,
  sceneEntity,
  scenesPlugin,
  type SceneData,
} from "@takten/scene";
import { textPlugin } from "@takten/text";
import { DrawnOffsets, DrawnTransforms, Transform2D, transformPlugin } from "@takten/transform";
import {
  Box,
  Show,
  signal,
  Text,
  Ui,
  UiApi,
  uiPlugin,
  type InspectedNode,
  type UiChild,
  type UiNode,
} from "@takten/ui";
import { Context, Effect, Layer, Scope } from "effect";
import { beforeAll, describe, expect, test } from "bun:test";

import { compileEditorTestModule, EDITOR_TEST_BUILD_TIMEOUT_MS } from "../../ui/testBundle";
import { EMPTY_CONTENT_SNAPSHOT, freezeRunDataSnapshot } from "../contentSnapshot";
import { withEditorDataFiles } from "../platform";
import { Store } from "../store";
import type {
  buildPlaySubpackageWiring as BuildPlaySubpackageWiringType,
  collectRequiredSubpackagesForScene as CollectRequiredSubpackagesForSceneType,
  createPlaySubpackageDataFiles as CreatePlaySubpackageDataFilesType,
  createSandboxHttpInterceptor as CreateSandboxHttpInterceptorType,
  installSandboxFetchGuard as InstallSandboxFetchGuardType,
  withPreloadedSubpackages as WithPreloadedSubpackagesType,
} from "./run";
import { editorDebugPlugin } from "./debug";
import { createLiveDevGuard } from "./liveDevGuard";
import { decodeTaktenReproRecording } from "./reproExport";
import { PlaySession, transitionPlayLifecycle, type PlayRunLifecycle } from "./session";
import { FakeServicesControl, fakeServices, Login } from "./sandboxDeps";
import { PlayRuntimeError } from "../userError";
import { spawnedName } from "./spawned";
import { Timeline } from "./timeline";

const LAMPWRIGHT = resolve(import.meta.dir, "../../../../../../examples/lampwright");
const LAMPWRIGHT_MAIN: string = resolve(LAMPWRIGHT, "src/main.ts");
const SCENE = "scenes/cellar.scene";

let buildPlaySubpackageWiring: typeof BuildPlaySubpackageWiringType;
let createPlaySubpackageDataFiles: typeof CreatePlaySubpackageDataFilesType;
let collectRequiredSubpackagesForScene: typeof CollectRequiredSubpackagesForSceneType;
let createSandboxHttpInterceptor: typeof CreateSandboxHttpInterceptorType;
let installSandboxFetchGuard: typeof InstallSandboxFetchGuardType;
let withPreloadedSubpackages: typeof WithPreloadedSubpackagesType;

beforeAll(async () => {
  ({
    mods: {
      buildPlaySubpackageWiring,
      createPlaySubpackageDataFiles,
      collectRequiredSubpackagesForScene,
      createSandboxHttpInterceptor,
      installSandboxFetchGuard,
      withPreloadedSubpackages,
    },
  } = await compileEditorTestModule<{
    readonly buildPlaySubpackageWiring: typeof BuildPlaySubpackageWiringType;
    readonly createPlaySubpackageDataFiles: typeof CreatePlaySubpackageDataFilesType;
    readonly collectRequiredSubpackagesForScene: typeof CollectRequiredSubpackagesForSceneType;
    readonly createSandboxHttpInterceptor: typeof CreateSandboxHttpInterceptorType;
    readonly installSandboxFetchGuard: typeof InstallSandboxFetchGuardType;
    readonly withPreloadedSubpackages: typeof WithPreloadedSubpackagesType;
  }>({
    resolveFrom: import.meta.dir,
    code: `export { buildPlaySubpackageWiring, createPlaySubpackageDataFiles, collectRequiredSubpackagesForScene, createSandboxHttpInterceptor, installSandboxFetchGuard, withPreloadedSubpackages } from ${JSON.stringify(join(import.meta.dir, "run.ts"))};\n`,
  }));
}, EDITOR_TEST_BUILD_TIMEOUT_MS);

async function withEditorDebug(
  now: () => number = () => performance.now(),
): Promise<GameModule["configure"]> {
  return (options, start) =>
    Effect.gen(function* () {
      // Not before the test game generated the modules that it imports.
      const { configure } = (yield* Effect.promise(() => import(LAMPWRIGHT_MAIN))) as GameModule;
      const platform = yield* Platform;
      const timed = { clock: { ...platform.clock, now } };
      return (yield* configure(options, start)).use(editorDebugPlugin(timed));
    });
}

test("600 steps of lampwright with and without debug recording produce identical state hashes", async () => {
  const configure = await withEditorDebug();
  const plain = await createTestGame(LAMPWRIGHT, { seed: 7, scene: SCENE, record: false });
  const recorded = await createTestGame(LAMPWRIGHT, {
    seed: 7,
    scene: SCENE,
    record: false,
    configure,
  });
  try {
    for (let i = 0; i < FRAME_HISTORY; i++) {
      plain.frame();
      recorded.frame();
      expect(recorded.stepIndex).toBe(plain.stepIndex);
      expect(recorded.app.world.stateHash()).toBe(plain.app.world.stateHash());
    }
    expect(recorded.stepIndex).toBe(FRAME_HISTORY);
    expect(recorded.app.get(Debug).timings.frames.length).toBe(FRAME_HISTORY);
  } finally {
    plain.close();
    recorded.close();
  }
}, 30_000);

test("debug recording reads the clock a fixed number of times a frame and keeps a fixed number of frames", async () => {
  // What it costs in time is measured by `bun run bench:engine`; here only what cannot depend on the machine.
  let reads = 0;
  const configure = await withEditorDebug(() => {
    reads++;
    return reads * 0.01;
  });
  const game = await createTestGame(LAMPWRIGHT, {
    seed: 7,
    scene: SCENE,
    record: false,
    configure,
  });
  try {
    // Two readings around every system and frame callback, and a few for the frame itself.
    const limit = 2 * (game.app.systems.length + game.app.frames.length) + 8;
    for (let i = 0; i < 2 * FRAME_HISTORY; i++) {
      const before = reads;
      game.frame();
      expect(reads - before).toBeLessThanOrEqual(limit);
    }
    expect(game.app.get(Debug).timings.frames.length).toBe(FRAME_HISTORY);
  } finally {
    game.close();
  }
}, 30_000);

async function createHeadlessPlayHarness(
  options: {
    readonly throwAtStepThreshold?: number;
    readonly delayStepMs?: number;
    readonly throwOnFrame?: () => boolean;
    /** States are kept every 60 steps, however long the steps take. */
    readonly steadyCheckpoints?: boolean;
    readonly seekHookTimeoutMs?: number;
  } = {},
) {
  const Config = defineComponent("Config", { threshold: i32(options.throwAtStepThreshold ?? 0) });
  const registry = new ComponentRegistry().register(Transform2D).register(Config);
  const documents = new Map([
    [
      "a.scene",
      parseDocument(
        JSON.stringify({
          entities: {
            hero: {
              Transform2D: { x: 10 },
              Config: { threshold: options.throwAtStepThreshold ?? 0 },
            },
          },
        }),
        "a.scene",
        registry,
      ),
    ],
  ]);
  const builtScene = buildScene("a.scene", { documents, registry });
  const initialDoc = resolveDocument(documents, registry, "a.scene");

  const storage = createSandboxStorage();
  const fileStore = createSandboxFileStore();
  const clipboard = createSandboxClipboard();
  const scope = Effect.runSync(Scope.make());
  const basePlatform = headlessForTests({}, scope);
  const sandboxed = wrapPlatformWithSandbox(basePlatform, { storage, fileStore, clipboard });
  const timeline = new Timeline({
    inputs: [],
    contentHash: "h1",
    codeHash: "h2",
    ...(options.steadyCheckpoints ? { checkpoints: { now: () => 0 } } : {}),
  });

  let gameplayFrameCalls = 0;
  let presentationFrameCalls = 0;
  const presentationAlphas: number[] = [];

  const builder = createApp()
    .use(scenesPlugin)
    .use(transformPlugin)
    .use(assetsPlugin)
    .use(fakeServices())
    .component(Config)
    .beforeStep("input.sample", () => () => {});

  for (const plugin of timeline.plugins) builder.use(plugin);

  builder
    .layer(
      Layer.effectDiscard(
        Effect.gen(function* () {
          const reg = yield* SandboxRegistry;
          const cleanups = [
            reg.register(storage),
            reg.register(fileStore),
            reg.register(clipboard),
          ];
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              for (const fn of cleanups) fn();
            }),
          );
        }),
      ),
    )
    .system("update", "logic", (sysApp) => () => {
      const { world, stepIndex } = sysApp;
      if (options.delayStepMs) {
        const until = performance.now() + options.delayStepMs;
        while (performance.now() < until) {
          // intentional slow step for scrub-slice test
        }
      }
      // Write CoW storage deterministically on step 2 so we can verify atomic rollback on step fault.
      if (stepIndex === 2) {
        Effect.runSync(storage.set("step2", "written"));
      }
      world.query(Config).each((e) => {
        const { threshold } = world.get(e, Config);
        if (threshold > 0 && stepIndex >= threshold) {
          throw new Error(`boom at step ${stepIndex + 1}`);
        }
      });
    })
    .frame("gameplay.sideEffect", (app) => () => {
      gameplayFrameCalls++;
      if (options.throwOnFrame?.()) {
        throw new Error("frame callback failed");
      }
      Effect.runSync(app.get(Platform).storage.set("side-effect", String(gameplayFrameCalls)));
    })
    .presentationFrame("viewport.gizmo", () => ({ alpha }) => {
      presentationFrameCalls++;
      presentationAlphas.push(alpha);
      if (options.throwOnFrame?.()) {
        throw new Error("presentation callback failed");
      }
    });

  const app = Effect.runSync(
    buildApp(builder).pipe(
      Effect.provideService(Platform, sandboxed.platform),
      Scope.provide(scope),
    ),
  );
  provideScenes(app, [builtScene], { resolveAsset: () => 0 });
  enterScene(app.world, "a.scene");
  app.pinSceneAssets();

  const reported: unknown[] = [];
  const editsStore = new Store({ list: [] });
  let liveUpdates = 0;

  const run = new PlaySession(
    {
      registry,
      resolveAsset: () => 0,
      sceneAtStart: () => initialDoc,
      currentSceneFile: () => "a.scene",
      onLiveUpdated: () => {
        liveUpdates++;
      },
      ...(options.seekHookTimeoutMs !== undefined && {
        seekHookTimeoutMs: options.seekHookTimeoutMs,
      }),
      onRewindLog: () => {},
      onReportError: (err) => reported.push(err),
      closeScope: (s) => Effect.runSync(Scope.close(s, Effect.void as never)),
    },
    app,
    scope,
    timeline,
    editsStore,
    { storage, fileStore, clipboard },
  );

  return {
    run,
    app,
    storage,
    reported,
    initialDoc,
    counts: () => ({ gameplayFrameCalls, presentationFrameCalls }),
    liveUpdates: () => liveUpdates,
    alphas: () => presentationAlphas,
  };
}

describe("PlayRun runtime contracts", () => {
  test("R-2 / Memo #4 / R-7 / R-9: paused_idle executes 0 steps and 0 gameplay callbacks while keeping alpha=1 & pinned assets", async () => {
    const h = await createHeadlessPlayHarness();
    try {
      expect(h.app.sceneAssetsPinBudget).toBe(DEFAULT_PIN_SCENE_ASSETS_MAX_BYTES);
      expect(h.app.tryGet(Assets)).toBeDefined();

      // Advance live frames.
      h.run.stepFrame(0.05);
      const stepsWhileRunning = h.run.timeline.step;
      expect(stepsWhileRunning).toBeGreaterThan(0);
      expect(h.counts().gameplayFrameCalls).toBe(1);

      // Pause into paused_idle: zero gameplay side effects or step advance over 30 frames.
      h.run.pause();
      expect(h.app.executionPhase).toBe("paused_idle");
      const heroEntity = sceneEntity(h.app.world, "hero");
      expect(heroEntity).toBeDefined();
      if (heroEntity !== undefined) {
        h.app.world.getResource(DrawnOffsets).set(heroEntity, { x: 50, y: 0, angle: 0 });
        const drawn = mat2d.identity();
        expect(new DrawnTransforms(h.app.world).at(drawn, heroEntity, 1)).toBe(true);
        expect(drawn.tx).toBe(10);
      }

      h.alphas().length = 0;
      for (let i = 0; i < 30; i++) {
        h.run.stepFrame(0.016);
      }
      expect(h.run.timeline.step).toBe(stepsWhileRunning);
      expect(h.counts().gameplayFrameCalls).toBe(1);
      expect(h.counts().presentationFrameCalls).toBe(31);
      expect(h.alphas().every((a) => a === 1)).toBe(true);

      // F10 single-step switches to stepping_once without running gameplay callbacks.
      h.run.stepOnce();
      expect(h.run.timeline.step).toBe(stepsWhileRunning + 1);
      expect(h.counts().gameplayFrameCalls).toBe(1);
    } finally {
      h.run.dispose();
    }
  });

  test("R-11: transitionPlayLifecycle and PlayRun self-heal from step K fault without killing rendering loop", async () => {
    // Pure state machine checks.
    let s: PlayRunLifecycle = { kind: "running" };
    s = transitionPlayLifecycle(s, {
      type: "STEP_FAULT",
      fault: { step: 5, restoredStep: 4, error: new Error("boom") },
    });
    expect(s.kind).toBe("faulted");
    expect(transitionPlayLifecycle(s, { type: "RESUME" }).kind).toBe("faulted");
    expect(transitionPlayLifecycle(s, { type: "SCRUB_BEFORE_FAULT", step: 3 }).kind).toBe("paused");
    expect(transitionPlayLifecycle(s, { type: "PARAMETER_EDITED" }).kind).toBe("paused");

    // Throws on step index 4 (step 5: transitioning 4 -> 5).
    const h = await createHeadlessPlayHarness({ throwAtStepThreshold: 4 });
    try {
      h.run.pause();
      for (let i = 0; i < 4; i++) {
        expect(h.run.stepOnce()).toBeNull();
      }
      expect(h.run.timeline.step).toBe(4);
      expect(h.storage.entries().get("step2")).toBe("written");

      // Step 5 throws -> recovers cleanly to restoredStep = 4 and transitions to faulted.
      const fault = h.run.stepOnce();
      expect(fault?.step).toBe(5);
      expect(fault?.restoredStep).toBe(4);
      expect(h.run.state.state.lifecycle.kind).toBe("faulted");
      expect(h.run.timeline.step).toBe(4);
      expect(h.reported.length).toBeGreaterThan(0);

      // Rendering presentation frame keeps running with alpha = 1 in faulted state!
      h.alphas().length = 0;
      h.run.stepFrame(0.016);
      expect(h.alphas()).toEqual([1]);
      expect(h.app.executionPhase).toBe("paused_idle");

      // Scrubbing left (< 5) heals back to paused (and rolls back step2 CoW storage at step 1).
      h.run.seek(1);
      expect(h.run.state.state.lifecycle.kind).toBe("paused");
      expect(h.run.state.state.fault).toBeNull();
      expect(h.storage.entries().has("step2")).toBe(false);

      // Trigger fault during live stepFrame(dt) up through step 5 as well.
      h.run.resume();
      h.run.stepFrame(0.15);
      expect(h.run.state.state.lifecycle.kind).toBe("faulted");
      expect(h.run.state.state.fault?.restoredStep).toBe(4);
      expect(h.run.timeline.step).toBe(4);

      // Fix crashing threshold parameter via RunEdits (retroactive-initial) -> auto-heals to paused, F10 passes!
      h.run.edits.set([{ entity: "hero", component: "Config", fields: { threshold: 99 } }]);
      expect(h.run.state.state.lifecycle.kind).toBe("paused");
      expect(h.run.stepOnce()).toBeNull();
      expect(h.run.timeline.step).toBe(5);
    } finally {
      h.run.dispose();
    }
  });

  test("Memo #2 & coalesced scrub-slice: exposes async seek hook readiness and slices >12ms seeks", async () => {
    // Steps this slow are kept every 5 steps while playing, and two of them already use up a slice.
    const h = await createHeadlessPlayHarness({ delayStepMs: 7 });
    try {
      h.run.pause();
      for (let i = 0; i < 10; i++) h.run.stepOnce();
      expect(h.run.timeline.step).toBe(10);

      const seenContexts: {
        targetStep: number;
        timelineEpoch: number;
        checkpointReady: boolean;
      }[] = [];
      let finishHook!: () => void;
      h.run.registerSeekHook(
        (ctx) =>
          new Promise<void>((resolve) => {
            seenContexts.push(ctx);
            finishHook = resolve;
          }),
      );

      // Memo #2: async seek awaits hook completion cleanly.
      let settled = false;
      const promise = h.run.seekAsync(2).then((fault) => {
        settled = true;
        return fault;
      });
      expect(settled).toBe(false);
      expect(seenContexts[0]?.targetStep).toBe(2);
      expect(seenContexts[0]?.checkpointReady).toBe(true);
      finishHook();
      expect(await promise).toBeNull();
      expect(settled).toBe(true);

      // Coalescing & >12ms frame slicing: rapid requestSeek(4) then requestSeek(9) only executes target 9 across slices.
      h.run.registerSeekHook(() => {});
      h.run.requestSeek(4);
      h.run.requestSeek(9);
      h.run.stepFrame(0);
      // From the checkpoint at 5: 4 steps * 7ms = ~28ms > 12ms budget -> must slice first!
      expect(h.run.state.state.lifecycle.kind).toBe("scrub-slice");
      let safety = 0;
      while (h.run.state.state.lifecycle.kind === "scrub-slice" && safety++ < 20) {
        h.run.stepFrame(0);
      }
      expect(h.run.state.state.lifecycle.kind).toBe("paused");
      expect(h.run.timeline.step).toBe(9);
    } finally {
      h.run.dispose();
    }
  });

  test("Defect #2: step-override and spawned entity edits clear faulted state and allow resume/stepOnce", async () => {
    const h = await createHeadlessPlayHarness({ throwAtStepThreshold: 3 });
    try {
      h.run.pause();
      for (let i = 0; i < 3; i++) expect(h.run.stepOnce()).toBeNull();
      const fault = h.run.stepOnce();
      expect(fault?.step).toBe(4);
      expect(h.run.state.state.lifecycle.kind).toBe("faulted");

      // Fix crashing threshold using explicit step-override scope -> must clear fault & return to paused.
      h.run.setEditScope("step-override");
      h.run.edits.set([{ entity: "hero", component: "Config", fields: { threshold: 99 } }]);
      expect(h.run.timeline.fault).toBeNull();
      expect(h.run.state.state.lifecycle.kind).toBe("paused");

      // Can now resume and step past step 4 cleanly.
      h.run.resume();
      expect(h.run.state.state.lifecycle.kind).toBe("running");
      expect(h.run.stepOnce()).toBeNull();
      expect(h.run.timeline.step).toBe(4);

      // Also verify runtime-spawned entity (`isSpawned` forces `step-override` even under `retroactive-initial` scope)
      // heals from faulted cleanly as well.
      h.run.setEditScope("retroactive-initial");
      const spawned = h.app.world.spawn();
      h.app.world.add(spawned, h.app.components.get("Config") as never, { threshold: 4 });
      h.app.world.flush();
      const fault5 = h.run.stepOnce();
      expect(fault5?.step).toBe(5);
      expect(h.run.state.state.lifecycle.kind).toBe("faulted");
      h.run.edits.set([
        {
          entity: spawnedName(spawned, h.app.world),
          component: "Config",
          fields: { threshold: 99 },
        },
      ]);
      expect(h.run.timeline.fault).toBeNull();
      expect(h.run.state.state.lifecycle.kind).toBe("paused");
      expect(h.run.stepOnce()).toBeNull();
      expect(h.run.timeline.step).toBe(5);
    } finally {
      h.run.dispose();
    }
  });

  test("Defect #3: successful frame leaves preStep cleared so frame callback error does not roll back step; fault recovery syncs timelineEpoch", async () => {
    let shouldThrowFrame = false;
    const h = await createHeadlessPlayHarness({ throwOnFrame: () => shouldThrowFrame });
    try {
      // Advance 2 clean live steps first.
      h.run.stepFrame(0.05);
      const stepAfterClean = h.run.timeline.step;
      expect(stepAfterClean).toBeGreaterThanOrEqual(2);

      // Trigger frame/presentation callback failure on a 0-step frame -> must NOT roll back successful step.
      shouldThrowFrame = true;
      expect(() => h.run.stepFrame(0.001)).not.toThrow();
      expect(h.run.timeline.step).toBe(stepAfterClean);

      // Also verify seek/step fault notifies timeline seek subscribers and advances timelineEpoch.
      shouldThrowFrame = false;
      let seekEvents = 0;
      h.app.onTimelineSeek(() => {
        seekEvents++;
      });
      const epochBefore = h.app.timelineEpoch;
      const err = h.run.timeline.recoverFromUncaughtStep(new Error("forced fault"));
      expect(err.restoredStep).toBe(stepAfterClean);
      expect(seekEvents).toBe(1);
      expect(h.app.timelineEpoch).toBeGreaterThan(epochBefore);
    } finally {
      h.run.dispose();
    }
  });

  test("Defect #5: PlaySession preserves OutcomeDefaults across preset toggles and never corrupts success", async () => {
    const h = await createHeadlessPlayHarness();
    try {
      const controller = h.run.fakeServices!;
      h.run.applyServicePreset("Login", "error");
      expect(h.run.getServicePresets().Login).toBe("error");
      const failed = await Effect.runPromise(Effect.result(h.app.get(Login).login()));
      expect(failed._tag).toBe("Failure");

      // Switching back to success restores original success outcome even if checked across separate snapshots.
      h.run.applyServicePreset("Login", "success");
      expect(h.run.getServicePresets().Login).toBe("success");
      const ok = await Effect.runPromise(Effect.result(h.app.get(Login).login()));
      expect(ok._tag).toBe("Success");
      expect(controller.calls.filter((c) => c.type === "login").length).toBe(2);
    } finally {
      h.run.dispose();
    }
  });

  test("Defect #6 & #7: uncached backward seek slices within 12ms budget without double notifyTimelineSeek, and async seek hooks respect preemption", async () => {
    const h = await createHeadlessPlayHarness({ delayStepMs: 7 });
    try {
      // Build 10 live steps, which leave checkpoints at 0, 5 and 10.
      h.run.pause();
      for (let i = 0; i < 10; i++) h.run.stepOnce();
      expect(h.run.timeline.step).toBe(10);

      // Defect #6: requestSeek(8) backward jump with 7ms/step (3 * 7ms = 21ms > 12ms budget) MUST enter scrub-slice on first frame!
      let seekNotifications = 0;
      h.app.onTimelineSeek(() => {
        seekNotifications++;
      });
      h.run.requestSeek(8);
      // Defect #7: while slicing, whenSeekReady() must remain pending until scrub finishes.
      let readyBeforeDone = false;
      const readyPromise = h.run.whenSeekReady().then(() => {
        readyBeforeDone = true;
      });
      await Promise.resolve();
      expect(readyBeforeDone).toBe(false);

      h.run.stepFrame(0);
      expect(h.run.state.state.lifecycle.kind).toBe("scrub-slice");
      // First backward slice must trigger notifyTimelineSeek at most once.
      expect(seekNotifications).toBe(1);

      let guard = 0;
      while (h.run.state.state.lifecycle.kind === "scrub-slice" && guard++ < 20) {
        h.run.stepFrame(0);
      }
      expect(h.run.state.state.lifecycle.kind).toBe("paused");
      expect(h.run.timeline.step).toBe(8);
      await readyPromise;
      expect(readyBeforeDone).toBe(true);

      // Hooks run once for a jump: the sandbox of the service takes none twice. Asking for the step that the game
      // is at, or letting go of the scrubber there, waits for those that still run and starts none.
      let releaseHook!: () => void;
      let hookRuns = 0;
      const unregisterHook = h.run.registerSeekHook(
        () =>
          new Promise<void>((resolve) => {
            hookRuns++;
            releaseHook = resolve;
          }),
      );
      h.run.beginScrub();
      h.run.requestSeek(7);
      let guardScrub = 0;
      while (h.run.timeline.step !== 7 && guardScrub++ < 20) h.run.stepFrame(0);
      h.run.endScrub();
      expect(hookRuns).toBe(1);
      let ready = false;
      const readyAfterRelease = h.run.whenSeekReady().then(() => {
        ready = true;
      });
      h.run.requestSeek(7);
      await Promise.resolve();
      expect([hookRuns, ready]).toEqual([1, false]);
      releaseHook();
      await readyAfterRelease;
      expect(await h.run.seekAsync(7)).toBeNull();
      expect(hookRuns).toBe(1);
      unregisterHook();

      // Defect #7: preemption — hook1 stays pending while seek(3) supersedes; hook2 on old seek must NOT run.
      const order: string[] = [];
      let releaseHook1!: () => void;
      const hook1Gate = new Promise<void>((r) => {
        releaseHook1 = r;
      });
      let firstRun = true;
      h.run.registerSeekHook(async (ctx) => {
        if (firstRun) {
          firstRun = false;
          order.push(`h1:start:${ctx.targetStep}`);
          await hook1Gate;
          order.push(`h1:end:${ctx.targetStep}`);
        } else {
          order.push(`h1:new:${ctx.targetStep}`);
        }
      });
      h.run.registerSeekHook((ctx) => {
        order.push(`h2:${ctx.targetStep}`);
      });

      const oldPromise = h.run.seekAsync(6);
      // Preempt immediately before hook1 resolves.
      const newPromise = h.run.seekAsync(3);
      releaseHook1();
      await Promise.all([oldPromise, newPromise]);
      expect(order).not.toContain("h2:6");
      expect(order).toContain("h1:new:3");
      expect(order).toContain("h2:3");
    } finally {
      h.run.dispose();
    }
  });

  test("Backward scrub-slice resumes from ReplayCheckpoints instead of resetting to step 0", async () => {
    const h = await createHeadlessPlayHarness({ delayStepMs: 1 });
    try {
      h.run.pause();
      for (let i = 0; i < 60; i++) {
        expect(h.run.stepOnce()).toBeNull();
      }
      // The live steps left checkpoints behind; the last frame is restored without replaying.
      expect(h.run.seek(0)).toBeNull();
      expect(h.run.seek(60)).toBeNull();

      let stepsExecuted = 0;
      h.app.onAfterStep(() => {
        stepsExecuted++;
      });

      // Seek backward 35 steps to step 25.
      h.run.requestSeek(25);
      h.run.stepFrame(0);
      // Must restore a checkpoint near 25 rather than resetting all the way to 0.
      expect(h.run.timeline.step).toBeGreaterThanOrEqual(20);
      let guard = 0;
      while (h.run.state.state.lifecycle.kind === "scrub-slice" && guard++ < 20) {
        h.run.stepFrame(0);
      }
      expect(h.run.state.state.lifecycle.kind).toBe("paused");
      expect(h.run.timeline.step).toBe(25);
      expect(stepsExecuted).toBeLessThan(15);
    } finally {
      h.run.dispose();
    }
  });

  test("stepping and resuming right after a jump was asked for go on from where it points", async () => {
    // Steps this slow do not arrive within one frame.
    const h = await createHeadlessPlayHarness({ delayStepMs: 7 });
    try {
      h.run.pause();
      for (let i = 0; i < 20; i++) h.run.stepOnce();

      h.run.requestSeek(8);
      expect(h.run.stepOnce()).toBeNull();
      expect(h.run.timeline.step).toBe(9);
      expect(h.run.state.state.lifecycle.kind).toBe("paused");

      h.run.requestSeek(14);
      h.run.stepFrame(0);
      expect(h.run.state.state.lifecycle.kind).toBe("scrub-slice");
      h.run.resume();
      expect(h.run.state.state.lifecycle.kind).toBe("running");
      expect([h.run.timeline.step, h.run.timeline.end]).toEqual([14, 14]);
    } finally {
      h.run.dispose();
    }
  });

  test("while the pointer holds the scrubber the game follows every frame, and panels only when it rests", async () => {
    const h = await createHeadlessPlayHarness();
    // Time passes only when the test says so, however loaded the machine is.
    const realNow = performance.now;
    let clock = realNow.call(performance);
    performance.now = () => clock;
    try {
      for (let i = 0; i < 30; i++) h.run.stepOnce();
      h.run.resume();
      h.run.beginScrub();
      expect(h.run.state.state.mode).toBe("paused");
      const before = h.liveUpdates();
      for (const target of [25, 20, 12, 18, 6]) {
        const current = h.run.timeline.step;
        h.run.requestSeek(target);
        expect(h.run.state.state.lifecycle).toEqual({ kind: "scrubbing", target, current });
        h.run.stepFrame(0);
        expect(h.run.timeline.step).toBe(target);
        expect(h.run.state.state.lifecycle).toEqual({ kind: "scrubbing", target, current: target });
        expect(h.run.state.state.step).toBe(target);
      }
      // Panels did not follow a pointer that never rested for a tenth of a second.
      expect(h.liveUpdates()).toBe(before);
      clock += 120;
      h.run.stepFrame(0);
      expect(h.liveUpdates()).toBe(before + 1);
      // Letting go where they already are tells them nothing new; elsewhere it does.
      h.run.endScrub();
      expect(h.run.state.state.lifecycle.kind).toBe("paused");
      expect(h.liveUpdates()).toBe(before + 1);
      h.run.beginScrub();
      h.run.requestSeek(9);
      h.run.stepFrame(0);
      h.run.endScrub();
      expect(h.liveUpdates()).toBe(before + 2);
    } finally {
      performance.now = realNow;
      h.run.dispose();
    }
  });

  test("letting go of the scrubber before the game arrived lets it arrive, and a fault stays in sight", () => {
    const scrubbing = { kind: "scrubbing", target: 3, current: 9 } as const;
    expect(transitionPlayLifecycle(scrubbing, { type: "END_SCRUB" })).toEqual({
      kind: "scrub-slice",
      target: 3,
      current: 9,
    });
    expect(transitionPlayLifecycle(scrubbing, { type: "SLICE_DONE", step: 3 })).toEqual({
      kind: "scrubbing",
      target: 3,
      current: 3,
    });
    expect(
      transitionPlayLifecycle(
        { kind: "scrub-slice", target: 3, current: 9 },
        { type: "BEGIN_SCRUB", step: 9 },
      ),
    ).toEqual(scrubbing);
    const faulted: PlayRunLifecycle = {
      kind: "faulted",
      fault: { step: 5, restoredStep: 4, error: new Error("boom") },
      held: false,
    };
    const held = transitionPlayLifecycle(faulted, { type: "BEGIN_SCRUB", step: 4 });
    expect(held).toEqual({ ...faulted, held: true });
    expect(transitionPlayLifecycle(held, { type: "END_SCRUB" })).toEqual(faulted);
    expect(transitionPlayLifecycle(held, { type: "SCRUB_BEFORE_FAULT", step: 2 })).toEqual({
      kind: "scrubbing",
      target: 4,
      current: 4,
    });
  });

  test("frames after a step that replaying could not reproduce are told apart, and the last frame is the game again", async () => {
    const h = await createHeadlessPlayHarness({ steadyCheckpoints: true });
    try {
      h.run.pause();
      for (let i = 0; i < 10; i++) h.run.stepOnce();
      // Something outside of the steps, as a game does that keeps state of its own.
      const hero = sceneEntity(h.app.world, "hero");
      if (hero === undefined) throw new Error("the scene has no hero");
      h.app.world.setField(hero, Transform2D, "x", 500);
      for (let i = 0; i < 10; i++) h.run.stepOnce();
      const paused = h.app.world.stateHash();

      h.run.seek(5);
      expect(h.run.state.state.divergedAt).toBeNull();
      h.run.seek(15);
      expect(h.run.state.state.divergedAt).toBe(10);
      expect(h.app.world.stateHash()).not.toBe(paused);

      h.run.resume();
      expect(h.run.state.state.divergedAt).toBeNull();
      expect([h.run.timeline.step, h.run.timeline.end]).toEqual([20, 20]);
      expect(h.app.world.stateHash()).toBe(paused);
    } finally {
      h.run.dispose();
    }
  });

  test("a game that cannot draw a frame it was scrubbed to is told once, and the scrubber still goes back", async () => {
    // As a game does that keeps entities of the frame it played last in state of its own.
    let cannotDraw = false;
    const h = await createHeadlessPlayHarness({ throwOnFrame: () => cannotDraw });
    try {
      h.run.pause();
      for (let i = 0; i < 10; i++) h.run.stepOnce();
      h.run.seek(5);
      cannotDraw = true;
      for (let i = 0; i < 3; i++) h.run.stepFrame(0);
      expect(h.run.state.state.lifecycle.kind).toBe("paused");
      expect(h.reported.length).toBe(1);

      expect(h.run.seek(10)).toBeNull();
      cannotDraw = false;
      h.run.stepFrame(0);
      h.run.resume();
      expect(h.run.state.state.lifecycle.kind).toBe("running");
      expect([h.run.timeline.step, h.run.timeline.end]).toEqual([10, 10]);
    } finally {
      h.run.dispose();
    }
  });

  test("resuming on a diverged frame tells the sandbox of the service where the game goes on", async () => {
    const h = await createHeadlessPlayHarness({ steadyCheckpoints: true });
    try {
      const told: number[] = [];
      h.run.registerSeekHook((context) => {
        told.push(context.targetStep);
      });
      h.run.pause();
      for (let i = 0; i < 10; i++) h.run.stepOnce();
      const hero = sceneEntity(h.app.world, "hero");
      if (hero === undefined) throw new Error("the scene has no hero");
      h.app.world.setField(hero, Transform2D, "x", 500);
      for (let i = 0; i < 10; i++) h.run.stepOnce();

      h.run.seek(15);
      expect(told.at(-1)).toBe(15);
      h.run.resume();
      expect(h.run.timeline.step).toBe(20);
      expect(told.at(-1)).toBe(20);
    } finally {
      h.run.dispose();
    }
  });

  test("dragging back out of a fault is scrubbing like any other drag: panels and seek hooks wait for the pointer", async () => {
    const h = await createHeadlessPlayHarness({ throwAtStepThreshold: 8 });
    try {
      let hooks = 0;
      h.run.registerSeekHook(() => {
        hooks++;
      });
      h.run.pause();
      for (let i = 0; i < 9; i++) h.run.stepOnce();
      expect(h.run.state.state.lifecycle.kind).toBe("faulted");

      h.run.beginScrub();
      const [panels, hooked] = [h.liveUpdates(), hooks];
      for (const target of [6, 4, 2]) {
        h.run.requestSeek(target);
        h.run.stepFrame(0);
        expect(h.run.state.state.lifecycle).toEqual({ kind: "scrubbing", target, current: target });
      }
      expect([h.liveUpdates(), hooks]).toEqual([panels, hooked]);
      h.run.endScrub();
      expect(h.run.state.state.lifecycle.kind).toBe("paused");
      expect([h.liveUpdates(), hooks]).toEqual([panels + 1, hooked + 1]);

      // A drag that does not get before the fault leaves it as it is.
      await h.run.whenSeekReady();
      for (let i = 0; i < 7; i++) h.run.stepOnce();
      expect(h.run.state.state.lifecycle.kind).toBe("faulted");
      h.run.beginScrub();
      h.run.requestSeek(9);
      h.run.endScrub();
      expect(h.run.state.state.lifecycle.kind).toBe("faulted");
    } finally {
      h.run.dispose();
    }
  });

  test("jumping to the step the game is at while the sandbox of the service still restores asks it for nothing twice", async () => {
    const h = await createHeadlessPlayHarness();
    try {
      const asked: number[] = [];
      let release!: () => void;
      h.run.registerSeekHook(
        (context) =>
          new Promise<void>((resolve) => {
            asked.push(context.timelineEpoch);
            release = resolve;
          }),
      );
      h.run.pause();
      for (let i = 0; i < 10; i++) h.run.stepOnce();
      h.run.seek(5);
      expect(asked.length).toBe(1);

      // A click on a marker of this step, or anything else that jumps to where the game already is.
      h.run.seek(5);
      let ready = false;
      const again = h.run.seekAsync(5).then(() => {
        ready = true;
      });
      await Promise.resolve();
      expect([asked.length, ready]).toEqual([1, false]);
      release();
      await again;
      expect([asked.length, ready]).toEqual([1, true]);
    } finally {
      h.run.dispose();
    }
  });

  test("after a jump the game does not go on before the sandbox of the service has followed", async () => {
    const h = await createHeadlessPlayHarness();
    try {
      let release!: () => void;
      h.run.registerSeekHook(
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      );
      h.run.pause();
      for (let i = 0; i < 10; i++) h.run.stepOnce();
      h.run.seek(5);
      h.run.resume();
      expect(h.run.state.state.mode).toBe("running");
      const gameplayFrames = h.counts().gameplayFrameCalls;
      for (let i = 0; i < 3; i++) h.run.stepFrame(0.05);
      // No step and no frame callback of the game: either could ask the service for something.
      expect(h.run.timeline.step).toBe(5);
      expect(h.counts().gameplayFrameCalls).toBe(gameplayFrames);

      release();
      await h.run.whenSeekReady();
      h.run.stepFrame(0.05);
      expect(h.run.timeline.step).toBeGreaterThan(5);
      expect(h.counts().gameplayFrameCalls).toBeGreaterThan(gameplayFrames);
    } finally {
      h.run.dispose();
    }
  });

  test("a single step asked for while the sandbox of the service still follows a jump is taken once it has", async () => {
    const h = await createHeadlessPlayHarness();
    try {
      let release!: () => void;
      h.run.registerSeekHook(
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      );
      h.run.pause();
      for (let i = 0; i < 10; i++) h.run.stepOnce();
      h.run.seek(5);
      expect(h.run.stepOnce()).toBeNull();
      expect(h.run.stepOnce()).toBeNull();
      h.run.stepFrame(0);
      expect(h.run.timeline.step).toBe(5);

      release();
      await h.run.whenSeekReady();
      h.run.stepFrame(0);
      expect(h.run.timeline.step).toBe(7);
      expect(h.run.state.state.mode).toBe("paused");

      // A jump takes back the steps that were still waiting.
      h.run.seek(2);
      h.run.stepOnce();
      h.run.seek(3);
      release();
      await h.run.whenSeekReady();
      h.run.stepFrame(0);
      expect(h.run.timeline.step).toBe(3);
    } finally {
      h.run.dispose();
    }
  });

  test("a sandbox of the service that does not follow a jump rests the run with the reason, and only its answer lets it go on", async () => {
    const h = await createHeadlessPlayHarness({ seekHookTimeoutMs: 20 });
    try {
      let answer: "refuse" | "hang" | "follow" = "hang";
      const signals: AbortSignal[] = [];
      h.run.registerSeekHook(({ signal }) => {
        signals.push(signal);
        if (answer === "refuse") return Promise.reject(new Error("unknown checkpoint 7"));
        return answer === "hang" ? new Promise<void>(() => {}) : undefined;
      });
      const reason = () => String(h.run.state.state.sandboxError);
      const settled = () => new Promise((resolve) => setTimeout(resolve, 60));
      h.run.pause();
      for (let i = 0; i < 10; i++) h.run.stepOnce();
      h.run.seek(5);
      await settled();
      // No step of the game failed: the run rests, it is not faulted, and the request was told to give up.
      expect([h.run.state.state.lifecycle.kind, h.run.timeline.step]).toEqual(["paused", 5]);
      expect(reason()).toContain("did not follow the jump to step 5 within 20 ms");
      expect(signals.at(-1)?.aborted).toBe(true);

      // A step asks again, and is not taken while the answer is no.
      answer = "refuse";
      expect(h.run.stepOnce()).toBeNull();
      await h.run.whenSeekReady();
      h.run.stepFrame(0);
      expect(h.run.timeline.step).toBe(5);
      expect(reason()).toContain("unknown checkpoint 7");

      // Nothing of the timeline is closed: a jump forward goes there, and asks again.
      h.run.seek(8);
      await h.run.whenSeekReady();
      expect(h.run.timeline.step).toBe(8);
      expect(reason()).toContain("unknown checkpoint 7");

      // Once it answers, the step that asks is taken and the reason is gone.
      answer = "follow";
      h.run.stepOnce();
      await h.run.whenSeekReady();
      h.run.stepFrame(0);
      expect(h.run.timeline.step).toBe(9);
      expect(h.run.state.state.sandboxError).toBeNull();

      // A run that was told to go on rests as well when the sandbox does not follow.
      answer = "hang";
      h.run.seek(2);
      h.run.resume();
      expect(h.run.state.state.mode).toBe("running");
      await settled();
      expect([h.run.state.state.mode, h.run.timeline.step]).toEqual(["paused", 2]);
      expect(reason()).toContain("did not follow the jump to step 2");
    } finally {
      h.run.dispose();
    }
  });

  test("a run that was closed hears nothing more of a sandbox that fails late, and its request is called off", async () => {
    const h = await createHeadlessPlayHarness({ seekHookTimeoutMs: 20 });
    let fail!: (error: Error) => void;
    let signal!: AbortSignal;
    h.run.registerSeekHook(
      (context) =>
        new Promise<void>((_, reject) => {
          signal = context.signal;
          fail = reject;
        }),
    );
    h.run.pause();
    for (let i = 0; i < 10; i++) h.run.stepOnce();
    h.run.seek(5);
    const [reported, revision] = [h.reported.length, h.run.state.state.revision];
    h.run.dispose();
    expect(signal.aborted).toBe(true);
    fail(new Error("unknown checkpoint 7"));
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect([h.reported.length, h.run.state.state.revision]).toEqual([reported, revision]);
    expect(h.run.state.state.sandboxError).toBeNull();
  });

  test("a drag takes back single steps that still wait for the sandbox of the service", async () => {
    const h = await createHeadlessPlayHarness();
    try {
      let release!: () => void;
      h.run.registerSeekHook(
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      );
      h.run.pause();
      for (let i = 0; i < 10; i++) h.run.stepOnce();
      h.run.seek(5);
      h.run.stepOnce();
      h.run.beginScrub();
      h.run.endScrub();
      release();
      await h.run.whenSeekReady();
      h.run.stepFrame(0);
      expect(h.run.timeline.step).toBe(5);
    } finally {
      h.run.dispose();
    }
  });

  test("PlayRun subpackage wiring resolves codeLoaders, assetSubpackages, and sceneSubpackages while EditView remains unrestricted", async () => {
    const snapshot = {
      ...EMPTY_CONTENT_SNAPSHOT,
      assetSubpackages: { "audio/sfx/hit.txt": "sfx" },
      sceneSubpackages: { "scenes/coop.scene": "scenes" },
    };
    const frozen = freezeRunDataSnapshot(snapshot);
    const registry = new ComponentRegistry({ names: { layer: ["world"] } });
    const mainDoc = buildScene("scenes/main.scene", {
      documents: new Map([
        ["scenes/main.scene", parseDocument(`{"entities":{}}`, "scenes/main.scene", registry)],
      ]),
      registry,
    });
    const coopDoc = buildScene("scenes/coop.scene", {
      documents: new Map([
        ["scenes/coop.scene", parseDocument(`{"entities":{}}`, "scenes/coop.scene", registry)],
      ]),
      registry,
    });
    const allDocs = {
      "scenes/main.scene": mainDoc,
      "scenes/coop.scene": coopDoc,
    };

    const wiring = buildPlaySubpackageWiring(frozen, allDocs, {
      play: async () => ({ startDirector: () => "director-started" }),
    });

    const rawBytes = new TextEncoder().encode("hit-sfx");
    const basePlatform = headlessForTests({
      readFile: async (path) => {
        if (path === "/assets/audio/sfx/hit.txt") return rawBytes;
        throw new Error(`Unexpected path: ${path}`);
      },
    });

    const playPlatform = withEditorDataFiles(
      basePlatform,
      ["audio/sfx/hit.txt"],
      [],
      wiring.platformOptions,
    );

    // EditView platform gets only table/locale `frozen.subpackages`, keeping asset & scene subpackages unrestricted.
    const editPlatform = withEditorDataFiles(basePlatform, ["audio/sfx/hit.txt"], [], {
      subpackages: () => snapshot.subpackages,
      dataFiles: () => ({}),
    });

    const editText = await Effect.runPromise(editPlatform.fetchText("audio/sfx/hit.txt"));
    expect(editText).toBe("hit-sfx");
    expect(editPlatform.texturePath?.("audio/sfx/hit.txt")).toBe("audio/sfx/hit.txt");

    // In PlayRun before loadSubpackage: code, asset, and deferred scene all fail explicitly.
    expect(() => getSubpackage("play")).toThrow(/not loaded/);
    const unloadedAsset = await Effect.runPromise(
      Effect.result(playPlatform.fetchText("audio/sfx/hit.txt")),
    );
    expect(unloadedAsset._tag).toBe("Failure");

    const runSession = (platformForRun: typeof playPlatform) =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const { app } = yield* createGameApp(
              {
                inputs: [],
                configure: (options) =>
                  Effect.gen(function* () {
                    const platform = yield* Platform;
                    return createApp(options).provide(Platform, {
                      backend: "headless",
                      capabilities: { deterministic: true, rollback: true },
                      layer: Layer.succeed(Platform, platform),
                    });
                  }),
              },
              {
                app: {},
                documents: wiring.playDocuments,
                ...(wiring.scenesInSubpackages
                  ? { scenesInSubpackages: wiring.scenesInSubpackages }
                  : {}),
                startScene: "scenes/main.scene",
                names: registry.nameLists,
              },
            ).pipe(Effect.provideService(Platform, platformForRun));

            expect(() => enterScene(app.world, "scenes/coop.scene")).toThrow(/subpackage "scenes"/);

            const appPlatform = app.get(Platform);
            yield* appPlatform.loadSubpackage("play");
            expect(
              getSubpackage<{ readonly startDirector: () => string }>("play").startDirector(),
            ).toBe("director-started");

            yield* appPlatform.loadSubpackage("sfx");
            expect(yield* appPlatform.fetchText("audio/sfx/hit.txt")).toBe("hit-sfx");

            yield* appPlatform.loadSubpackage("scenes");
            const coop = enterScene(app.world, "scenes/coop.scene");
            expect(coop.file).toBe("scenes/coop.scene");
          }),
        ),
      );

    await runSession(playPlatform);

    // Stop-and-restart cycle: building a fresh PlayRun platform resets code & asset subpackage state.
    const restartedPlatform = withEditorDataFiles(
      basePlatform,
      ["audio/sfx/hit.txt"],
      [],
      wiring.platformOptions,
    );
    expect(() => getSubpackage("play")).toThrow(/not loaded/);
    const restartedUnloaded = await Effect.runPromise(
      Effect.result(restartedPlatform.fetchText("audio/sfx/hit.txt")),
    );
    expect(restartedUnloaded._tag).toBe("Failure");

    await runSession(restartedPlatform);
  });

  test("PlayRun defers unloaded-subpackage skinset files to avoid startup asset failures and activates them on loadSubpackage", async () => {
    const registry = new ComponentRegistry({ names: { layer: ["world"] } });
    const mainScene = buildScene("scenes/main.scene", {
      documents: new Map([
        ["scenes/main.scene", parseDocument(`{"entities":{}}`, "scenes/main.scene", registry)],
      ]),
      registry,
    });
    const documents = {
      "scenes/main.scene": mainScene,
    };
    const tinyPng = new Uint8Array([
      137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0,
      0, 0, 31, 21, 196, 137, 0, 0, 0, 13, 73, 68, 65, 84, 120, 156, 99, 248, 255, 255, 255, 127, 0,
      9, 251, 3, 253, 5, 67, 69, 202, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
    ]);
    const enemySkinsetDoc = {
      parts: { body: { texture: "enemies/slime.png" } },
    };
    const heroSkinsetDoc = {
      parts: { body: { texture: "hero.png" } },
    };

    const snapshot = freezeRunDataSnapshot({
      ...EMPTY_CONTENT_SNAPSHOT,
      assetSubpackages: {
        "enemies/slime.png": "enemies",
        "enemies/slime.skinset.json": "enemies",
      },
    });
    const wiring = buildPlaySubpackageWiring(snapshot, documents);

    const base = headlessForTests({
      readFile: async (path) => {
        if (path === "/assets/hero.png" || path === "/assets/enemies/slime.png") {
          return tinyPng;
        }
        if (path === "/assets/enemies/slime.skinset.json") {
          return new TextEncoder().encode(JSON.stringify(compileSkinSet(enemySkinsetDoc, path)));
        }
        throw new Error(`unexpected path: ${path}`);
      },
    });
    const playPlatform = withEditorDataFiles(
      base,
      ["hero.png", "enemies/slime.png", "enemies/slime.skinset.json"],
      [],
      wiring.platformOptions,
    );

    const reported: unknown[] = [];
    const dataMap = new Map<string, unknown>([
      ["public/assets/hero.skinset.json", heroSkinsetDoc],
      ["public/assets/enemies/slime.skinset.json", enemySkinsetDoc],
    ]);
    const mockEditor = {
      connection: {
        state: {
          data: dataMap,
          status: { unsaved: [] as string[], conflicts: [] as { readonly file: string }[] },
        },
      },
      contentSnapshot: { state: EMPTY_CONTENT_SNAPSHOT },
      extensions: {
        state: {
          dataFiles: [
            {
              suffix: ".skinset.json",
              compiled: true,
              apply: (app: App, path: string, content: unknown) => {
                app
                  .get(Animations)
                  .replaceSkinSet(path, compileSkinSet(content as typeof heroSkinsetDoc, path));
              },
            },
          ],
        },
      },
      assetPathOf: (file: string) =>
        file.startsWith("public/assets/") ? file.slice("public/assets/".length) : null,
      report: (error: unknown) => reported.push(error),
    };

    const { platform: trackedPlatform, plugin: dataFilesPlugin } = createPlaySubpackageDataFiles(
      mockEditor as never,
      playPlatform,
      snapshot.assetSubpackages,
    );

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { app } = yield* createGameApp(
            {
              inputs: [],
              configure: (options) =>
                Effect.gen(function* () {
                  const p = yield* Platform;
                  return createApp(options)
                    .provide(Platform, {
                      backend: "headless",
                      capabilities: { deterministic: true, rollback: true },
                      layer: Layer.succeed(Platform, p),
                    })
                    .use(assetsPlugin)
                    .use({
                      name: "test-textures",
                      build: (b) =>
                        b.startup((started) => {
                          started.get(Assets).setLoader("texture", {
                            load: (path) => p.fetchBytes(path),
                            unload() {},
                          });
                        }),
                    })
                    .use(transformPlugin)
                    .use(animationPlugin({ readText: p.fetchText }));
                }),
            },
            {
              app: {},
              plugins: [dataFilesPlugin],
              documents: wiring.playDocuments,
              startScene: "scenes/main.scene",
              names: registry.nameLists,
            },
          ).pipe(Effect.provideService(Platform, trackedPlatform));

          const assets = app.get(Assets);
          // Boot settles with ZERO asset load errors even with unloaded-subpackage skinsets present.
          yield* assets.whenLoaded();
          expect(assets.failures()).toEqual([]);
          expect(reported).toEqual([]);

          const anim = app.get(Animations);
          expect(() => anim.skinSetOf(anim.skinSet("hero.skinset.json"))).not.toThrow();

          // Live edit on already-loaded main skinset works cleanly.
          anim.replaceSkinSet(
            "hero.skinset.json",
            compileSkinSet({ parts: { hat: { texture: "hero.png" } } }, "hero.skinset.json"),
          );

          // Loading the subpackage activates the deferred enemy skinset cleanly with zero errors.
          yield* app.get(Platform).loadSubpackage("enemies");
          const enemyHandle = anim.skinSet("enemies/slime.skinset.json");
          yield* assets.whenLoaded([enemyHandle]);
          expect(assets.failures()).toEqual([]);
          expect(() => anim.skinSetOf(enemyHandle)).not.toThrow();
        }),
      ),
    );
  });

  test("C-01: multi-scene PlaySession time-travel seek & stepBackward reconciles @takten/ui screens without ghosted overlays", () => {
    const registry = new ComponentRegistry({ names: { layer: ["world"] } });
    const titleRaw = parseDocument(`{"entities":{}}`, "scenes/title.scene", registry);
    const arenaRaw = parseDocument(`{"entities":{}}`, "scenes/arena.scene", registry);
    const allDocs = new Map([
      ["scenes/title.scene", titleRaw],
      ["scenes/arena.scene", arenaRaw],
    ]);
    const builtTitle = buildScene("scenes/title.scene", { documents: allDocs, registry });
    const builtArena = buildScene("scenes/arena.scene", { documents: allDocs, registry });

    const TitleDef = defineScene({
      id: "scenes/title.scene",
      layout: builtTitle,
      screen: () =>
        Box(
          {
            style: { opacity: 1 },
            enter: { opacity: 0, transition: { duration: 0.4 } },
            exit: { opacity: 0, transition: { duration: 0.4 } },
          },
          Text("Title Screen"),
        ),
    });
    const ArenaDef = defineScene({
      id: "scenes/arena.scene",
      layout: builtArena,
      screen: () =>
        Box(
          {
            style: { opacity: 1 },
            enter: { opacity: 0, transition: { duration: 0.4 } },
            exit: { opacity: 0, transition: { duration: 0.4 } },
          },
          Text("Arena HUD"),
        ),
    });

    const scope = Effect.runSync(Scope.make());
    const storage = createSandboxStorage();
    const fileStore = createSandboxFileStore();
    const clipboard = createSandboxClipboard();
    const basePlatform = headlessForTests({ viewport: { width: 800, height: 600 } }, scope);
    const sandboxed = wrapPlatformWithSandbox(basePlatform, { storage, fileStore, clipboard });
    const timeline = new Timeline({ inputs: [], contentHash: "ui-h1", codeHash: "ui-h2" });

    const builder = createApp({ seed: 1, stepRate: 60, deterministic: true, rollback: true })
      .use(assetsPlugin)
      .use(scenesPlugin)
      .use(transformPlugin)
      .use(headlessRender())
      .use(textPlugin())
      .use(uiPlugin({ platform: sandboxed.platform }))
      .beforeStep("input.sample", () => () => {});
    for (const p of timeline.plugins) builder.use(p);
    const app = Effect.runSync(
      buildApp(builder).pipe(
        Effect.provideService(Platform, sandboxed.platform),
        Scope.provide(scope),
      ),
    );
    const ui = app.get(UiApi) as Ui;
    registerSceneUiHost(app, {
      mount: () => () => {},
      mountScreen: ({ screen, props }) =>
        ui.mount(() => (screen as (p: unknown) => UiChild)(props)),
    });
    provideScenes(app, [TitleDef, ArenaDef], { resolveAsset: () => 0 });
    enterScene(app.world, TitleDef);
    app.world.flush();

    const resolvedTitle = resolveDocument(allDocs, registry, "scenes/title.scene");
    const resolvedArena = resolveDocument(allDocs, registry, "scenes/arena.scene");
    const session = new PlaySession(
      {
        registry,
        resolveAsset: () => 0,
        sceneAtStart: (f) => (f === "scenes/arena.scene" ? resolvedArena : resolvedTitle),
        currentSceneFile: () => "scenes/title.scene",
        onLiveUpdated: () => {},
        onRewindLog: () => {},
        onReportError: () => {},
        closeScope: (s) => Effect.runSync(Scope.close(s, Effect.void as never)),
      },
      app,
      scope,
      timeline,
      new Store({ list: [] }),
      { storage, fileStore, clipboard },
    );

    try {
      const inspectText = (node: InspectedNode): string[] => [
        ...(node.text !== undefined ? [node.text] : []),
        ...node.children.flatMap(inspectText),
      ];

      session.pause();
      session.stepOnce();
      session.stepFrame(0.5);
      expect(inspectText(ui.inspect())).toEqual(["Title Screen"]);

      // Transition to Arena at step 2.
      requestScene(app.world, "scenes/arena.scene");
      session.stepOnce();
      session.stepOnce();
      session.stepFrame(0.5);
      expect(inspectText(ui.inspect())).toEqual(["Arena HUD"]);

      // Seek back to step 1 (Title) while paused (dt = 0): zero ghost Arena HUD, Title fully snapped visible.
      expect(session.seek(1)).toBeNull();
      session.stepFrame(0);
      expect(ui.leaving.size).toBe(0);
      expect(inspectText(ui.inspect())).toEqual(["Title Screen"]);

      // Seek forward back to step 3 (Arena), then step backward across the transition (3 -> 1) cleanly.
      expect(session.seek(3)).toBeNull();
      session.stepFrame(0);
      expect(ui.leaving.size).toBe(0);
      expect(inspectText(ui.inspect())).toEqual(["Arena HUD"]);

      expect(session.seek(2)).toBeNull();
      expect(session.seek(1)).toBeNull();
      session.stepFrame(0);
      expect(ui.leaving.size).toBe(0);
      expect(inspectText(ui.inspect())).toEqual(["Title Screen"]);
    } finally {
      session.dispose();
    }
  });

  test("C-01: 3-scene backward+forward seek (C -> A -> B -> C) mounts exact scene UI tree and reveals late async HUD while paused", () => {
    const registry = new ComponentRegistry({ names: { layer: ["world"] } });
    const rawA = parseDocument(`{"entities":{}}`, "scenes/a.scene", registry);
    const rawB = parseDocument(`{"entities":{}}`, "scenes/b.scene", registry);
    const rawC = parseDocument(`{"entities":{}}`, "scenes/c.scene", registry);
    const allDocs = new Map([
      ["scenes/a.scene", rawA],
      ["scenes/b.scene", rawB],
      ["scenes/c.scene", rawC],
    ]);
    const builtA = buildScene("scenes/a.scene", { documents: allDocs, registry });
    const builtB = buildScene("scenes/b.scene", { documents: allDocs, registry });
    const builtC = buildScene("scenes/c.scene", { documents: allDocs, registry });

    const sceneCHudReady = signal(false);
    let sceneCHudBox: UiNode | undefined;

    const SceneA = defineScene({
      id: "scenes/a.scene",
      layout: builtA,
      screen: () =>
        Box(
          {
            style: { opacity: 1 },
            enter: { opacity: 0, transition: { duration: 0.4 } },
            exit: { opacity: 0, transition: { duration: 0.4 } },
          },
          Text("UI A"),
        ),
    });
    const SceneB = defineScene({
      id: "scenes/b.scene",
      layout: builtB,
      screen: () =>
        Box(
          {
            style: { opacity: 1 },
            enter: { opacity: 0, transition: { duration: 0.4 } },
            exit: { opacity: 0, transition: { duration: 0.4 } },
          },
          Text("UI B"),
        ),
    });
    const SceneC = defineScene({
      id: "scenes/c.scene",
      layout: builtC,
      screen: () =>
        Show(
          () => sceneCHudReady(),
          () =>
            (sceneCHudBox = Box(
              {
                style: { opacity: 1 },
                enter: { opacity: 0, transition: { duration: 0.4 } },
                exit: { opacity: 0, transition: { duration: 0.4 } },
              },
              Text("UI C HUD"),
            )),
          () => Box({}, Text("UI C Loading")),
        ),
    });

    const scope = Effect.runSync(Scope.make());
    const storage = createSandboxStorage();
    const fileStore = createSandboxFileStore();
    const clipboard = createSandboxClipboard();
    const basePlatform = headlessForTests({ viewport: { width: 800, height: 600 } }, scope);
    const sandboxed = wrapPlatformWithSandbox(basePlatform, { storage, fileStore, clipboard });
    const timeline = new Timeline({ inputs: [], contentHash: "abc-h1", codeHash: "abc-h2" });

    const builder = createApp({ seed: 1, stepRate: 60, deterministic: true, rollback: true })
      .use(assetsPlugin)
      .use(scenesPlugin)
      .use(transformPlugin)
      .use(headlessRender())
      .use(textPlugin())
      .use(uiPlugin({ platform: sandboxed.platform }))
      .beforeStep("input.sample", () => () => {})
      .system("update", "sceneSwitch", (app) => () => {
        if (app.stepIndex === 1) requestScene(app.world, "scenes/b.scene");
        if (app.stepIndex === 3) requestScene(app.world, "scenes/c.scene");
      });
    for (const p of timeline.plugins) builder.use(p);
    const app = Effect.runSync(
      buildApp(builder).pipe(
        Effect.provideService(Platform, sandboxed.platform),
        Scope.provide(scope),
      ),
    );
    const ui = app.get(UiApi) as Ui;
    registerSceneUiHost(app, {
      mount: () => () => {},
      mountScreen: ({ screen, props }) =>
        ui.mount(() => (screen as (p: unknown) => UiChild)(props)),
    });
    provideScenes(app, [SceneA, SceneB, SceneC], { resolveAsset: () => 0 });
    enterScene(app.world, SceneA);
    app.world.flush();

    const resolvedA = resolveDocument(allDocs, registry, "scenes/a.scene");
    const resolvedB = resolveDocument(allDocs, registry, "scenes/b.scene");
    const resolvedC = resolveDocument(allDocs, registry, "scenes/c.scene");
    const session = new PlaySession(
      {
        registry,
        resolveAsset: () => 0,
        sceneAtStart: (f) =>
          f === "scenes/c.scene" ? resolvedC : f === "scenes/b.scene" ? resolvedB : resolvedA,
        currentSceneFile: () => "scenes/a.scene",
        onLiveUpdated: () => {},
        onRewindLog: () => {},
        onReportError: () => {},
        closeScope: (s) => Effect.runSync(Scope.close(s, Effect.void as never)),
      },
      app,
      scope,
      timeline,
      new Store({ list: [] }),
      { storage, fileStore, clipboard },
    );

    try {
      const inspectText = (node: InspectedNode): string[] => [
        ...(node.text !== undefined ? [node.text] : []),
        ...node.children.flatMap(inspectText),
      ];

      session.pause();
      session.stepOnce(); // step 1: Scene A
      session.stepFrame(0.5);
      expect(inspectText(ui.inspect())).toEqual(["UI A"]);

      session.stepOnce(); // step 2: transitions to Scene B
      session.stepOnce(); // step 3: Scene B
      session.stepFrame(0.5);
      expect(inspectText(ui.inspect())).toEqual(["UI B"]);

      session.stepOnce(); // step 4: transitions to Scene C
      session.stepOnce(); // step 5: Scene C
      session.stepOnce(); // step 6: Scene C
      sceneCHudReady.set(true);
      session.stepFrame(0.5);
      expect(inspectText(ui.inspect())).toEqual(["UI C HUD"]);

      // Simulate async asset loader resetting when leaving C and resolving asynchronously after seeking back to C.
      sceneCHudReady.set(false);

      // Seek C -> A (step 1)
      expect(session.seek(1)).toBeNull();
      session.stepFrame(0);
      expect(ui.leaving.size).toBe(0);
      expect(inspectText(ui.inspect())).toEqual(["UI A"]);

      // Seek A -> B (step 3)
      expect(session.seek(3)).toBeNull();
      session.stepFrame(0);
      expect(ui.leaving.size).toBe(0);
      expect(inspectText(ui.inspect())).toEqual(["UI B"]);

      // Seek B -> C (step 5 via replay, before liveTail 6): initially mounts fallback while async load settles
      expect(session.seek(5)).toBeNull();
      session.stepFrame(0);
      expect(inspectText(ui.inspect())).toEqual(["UI C Loading"]);

      sceneCHudReady.set(true);
      session.stepFrame(0);
      expect(ui.leaving.size).toBe(0);
      expect(inspectText(ui.inspect())).toEqual(["UI C HUD"]);
      expect(sceneCHudBox?.paint.opacity).toBe(1);
    } finally {
      session.dispose();
    }
  });

  test("C-02: PlaySession.importReproRecording restores bundle recording paused at exact currentStep and stateHash", async () => {
    const h1 = await createHeadlessPlayHarness();
    try {
      h1.run.pause();
      for (let i = 0; i < 10; i++) h1.run.stepOnce();
      expect(h1.run.seek(6)).toBeNull();
      const targetHash = h1.run.app.world.stateHash();
      const exported = h1.run.exportRepro();

      const h2 = await createHeadlessPlayHarness();
      try {
        const rec = decodeTaktenReproRecording(exported.bundle);
        const fault = h2.run.importReproRecording(exported.bundle, rec);
        expect(fault).toBeNull();
        expect(h2.run.timeline.step).toBe(6);
        expect(h2.run.state.state.mode).toBe("paused");
        expect(h2.run.app.world.stateHash()).toBe(targetHash);
      } finally {
        h2.run.dispose();
      }
    } finally {
      h1.run.dispose();
    }
  });

  test("C-03: collectRequiredSubpackagesForScene resolves scene & asset subpackages without pulling unrelated subpackages, and PlayRuntimeError is classified distinctly", () => {
    const runScene = {
      formatVersion: 1 as const,
      file: "scenes/run.scene",
      fields: {},
      entities: [
        {
          id: "backdrop",
          parent: -1,
          components: { Sprite: { texture: { asset: "texture", path: "env/ash_floor.png" } } },
        },
      ],
    };
    const otherScene = {
      formatVersion: 1 as const,
      file: "scenes/coop.scene",
      fields: {},
      entities: [
        {
          id: "slime",
          parent: -1,
          components: { Sprite: { texture: { asset: "texture", path: "enemies/slime.png" } } },
        },
      ],
    };

    const required = collectRequiredSubpackagesForScene(
      "scenes/run.scene",
      { "scenes/run.scene": runScene, "scenes/coop.scene": otherScene },
      {
        subpackages: {},
        assetSubpackages: {
          "env/ash_floor.png": "arena",
          "enemies/slime.png": "enemies",
        },
        sceneSubpackages: {
          "scenes/run.scene": "scenes",
          "scenes/coop.scene": "coop",
        },
      },
    );
    expect(required.subpackages.toSorted()).toEqual(["arena", "scenes"]);

    const wrapped = new PlayRuntimeError(new Error("boom during frame"));
    expect(wrapped.name).toBe("PlayRuntimeError");
    expect(wrapped.message).toBe("boom during frame");
  });

  test("C-04: Sandbox overrides platform-services with FakeServicesControl while preserving custom game services", () => {
    class CustomWebConfig extends Context.Service<
      CustomWebConfig,
      { readonly apiBaseUrl: string }
    >()("@test/CustomWebConfig") {}
    const customWebServices: Plugin = {
      name: "platform-services",
      build(b) {
        b.provide(CustomWebConfig, {
          backend: "web",
          capabilities: { deterministic: false, rollback: false, presentationOnly: true },
          layer: Layer.succeed(CustomWebConfig, { apiBaseUrl: "http://127.0.0.1:42103" }),
        });
      },
    };
    const sandboxOverridePlugin: Plugin = {
      name: "editor.sandbox",
      build(b) {
        if (!b.hasService(FakeServicesControl)) {
          const fake = fakeServices();
          const overrideBuilder = Object.assign(Object.create(b), {
            provide: b.override.bind(b),
          });
          fake.build(overrideBuilder as Parameters<Plugin["build"]>[0]);
        }
      },
    };

    const scope = Effect.runSync(Scope.make());
    const app = Effect.runSync(
      buildApp(createApp().use(customWebServices).use(sandboxOverridePlugin)).pipe(
        Scope.provide(scope),
      ),
    );
    expect(app.get(CustomWebConfig).apiBaseUrl).toBe("http://127.0.0.1:42103");
    expect(app.tryGet(FakeServicesControl)).toBeDefined();
    expect(app.tryGet(Login)).toBeDefined();
  });

  test("C-10: createSandboxHttpInterceptor intercepts /api/auth/guest in Sandbox (schema-mock), logs calls, applies rules, and skips Editor routes", async () => {
    const guard = createLiveDevGuard({
      initialState: { mode: "sandbox", rpcBackend: "schema-mock" },
      currentStep: () => 4,
      currentEpoch: () => 1,
    });
    let rules: {
      tag: string;
      mode: "value" | "error" | "passthrough";
      valueJson?: string;
      errorMessage?: string;
    }[] = [];
    const interceptor = createSandboxHttpInterceptor({
      getRunEnv: () => guard.getState(),
      getRules: () => rules,
      recordCall: (entry) => guard.recordCall(entry),
    });

    // Relative and localhost /api/auth/guest are intercepted cleanly in Sandbox (schema-mock).
    expect(interceptor.shouldInterceptUrl("/api/auth/guest", "POST")).toBe(true);
    expect(interceptor.shouldInterceptUrl("http://127.0.0.1:42103/api/auth/guest", "POST")).toBe(
      true,
    );

    // Editor internal routes and assets are NEVER intercepted.
    expect(interceptor.shouldInterceptUrl("/_editor/ping", "GET")).toBe(false);
    expect(interceptor.shouldInterceptUrl("/_sandbox/rpc", "POST")).toBe(false);
    expect(interceptor.shouldInterceptUrl("/api/services/status", "GET")).toBe(false);
    expect(interceptor.shouldInterceptUrl("/api/content/state", "GET")).toBe(false);
    expect(interceptor.shouldInterceptUrl("/assets/hero.png", "GET")).toBe(false);

    const mockEff = interceptor.tryHttpSend({
      url: "http://127.0.0.1:42103/api/auth/guest",
      method: "POST",
      data: '{"nickname":"egg"}',
    });
    expect(mockEff).not.toBeNull();
    const res = await Effect.runPromise(mockEff!);
    expect(res.statusCode).toBe(200);
    expect(guard.records()).toHaveLength(1);
    expect(guard.records()[0]).toMatchObject({
      channel: "HttpApi",
      tag: "POST /api/auth/guest",
      ok: true,
      dryRun: true,
    });

    // Rule override returns custom JSON response via fetch interception path too.
    rules = [{ tag: "POST /api/auth/guest", mode: "value", valueJson: '{"playerId":"p1"}' }];
    const fetchRes = await interceptor.executeForFetch({
      url: "/api/auth/guest",
      method: "POST",
      data: "{}",
    });
    expect(fetchRes?.status).toBe(200);
    expect(await fetchRes?.json()).toEqual({ playerId: "p1" });
    expect(guard.records()).toHaveLength(2);

    // installSandboxFetchGuard preserves WebIDL receiver (`this === target`) for bypassed URLs
    // and uppercases lowercase HTTP methods ("post", "patch") without dropping request bodies.
    let invokedWithTarget = false;
    const targetObj: { fetch: typeof globalThis.fetch } = {
      fetch: async function (this: unknown) {
        if (this !== targetObj) throw new TypeError("Illegal invocation");
        invokedWithTarget = true;
        return new Response('{"bypassed":true}', { status: 200 });
      } as unknown as typeof globalThis.fetch,
    };
    const restoreFetchGuard = installSandboxFetchGuard(interceptor, targetObj);
    try {
      const editorRes = await targetObj.fetch("/_editor/ping");
      expect(editorRes.status).toBe(200);
      expect(invokedWithTarget).toBe(true);

      const postRes = await targetObj.fetch("/api/auth/guest", {
        method: "post",
        body: '{"nickname":"lower-post"}',
      });
      expect(postRes.status).toBe(200);
      expect(await postRes.json()).toEqual({ playerId: "p1" });
      expect(guard.records().at(-1)).toMatchObject({
        channel: "HttpApi",
        tag: "POST /api/auth/guest",
        method: "POST",
        payload: { nickname: "lower-post" },
      });

      const patchRes = await targetObj.fetch("/api/profile", {
        method: "patch",
        body: '{"hp":42}',
      });
      expect(patchRes.status).toBe(200);
      expect(guard.records().at(-1)).toMatchObject({
        channel: "HttpApi",
        tag: "PATCH /api/profile",
        method: "PATCH",
        payload: { hp: 42 },
      });
    } finally {
      restoreFetchGuard();
    }

    // Out-of-order disposal (Run #1 disposes AFTER Run #2 installs) must NOT clobber Run #2
    // or leak Run #1 onto target.fetch after Run #2 disposes.
    const originalFetch = targetObj.fetch;
    const guard2 = createLiveDevGuard({
      initialState: { mode: "sandbox", rpcBackend: "schema-mock" },
      currentStep: () => 1,
      currentEpoch: () => 1,
    });
    const interceptor2 = createSandboxHttpInterceptor({
      getRunEnv: () => guard2.getState(),
      getRules: () => [
        {
          tag: "GET /api/second",
          mode: "value",
          valueJson: '{"run":2}',
        },
      ],
      recordCall: (rec) => guard2.recordCall(rec),
    });

    const restoreRun1 = installSandboxFetchGuard(interceptor, targetObj);
    const restoreRun2 = installSandboxFetchGuard(interceptor2, targetObj);
    // Run #1 disposes while Run #2 is active.
    restoreRun1();
    restoreRun1(); // idempotent
    const run2Res = await targetObj.fetch("/api/second");
    expect(run2Res.status).toBe(200);
    expect(await run2Res.json()).toEqual({ run: 2 });
    // Run #2 disposes -> targetObj.fetch returns to the exact originalFetch with zero leaked wrapper.
    restoreRun2();
    expect(targetObj.fetch).toBe(originalFetch);
  });

  test("Neon #1 & #5: truncated .takten-repro imports cleanly, clears stale prior edits, and preserves multi-scene startScene", async () => {
    const h1 = await createHeadlessPlayHarness({ steadyCheckpoints: true });
    try {
      h1.run.pause();
      for (let i = 0; i < 120; i++) h1.run.stepOnce();
      h1.run.seek(95);
      const targetHash = h1.run.app.world.stateHash();
      const baseBundle = h1.run.exportRepro().bundle;
      const fullRec = decodeTaktenReproRecording(baseBundle);
      const snapAt60 = h1.run.timeline.snapshotAtOrBefore(60)!;
      expect(snapAt60.step).toBe(60);
      const truncatedRec = {
        ...fullRec,
        firstStep: snapAt60.step,
        initialHash: snapAt60.initialHash,
        state: snapAt60.state,
        steps: fullRec.steps.slice(snapAt60.step - fullRec.firstStep),
      };
      const truncatedBundle = {
        ...baseBundle,
        firstStep: snapAt60.step,
        masterInputs: {
          ...baseBundle.masterInputs,
          initialHash: snapAt60.initialHash,
          stepCount: truncatedRec.steps.length,
          truncated: true,
        },
      };

      const h2 = await createHeadlessPlayHarness({ steadyCheckpoints: true });
      try {
        h2.run.pause();
        h2.run.stepOnce();
        h2.run.edits.set([{ entity: "hero", component: "Transform2D", fields: { x: 999 } }]);
        expect(h2.run.edits.canUndo).toBe(true);
        expect(h2.run.edits.isSet("hero", "Transform2D", "x")).toBe(true);

        const fault = h2.run.importReproRecording(truncatedBundle, truncatedRec);
        expect(fault).toBeNull();
        expect(h2.run.timeline.first).toBe(60);
        expect(h2.run.timeline.step).toBe(95);
        expect(h2.run.app.world.stateHash()).toBe(targetHash);
        expect(h2.run.edits.isSet("hero", "Transform2D", "x")).toBe(false);
        expect(h2.run.timeline.initialEntityOps()).toEqual([]);
        expect(h2.run.edits.canUndo).toBe(false);
        expect(h2.run.edits.canRedo).toBe(false);
      } finally {
        h2.run.dispose();
      }
    } finally {
      h1.run.dispose();
    }

    // Multi-scene export preserves initial startScene ("scenes/lobby.scene") after scene transition.
    const registry = new ComponentRegistry({ names: { layer: ["world"] } });
    const lobbyRaw = parseDocument(`{"entities":{}}`, "scenes/lobby.scene", registry);
    const runRaw = parseDocument(`{"entities":{}}`, "scenes/run.scene", registry);
    const allDocs = new Map([
      ["scenes/lobby.scene", lobbyRaw],
      ["scenes/run.scene", runRaw],
    ]);
    const LobbyDef = defineScene({
      id: "scenes/lobby.scene",
      layout: buildScene("scenes/lobby.scene", { documents: allDocs, registry }),
    });
    const RunDef = defineScene({
      id: "scenes/run.scene",
      layout: buildScene("scenes/run.scene", { documents: allDocs, registry }),
    });
    const scope = Effect.runSync(Scope.make());
    const storage = createSandboxStorage();
    const fileStore = createSandboxFileStore();
    const clipboard = createSandboxClipboard();
    const sandboxed = wrapPlatformWithSandbox(headlessForTests({}, scope), {
      storage,
      fileStore,
      clipboard,
    });
    const timeline = new Timeline({ inputs: [], contentHash: "ms-1", codeHash: "ms-2" });
    const builder = createApp({ seed: 1, stepRate: 60, deterministic: true, rollback: true })
      .use(assetsPlugin)
      .use(scenesPlugin)
      .use(transformPlugin)
      .use(headlessRender())
      .beforeStep("input.sample", () => () => {});
    for (const p of timeline.plugins) builder.use(p);
    const app = Effect.runSync(
      buildApp(builder).pipe(
        Effect.provideService(Platform, sandboxed.platform),
        Scope.provide(scope),
      ),
    );
    provideScenes(app, [LobbyDef, RunDef], { resolveAsset: () => 0 });
    enterScene(app.world, LobbyDef);
    app.world.flush();
    const resolvedLobby = resolveDocument(allDocs, registry, "scenes/lobby.scene");
    const resolvedRun = resolveDocument(allDocs, registry, "scenes/run.scene");
    const msSession = new PlaySession(
      {
        registry,
        resolveAsset: () => 0,
        sceneAtStart: (f) => (f === "scenes/run.scene" ? resolvedRun : resolvedLobby),
        currentSceneFile: () => (app.stepIndex > 0 ? "scenes/run.scene" : "scenes/lobby.scene"),
        onLiveUpdated: () => {},
        onRewindLog: () => {},
        onReportError: () => {},
        closeScope: (s) => Effect.runSync(Scope.close(s, Effect.void as never)),
      },
      app,
      scope,
      timeline,
      new Store({ list: [] }),
      { storage, fileStore, clipboard },
    );
    try {
      msSession.pause();
      msSession.stepOnce();
      requestScene(app.world, "scenes/run.scene");
      msSession.stepOnce();
      const exported = msSession.exportRepro();
      expect(exported.bundle.sceneFile).toBe("scenes/lobby.scene");
    } finally {
      msSession.dispose();
    }
  });

  test("Neon #6: nested subpackage scene paths resolve dependencies and promote preloaded scenes past withSceneData", () => {
    const grottoScene: SceneData = {
      formatVersion: 1 as const,
      file: "scenes/caverns/glowshroom_grotto.scene",
      fields: {},
      entities: [
        {
          id: "floor",
          parent: -1,
          components: {
            TileLayer: { map: { asset: "tilemap", path: "env/glowshroom_grotto.tilemap.json" } },
          },
        },
        {
          id: "boss-portal",
          parent: -1,
          components: {
            SceneLink: { next: { asset: "scene", path: "scenes/caverns/lair.scene" } },
          },
        },
      ],
    };
    const lairScene = {
      formatVersion: 1 as const,
      file: "scenes/caverns/lair.scene",
      fields: {},
      entities: [
        {
          id: "boss",
          parent: -1,
          components: { Sprite: { texture: { asset: "texture", path: "enemies/boss.png" } } },
        },
      ],
    };
    const allDocs: Record<string, SceneData> = {
      "scenes/caverns/glowshroom_grotto.scene": grottoScene,
      "scenes/caverns/lair.scene": lairScene,
    };
    const snapshot = {
      subpackages: {},
      dataFiles: {},
      assetSubpackages: {
        "env/glowshroom_grotto.tilemap.json": "arena",
        "enemies/boss.png": "bosses",
      },
      sceneSubpackages: {
        "scenes/caverns/glowshroom_grotto.scene": "caverns",
        "scenes/caverns/lair.scene": "caverns-boss",
      },
    };

    const req = collectRequiredSubpackagesForScene(
      "scenes/caverns/glowshroom_grotto.scene",
      allDocs,
      snapshot,
    );
    expect(req.subpackages.toSorted()).toEqual(["arena", "bosses", "caverns", "caverns-boss"]);
    expect(req.jsonAssets).toEqual(["env/glowshroom_grotto.tilemap.json"]);

    const rawWiring = buildPlaySubpackageWiring(snapshot, allDocs);
    expect(Object.keys(rawWiring.playDocuments)).toEqual([]);
    expect(rawWiring.scenesInSubpackages).toEqual(snapshot.sceneSubpackages);

    const effective = withPreloadedSubpackages(rawWiring, allDocs, new Set(req.subpackages));
    expect(Object.keys(effective.playDocuments).toSorted()).toEqual([
      "scenes/caverns/glowshroom_grotto.scene",
      "scenes/caverns/lair.scene",
    ]);
    expect(effective.scenesInSubpackages).toBeUndefined();
  });
});
