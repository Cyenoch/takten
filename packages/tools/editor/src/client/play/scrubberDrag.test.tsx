import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { openWebView } from "@takten/tools-host";

import { editorStyles } from "../../styles";
import { EDITOR_TEST_BUILD_TIMEOUT_MS } from "../../ui/testBundle";

interface DragSample {
  readonly x: number;
  readonly requested: number;
  readonly stepsText: string;
  readonly statusText: string;
  readonly mode: "running" | "paused";
  readonly lifecycleKind: string;
  readonly trackLeft: number;
  readonly trackWidth: number;
  readonly targetLeft: number;
}

describe("Play-mode step scrubber real Chromium pointer drag behavior", () => {
  let tempDir = "";

  beforeAll(() => {
    tempDir = mkdtempSync(join(tmpdir(), "takten-scrubber-drag-test-"));
  });

  afterAll(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  test(
    "Real Chromium: continuous pointer drag (paused scrub-slice, running, rapid reversals, markers, bounds, keyboard) has zero step reversals and zero track layout shift",
    async () => {
      const playDir = import.meta.dir;
      const clientDir = dirname(playDir);
      const uiDir = join(dirname(clientDir), "ui");
      const browserDir = join(tempDir, "browser");
      const entry = join(tempDir, "entry.tsx");

      await Bun.write(
        entry,
        `
import React, { useEffect } from "react";
import { createRoot } from "react-dom/client";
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
  sceneEntity,
  scenesPlugin,
} from "@takten/scene";
import { Transform2D, transformPlugin } from "@takten/transform";
import { Effect, Scope } from "effect";

import { applyTheme, createNotices, TooltipProvider } from ${JSON.stringify(join(uiDir, "index.ts"))};
import { TopBar, Shell, DesktopBridgeProvider } from ${JSON.stringify(join(clientDir, "app.tsx"))};
import { EditorProvider } from ${JSON.stringify(join(clientDir, "hooks.ts"))};
import { CodeBridgeProvider } from ${JSON.stringify(join(clientDir, "code/context.ts"))};
import { CodeWorkspaceStore } from ${JSON.stringify(join(clientDir, "code/store.ts"))};
import { NavigationProvider } from ${JSON.stringify(join(clientDir, "navigation/context.ts"))};
import { Store } from ${JSON.stringify(join(clientDir, "store.ts"))};
import { ServicesController } from ${JSON.stringify(join(clientDir, "servicesState.ts"))};
import { PlayDebugControls, PlayService, RunControls } from ${JSON.stringify(join(playDir, "plugin.tsx"))};
import { PlaySession } from ${JSON.stringify(join(playDir, "session.ts"))};
import { Timeline } from ${JSON.stringify(join(playDir, "timeline.ts"))};
import { ConsoleLog } from ${JSON.stringify(join(clientDir, "console/log.ts"))};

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

let delayPerStepMs = 0;
let throwAfterStep: number | null = null;
let reportedErrors = 0;

const builder = createApp()
  .use(scenesPlugin)
  .use(transformPlugin)
  .component(Counter)
  .beforeStep("input.sample", () => () => {})
  .system("update", "logic", (sysApp) => () => {
    if (throwAfterStep !== null && sysApp.stepIndex >= throwAfterStep) {
      throw new Error("boom at step " + (sysApp.stepIndex + 1));
    }
    if (delayPerStepMs > 0) {
      const until = performance.now() + delayPerStepMs;
      while (performance.now() < until) {}
    }
  });

for (const plugin of timeline.plugins) builder.use(plugin);

const app = Effect.runSync(
  buildApp(builder).pipe(
    Effect.provideService(Platform, sandboxed.platform),
    Scope.provide(scope),
  ),
);
provideScenes(app, [builtScene], { resolveAsset: () => 0 });
enterScene(app.world, "a.scene");

const editsStore = new Store({ list: [] });
const session = new PlaySession(
  {
    registry,
    resolveAsset: () => 0,
    sceneAtStart: () => initialDoc,
    currentSceneFile: () => "a.scene",
    onLiveUpdated: () => {},
    onRewindLog: () => {},
    onReportError: () => {
      reportedErrors += 1;
    },
    closeScope: (s) => Effect.runSync(Scope.close(s, Effect.void as never)),
  },
  app,
  scope,
  timeline,
  editsStore,
  { storage, fileStore, clipboard },
);

// Start paused at step 0 first so empty-timeline disabled state can be checked if asked,
// then tests can populate steps via helper.
session.pause();

let last = performance.now();
let rafId = 0;
function tick() {
  const now = performance.now();
  const dt = Math.min(0.25, Math.max(0, (now - last) / 1000));
  last = now;
  session.stepFrame(dt);
  rafId = requestAnimationFrame(tick);
}
rafId = requestAnimationFrame(tick);

const speedState = new Store({ speed: 1 as const });
const runProxy: any = {
  app,
  state: session.state,
  speedState,
  defaultSandboxBackend: "schema-mock",
  setSpeed: (speed: any) => speedState.set({ speed }),
  stepRate: 60,
  canStepBackward: () => session.timeline.step > session.timeline.first && session.timeline.step > 0,
  stepBy: (count: number) => session.stepBy(count),
  beginScrub: () => session.beginScrub(),
  endScrub: () => session.endScrub(),
  stepOnce: () => session.stepOnce(),
  pause: () => session.pause(),
  resume: () => session.resume(),
  returnToLive: () => session.returnToLive(),
  requestSeek: (s: number) => session.requestSeek(s),
  setEditScope: (m: any) => session.setEditScope(m),
  switchToLiveDev: () => session.switchToLiveDev(),
  switchToSandbox: (b: any) => session.switchToSandbox(b),
  exportRepro: () => session.exportRepro(),
  isOutdated: () => false,
  pushOutOverlaps: () => session.pushOutOverlaps(),
};

const shell = new Shell();
const codeStore = new CodeWorkspaceStore();
const notices = createNotices();
const uiStore = new Store({
  file: "a.scene",
  openTabs: ["a.scene"],
  recentFiles: ["a.scene"],
  renaming: null,
  selection: [],
  focus: null,
  folds: {},
  propertySearch: "",
});
const connectionStore = new Store({
  connection: "open",
  documents: new Map([["a.scene", { entities: {} }]]),
  data: new Map(),
  startScene: "a.scene",
  assets: [],
  history: [],
  status: { conflicts: [], diskProblems: [], unsaved: [], canUndo: false, canRedo: false },
});
const editor: any = {
  ui: uiStore,
  connection: connectionStore,
  contentMeta: new Store({ tables: [], i18n: [], locales: [] }),
  contentState: new Store({ status: "ok" }),
  pendingReload: new Store({ pending: false }),
  unfinished: new Store({ files: new Set() }),
  viewport: new Store({ tool: "select", grid: true, snap: true, lighting: true, gridSize: 16 }),
  running: new Store({ resolved: initialDoc, from: "a.scene", before: initialDoc, edits: session.edits }),
  workspace: new Store({
    away: new Map(),
    choices: {},
    floats: {},
    regions: {},
    layout: { activePreset: "default", regions: { left: { groups: [] }, right: { groups: [] }, bottom: { groups: [] } }, pinned: [] },
  }),
  extensions: new Store({
    panels: [{ id: "play", title: "Play", icon: "play", area: "top", render: () => <RunControls play={play} run={runProxy} /> }],
    cards: new Map(),
    fileKinds: [],
    dataFiles: [],
    actions: [],
    tools: [],
    handles: [],
    bounds: [],
    outlines: [],
    icons: [],
    itemNames: [],
    fieldControls: [],
  }),
  notices,
  tasks: new Store({ tasks: [], runningCount: 0, failedCount: 0, staleCount: 0, completedJobCount: 0 }),
  document: { kind: "ok", file: "a.scene", source: { entities: {} }, resolved: initialDoc, live: true },
  project: { startScene: "a.scene", services: [] },
  selected: [],
  canOpen: () => true,
  open: () => {},
  blocked: () => null,
  perform: () => {},
  attempt: (p: any) => p,
  report: () => {},
  showPanel: () => {},
};
const log = new ConsoleLog();
const play = new PlayService(editor, log);
const services = new ServicesController({
  requestJson: async () => ({ ok: true, status: 200, data: {}, text: "" }),
  wsProtocols: (p: string) => [p],
  baseHref: () => "http://127.0.0.1/",
  connectWebSocket: () => ({ close: () => {} }) as any,
});

(window as any).__testApi = {
  setDelay: (ms: number) => { delayPerStepMs = ms; },
  setThrowAfterStep: (step: number | null) => { throwAfterStep = step; },
  getReportedErrors: () => reportedErrors,
  stepOnce: () => session.stepOnce(),
  appendUncachedSteps: (count: number) => {
    const savedDelay = delayPerStepMs;
    delayPerStepMs = 0;
    session.returnToLive();
    session.pause();
    for (let i = 0; i < count; i++) session.stepOnce();
    session.seek(0);
    delayPerStepMs = savedDelay;
  },
  recordSteps: (count: number) => {
    const savedDelay = delayPerStepMs;
    delayPerStepMs = 0;
    session.pause();
    for (let i = 0; i < count; i++) session.stepOnce();
    timeline.write(
      [{ entity: sceneEntity(app.world, "hero")!, component: Counter, field: "ticks", value: 99, scope: { kind: "step-override", step: 60 } }],
      { paused: true },
    );
    (session as any).show();
    delayPerStepMs = savedDelay;
  },
  returnToLive: () => session.returnToLive(),
  pause: () => session.pause(),
  seek: (step: number) => session.seek(step),
  requestSeek: (step: number) => session.requestSeek(step),
  registerDelayedHook: () => {
    let release!: () => void;
    const p = new Promise<void>((r) => { release = r; });
    const unregister = session.registerSeekHook(() => p);
    return () => { unregister(); release(); };
  },
  snapshot: () => {
    const input = document.querySelector('input[type="range"]') as HTMLInputElement;
    const thumb = input.parentElement as HTMLElement;
    const control = thumb.closest('[role="group"]')!.firstElementChild as HTMLElement;
    const track = control.firstElementChild as HTMLElement;
    const stepsEl = document.querySelector('[data-play-steps]') as HTMLElement;
    const statusEl = document.querySelector('[data-play-status]') as HTMLElement;
    const markerBtn = document.querySelector('[data-play-debug-bar] button[data-play-marker][aria-label*="60"]') as HTMLElement | null;
    const tr = track.getBoundingClientRect();
    const th = thumb.getBoundingClientRect();
    const cr = control.getBoundingClientRect();
    return {
      ariaNow: Number(input.getAttribute("aria-valuenow")),
      requested: Number(document.querySelector("[data-play-target]")?.getAttribute("data-play-target") ?? input.getAttribute("aria-valuenow")),
      targetLeft: (document.querySelector("[data-play-target]") ?? thumb).getBoundingClientRect().x + (document.querySelector("[data-play-target]") ?? thumb).getBoundingClientRect().width/2,
      disabled: input.disabled,
      stepsText: stepsEl.textContent || "",
      statusText: statusEl.textContent || "",
      mode: session.state.state.mode,
      lifecycleKind: session.state.state.lifecycle.kind,
      committedStep: session.state.state.step,
      end: session.state.state.end,
      trackLeft: tr.left,
      trackWidth: tr.width,
      trackTop: tr.top,
      trackHeight: tr.height,
      controlLeft: cr.left,
      controlWidth: cr.width,
      controlTop: cr.top,
      controlHeight: cr.height,
      thumbLeft: th.left,
      thumbTop: th.top,
      thumbWidth: th.width,
      thumbHeight: th.height,
      markerRect: markerBtn ? markerBtn.getBoundingClientRect() : null,
      faultMarkerRect: (() => {
        const el = document.querySelector('[data-play-debug-bar] button[aria-label*="51"]') as HTMLElement | null;
        return el ? el.getBoundingClientRect() : null;
      })(),
    };
  },
  dispose: () => cancelAnimationFrame(rafId),
};

function Harness() {
  useEffect(() => {
    applyTheme("dark", "compact", document, "mocha");
    (window as any).__ready = true;
  }, []);
  return (
    <DesktopBridgeProvider value={null}>
      <EditorProvider value={editor}>
        <CodeBridgeProvider value={{ store: codeStore, handoffCleanManagedTabs: async () => {} } as any}>
          <NavigationProvider value={{ recordModeSwitch: () => {} } as any}>
            <TooltipProvider>
              <div style={{ display: "flex", flexDirection: "column", height: "100%", paddingInline: 4 }}>
                <TopBar shell={shell} running={true} services={services} />
                <div style={{width:"70%",marginInline:"auto"}}><PlayDebugControls play={play} run={runProxy} /></div>
              </div>
            </TooltipProvider>
          </NavigationProvider>
        </CodeBridgeProvider>
      </EditorProvider>
    </DesktopBridgeProvider>
  );
}

createRoot(document.getElementById("root")!).render(<Harness />);
`,
      );

      const styles = editorStyles();
      const resolveWorkspace: import("bun").BunPlugin = {
        name: "resolve-scrubber-drag-workspace",
        setup(build) {
          build.onResolve({ filter: /^[^./]/ }, (args) => {
            if (args.path.startsWith("node:") || args.path.startsWith("bun:")) return undefined;
            try {
              return { path: Bun.resolveSync(args.path, uiDir) };
            } catch {
              return undefined;
            }
          });
        },
      };
      const built = await Bun.build({
        entrypoints: [entry],
        outdir: browserDir,
        naming: "bundle.js",
        target: "browser",
        plugins: [resolveWorkspace, styles.plugin],
      });
      if (!built.success) {
        throw new Error(built.logs.map((l) => l.message).join("\n"));
      }
      const bundleText = await Bun.file(join(browserDir, "bundle.js")).text();
      const resetCss = await Bun.file(join(uiDir, "reset.css")).text();
      const bundleCss = await styles.css();
      const server = Bun.serve({
        port: 0,
        fetch(req) {
          const url = new URL(req.url);
          if (url.pathname === "/bundle.js") {
            return new Response(bundleText, { headers: { "content-type": "text/javascript" } });
          }
          return new Response(
            `<!doctype html><html><head><meta charset="utf-8"><style>${resetCss}\n${bundleCss}</style><script>window.addEventListener('error', e => { window.__err = String((e.error && e.error.stack) || e.message || e.error); });</script></head><body><div id="root" style="height:100%"></div><script type="module" src="/bundle.js"></script></body></html>`,
            { headers: { "content-type": "text/html; charset=utf-8" } },
          );
        },
      });

      const waitFor = async (
        view: Awaited<ReturnType<typeof openWebView>>,
        expr: string,
        label: string,
      ) => {
        const deadline = Date.now() + 15_000;
        while (Date.now() < deadline) {
          const err = (await view.evaluate("window.__err || ''")) as string;
          if (err) throw new Error(`Browser error while waiting for ${label}: ${err}`);
          if (await view.evaluate(expr)) return;
          await Bun.sleep(20);
        }
        throw new Error(
          `Timed out waiting for ${label}. ${await view.evaluate("JSON.stringify(window.__testApi?.snapshot())")}`,
        );
      };

      const snap = async (view: Awaited<ReturnType<typeof openWebView>>) =>
        JSON.parse((await view.evaluate("JSON.stringify(window.__testApi.snapshot())")) as string);

      const view = await openWebView({ width: 1280, height: 800, chrome: true });
      try {
        await view.navigate(`http://127.0.0.1:${server.port}/`);
        await waitFor(view, "Boolean(window.__ready)", "harness ready");

        // 1. Edge case: when end <= first (0 / 0), slider is disabled so dragging does not invent step 1.
        const initialZero = await snap(view);
        expect(initialZero.end).toBe(0);
        expect(initialZero.disabled).toBe(true);

        // Populate 120 steps + override marker at step 60.
        await view.evaluate("window.__testApi.recordSteps(120)");
        await waitFor(
          view,
          "window.__testApi.snapshot().end === 120 && !window.__testApi.snapshot().disabled",
          "120 steps recorded",
        );

        // 2. Paused drag across slow scrub-slice simulation (2ms/step):
        // Must have ZERO target reversals, actual readout follows the drawn step, and ZERO track left/width shift.
        await view.evaluate("window.__testApi.setDelay(2)");
        const s0 = await snap(view);
        expect(s0.disabled).toBe(false);
        expect(s0.ariaNow).toBe(120);

        const startX = s0.thumbLeft + s0.thumbWidth / 2;
        const startY = s0.thumbTop + s0.thumbHeight / 2;
        const endX = s0.trackLeft + s0.trackWidth * 0.15;

        await view.cdp("Input.dispatchMouseEvent", {
          type: "mousePressed",
          x: startX,
          y: startY,
          button: "left",
          clickCount: 1,
        });

        const dragLeftSamples: DragSample[] = [];
        for (let i = 1; i <= 15; i++) {
          const x = startX + ((endX - startX) * i) / 15;
          await view.cdp("Input.dispatchMouseEvent", {
            type: "mouseMoved",
            x,
            y: startY,
            button: "left",
            buttons: 1,
          });
          await Bun.sleep(18);
          const s = await snap(view);
          expect(s.ariaNow).toBe(s.committedStep);
          expect(s.stepsText).toContain(String(s.committedStep) + " /");
          dragLeftSamples.push({
            x,
            requested: s.requested,
            stepsText: s.stepsText,
            statusText: s.statusText,
            mode: s.mode,
            lifecycleKind: s.lifecycleKind,
            trackLeft: s.trackLeft,
            trackWidth: s.trackWidth,
            targetLeft: s.targetLeft,
          });
        }

        await view.cdp("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x: endX,
          y: startY,
          button: "left",
          clickCount: 1,
        });

        // Verify zero track layout shift during entire drag
        for (const sample of dragLeftSamples) {
          expect(Math.abs(sample.trackLeft - s0.trackLeft)).toBeLessThanOrEqual(0.5);
          expect(Math.abs(sample.trackWidth - s0.trackWidth)).toBeLessThanOrEqual(0.5);
        }

        // Verify strictly monotonic non-increasing requested step and marker position while dragging left
        for (let i = 1; i < dragLeftSamples.length; i++) {
          expect(dragLeftSamples[i]!.requested).toBeLessThanOrEqual(
            dragLeftSamples[i - 1]!.requested,
          );
          expect(dragLeftSamples[i]!.targetLeft).toBeLessThanOrEqual(
            dragLeftSamples[i - 1]!.targetLeft + 0.5,
          );
        }
        const releasedTarget = dragLeftSamples[dragLeftSamples.length - 1]!.requested;
        expect(releasedTarget).toBeGreaterThanOrEqual(12);
        expect(releasedTarget).toBeLessThanOrEqual(24);

        // The requested position survives release until the matching frame arrives.
        const rightAfterRelease = await snap(view);
        expect(rightAfterRelease.requested).toBe(releasedTarget);
        await waitFor(
          view,
          `window.__testApi.snapshot().lifecycleKind === "paused"`,
          "scrub-slice settles after release",
        );
        const settledA = await snap(view);
        expect(settledA.committedStep).toBe(releasedTarget);
        expect(settledA.ariaNow).toBe(releasedTarget);
        expect(settledA.stepsText).toContain(`${releasedTarget} / 120`);

        // 3. Marker overlap non-interference + marker click:
        // Marker button must not overlap thumb vertical hitbox, and clicking marker jumps to 60.
        expect(settledA.markerRect).not.toBeNull();
        expect(settledA.markerRect.top).toBeGreaterThanOrEqual(
          settledA.thumbTop + settledA.thumbHeight - 0.5,
        );
        await view.evaluate("window.__testApi.setDelay(0)");
        const markerCenterX = settledA.markerRect.left + settledA.markerRect.width / 2;
        const markerCenterY = settledA.markerRect.top + settledA.markerRect.height / 2;
        await view.cdp("Input.dispatchMouseEvent", {
          type: "mousePressed",
          x: markerCenterX,
          y: markerCenterY,
          button: "left",
          clickCount: 1,
        });
        await view.cdp("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x: markerCenterX,
          y: markerCenterY,
          button: "left",
          clickCount: 1,
        });
        await waitFor(
          view,
          `window.__testApi.snapshot().committedStep === 60`,
          "marker click seeks to 60",
        );

        // 4. Dragging while RUNNING:
        // Pressing on the thumb pauses live ticks immediately so end & thumb do not run away.
        await view.evaluate("window.__testApi.returnToLive()");
        await waitFor(view, `window.__testApi.snapshot().end > 125`, "live play advances");
        const sRunBefore = await snap(view);
        expect(sRunBefore.mode).toBe("running");

        const runThumbX = sRunBefore.thumbLeft + sRunBefore.thumbWidth / 2;
        const runThumbY = sRunBefore.thumbTop + sRunBefore.thumbHeight / 2;
        await view.cdp("Input.dispatchMouseEvent", {
          type: "mousePressed",
          x: runThumbX,
          y: runThumbY,
          button: "left",
          clickCount: 1,
        });
        const heldStart = await snap(view);
        expect(heldStart.mode).toBe("paused");
        expect(heldStart.ariaNow).toBe(heldStart.committedStep);
        expect(heldStart.stepsText).toContain(`${heldStart.committedStep} / ${heldStart.end}`);
        await Bun.sleep(80);
        const heldAfterWait = await snap(view);
        expect(heldAfterWait.end).toBe(heldStart.end);
        expect(heldAfterWait.ariaNow).toBe(heldStart.ariaNow);
        expect(heldAfterWait.committedStep).toBe(heldStart.committedStep);

        // Drag from right toward 25% while previously running
        const runTargetX = heldStart.trackLeft + heldStart.trackWidth * 0.25;
        for (let i = 1; i <= 8; i++) {
          const x = runThumbX + ((runTargetX - runThumbX) * i) / 8;
          await view.cdp("Input.dispatchMouseEvent", {
            type: "mouseMoved",
            x,
            y: runThumbY,
            button: "left",
            buttons: 1,
          });
          await Bun.sleep(16);
          const s = await snap(view);
          expect(Math.abs(s.trackLeft - heldStart.trackLeft)).toBeLessThanOrEqual(0.5);
          expect(Math.abs(s.trackWidth - heldStart.trackWidth)).toBeLessThanOrEqual(0.5);
        }
        await view.cdp("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x: runTargetX,
          y: runThumbY,
          button: "left",
          clickCount: 1,
        });
        await waitFor(
          view,
          `window.__testApi.snapshot().lifecycleKind === "paused"`,
          "running-drag settles paused",
        );
        const afterRunDrag = await snap(view);
        expect(afterRunDrag.mode).toBe("paused");
        expect(afterRunDrag.committedStep).toBe(afterRunDrag.ariaNow);

        // 5. Track click + out-of-bounds drag release (left & right bounds):
        const midX = afterRunDrag.trackLeft + afterRunDrag.trackWidth * 0.5;
        await view.cdp("Input.dispatchMouseEvent", {
          type: "mousePressed",
          x: midX,
          y: runThumbY,
          button: "left",
          clickCount: 1,
        });
        await view.cdp("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x: midX,
          y: runThumbY,
          button: "left",
          clickCount: 1,
        });
        await waitFor(
          view,
          `Math.abs(window.__testApi.snapshot().committedStep - Math.round(window.__testApi.snapshot().end * 0.5)) <= 3`,
          "track click seeks to midpoint",
        );

        // Drag far past left edge and release outside slider
        const sBounds = await snap(view);
        await view.cdp("Input.dispatchMouseEvent", {
          type: "mousePressed",
          x: sBounds.thumbLeft + sBounds.thumbWidth / 2,
          y: runThumbY,
          button: "left",
          clickCount: 1,
        });
        await view.cdp("Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x: Math.max(2, sBounds.trackLeft - 50),
          y: runThumbY + 40,
          button: "left",
          buttons: 1,
        });
        await view.cdp("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x: Math.max(2, sBounds.trackLeft - 50),
          y: runThumbY + 40,
          button: "left",
          clickCount: 1,
        });
        await waitFor(view, `window.__testApi.snapshot().committedStep === 0`, "left bound clamp");

        // Drag far past right edge and release outside slider
        const sRight = await snap(view);
        expect(sRight.ariaNow).toBe(0);
        expect(sRight.lifecycleKind).toBe("paused");
        await view.cdp("Input.dispatchMouseEvent", {
          type: "mousePressed",
          x: sRight.thumbLeft + sRight.thumbWidth / 2,
          y: runThumbY,
          button: "left",
          clickCount: 1,
        });
        await view.cdp("Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x: sRight.trackLeft + sRight.trackWidth + 120,
          y: runThumbY + 40,
          button: "left",
          buttons: 1,
        });
        await view.cdp("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x: sRight.trackLeft + sRight.trackWidth + 120,
          y: runThumbY + 40,
          button: "left",
          clickCount: 1,
        });
        await waitFor(
          view,
          `window.__testApi.snapshot().committedStep === window.__testApi.snapshot().end`,
          "right bound clamp",
        );

        // 6. Rapid back-and-forth coalescing (120 -> 20 -> 105 -> 30 -> 85) + delayed async seek hook + marker traversal:
        // The destination follows the pointer even when frames take several slices to arrive.
        await view.evaluate(`(() => {
          window.__testApi.setDelay(2);
          window.__releaseHook = window.__testApi.registerDelayedHook();
        })()`);
        const sRapid = await snap(view);
        const rapidY = sRapid.thumbTop + sRapid.thumbHeight / 2;
        const xForRatio = (r: number) => sRapid.trackLeft + sRapid.trackWidth * r;
        await view.cdp("Input.dispatchMouseEvent", {
          type: "mousePressed",
          x: sRapid.thumbLeft + sRapid.thumbWidth / 2,
          y: rapidY,
          button: "left",
          clickCount: 1,
        });
        const waypoints = [0.16, 0.88, 0.25, 0.71]; // ~19 -> ~106 -> ~30 -> ~85 (crosses marker at 60 multiple times)
        const rapidObserved: number[] = [];
        for (const r of waypoints) {
          const wx = xForRatio(r);
          await view.cdp("Input.dispatchMouseEvent", {
            type: "mouseMoved",
            x: wx,
            y: rapidY,
            button: "left",
            buttons: 1,
          });
          await Bun.sleep(16);
          const cur = await snap(view);
          expect(Math.abs(cur.trackLeft - sRapid.trackLeft)).toBeLessThanOrEqual(0.5);
          expect(Math.abs(cur.trackWidth - sRapid.trackWidth)).toBeLessThanOrEqual(0.5);
          rapidObserved.push(cur.requested);
        }
        // Verify all 4 directional swings actually moved across the marker boundary (60)
        expect(rapidObserved[0]!).toBeLessThan(30);
        expect(rapidObserved[1]!).toBeGreaterThan(95);
        expect(rapidObserved[2]!).toBeLessThan(40);
        expect(rapidObserved[3]!).toBeGreaterThan(75);
        const finalRapidTarget = rapidObserved[3]!;
        await view.cdp("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x: xForRatio(0.71),
          y: rapidY,
          button: "left",
          clickCount: 1,
        });
        // Even while delayed seek hook is still pending, releasing stays at finalRapidTarget (no snap-back).
        await Bun.sleep(40);
        expect((await snap(view)).requested).toBe(finalRapidTarget);
        await view.evaluate("window.__releaseHook()");
        await waitFor(
          view,
          `window.__testApi.snapshot().lifecycleKind === "paused"`,
          "rapid scrub settles after delayed hook",
        );
        const settledRapid = await snap(view);
        expect(settledRapid.committedStep).toBe(finalRapidTarget);
        expect(settledRapid.ariaNow).toBe(finalRapidTarget);

        // 7. 1024px viewport (flex-shrunk timelineWrap) maintains 0px track left/width shift during drag
        await view.resize(1024, 768);
        await Bun.sleep(40);
        const s1024 = await snap(view);
        const y1024 = s1024.thumbTop + s1024.thumbHeight / 2;
        await view.cdp("Input.dispatchMouseEvent", {
          type: "mousePressed",
          x: s1024.thumbLeft + s1024.thumbWidth / 2,
          y: y1024,
          button: "left",
          clickCount: 1,
        });
        for (let i = 1; i <= 6; i++) {
          const x = s1024.trackLeft + s1024.trackWidth * (0.7 - i * 0.08);
          await view.cdp("Input.dispatchMouseEvent", {
            type: "mouseMoved",
            x,
            y: y1024,
            button: "left",
            buttons: 1,
          });
          await Bun.sleep(16);
          const cur = await snap(view);
          expect(Math.abs(cur.trackLeft - s1024.trackLeft)).toBeLessThanOrEqual(0.5);
          expect(Math.abs(cur.trackWidth - s1024.trackWidth)).toBeLessThanOrEqual(0.5);
        }
        await view.cdp("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x: s1024.trackLeft + s1024.trackWidth * 0.22,
          y: y1024,
          button: "left",
          clickCount: 1,
        });
        await waitFor(
          view,
          `window.__testApi.snapshot().lifecycleKind === "paused"`,
          "1024px drag settles",
        );

        // 8. Keyboard ArrowLeft rapid steps during scrub-slice stay monotonic without snap-back
        await view.evaluate("window.__testApi.setDelay(2)");
        await view.evaluate(`document.querySelector('input[type="range"]').focus()`);
        const beforeKey = await snap(view);
        await view.press("ArrowLeft");
        await view.press("ArrowLeft");
        await view.press("ArrowLeft");
        const duringKey = await snap(view);
        expect(duringKey.ariaNow).toBe(beforeKey.ariaNow - 3);
        await waitFor(
          view,
          `window.__testApi.snapshot().lifecycleKind === "paused"`,
          "keyboard scrub settles",
        );
        const afterKey = await snap(view);
        expect(afterKey.committedStep).toBe(beforeKey.ariaNow - 3);

        // 9. Re-grabbing / dragging while an active scrub-slice is still in flight keeps 0px track shift.
        // The game is at step 0, and the next state that was kept is no earlier than step 5: a jump to step 4
        // replays four steps, each longer than a slice.
        const endBeforeAppend = (await snap(view)).end;
        await view.evaluate(`(() => {
          window.__testApi.appendUncachedSteps(24);
          window.__testApi.setDelay(60);
        })()`);
        await waitFor(
          view,
          `window.__testApi.snapshot().end === ${endBeforeAppend + 24}`,
          "uncached steps appended",
        );
        const sBeforeRedrag = await snap(view);
        const redragY = sBeforeRedrag.thumbTop + sBeforeRedrag.thumbHeight / 2;
        await view.evaluate("window.__testApi.requestSeek(4)");
        await waitFor(
          view,
          `window.__testApi.snapshot().lifecycleKind === "scrub-slice"`,
          "scrub-slice active",
        );
        const sDuringSlice = await snap(view);
        expect(sDuringSlice.lifecycleKind).toBe("scrub-slice");
        await view.cdp("Input.dispatchMouseEvent", {
          type: "mousePressed",
          x: sDuringSlice.thumbLeft + sDuringSlice.thumbWidth / 2,
          y: redragY,
          button: "left",
          clickCount: 1,
        });
        const sRedragPressed = await snap(view);
        expect(sRedragPressed.statusText).not.toBe(sBeforeRedrag.statusText);
        expect(Math.abs(sRedragPressed.trackLeft - sDuringSlice.trackLeft)).toBeLessThanOrEqual(12);
        expect(Math.abs(sRedragPressed.trackWidth - sDuringSlice.trackWidth)).toBeLessThanOrEqual(
          12,
        );
        for (const ratio of [0.25, 0.45, 0.65]) {
          await view.cdp("Input.dispatchMouseEvent", {
            type: "mouseMoved",
            x: sRedragPressed.trackLeft + sRedragPressed.trackWidth * ratio,
            y: redragY,
            button: "left",
            buttons: 1,
          });
          await Bun.sleep(16);
          const cur = await snap(view);
          expect(Math.abs(cur.trackLeft - sRedragPressed.trackLeft)).toBeLessThanOrEqual(0.5);
          expect(Math.abs(cur.trackWidth - sRedragPressed.trackWidth)).toBeLessThanOrEqual(0.5);
        }
        await view.cdp("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x: sDuringSlice.trackLeft + sDuringSlice.trackWidth * 0.65,
          y: redragY,
          button: "left",
          clickCount: 1,
        });
        await waitFor(
          view,
          `window.__testApi.snapshot().lifecycleKind === "paused"`,
          "re-drag after scrub-slice settles",
        );

        // 10. Dragging right when faulted must NOT heal/re-crash loop or spam duplicate error reports.
        await view.evaluate(`(() => {
          window.__testApi.setDelay(0);
          window.__testApi.seek(50);
          window.__testApi.setThrowAfterStep(50);
          window.__testApi.stepOnce();
        })()`);
        await waitFor(
          view,
          `window.__testApi.snapshot().lifecycleKind === "faulted"`,
          "session enters faulted at step 51",
        );
        const sFaulted = await snap(view);
        const errorsBeforeDrag = (await view.evaluate(
          "window.__testApi.getReportedErrors()",
        )) as number;
        expect(sFaulted.committedStep).toBe(50);
        expect(sFaulted.ariaNow).toBe(50);
        expect(errorsBeforeDrag).toBe(1);

        const faultY = sFaulted.thumbTop + sFaulted.thumbHeight / 2;
        await view.cdp("Input.dispatchMouseEvent", {
          type: "mousePressed",
          x: sFaulted.thumbLeft + sFaulted.thumbWidth / 2,
          y: faultY,
          button: "left",
          clickCount: 1,
        });
        for (const ratio of [0.55, 0.7, 0.85, 0.95]) {
          await view.cdp("Input.dispatchMouseEvent", {
            type: "mouseMoved",
            x: sFaulted.trackLeft + sFaulted.trackWidth * ratio,
            y: faultY,
            button: "left",
            buttons: 1,
          });
          await Bun.sleep(16);
          const cur = await snap(view);
          expect(cur.ariaNow).toBe(50);
          expect(cur.lifecycleKind).toBe("faulted");
          expect(Math.abs(cur.trackLeft - sFaulted.trackLeft)).toBeLessThanOrEqual(0.5);
          expect(Math.abs(cur.trackWidth - sFaulted.trackWidth)).toBeLessThanOrEqual(0.5);
        }
        await view.cdp("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x: sFaulted.trackLeft + sFaulted.trackWidth * 0.95,
          y: faultY,
          button: "left",
          clickCount: 1,
        });
        await Bun.sleep(40);
        const sAfterRightFaultDrag = await snap(view);
        expect(sAfterRightFaultDrag.committedStep).toBe(50);
        expect(sAfterRightFaultDrag.ariaNow).toBe(50);
        expect(sAfterRightFaultDrag.lifecycleKind).toBe("faulted");
        expect(await view.evaluate("window.__testApi.getReportedErrors()")).toBe(errorsBeforeDrag);

        // Clicking the fault marker (restoredStep=50 < 51) heals cleanly without error.
        expect(sAfterRightFaultDrag.faultMarkerRect).not.toBeNull();
        const fmx =
          sAfterRightFaultDrag.faultMarkerRect.left +
          sAfterRightFaultDrag.faultMarkerRect.width / 2;
        const fmy =
          sAfterRightFaultDrag.faultMarkerRect.top +
          sAfterRightFaultDrag.faultMarkerRect.height / 2;
        await view.cdp("Input.dispatchMouseEvent", {
          type: "mousePressed",
          x: fmx,
          y: fmy,
          button: "left",
          clickCount: 1,
        });
        await view.cdp("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x: fmx,
          y: fmy,
          button: "left",
          clickCount: 1,
        });
        await waitFor(
          view,
          `window.__testApi.snapshot().lifecycleKind === "paused"`,
          "fault marker heals faulted state",
        );
        expect((await snap(view)).committedStep).toBe(50);
        expect(await view.evaluate("window.__testApi.getReportedErrors()")).toBe(errorsBeforeDrag);
      } finally {
        await view.evaluate("window.__testApi?.dispose?.()").catch(() => {});
        view.close();
        server.stop(true);
      }
    },
    EDITOR_TEST_BUILD_TIMEOUT_MS,
  );
});
