import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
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
} from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { Debug, FRAME_HISTORY } from "@takten/debug";
import { defineComponent, i32 } from "@takten/ecs";
import { button, defineActions, inputPlugin, vector, type Actions } from "@takten/input";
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
  presentationPart,
  registerSceneUiHost,
  requestScene,
  resolveDocument,
  sceneEntity,
  scenesPlugin,
  type SceneData,
} from "@takten/scene";
import { textPlugin } from "@takten/text";
import {
  DrawnOffsets,
  DrawnTransforms,
  Transform2D,
  Transform3D,
  transform3D,
  transformPlugin,
} from "@takten/transform";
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
import { Effect, Exit, Layer, Scope } from "effect";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { compileEditorTestModule, EDITOR_TEST_BUILD_TIMEOUT_MS } from "../../ui/testBundle";
import {
  createSandboxServer,
  StaleTimelineEpochError,
  UnknownCheckpointError,
} from "../../sandboxServer";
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
import { decodeTaktenReproRecording, parseTaktenRepro } from "./reproExport";
import { resolveEntityByKey } from "./entityRef";
import { refreshPlayScene } from "./scenePresentation";
import { PlaySession, transitionPlayLifecycle, type PlayRunLifecycle } from "./session";
import { fakeServices, Login } from "./sandboxDeps";
import { createSandboxDbBridge } from "./sandboxDevtools";
import { PlayRuntimeError } from "../userError";
import { spawnedName } from "./spawned";
import { Timeline } from "./timeline";
import { playEvents } from "./replayEvents";

const SCENE = "scenes/cellar.scene";
const REPO_NODE_MODULES = resolve(import.meta.dir, "../../../node_modules");
let debugFixtureRoot: string | undefined;
let debugFixtureMain: string;

afterAll(() => {
  if (debugFixtureRoot) rmSync(debugFixtureRoot, { recursive: true, force: true });
});

async function ensureDebugFixture(): Promise<string> {
  if (debugFixtureRoot) return debugFixtureRoot;
  debugFixtureRoot = mkdtempSync(join(tmpdir(), "takten-play-debug-"));
  symlinkSync(REPO_NODE_MODULES, join(debugFixtureRoot, "node_modules"));
  debugFixtureMain = resolve(debugFixtureRoot, "src/main.ts");
  await Bun.write(
    join(debugFixtureRoot, "takten.json"),
    JSON.stringify({ name: "play-debug-fixture", startScene: SCENE }),
  );
  await Bun.write(
    join(debugFixtureRoot, SCENE),
    JSON.stringify({
      entities: {
        actor: { Transform2D: { x: 100, y: 120 } },
        beacon: { Transform2D: { x: 300, y: 240 } },
      },
    }),
  );
  await Bun.write(
    join(debugFixtureRoot, "src/authoring.ts"),
    `import { ComponentRegistry } from "@takten/scene";
import { authoring as transform } from "@takten/transform/authoring";
export const registry = new ComponentRegistry().use(transform);
`,
  );
  await Bun.write(
    debugFixtureMain,
    `import { createApp, type AppOptions } from "@takten/core";
import { Platform } from "@takten/platform";
import { headlessRender } from "@takten/render";
import { scenesPlugin } from "@takten/scene/runtime";
import { Transform2D, transformPlugin } from "@takten/transform";
import { Effect } from "effect";

export const inputs = [];

export const configure = Effect.fn("PlayDebugFixture.configure")(function* (options: AppOptions) {
  const platform = yield* Platform;
  const builder = createApp({ maxEntities: 64, deterministic: true, rollback: true, ...options })
    .use(scenesPlugin)
    .use(transformPlugin)
    .use(headlessRender({ platform }));
  builder.system("update", "fixture.move", ({ world }) => {
    const actors = world.query(Transform2D);
    return () => {
      actors.each((_, t) => {
        t.x += 1.5;
      });
    };
  });
  return builder;
});
`,
  );
  return debugFixtureRoot;
}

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
  await ensureDebugFixture();
  return (options, start) =>
    Effect.gen(function* () {
      // Not before the test game generated the modules that it imports.
      const { configure } = (yield* Effect.promise(() => import(debugFixtureMain))) as GameModule;
      const platform = yield* Platform;
      const timed = { clock: { ...platform.clock, now } };
      return (yield* configure(options, start)).use(editorDebugPlugin(timed));
    });
}

test("600 steps with and without debug recording produce identical state hashes", async () => {
  const project = await ensureDebugFixture();
  const configure = await withEditorDebug();
  const plain = await createTestGame(project, { seed: 7, scene: SCENE, record: false });
  const recorded = await createTestGame(project, {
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
  const project = await ensureDebugFixture();
  let reads = 0;
  const configure = await withEditorDebug(() => {
    reads++;
    return reads * 0.01;
  });
  const game = await createTestGame(project, {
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
    readonly actions?: Actions;
    readonly throwAtStepThreshold?: number;
    readonly delayStepMs?: number;
    readonly throwOnFrame?: () => boolean;
    /** States are kept every 60 steps, however long the steps take. */
    readonly steadyCheckpoints?: boolean;
    readonly seekHookTimeoutMs?: number;
  } = {},
) {
  const Config = defineComponent("Config", {
    threshold: i32(options.throwAtStepThreshold ?? 0),
    hits: i32(0),
    total: i32(0),
  });
  const registry = new ComponentRegistry().register(Transform2D).register(Config, {
    fields: { hits: { state: true, debug: true }, total: { role: "derived" } },
  });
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
    inputs: options.actions ? [options.actions.resource] : [],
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
    .component(Config);
  if (options.actions) builder.use(inputPlugin(options.actions, basePlatform.input));
  else builder.beforeStep("input.sample", () => () => {});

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
    .frame("gameplay.sideEffect", () => () => {
      gameplayFrameCalls++;
      if (options.throwOnFrame?.()) {
        throw new Error("frame callback failed");
      }
      Effect.runSync(storage.set("side-effect", String(gameplayFrameCalls)));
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
    input: basePlatform.input,
    app,
    scope,
    storage,
    reported,
    initialDoc,
    counts: () => ({ gameplayFrameCalls, presentationFrameCalls }),
    liveUpdates: () => liveUpdates,
    alphas: () => presentationAlphas,
  };
}

describe("PlayRun runtime contracts", () => {
  test("Play removes the last visual on undo and still detects edits to the bare scene", () => {
    const file = "level.scene";
    const registry = new ComponentRegistry().register(Transform3D);
    const content = (entities: object) =>
      new Map([[file, parseDocument(JSON.stringify({ entities }), file, registry)]]);
    const bare = content({});
    const app = buildTestApp(
      createApp({ maxEntities: 8, presentationEntities: 8 }).use(scenesPlugin).use(transform3D()),
    );
    provideScenes(app, [buildScene(file, { documents: bare, registry })]);
    const visit = enterScene(app, file);
    const hash = app.world.stateHash();
    refreshPlayScene(app, content({ sky: { domain: "presentation", Transform3D: {} } }), registry);
    app.frame(0);
    const sky = presentationPart(app, visit, "sky")!;
    expect(app.presentation.isActive(sky)).toBeTrue();
    refreshPlayScene(app, bare, registry);
    app.frame(0);
    expect(app.presentation.isAlive(sky)).toBeFalse();
    expect(() => refreshPlayScene(app, content({ hero: { Transform3D: {} } }), registry)).toThrow(
      /Restart playback/,
    );
    expect(app.world.stateHash()).toBe(hash);
  });

  test("the input track follows recorded actions through import, seek, takeover and restore", async () => {
    const actions = defineActions({
      jump: button({ keys: ["Space"] }),
      move: vector({ left: ["KeyA"], right: ["KeyD"] }),
    });
    const source = await createHeadlessPlayHarness({ actions });
    const copy = await createHeadlessPlayHarness({ actions });
    try {
      const { run, input } = source;
      run.pause();
      expect(run.state.state.initialScene).toBe("a.scene");
      run.stepOnce();
      input.emit({ type: "keydown", code: "KeyD" });
      run.stepBy(3);
      input.emit({ type: "keyup", code: "KeyD" });
      run.stepOnce();
      input.emit({ type: "keydown", code: "Space" });
      input.emit({ type: "keyup", code: "Space" });
      run.stepBy(2);
      const spans = [
        { first: 2, end: 4, label: "move (1, 0)" },
        { first: 6, end: 6, label: "jump" },
      ];
      expect(run.state.state.inputSpans).toEqual(spans);
      run.seek(1);
      const { bundle } = run.exportRepro();
      await copy.run.importReproRecording(bundle, decodeTaktenReproRecording(bundle));
      expect(copy.run.state.state.inputSpans).toEqual(spans);
      copy.run.seek(3);
      copy.run.takeOver();
      copy.input.emit({ type: "keydown", code: "KeyA" });
      copy.run.stepBy(2);
      expect(copy.run.state.state.inputSpans).toEqual([
        { first: 2, end: 3, label: "move (1, 0)" },
        { first: 4, end: 5, label: "move (-1, 0)" },
      ]);
      copy.run.returnToOriginal();
      expect(copy.run.state.state.inputSpans).toEqual(spans);
    } finally {
      source.run.dispose();
      copy.run.dispose();
    }
  });

  test("a divergent import has no writable tail and only an earlier verified frame permits takeover", async () => {
    const h = await createHeadlessPlayHarness({ steadyCheckpoints: true });
    try {
      h.run.pause();
      for (let i = 0; i < 80; i++) h.run.stepOnce();
      h.run.seek(70);
      const { bundle } = h.run.exportRepro();
      const recorded = decodeTaktenReproRecording(bundle);
      const steps = recorded.steps.map((step, i) =>
        i === 50 ? { ...step, hash: step.hash ^ 1 } : step,
      );
      await h.run.importReproRecording(bundle, { ...recorded, steps });
      expect(h.run.state.state.playback.phase).toBe("diverged");
      expect(h.run.state.state.playback.canReturnLive).toBeFalse();
      h.run.stepBy(10);
      expect(h.run.timeline.step).toBe(70);
      h.run.takeOver();
      h.run.returnToLive();
      expect(h.run.timeline.step).toBe(70);
      expect(h.run.timeline.end).toBe(80);
      expect(h.run.state.state.playback.canTakeOver).toBeFalse();
      h.run.seek(30);
      expect(h.run.state.state.divergedAt).toBe(51);
      expect(playEvents(h.run, "mismatch")).toMatchObject([{ step: 51, target: 51 }]);
      expect(h.run.state.state.playback.canTakeOver).toBeTrue();
    } finally {
      h.run.dispose();
    }
  });

  test("a rejected initial hierarchy change preserves the paused world, cursor and source", async () => {
    const { run, app } = await createHeadlessPlayHarness();
    try {
      run.pause();
      run.stepBy(8);
      run.seek(3);
      const before = app.world.stateHash();
      expect(() =>
        run.edits.createInitialEntity({
          file: "a.scene",
          entity: "child",
          parent: "missing",
          components: { Transform2D: {} },
        }),
      ).toThrow(/missing/);
      expect(run.timeline.step).toBe(3);
      expect(app.world.stateHash()).toBe(before);
      expect(run.timeline.inAttempt).toBeFalse();
      expect(run.timeline.initialEntityOps()).toEqual([]);
      run.seek(8);
      expect(run.timeline.step).toBe(8);
    } finally {
      run.dispose();
    }
  });

  test("editing the initial hierarchy after a live step override preserves recorded input", async () => {
    const { run } = await createHeadlessPlayHarness();
    try {
      run.pause();
      run.stepBy(8);
      run.setEditScope("step-override");
      run.edits.set([{ entity: "hero", component: "Transform2D", fields: { y: 42 } }]);
      run.edits.createInitialEntity({
        file: "a.scene",
        entity: "child",
        parent: "hero",
        components: { Transform2D: {} },
      });
      expect(run.timeline.step).toBe(8);
      expect(run.exportRepro().bundle.masterInputs.stepCount).toBe(8);
      run.edits.deleteInitialEntity({ file: "a.scene", entity: "hero" });
      expect(run.timeline.end).toBe(8);
    } finally {
      run.dispose();
    }
  });

  test("deleting an edited subtree removes its initial and step overrides from the exported attempt", async () => {
    const source = await createHeadlessPlayHarness();
    const copy = await createHeadlessPlayHarness();
    try {
      const { run } = source;
      run.pause();
      run.stepBy(8);
      run.seek(4);
      run.edits.createInitialEntity({
        file: "a.scene",
        entity: "child",
        parent: "hero",
        components: { Transform2D: {} },
      });
      run.edits.set([{ entity: "child", component: "Transform2D", fields: { x: 321 } }]);
      run.setEditScope("step-override");
      run.edits.set(
        ["hero", "child"].map((entity) => ({
          entity,
          component: "Transform2D",
          fields: { y: 42 },
        })),
      );
      const imported = run.exportRepro().bundle;
      await copy.run.importReproRecording(imported, decodeTaktenReproRecording(imported));
      copy.run.edits.deleteInitialEntity({ file: "a.scene", entity: "hero" });
      const exported = copy.run.exportRepro().bundle;
      expect(exported.initialScenePatch.entityOps).toEqual([
        { kind: "delete", file: "a.scene", entity: "hero" },
      ]);
      expect(exported.stepOverrides).toEqual([]);
      expect(exported.initialScenePatch.fieldEdits).toEqual([]);
      copy.run.returnToOriginal();
      expect(copy.run.exportRepro().bundle.stepOverrides).toEqual(imported.stepOverrides);
      run.edits.deleteInitialEntity({ file: "a.scene", entity: "hero" });
      const { bundle } = run.exportRepro();
      expect(bundle.initialScenePatch.fieldEdits).toEqual([]);
      expect(bundle.stepOverrides).toEqual([]);
      expect(run.edits.canUndo).toBeFalse();
      expect(bundle.initialScenePatch).toEqual(exported.initialScenePatch);
      const fresh = await createHeadlessPlayHarness();
      try {
        const result = await fresh.run.verifyImport(
          exported,
          decodeTaktenReproRecording(exported),
          new AbortController().signal,
        );
        expect(result.verdict).toBe("verified");
      } finally {
        fresh.run.dispose();
      }
    } finally {
      source.run.dispose();
      copy.run.dispose();
    }
  });

  test("an imported creation keeps its edits across slot changes and can be removed independently", async () => {
    const source = await createHeadlessPlayHarness();
    const copy = await createHeadlessPlayHarness();
    const fresh = await createHeadlessPlayHarness();
    try {
      const run = source.run;
      run.pause();
      run.stepBy(8);
      run.seek(4);
      run.edits.createInitialEntity({
        file: "a.scene",
        entity: "lamp",
        components: { Transform2D: {} },
      });
      run.edits.set([{ entity: "lamp", component: "Transform2D", fields: { x: 321 } }]);
      run.setEditScope("step-override");
      run.edits.set([{ entity: "lamp", component: "Transform2D", fields: { y: 42 } }]);
      const original = run.exportRepro().bundle;
      await copy.run.importReproRecording(original, decodeTaktenReproRecording(original));
      copy.run.timeline.setGhostWatchedEntities(["lamp"]);
      copy.run.edits.deleteInitialEntity({ file: "a.scene", entity: "lamp" });
      expect(copy.run.timeline.ghostTrajectory()?.tracks[0]?.points).toContainEqual(
        expect.objectContaining({ step: 4, x: 321, y: 42 }),
      );
      expect(copy.run.timeline.divergence).toBeNull();
      expect(copy.run.writeBackRestriction()).toBeNull();
      expect(copy.run.exportRepro().bundle.initialScenePatch.entityOps).toEqual([]);
      copy.run.returnToOriginal();
      expect(copy.run.exportRepro().bundle.stepOverrides).toEqual(original.stepOverrides);
      copy.run.edits.deleteInitialEntity({ file: "a.scene", entity: "hero" });
      const exported = copy.run.exportRepro().bundle;
      const recording = decodeTaktenReproRecording(exported);
      const result = await fresh.run.verifyImport(
        exported,
        recording,
        new AbortController().signal,
      );
      expect(result.verdict).toBe("verified");
      await fresh.run.importReproRecording(exported, recording);
      const before = fresh.app.world.stateHash();
      expect(() =>
        fresh.run.edits.createInitialEntity({
          file: "a.scene",
          entity: "hero",
          components: { Transform2D: {} },
        }),
      ).toThrow(/reused lifetime/);
      expect(fresh.app.world.stateHash()).toBe(before);
    } finally {
      source.run.dispose();
      copy.run.dispose();
      fresh.run.dispose();
    }
  });

  test("exporting mid-edit verifies the unseen suffix and uses lifetimes after slot changes", async () => {
    const source = await createHeadlessPlayHarness();
    const copy = await createHeadlessPlayHarness();
    try {
      const { run } = source;
      run.pause();
      for (let i = 0; i < 12; i++) run.stepOnce();
      run.seek(5);
      run.edits.createInitialEntity({
        file: "a.scene",
        entity: "lamp",
        components: { Transform2D: {} },
      });
      run.edits.set([{ entity: "lamp", component: "Transform2D", fields: { x: 321 } }]);
      run.setEditScope("step-override");
      run.edits.set([{ entity: "lamp", component: "Transform2D", fields: { y: 42 } }]);
      run.edits.deleteInitialEntity({ file: "a.scene", entity: "hero" });
      const before = source.app.world.stateHash();
      const { bundle } = run.exportRepro();
      expect(run.timeline.step).toBe(5);
      expect(source.app.world.stateHash()).toBe(before);
      expect(bundle.evidence.hashes).toHaveLength(13);
      const recording = decodeTaktenReproRecording(bundle);
      const result = await copy.run.verifyImport(bundle, recording, new AbortController().signal);
      expect(result).toMatchObject({ verdict: "verified", checked: { from: 0, through: 12 } });
      run.seek(12);
      expect(result.finalHash).toBe(source.app.world.stateHash());
    } finally {
      source.run.dispose();
      copy.run.dispose();
    }
  });

  test("a re-export preserves the omitted suffix and explicit gaps", async () => {
    const source = await createHeadlessPlayHarness();
    const copy = await createHeadlessPlayHarness();
    try {
      source.run.pause();
      source.run.stepBy(6);
      source.run.seek(2);
      const original = source.run.exportRepro().bundle;
      const gap = { step: 5, reason: "missing service observation" };
      const imported = {
        ...original,
        originalEndStep: 12,
        truncation: ["suffix" as const],
        masterInputs: { ...original.masterInputs, truncated: true },
        evidence: { ...original.evidence, gaps: [gap] },
      };
      await copy.run.importReproRecording(imported, decodeTaktenReproRecording(imported));
      const exported = copy.run.exportRepro().bundle;
      expect(exported.originalEndStep).toBe(12);
      expect(exported.truncation).toEqual(["suffix"]);
      copy.run.edits.set([{ entity: "hero", component: "Transform2D", fields: { x: 321 } }]);
      copy.run.seek(6);
      expect(copy.run.writeBackRestriction()).toContain(gap.reason);
      expect(copy.run.exportRepro().bundle.evidence.gaps).toContainEqual(gap);
    } finally {
      source.run.dispose();
      copy.run.dispose();
    }
  });

  test("a fault beyond the exported cursor belongs to the artifact, not the paused session", async () => {
    const source = await createHeadlessPlayHarness();
    const copy = await createHeadlessPlayHarness();
    try {
      const { run } = source;
      run.pause();
      run.stepBy(12);
      run.seek(3);
      run.edits.set([{ entity: "hero", component: "Config", fields: { threshold: 6 } }]);
      const { bundle } = run.exportRepro();
      expect(bundle.diagnostics.fault).toMatchObject({ step: 7, restoredStep: 6 });
      expect(run.timeline.step).toBe(3);
      expect(run.timeline.fault).toBeNull();
      const recording = decodeTaktenReproRecording(bundle);
      const result = await copy.run.verifyImport(bundle, recording, new AbortController().signal);
      expect(result.verdict).toBe("reproduced-fault");
      await copy.run.importReproRecording(bundle, recording);
      copy.run.edits.set([{ entity: "hero", component: "Config", fields: { threshold: 99 } }]);
      copy.run.seek(12);
      expect(copy.run.writeBackRestriction()).toBeNull();
      const fixed = copy.run.exportRepro().bundle;
      expect(fixed.diagnostics.fault).toBeNull();
      expect(fixed.evidence.gaps).toEqual([]);
      const fresh = await createHeadlessPlayHarness();
      try {
        const healed = await fresh.run.verifyImport(
          fixed,
          decodeTaktenReproRecording(fixed),
          new AbortController().signal,
        );
        expect(healed).toMatchObject({ verdict: "verified", checked: { from: 0, through: 12 } });
      } finally {
        fresh.run.dispose();
      }
    } finally {
      source.run.dispose();
      copy.run.dispose();
    }
  });

  test("an exported attempt reopens with its hierarchy, effective hashes and step-local storage", async () => {
    const source = await createHeadlessPlayHarness();
    const copy = await createHeadlessPlayHarness();
    try {
      const { run } = source;
      run.pause();
      for (let i = 0; i < 71; i++) {
        if (i === 20) source.storage.apply!(new Map([["choice", { from: null, to: "door" }]]));
        run.stepOnce();
      }
      run.seek(12);
      for (const entity of ["parent", "child"]) {
        run.edits.createInitialEntity({
          file: "a.scene",
          entity,
          components: { Transform2D: { x: 2 } },
          ...(entity === "child" && { parent: "parent" }),
        });
      }
      run.edits.set([{ entity: "hero", component: "Transform2D", fields: { x: 321 } }]);
      run.setEditScope("step-override");
      run.edits.set([{ entity: "hero", component: "Transform2D", fields: { y: 42 } }]);
      run.seek(71);
      const endHash = source.app.world.stateHash();
      run.seek(66);
      const bundle = parseTaktenRepro(run.exportRepro().json);
      const recording = decodeTaktenReproRecording(bundle);
      const result = await copy.run.verifyImport(bundle, recording, new AbortController().signal);
      expect(result).toMatchObject({
        verdict: "verified",
        checked: { from: 0, through: 71 },
        finalHash: endHash,
      });
      expect(await copy.run.importReproRecording(bundle, recording)).toBeNull();
      expect(copy.run.timeline.step).toBe(66);
      expect(copy.app.world.stateHash()).toBe(source.app.world.stateHash());
      expect(copy.run.timeline.overrideSteps()).toEqual([12]);
      for (const step of [0, 11, 12, 19, 20, 71, 12, 0, 71]) {
        copy.run.seek(step);
        const world = copy.app.world;
        expect(copy.run.state.state.playback.restriction).toBeNull();
        const hero = sceneEntity(world, "hero")!;
        expect(world.getField(hero, Transform2D, "x")).toBe(321);
        expect(world.getField(hero, Transform2D, "y")).toBe(step < 12 ? 0 : 42);
        expect(resolveEntityByKey(world, "child")).toBeDefined();
        expect(copy.storage.entries().get("choice")).toBe(step < 20 ? undefined : "door");
        if (step === 71) expect(world.stateHash()).toBe(endHash);
      }
      expect(copy.run.timeline.firstDivergence).toBeNull();
      copy.run.seek(11);
      copy.run.takeOver();
      copy.run.pause();
      copy.run.stepOnce();
      expect(copy.run.timeline.overrideSteps()).toEqual([]);
      expect(parseTaktenRepro(copy.run.exportRepro().json).stepOverrides).toEqual([]);
      copy.run.returnToOriginal();
      copy.run.seek(71);
      expect(copy.app.world.stateHash()).toBe(endHash);
      run.returnToOriginal();
      expect(resolveEntityByKey(source.app.world, "child")).toBeUndefined();
    } finally {
      copy.run.dispose();
      source.run.dispose();
    }
  });

  test("import enforces role permissions through the last step even when the cursor is earlier", async () => {
    const source = await createHeadlessPlayHarness();
    const candidate = await createHeadlessPlayHarness();
    try {
      source.run.pause();
      source.run.stepBy(4);
      source.run.seek(2);
      source.run.setEditScope("step-override");
      source.run.edits.set([{ entity: "hero", component: "Config", fields: { hits: 7 } }]);
      source.run.seek(4);
      source.run.seek(1);
      const { bundle } = source.run.exportRepro();
      const recording = decodeTaktenReproRecording(bundle);
      const verify = (edited: typeof bundle) =>
        candidate.run.verifyImport(edited, recording, new AbortController().signal);
      const patch = bundle.stepOverrides[0]!;
      expect(patch.field).toBe("hits");
      await expect(
        verify({ ...bundle, stepOverrides: [{ ...patch, field: "total" }] }),
      ).rejects.toThrow(/Config.total.*derived/);
    } finally {
      candidate.run.dispose();
      source.run.dispose();
    }
  });

  test("editing history recomputes the attempt without changing the source or promoting a step", async () => {
    const { run, app } = await createHeadlessPlayHarness();
    try {
      run.pause();
      for (let step = 0; step < 80; step++) run.stepOnce();
      const original = run.timeline.masterRecording();
      const endHash = app.world.stateHash();
      run.seek(30);
      const cursorHash = app.world.stateHash();
      run.edits.set([{ entity: "hero", component: "Transform2D", fields: { x: 321 } }]);
      expect(run.state.state.playback.source).toBe("attempt");
      expect(run.timeline.end).toBe(80);
      run.setEditScope("step-override");
      run.edits.set([{ entity: "hero", component: "Transform2D", fields: { x: 600 } }]);
      const x = () => app.world.getField(sceneEntity(app.world, "hero")!, Transform2D, "x");
      run.seek(29);
      expect(x()).toBe(321);
      run.seek(30);
      expect(x()).toBe(600);
      const evidence = run.timeline.exportReproHistory();
      expect(evidence.selection).toBe("attempt");
      expect(evidence.hashes[30]).toBe(app.world.stateHash());
      expect(evidence.hashes).toHaveLength(81);
      expect(run.timeline.step).toBe(30);
      run.seek(80);
      const complete = run.timeline.exportReproHistory();
      expect(complete.hashes).toHaveLength(81);
      expect(complete.hashes[80]).toBe(app.world.stateHash());
      run.returnToOriginal();
      expect(app.world.stateHash()).toBe(cursorHash);
      expect(run.timeline.masterRecording()).toEqual(original);
      expect(run.timeline.overrideSteps()).toEqual([]);
      expect(run.timeline.exportReproHistory().selection).toBe("original");
      expect(run.edits.canUndo).toBeFalse();
      run.returnToLive();
      expect(app.world.stateHash()).toBe(endHash);
    } finally {
      run.dispose();
    }
  });

  test("the first rewind to zero follows the real sandbox and retries a lost acknowledgement with a fresh epoch", async () => {
    const h = await createHeadlessPlayHarness();
    const scope = Scope.makeUnsafe();
    try {
      const server = await Effect.runPromise(createSandboxServer().pipe(Scope.provide(scope)));
      const bridge = createSandboxDbBridge({
        postControl: (command) => Effect.runPromise(server.control(command)),
      });
      const initial = await bridge.resetRun("first", 1, h.app.timelineEpoch);
      const followed: number[][] = [];
      let loseReply = false;
      h.run.registerSeekHook(async ({ targetStep, deltaSteps, timelineEpoch, signal }) => {
        followed.push([targetStep, deltaSteps, timelineEpoch]);
        await bridge.restoreForSeek(targetStep, timelineEpoch, signal);
        if (loseReply) throw new Error("lost reply");
      });
      h.run.pause();
      h.app.stepN(10);
      h.run.seek(0);
      h.run.stepOnce();
      expect(h.app.stepIndex).toBe(0);
      await h.run.whenSeekReady();
      expect(followed).toEqual([[0, -10, 1]]);
      expect(server.currentEpoch()).toBe(1);
      h.run.stepFrame(0);
      expect(h.app.stepIndex).toBe(1);
      const stale = await Effect.runPromise(
        Effect.flip(
          server.control({ _tag: "RestoreCheckpoint", dbCheckpointId: initial, nextEpoch: 1 }),
        ),
      );
      expect(stale).toBeInstanceOf(StaleTimelineEpochError);

      loseReply = true;
      h.run.seek(0);
      h.run.stepOnce();
      h.run.stepOnce();
      await h.run.whenSeekReady();
      expect(String(h.run.state.state.sandboxError)).toContain("lost reply");
      expect(server.currentEpoch()).toBe(2);
      loseReply = false;
      h.run.stepOnce();
      await h.run.whenSeekReady();
      expect(followed.at(-1)).toEqual([0, 0, 3]);
      expect(server.currentEpoch()).toBe(3);
      h.run.stepFrame(0);
      expect(h.app.stepIndex).toBe(1);
      expect(h.run.state.state.sandboxError).toBeNull();

      await bridge.resetRun("replacement", 1, 0);
      const expired = await Effect.runPromise(
        Effect.flip(
          server.control({ _tag: "RestoreCheckpoint", dbCheckpointId: initial, nextEpoch: 4 }),
        ),
      );
      expect(expired).toBeInstanceOf(UnknownCheckpointError);
      expect(server.currentEpoch()).toBe(0);
      expect(await bridge.restoreForSeek(0, 1)).toBe(true);
    } finally {
      h.run.dispose();
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });

  test("an attempt keeps its own suffix and returns to the original cursor, storage and live tail", async () => {
    const { run, storage, app } = await createHeadlessPlayHarness();
    try {
      run.pause();
      for (let step = 0; step < 153; step++) {
        if (step === 70) Effect.runSync(storage.set("choice", "original"));
        run.stepOnce();
      }
      const source = run.timeline.masterRecording();
      const endHash = app.world.stateHash();
      run.seek(49);
      const cursorHash = app.world.stateHash();
      expect(run.state.state.playback.canTakeOver).toBeTrue();
      run.takeOver();
      run.pause();
      Effect.runSync(storage.set("choice", "attempt"));
      for (let i = 0; i < 5; i++) run.stepOnce();
      expect([run.timeline.step, run.timeline.end]).toEqual([54, 54]);
      expect(run.state.state.playback.source).toBe("attempt");
      run.returnToOriginal();
      expect(run.state.state.playback.phase).toBe("history");
      expect(run.timeline.step).toBe(49);
      expect(app.world.stateHash()).toBe(cursorHash);
      expect(storage.entries().has("choice")).toBeFalse();
      expect(run.timeline.masterRecording()).toEqual(source);
      run.seek(90);
      expect(storage.entries().get("choice")).toBe("original");
      run.returnToLive();
      expect(run.timeline.step).toBe(153);
      expect(app.world.stateHash()).toBe(endHash);
      run.stepOnce();
      expect(run.timeline.end).toBe(154);
    } finally {
      run.dispose();
    }
  });

  test("relative steps settle the latest request from 153 to 8 before moving", async () => {
    for (const [delta, expected] of [
      [-1, 7],
      [1, 9],
      [10, 18],
      [-10, 0],
    ] as const) {
      const h = await createHeadlessPlayHarness();
      try {
        h.run.pause();
        h.app.stepN(153);
        h.run.requestSeek(8);
        expect(h.run.stepBy(delta)).toBeNull();
        expect(h.run.timeline.step).toBe(expected);
        expect(h.run.state.state.step).toBe(expected);
        expect(h.run.timeline.end).toBe(153);
        h.run.stepBy(200);
        h.run.stepOnce();
        expect(h.run.timeline.step).toBe(153);
      } finally {
        h.run.dispose();
      }
    }
  });

  test("a sliced drag settles once at the replacement target with the full displacement", async () => {
    const h = await createHeadlessPlayHarness({ steadyCheckpoints: true });
    const originalNow = performance.now;
    let clock = originalNow.call(performance);
    try {
      h.run.pause();
      h.app.stepN(153);
      const follows: number[][] = [];
      h.run.registerSeekHook(({ targetStep, deltaSteps }) => {
        follows.push([targetStep, deltaSteps]);
      });
      performance.now = () => clock;
      h.app.onAfterStep(() => {
        clock += 7;
      });
      const before = h.liveUpdates();
      h.run.beginScrub();
      h.run.requestSeek(80);
      h.run.stepFrame(0);
      expect(h.run.timeline.step).toBeLessThan(80);
      expect(h.run.timeline.step).toBeGreaterThanOrEqual(60);
      h.run.requestSeek(12);
      h.run.endScrub();
      for (let i = 0; i < 12 && h.run.timeline.step !== 12; i++) h.run.stepFrame(0);
      expect(h.run.timeline.step).toBe(12);
      expect(h.liveUpdates()).toBe(before + 1);
      expect(follows).toEqual([[12, -141]]);
      await h.run.whenSeekReady();
    } finally {
      performance.now = originalNow;
      h.run.dispose();
    }
  });

  test("watching a suffix twice preserves the original inputs and never advances beyond its end", async () => {
    const h = await createHeadlessPlayHarness();
    const { run, app } = h;
    try {
      run.pause();
      for (let step = 0; step < 153; step++) run.stepOnce();
      const original = run.timeline.masterRecording();
      const lastHash = app.world.stateHash();
      for (const speed of [1, 2]) {
        run.seek(49);
        run.resume();
        expect(run.timeline.end).toBe(153);
        for (let frame = 0; frame < 105 && run.state.state.mode === "running"; frame++) {
          run.stepFrame(speed * app.stepDt);
        }
        expect(run.state.state.mode).toBe("paused");
        expect(run.timeline.step).toBe(153);
        expect(app.world.stateHash()).toBe(lastHash);
        expect(run.timeline.masterRecording()).toEqual(original);
        expect(h.counts().gameplayFrameCalls).toBe(0);
      }
      run.seek(149);
      run.stepBy(10);
      run.stepOnce();
      expect([run.timeline.step, run.timeline.end]).toEqual([153, 153]);
      expect(run.state.state.playback.canStepForward).toBeFalse();
      run.resume();
      expect(run.timeline.step).toBe(0);
    } finally {
      run.dispose();
    }
  });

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
      expect(h.run.state.state.fault?.error).toBeUndefined();
      expect(h.run.state.state.playback.phase).toBe("live-paused");
      expect(h.run.stepOnce()).toBeNull();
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
      expect(playEvents(h.run, "fault")).toMatchObject([{ step: 5, target: 4, kind: "fault" }]);

      // Only a takeover can run past the recorded boundary into the failed step.
      h.run.takeOver();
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
      expect([h.run.timeline.step, h.run.timeline.end]).toEqual([14, 20]);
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
      expect(h.run.state.state.divergedAt).toBe(11);
      expect(h.app.world.stateHash()).not.toBe(paused);

      h.run.resume();
      h.run.takeOver();
      expect(h.run.timeline.step).toBe(15);
      expect(h.run.state.state.playback.phase).toBe("diverged");
      h.run.returnToLive();
      expect(h.run.state.state.divergedAt).toBe(11);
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
      h.run.returnToLive();
      expect(h.run.state.state.lifecycle.kind).toBe("running");
      expect([h.run.timeline.step, h.run.timeline.end]).toEqual([10, 10]);
    } finally {
      h.run.dispose();
    }
  });

  test("returning to live from a diverged frame tells the sandbox of the service where the game goes on", async () => {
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
      await h.run.whenSeekReady();
      h.run.returnToLive();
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
      h.run.returnToLive();
      await h.run.whenSeekReady();
      h.run.stepOnce();
      expect(h.run.state.state.lifecycle.kind).toBe("faulted");
      h.run.beginScrub();
      h.run.requestSeek(9);
      h.run.endScrub();
      expect(h.run.state.state.lifecycle.kind).toBe("faulted");
    } finally {
      h.run.dispose();
    }
  });

  test("a replaced target cancels its follow immediately and a late reply cannot unlock the next step", async () => {
    const h = await createHeadlessPlayHarness();
    try {
      h.run.pause();
      h.app.stepN(153);
      const requests: { signal: AbortSignal; release: () => void }[] = [];
      h.run.registerSeekHook(
        ({ signal }) => new Promise<void>((release) => requests.push({ signal, release })),
      );
      h.run.seek(80);
      h.run.stepOnce();
      h.run.requestSeek(12);
      expect(requests[0]?.signal.aborted).toBe(true);
      const ready = h.run.whenSeekReady();
      h.run.stepOnce();
      expect(requests).toHaveLength(2);
      requests[0]!.release();
      await Promise.resolve();
      h.run.stepFrame(0.1);
      expect(h.app.stepIndex).toBe(12);
      expect(h.counts().gameplayFrameCalls).toBe(0);
      expect(h.run.state.state.playback.phase).toBe("waiting");
      requests[1]!.release();
      await ready;
      h.run.stepFrame(0);
      expect(h.app.stepIndex).toBe(13);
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
      expect(h.counts().gameplayFrameCalls).toBe(gameplayFrames);
      expect(h.run.state.state.playback.phase).toBe("replaying");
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
      h.run.pause();
      for (let i = 0; i < 10; i++) h.run.stepOnce();
      h.run.seek(5);
      h.run.stepOnce();
      h.run.stepOnce();
      expect(signals).toHaveLength(1);
      const firstEpoch = h.app.timelineEpoch;
      await h.run.whenSeekReady();
      // No step of the game failed: the run rests, it is not faulted, and the request was told to give up.
      expect([h.run.state.state.lifecycle.kind, h.run.timeline.step]).toEqual(["paused", 5]);
      expect(reason()).toContain("did not follow the jump to step 5 within 20 ms");
      expect(signals.at(-1)?.aborted).toBe(true);

      // A step asks again, and is not taken while the answer is no.
      answer = "refuse";
      expect(h.run.stepOnce()).toBeNull();
      await h.run.whenSeekReady();
      expect(h.app.timelineEpoch).toBeGreaterThan(firstEpoch);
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
      await h.run.whenSeekReady();
      expect([h.run.state.state.mode, h.run.timeline.step]).toEqual(["paused", 2]);
      expect(reason()).toContain("did not follow the jump to step 2");
    } finally {
      h.run.dispose();
    }
  });

  test("closing the App scope cancels the session's pending restore and releases its samplers", async () => {
    const h = await createHeadlessPlayHarness();
    let request: AbortSignal | undefined;
    h.run.registerSeekHook(({ signal }) => {
      request = signal;
      return new Promise<void>(() => {});
    });
    h.run.pause();
    h.app.stepN(3);
    h.run.seek(0);
    const ready = h.run.whenSeekReady();
    await Effect.runPromise(Scope.close(h.scope, Exit.void));
    expect(request?.aborted).toBe(true);
    expect(h.run.isDisposed).toBe(true);
    expect(h.app.stepHookEnabled("scenes.sample")).toBe(true);
    await ready;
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
    const ready = h.run.whenSeekReady();
    h.run.stepOnce();
    h.run.dispose();
    expect(signal.aborted).toBe(true);
    fail(new Error("unknown checkpoint 7"));
    await ready;
    h.run.stepFrame(0.1);
    expect(h.run.state.state.step).toBe(5);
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
      id: "title",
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
      id: "arena",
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
      requestScene(app.world, ArenaDef);
      session.stepOnce();
      session.stepOnce();
      session.stepFrame(0.5);
      expect(inspectText(ui.inspect())).toEqual(["Arena HUD"]);
      expect(session.exportRepro().bundle.evidence.transitions).toEqual([
        { step: 2, file: "arena" },
      ]);
      expect(playEvents(session, "transition")).toMatchObject([
        { step: 2, target: 2, file: "arena" },
      ]);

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
      id: "a",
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
      id: "b",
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
      id: "c",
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
        if (app.stepIndex === 1) requestScene(app.world, SceneB);
        if (app.stepIndex === 3) requestScene(app.world, SceneC);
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
        const fault = await h2.run.importReproRecording(exported.bundle, rec);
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

        const fault = await h2.run.importReproRecording(truncatedBundle, truncatedRec);
        expect(fault).toBeNull();
        expect(h2.run.timeline.first).toBe(60);
        expect(h2.run.timeline.step).toBe(95);
        expect(h2.run.state.state.playback.phase).toBe("history");
        expect(h2.run.state.state.playback.canReturnLive).toBeFalse();
        expect(h2.run.app.world.stateHash()).toBe(targetHash);
        h2.run.seek(120);
        h2.run.stepOnce();
        expect(h2.run.timeline.end).toBe(120);
        h2.run.resume();
        expect(h2.run.timeline.step).toBe(60);
        expect(h2.run.state.state.playback.phase).toBe("replaying");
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
      id: "lobby",
      layout: buildScene("scenes/lobby.scene", { documents: allDocs, registry }),
    });
    const RunDef = defineScene({
      id: "run",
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
      requestScene(app.world, RunDef);
      msSession.stepOnce();
      expect(msSession.state.state.initialScene).toBe("scenes/lobby.scene");
      expect(msSession.state.state.activeScene).toBe("scenes/run.scene");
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
