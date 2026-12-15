import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { dirname, join } from "node:path";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { buildApp, createApp } from "@takten/core";
import { defineComponent, i32 } from "@takten/ecs";
import {
  createSandboxClipboard,
  createSandboxFileStore,
  createSandboxStorage,
  Platform,
  wrapPlatformWithSandbox,
} from "@takten/platform";
import { headlessForTests } from "@takten/platform/testing";
import {
  buildScene,
  ComponentRegistry,
  enterScene,
  parseDocument,
  provideScenes,
  resolveDocument,
  scenesPlugin,
} from "@takten/scene";
import { Transform2D, transformPlugin } from "@takten/transform";
import { definePlugin, PluginHost } from "@takten/tools-host/plugins";
import { Context, Effect, Layer, Option, Scope } from "effect";

import { compileEditorTestModule, EDITOR_TEST_BUILD_TIMEOUT_MS } from "../../ui/testBundle";
import { installTestDom, loadTestCreateRoot } from "../../ui/testDomHarness";
import type { TooltipProvider as TooltipProviderType } from "../../ui";
import type { CodeBridgeProvider as CodeBridgeProviderType } from "../code/context";
import type { CodeWorkspaceStore as CodeWorkspaceStoreType } from "../code/store";
import type { ConsoleLog as ConsoleLogType } from "../console/log";
import type { EditorService, EditorServiceKey as EditorServiceKeyType } from "../editor";
import type { EditorProvider as EditorProviderType } from "../hooks";
import type { NavigationProvider as NavigationProviderType } from "../navigation/context";
import type { Store as StoreType } from "../store";
import type {
  Controls as ControlsType,
  countActivePlayEdits as CountActivePlayEditsType,
  createPlayServicePlugin as CreatePlayServicePluginType,
  PlayDebugControls as PlayDebugControlsType,
  playPlugin as PlayPluginType,
  PlayService as PlayServiceType,
  PlayServiceKey as PlayServiceKeyType,
  RunControls as RunControlsType,
} from "./plugin";
import type { t as TType } from "../messages";
import type { PLAY_SPEEDS as _PLAY_SPEEDS_TYPE_ONLY, PlayRun, PlaySpeed } from "./run";
import type { PlaySession } from "./session";
import type { Timeline } from "./timeline";

interface CompiledPlayTransportMods {
  readonly Controls: typeof ControlsType;
  readonly PlayDebugControls: typeof PlayDebugControlsType;
  readonly RunControls: typeof RunControlsType;
  readonly t: typeof TType;
  readonly PlayService: typeof PlayServiceType;
  readonly PlayServiceKey: typeof PlayServiceKeyType;
  readonly countActivePlayEdits: typeof CountActivePlayEditsType;
  readonly createPlayServicePlugin: typeof CreatePlayServicePluginType;
  readonly playPlugin: typeof PlayPluginType;
  readonly ConsoleLog: typeof ConsoleLogType;
  readonly EditorProvider: typeof EditorProviderType;
  readonly EditorServiceKey: typeof EditorServiceKeyType;
  readonly CodeBridgeProvider: typeof CodeBridgeProviderType;
  readonly CodeWorkspaceStore: typeof CodeWorkspaceStoreType;
  readonly NavigationProvider: typeof NavigationProviderType;
  readonly TooltipProvider: typeof TooltipProviderType;
  readonly Store: typeof StoreType;
  readonly PLAY_SPEEDS: typeof _PLAY_SPEEDS_TYPE_ONLY;
  readonly PlayRun: typeof PlayRun;
  readonly scalePlayFrameDt: (rawDtSeconds: number, speed: PlaySpeed) => number;
  readonly PlaySession: typeof PlaySession;
  readonly Timeline: typeof Timeline;
}

let mods: CompiledPlayTransportMods;
let createRoot: typeof import("react-dom/client").createRoot;

beforeAll(async () => {
  createRoot = await loadTestCreateRoot();
  const playDir = import.meta.dir;
  const clientDir = dirname(playDir);
  ({ mods } = await compileEditorTestModule<CompiledPlayTransportMods>({
    resolveFrom: playDir,
    code: `
export {
  Controls,
  PlayDebugControls,
  RunControls,
  PlayService,
  countActivePlayEdits,
  createPlayServicePlugin,
  playPlugin,
  PlayServiceKey,
} from ${JSON.stringify(join(playDir, "plugin.tsx"))};
export { t } from ${JSON.stringify(join(clientDir, "messages.ts"))};
export { ConsoleLog } from ${JSON.stringify(join(clientDir, "console/log.ts"))};
export { EditorProvider } from ${JSON.stringify(join(clientDir, "hooks.ts"))};
export { EditorServiceKey } from ${JSON.stringify(join(clientDir, "editor.ts"))};
export { CodeBridgeProvider } from ${JSON.stringify(join(clientDir, "code/context.ts"))};
export { CodeWorkspaceStore } from ${JSON.stringify(join(clientDir, "code/store.ts"))};
export { NavigationProvider } from ${JSON.stringify(join(clientDir, "navigation/context.ts"))};
export { TooltipProvider } from ${JSON.stringify(join(dirname(clientDir), "ui/index.ts"))};
export { Store } from ${JSON.stringify(join(clientDir, "store.ts"))};
export { PLAY_SPEEDS, PlayRun, scalePlayFrameDt } from ${JSON.stringify(join(playDir, "run.ts"))};
export { PlaySession } from ${JSON.stringify(join(playDir, "session.ts"))};
export { Timeline } from ${JSON.stringify(join(playDir, "timeline.ts"))};
`,
  }));
}, EDITOR_TEST_BUILD_TIMEOUT_MS);

describe("Play transport polish and auto-switch to visual mode", () => {
  let root: Root | null = null;
  let cleanupDom: (() => void) | null = null;

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    cleanupDom?.();
    cleanupDom = null;
  });

  test("PlayService.start() automatically switches Code mode to Visual mode", async () => {
    const {
      Controls,
      PlayService,
      ConsoleLog,
      EditorProvider,
      CodeBridgeProvider,
      CodeWorkspaceStore,
      NavigationProvider,
      TooltipProvider,
      Store,
    } = mods;
    const dom = installTestDom();
    cleanupDom = dom.cleanup;

    const codeStore = new CodeWorkspaceStore();
    codeStore.setMode("code");
    let handoffCalls = 0;
    const codeBridge = {
      store: codeStore,
      handoffCleanManagedTabs: async () => {
        handoffCalls++;
      },
    };
    const navCalls: string[] = [];
    const nav = {
      recordModeSwitch: (mode: "visual" | "code") => {
        navCalls.push(mode);
        codeStore.setMode(mode);
      },
    };

    const editor = {
      ui: new Store({ file: "scenes/main.scene", selection: [], propertySearch: "" }),
      connection: new Store({
        connection: "open",
        documents: new Map(),
        data: new Map(),
        assets: [],
        history: [],
        status: { conflicts: [], diskProblems: [], unsaved: [], canUndo: false, canRedo: false },
      }),
      contentMeta: new Store({ tables: [], i18n: [], locales: [] }),
      notices: { add: () => {} },
      attempt: (p: Promise<unknown>) => p,
      report: () => {},
    } as unknown as EditorService;

    const log = new ConsoleLog();
    const play = new PlayService(editor, log);
    play.container = document.createElement("div");

    const host = document.createElement("div");
    document.body.appendChild(host);
    await act(async () => {
      root = createRoot(host);
      root.render(
        createElement(
          EditorProvider,
          { value: editor },
          createElement(
            CodeBridgeProvider,
            { value: codeBridge as never },
            createElement(
              NavigationProvider,
              { value: nav as never },
              createElement(TooltipProvider, null, createElement(Controls, { play })),
            ),
          ),
        ),
      );
    });

    expect(codeStore.state.mode).toBe("code");

    // Calling play.start() switches back to visual mode immediately before opening PlayRun.
    const startPromise = play.start().catch(() => {});
    expect(codeStore.state.mode).toBe("visual");
    expect(navCalls).toEqual(["visual"]);
    play.end();
    await startPromise;
    expect(handoffCalls).toBe(0);
  });

  test("scalePlayFrameDt scales raw frame dt across 0.25x / 0.5x / 1x / 2x and clamps huge frames", () => {
    const { PLAY_SPEEDS, scalePlayFrameDt } = mods;
    expect(PLAY_SPEEDS).toEqual([0.25, 0.5, 1, 2]);
    expect(scalePlayFrameDt(0.016, 0.25)).toBeCloseTo(0.004, 6);
    expect(scalePlayFrameDt(0.016, 0.5)).toBeCloseTo(0.008, 6);
    expect(scalePlayFrameDt(0.016, 1)).toBeCloseTo(0.016, 6);
    expect(scalePlayFrameDt(0.016, 2)).toBeCloseTo(0.032, 6);
    expect(scalePlayFrameDt(1.5, 2)).toBeCloseTo(0.5, 6);
    expect(scalePlayFrameDt(-0.1, 1)).toBe(0);
  });

  test("PlaySession step-backward via seek(step - 1) and scalePlayFrameDt drive deterministic step counts", async () => {
    const { PlaySession, Timeline, scalePlayFrameDt } = mods;
    const Counter = defineComponent("Counter", { ticks: i32(0) });
    const registry = new ComponentRegistry().register(Transform2D).register(Counter);
    const documents = new Map([
      [
        "a.scene",
        parseDocument(
          JSON.stringify({ entities: { hero: { Transform2D: { x: 0 }, Counter: { ticks: 0 } } } }),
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
    const timeline = new Timeline({ inputs: [], contentHash: "h1", codeHash: "h2" });

    const builder = createApp()
      .use(scenesPlugin)
      .use(transformPlugin)
      .component(Counter)
      .beforeStep("input.sample", () => () => {});
    for (const plugin of timeline.plugins) builder.use(plugin);
    builder.system("update", "logic", (sysApp) => () => {
      sysApp.world.query(Counter).each((e) => {
        const cur = sysApp.world.get(e, Counter).ticks;
        sysApp.world.set(e, Counter, { ticks: cur + 1 });
      });
    });

    const app = Effect.runSync(
      buildApp(builder).pipe(
        Effect.provideService(Platform, sandboxed.platform),
        Scope.provide(scope),
      ),
    );
    provideScenes(app, [builtScene], { resolveAsset: () => 0 });
    enterScene(app.world, "a.scene");

    const session = new PlaySession(
      {
        registry,
        resolveAsset: () => 0,
        sceneAtStart: () => initialDoc,
        currentSceneFile: () => "a.scene",
        onLiveUpdated: () => {},
        onRewindLog: () => {},
        onReportError: () => {},
        closeScope: (s) => Effect.runSync(Scope.close(s, Effect.void as never)),
      },
      app,
      scope,
      timeline,
      new mods.Store({ list: [] }),
      { storage, fileStore, clipboard },
    );

    try {
      // At 2x speed, 0.025s real dt -> 0.05s scaled dt (3 steps at 60Hz, vs 1 step at 1x).
      session.stepFrame(scalePlayFrameDt(0.025, 2));
      const stepAt2x = session.timeline.step;
      expect(stepAt2x).toBe(3);

      // Step backward seeks cleanly to step - 1 and pauses.
      session.seek(session.timeline.step - 1);
      expect(session.timeline.step).toBe(2);
      expect(session.state.state.mode).toBe("paused");
    } finally {
      session.dispose();
    }
  });

  test("RunControls renders Shift+F10 Step Backward, Speed selector, and live-edit counter pill, while playPlugin keeps play.restart and play.toggleRunEnv", async () => {
    const {
      PlayDebugControls,
      RunControls,
      PlayService,
      PlayServiceKey,
      countActivePlayEdits,
      createPlayServicePlugin,
      playPlugin,
      ConsoleLog,
      EditorProvider,
      EditorServiceKey,
      TooltipProvider,
      Store,
      t,
    } = mods;
    const dom = installTestDom();
    cleanupDom = dom.cleanup;

    expect(
      countActivePlayEdits({
        list: [
          {
            file: "scenes/main.scene",
            entity: "hero",
            component: "Transform2D",
            field: "x",
            value: 10,
            gesture: "g0",
            step: -1,
            rewound: false,
          },
          {
            file: "scenes/main.scene",
            entity: "hero",
            component: "Transform2D",
            field: "y",
            value: 20,
            gesture: "g1",
            step: 3,
            rewound: true,
          },
          {
            file: "scenes/main.scene",
            entity: "hero",
            component: "Transform2D",
            field: "x",
            value: 42,
            gesture: "g2",
            step: 4,
            rewound: false,
          },
        ],
        ops: [{ kind: "delete", file: "scenes/main.scene", entity: "crate" }],
      }),
    ).toBe(2);

    const actions = new Map<
      string,
      { readonly id: string; readonly shortcut?: string; run(): void }
    >();
    const editor = {
      ui: new Store({ file: "scenes/main.scene", selection: [], propertySearch: "" }),
      connection: new Store({
        connection: "open",
        documents: new Map(),
        data: new Map(),
        assets: [],
        history: [],
        status: { conflicts: [], diskProblems: [], unsaved: [], canUndo: false, canRedo: false },
      }),
      contentMeta: new Store({ tables: [], i18n: [], locales: [] }),
      notices: { add: () => {} },
      attempt: (p: Promise<unknown>) => p,
      report: () => {},
      showPanel: () => {},
      action: (actDef: { readonly id: string; readonly shortcut?: string; run(): void }) =>
        Effect.sync(() => {
          actions.set(actDef.id, actDef);
        }),
      panel: () => Effect.void,
    } as unknown as EditorService;

    const log = new ConsoleLog();
    let playFromHost!: PlayServiceType;
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const hostCtx = yield* Layer.build(PluginHost.layer);
          const pluginHost = Context.get(hostCtx, PluginHost);
          const editorSvcPlugin = definePlugin({
            name: "test-editor",
            provides: [EditorServiceKey],
            layer: () => Layer.succeed(EditorServiceKey, editor),
          });
          yield* pluginHost.loadAll([
            { plugin: editorSvcPlugin },
            { plugin: createPlayServicePlugin(log) },
            { plugin: playPlugin },
          ]);
          playFromHost = Option.getOrThrow(yield* pluginHost.getService(PlayServiceKey));
        }),
      ),
    );
    expect(playFromHost).toBeDefined();
    expect(actions.has("play.restart")).toBe(true);
    expect(actions.has("play.toggleRunEnv")).toBe(true);
    expect(actions.get("play.stepBackward")?.shortcut).toBe("Shift+F10");

    const play = new PlayService(editor, log);
    const runState = new Store({
      mode: "paused" as const,
      lifecycle: { kind: "paused" as const },
      runEnv: { mode: "sandbox" as const, rpcBackend: "schema-mock" as const },
      remoteRoom: null,
      twoPlayer: null,
      scope: "retroactive-initial" as const,
      fault: null,
      divergedAt: null,
      overrideSteps: [],
      step: 0,
      first: 0,
      end: 10,
      overlapCount: 0,
      revision: 0,
    });
    const speedState = new Store<{ readonly speed: PlaySpeed }>({ speed: 1 });
    let stepBackCalls = 0;
    const mockRun = {
      state: runState,
      speedState,
      setSpeed: (next: PlaySpeed) => speedState.set({ speed: next }),
      stepRate: 60,
      canStepBackward: () => runState.state.step > runState.state.first && runState.state.step > 0,
      stepBy: (count: number) => {
        stepBackCalls++;
        runState.set({ step: Math.max(0, runState.state.step + count) });
        return null;
      },
      stepOnce: () => null,
      pause: () => {},
      resume: () => {},
      requestSeek: () => {},
      setEditScope: () => {},
      switchToLiveDev: () => {},
      switchToSandbox: () => {},
      exportRepro: () => ({ filename: "a.takten-repro", json: "{}" }),
      isOutdated: () => false,
    } as unknown as PlayRun;

    const host = document.createElement("div");
    document.body.appendChild(host);
    await act(async () => {
      root = createRoot(host);
      root.render(
        createElement(
          EditorProvider,
          { value: editor },
          createElement(
            TooltipProvider,
            null,
            createElement(
              "div",
              null,
              createElement(RunControls, { play, run: mockRun }),
              createElement(PlayDebugControls, { play, run: mockRun }),
            ),
          ),
        ),
      );
    });

    const stepBackBtn = () =>
      [...host.querySelectorAll("button")].find(
        (b) => b.getAttribute("aria-label") === t.play.stepBackward,
      ) ?? null;
    expect(stepBackBtn()).not.toBeNull();
    expect(stepBackBtn()!.disabled || stepBackBtn()!.getAttribute("aria-disabled") === "true").toBe(
      true,
    );
    expect(host.querySelector("[data-play-live-edits]")).toBeNull();

    // Advance step to 5 and apply 1 live edit -> Step Backward becomes enabled and live-edit badge appears.
    await act(async () => {
      runState.set({ step: 5 });
      play.edits.set({
        list: [
          {
            file: "scenes/main.scene",
            entity: "hero",
            component: "Transform2D",
            field: "x",
            value: 99,
            gesture: "g1",
            step: 5,
            rewound: false,
          },
        ],
      });
    });

    expect(stepBackBtn()!.disabled || stepBackBtn()!.getAttribute("aria-disabled") === "true").toBe(
      false,
    );
    expect(host.querySelector("[data-play-live-edits]")?.textContent).toBe(t.play.liveEdits(1));

    await act(async () => {
      stepBackBtn()!.click();
    });
    expect(stepBackCalls).toBe(1);
    expect(runState.state.step).toBe(4);

    // Speed selector exists with localized play speed label.
    const speedTrigger = [...host.querySelectorAll("[aria-label]")].find(
      (el) => el.getAttribute("aria-label") === t.play.playSpeed,
    );
    expect(speedTrigger).toBeDefined();

    // Clearing play.edits (as happens on stop / writeBack / discard) removes the live-edits badge.
    await act(async () => {
      play.edits.set({ list: [] });
    });
    expect(host.querySelector("[data-play-live-edits]")).toBeNull();

    // PlayRun.canStepBackward reads live timeline.step/first/end even when throttled state lags behind.
    expect(
      mods.PlayRun.prototype.canStepBackward.call({
        timeline: { step: 2, first: 0, end: 2 },
        state: { state: { step: 0, first: 0, end: 0 } },
        isRemoteReadOnly: () => false,
      }),
    ).toBe(true);
    expect(
      mods.PlayRun.prototype.canStepBackward.call({
        timeline: { step: 0, first: 0, end: 5 },
        state: { state: { step: 5, first: 0, end: 5 } },
        isRemoteReadOnly: () => false,
      }),
    ).toBe(false);
    expect(
      mods.PlayRun.prototype.canStepBackward.call({
        timeline: { step: 3, first: 3, end: 3 },
        state: { state: { step: 3, first: 0, end: 5 } },
        isRemoteReadOnly: () => false,
      }),
    ).toBe(false);
  });
});
