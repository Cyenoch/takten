import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AssetLoadError } from "@takten/assets";
import { openWebView } from "@takten/tools-host";

import { editorStyles } from "../../styles";
import { EDITOR_TEST_BUILD_TIMEOUT_MS } from "../../ui/testBundle";
import { DEFAULT_NOTICE_LABELS, parseNoticeError } from "../../ui/noticeSummary";
import { t } from "../messages";
import { NOTICE_COPY } from "../messages/notices";
import { PLAY_BAR_COPY } from "../messages/play";

interface RectCheck {
  readonly id: string;
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

interface ModeGeometryReport {
  readonly mode: string;
  readonly width: number;
  readonly height: number;
  readonly topBarRect: RectCheck;
  readonly debugBarRect: RectCheck | null;
  readonly docMenuWidth: number;
  readonly saveStateRect: RectCheck | null;
  readonly controls: readonly RectCheck[];
  readonly overlaps: readonly string[];
  readonly overflows: readonly string[];
  readonly collapsedSelects: readonly string[];
}

function buildConcatenatedAssetErrors(count: number, subpackage = "sfx"): string {
  return Array.from({ length: count }, (_, idx) => {
    const file = `audio/sfx/fire-pepper-mill-${idx + 1}.mp3`;
    return `[assets] sound "${file}" failed to load: [assets] "${file}" is in the subpackage "${subpackage}"; await platform.loadSubpackage("${subpackage}") first`;
  }).join(" ");
}

describe("Deliverable A/B/C: Notice summary, localization parity, and real Chromium playbar/toast geometry", () => {
  let tempDir = "";

  beforeAll(() => {
    tempDir = mkdtempSync(join(tmpdir(), "takten-playbar-toast-test-"));
  });

  afterAll(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  test("en and zh-CN localization dictionaries keep 100% key parity and share single English source", () => {
    expect(Object.keys(NOTICE_COPY.en).sort()).toEqual(Object.keys(NOTICE_COPY["zh-CN"]).sort());
    expect(Object.keys(PLAY_BAR_COPY.en).sort()).toEqual(
      Object.keys(PLAY_BAR_COPY["zh-CN"]).sort(),
    );
    expect(NOTICE_COPY.en.missingSubpackageCause("sfx")).toBe(
      DEFAULT_NOTICE_LABELS.missingSubpackageCause("sfx"),
    );
  });

  test("parseNoticeError handles hyphenated kinds, prefixes, stack frames, and mixed asset + non-asset lines", () => {
    const concatenated = buildConcatenatedAssetErrors(25, "sfx");
    const enParsed = parseNoticeError(concatenated, NOTICE_COPY.en);
    expect(enParsed.badgeCount).toBe(25);
    expect(enParsed.hasDetails).toBe(true);
    expect(enParsed.groups).toHaveLength(1);
    expect(enParsed.groups[0]!.items).toHaveLength(25);
    expect(enParsed.summary).toContain("25");
    expect(enParsed.summary).toContain("sfx");
    expect(enParsed.hint).toContain("sfx");

    const zhParsed = parseNoticeError(concatenated, NOTICE_COPY["zh-CN"]);
    expect(zhParsed.badgeCount).toBe(25);
    expect(zhParsed.groups).toHaveLength(1);
    expect(zhParsed.summary).toContain("25");
    expect(zhParsed.summary).toContain("sfx");

    // Hyphenated asset kind
    const hyphenated = parseNoticeError(
      '[assets] behavior-tree "ai/boss.bt.json" failed to load: 404',
      DEFAULT_NOTICE_LABELS,
    );
    expect(hyphenated.groups).toHaveLength(1);
    expect(hyphenated.groups[0]!.items[0]!.kind).toBe("behavior-tree");
    expect(hyphenated.groups[0]!.items[0]!.path).toBe("ai/boss.bt.json");

    // Prefixed line + stack frames + trailing unrelated TypeError still retain asset subpackage grouping & hint
    const mixedWithStack = [
      'load failed: [assets] sound "audio/sfx/a.mp3" failed to load: [assets] "audio/sfx/a.mp3" is in the subpackage "sfx"; await platform.loadSubpackage("sfx") first',
      '[assets] sound "audio/sfx/b.mp3" failed to load: [assets] "audio/sfx/b.mp3" is in the subpackage "sfx"; await platform.loadSubpackage("sfx") first',
      "    at fetchSound (audio.ts:42)",
      "TypeError: Cannot read properties of undefined",
    ].join("\n");
    const mixedParsed = parseNoticeError(mixedWithStack, DEFAULT_NOTICE_LABELS);
    expect(mixedParsed.badgeCount).toBe(5);
    expect(mixedParsed.summary).toContain("2 assets failed to load");
    expect(mixedParsed.summary).toContain("sfx");
    expect(mixedParsed.hint).toContain('loadSubpackage("sfx")');
    expect(mixedParsed.groups).toHaveLength(2);
    expect(mixedParsed.groups[0]!.items.map((i) => i.path)).toEqual([
      "audio/sfx/a.mp3",
      "audio/sfx/b.mp3",
    ]);
    expect(mixedParsed.groups[1]!.key).toBe("other");
    expect(mixedParsed.groups[1]!.items.map((i) => i.text)).toContain(
      "at fetchSound (audio.ts:42)",
    );
    expect(mixedParsed.groups[1]!.items.map((i) => i.text)).toContain(
      "TypeError: Cannot read properties of undefined",
    );

    const assetError = new AssetLoadError({
      kind: "sound",
      path: "audio/sfx/a.mp3",
      failures: [
        {
          handle: 1,
          kind: "sound",
          path: "audio/sfx/a.mp3",
          reason:
            '[assets] "audio/sfx/a.mp3" is in the subpackage "sfx"; await platform.loadSubpackage("sfx") first',
        },
        {
          handle: 2,
          kind: "sound",
          path: "audio/sfx/b.mp3",
          reason:
            '[assets] "audio/sfx/b.mp3" is in the subpackage "sfx"; await platform.loadSubpackage("sfx") first',
        },
        {
          handle: 3,
          kind: "texture",
          path: "sprites/missing.png",
          reason: "404",
        },
      ],
    });
    const multiCause = parseNoticeError(assetError.message, DEFAULT_NOTICE_LABELS);
    expect(multiCause.badgeCount).toBe(3);
    expect(multiCause.groups).toHaveLength(2);
    expect(multiCause.summary).toContain("3");
    expect(multiCause.summary).toContain("2");
  });

  test(
    "Real Chromium: zero control overlap and zero collapsed selects across 1024/1280/1440, NavigationButtons, hiddenInset/custom-right, and PlayDebugBar fault+overlap+outdated stress",
    async () => {
      const playDir = import.meta.dir;
      const clientDir = dirname(playDir);
      const uiDir = join(dirname(clientDir), "ui");
      const browserDir = join(tempDir, "playbar-browser");
      const entry = join(tempDir, "playbar-browser-entry.tsx");

      await Bun.write(
        entry,
        `
import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { AssetLoadError } from "@takten/assets";
import { hashString } from "@takten/math";
import { applyTheme, NoticeList, TooltipProvider } from ${JSON.stringify(join(uiDir, "index.ts"))};
import { TopBar, Shell, DesktopBridgeProvider } from ${JSON.stringify(join(clientDir, "app.tsx"))};
import { EditorProvider } from ${JSON.stringify(join(clientDir, "hooks.ts"))};
import { CodeBridgeProvider } from ${JSON.stringify(join(clientDir, "code/context.ts"))};
import { CodeWorkspaceStore } from ${JSON.stringify(join(clientDir, "code/store.ts"))};
import { NavigationProvider } from ${JSON.stringify(join(clientDir, "navigation/context.ts"))};
import { Store } from ${JSON.stringify(join(clientDir, "store.ts"))};
import { t } from ${JSON.stringify(join(clientDir, "messages.ts"))};
import { createNotices } from ${JSON.stringify(join(uiDir, "notices.tsx"))};
import { PlayDebugControls, PlayService, RunControls } from ${JSON.stringify(join(playDir, "plugin.tsx"))};
import { ConsoleLog } from ${JSON.stringify(join(clientDir, "console/log.ts"))};
import { ServicesController } from ${JSON.stringify(join(clientDir, "servicesState.ts"))};

type DemoMode = "edit" | "code" | "play-running" | "play-paused" | "play-scrubbing" | "play-stress";

const notices = createNotices();
const shell = new Shell();
const codeStore = new CodeWorkspaceStore();
const docMap = new Map([["scenes/main-kitchen-level.scene", { entities: {} }]]);
const openDoc = {
  kind: "ok",
  file: "scenes/main-kitchen-level.scene",
  source: { entities: {} },
  resolved: { file: "scenes/main-kitchen-level.scene", entities: new Map() },
  live: false,
};

let consoleOpens = 0;
let consoleFocuses = 0;
let outdatedFlag = false;

const playState = new Store({
  mode: "paused" as "running" | "paused",
  lifecycle: { kind: "paused" } as
    | { readonly kind: "running" }
    | { readonly kind: "paused" }
    | { readonly kind: "scrub-slice"; readonly current: number; readonly target: number }
    | { readonly kind: "faulted"; readonly fault: { readonly step: number; readonly restoredStep: number; readonly message: string } },
  runEnv: { mode: "sandbox" as "sandbox" | "live-dev", rpcBackend: "schema-mock" as "schema-mock" | "inproc-fullstack", sync: "live-attached" as "live-attached" | "diverged-dry-run", divergedAtStep: 0 },
  remoteRoom: null,
  twoPlayer: null,
  scope: "retroactive-initial" as const,
  fault: null as null | { readonly step: number; readonly restoredStep: number; readonly message: string },
  divergedAt: null as number | null,
  overrideSteps: [40, 97],
  step: 97,
  first: 0,
  end: 175,
  overlapCount: 0,
  revision: 0,
});
const speedState = new Store({ speed: 1 as const });

const mockRun = {
  state: playState,
  speedState,
  defaultSandboxBackend: "schema-mock" as const,
  setSpeed: (speed: 0.25 | 0.5 | 1 | 2) => speedState.set({ speed }),
  canStepBackward: () => playState.state.step > 0,
  stepRate: 60,
  stepBy: (count: number) => playState.set({ step: Math.max(0, playState.state.step + count) }),
  beginScrub: () => {},
  endScrub: () => {},
  stepOnce: () => null,
  pause: () => playState.set({ mode: "paused", lifecycle: { kind: "paused" } }),
  resume: () => playState.set({ mode: "running", lifecycle: { kind: "running" } }),
  requestSeek: (to: number) => playState.set({ step: to }),
  setEditScope: (scope: "retroactive-initial" | "step-override") => playState.set({ scope }),
  switchToLiveDev: () => playState.set({ runEnv: { mode: "live-dev", rpcBackend: "schema-mock", sync: "live-attached", divergedAtStep: 0 } }),
  switchToSandbox: (rpcBackend: "schema-mock" | "inproc-fullstack") =>
    playState.set({ runEnv: { mode: "sandbox", rpcBackend, sync: "live-attached", divergedAtStep: 0 } }),
  exportRepro: () => ({ filename: "kitchen-step97.takten-repro", json: "{}" }),
  isOutdated: () => outdatedFlag,
  pushOutOverlaps: () => [],
};

const uiStore = new Store({
  file: "scenes/main-kitchen-level.scene",
  openTabs: ["scenes/main-kitchen-level.scene"],
  recentFiles: ["scenes/main-kitchen-level.scene"],
  renaming: null,
  selection: [],
  focus: null,
  folds: {},
  propertySearch: "",
});
const connectionStore = new Store({
  connection: "open" as const,
  documents: docMap,
  data: new Map(),
  startScene: "scenes/main-kitchen-level.scene",
  assets: [],
  history: [],
  status: { conflicts: [], diskProblems: [], unsaved: ["scenes/main-kitchen-level.scene"], canUndo: true, canRedo: true },
});
const tasksStore = new Store({ tasks: [], runningCount: 0, failedCount: 0, staleCount: 0, completedJobCount: 0 });
const extensionsStore = new Store({
  panels: [] as any[],
  cards: new Map(),
  fileKinds: [],
  dataFiles: [],
  actions: [
    { id: "save", title: t.action.save, icon: "save", run: () => {} },
    { id: "undo", title: t.action.undo, icon: "undo", run: () => {} },
    { id: "redo", title: t.action.redo, icon: "redo", run: () => {} },
    { id: "palette", title: t.action.palette, icon: "search", run: () => {} },
  ],
  tools: [],
  handles: [],
  bounds: [],
  outlines: [],
  icons: [],
  itemNames: [],
  fieldControls: [],
});
const workspaceStore = new Store({
  away: new Map(),
  choices: {},
  floats: {},
  regions: { left: { size: 220, folded: false }, right: { size: 240, folded: false }, bottom: { size: 180, folded: false } },
  layout: {
    activePreset: "default",
    regions: {
      left: { groups: [{ panels: ["entities"], active: "entities" }] },
      right: { groups: [{ panels: ["components"], active: "components" }] },
      bottom: { groups: [{ panels: ["console", "problems"], active: "problems" }] },
    },
    pinned: [],
  },
});

const origShow = (id: string) => {
  if (id === "console") consoleOpens += 1;
};

const editor = {
  ui: uiStore,
  connection: connectionStore,
  document: openDoc,
  documents: docMap,
  extensions: extensionsStore,
  tasks: tasksStore,
  workspace: Object.assign(workspaceStore, {
    panel: (id: string) => ({ id, title: id, area: "bottom" }),
    show: (id: string) => origShow(id),
    focusPanel: () => {
      consoleFocuses += 1;
    },
  }),
  viewport: new Store({ tool: "select", grid: true, snap: true, lighting: true, gridSize: 16 }),
  unfinished: new Store({ files: new Set() }),
  running: new Store({ resolved: null, from: null, before: null, edits: null }),
  contentMeta: new Store({ tables: [], i18n: [], locales: [] }),
  project: { name: "Kitchen", startScene: "scenes/main-kitchen-level.scene", services: [] },
  notices,
  canOpen: () => true,
  open: () => {},
  blocked: () => null,
  perform: () => {},
  attempt: (p: Promise<unknown>) => p,
  report: (err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    const title = err instanceof AssetLoadError ? t.error.ASSET_LOAD : t.error.INTERNAL;
    notices.add({
      id: "error:" + hashString(title + "\\0" + msg),
      title,
      description: msg,
      type: "error",
    });
  },
  showPanel: (id: string) => {
    origShow(id);
    if (id === "console") {
      // Simulate focusPanel detection by checking document.activeElement / focus call
      const el = document.querySelector("[data-console-focus-target]") as HTMLElement | null;
      if (el) el.focus();
    }
  },
} as any;

const navStore = new Store({
  canGoBack: true,
  canGoForward: false,
  backTarget: "scenes/prev.scene",
  forwardTarget: null,
});
const navService = {
  store: navStore,
  back: async () => {},
  forward: async () => {},
} as any;

const play = new PlayService(editor, new ConsoleLog());
play.edits.set({
  list: [{
    file: "scenes/main-kitchen-level.scene",
    entity: "hero",
    component: "Transform2D",
    field: "x",
    value: 42,
    gesture: "g1",
    step: 97,
    rewound: false,
  }],
});

const services = new ServicesController({
  requestJson: async () => ({ ok: true, status: 200, data: {}, text: "" }),
  wsProtocols: (p) => [p],
  baseHref: () => "http://127.0.0.1/",
  connectWebSocket: () => ({ close: () => {} }),
});

const codeBridge = {
  store: codeStore,
  handoffCleanManagedTabs: async () => {},
  enterCodeMode: () => codeStore.setMode("code"),
} as any;

function Harness() {
  const [mode, setMode] = useState<DemoMode>("play-paused");
  const isPlaying =
    mode === "play-running" ||
    mode === "play-paused" ||
    mode === "play-scrubbing" ||
    mode === "play-stress";

  useEffect(() => {
    applyTheme("dark", "compact", document, "mocha");
    (window as any).__setChrome = (chrome: any) => {
      (window as any).__taktenWindowChrome = chrome;
      window.dispatchEvent(new CustomEvent("takten:window-chrome", { detail: chrome }));
    };
    (window as any).__setDemoMode = (next: DemoMode) => {
      if (next === "code") codeStore.setMode("code");
      else codeStore.setMode("visual");
      outdatedFlag = next === "play-stress";
      if (next === "play-running") {
        playState.set({
          mode: "running",
          lifecycle: { kind: "running" },
          fault: null,
          overlapCount: 0,
          runEnv: { mode: "sandbox", rpcBackend: "schema-mock", sync: "live-attached", divergedAtStep: 0 },
        });
      } else if (next === "play-paused") {
        playState.set({
          mode: "paused",
          lifecycle: { kind: "paused" },
          fault: null,
          overlapCount: 0,
          step: 97,
          end: 175,
          runEnv: { mode: "sandbox", rpcBackend: "schema-mock", sync: "live-attached", divergedAtStep: 0 },
        });
      } else if (next === "play-scrubbing") {
        playState.set({
          mode: "paused",
          lifecycle: { kind: "scrub-slice", current: 42, target: 97 },
          fault: null,
          overlapCount: 0,
          step: 97,
          end: 175,
        });
      } else if (next === "play-stress") {
        playState.set({
          mode: "paused",
          lifecycle: { kind: "faulted", fault: { step: 97, restoredStep: 96, message: "Step 97 fault" } },
          fault: { step: 97, restoredStep: 96, message: "Step 97 fault" },
          overlapCount: 3,
          step: 96,
          end: 175,
          runEnv: { mode: "sandbox", rpcBackend: "inproc-fullstack", sync: "live-attached", divergedAtStep: 0 },
        });
      }
      const topPanel =
        next === "play-running" || next === "play-paused" || next === "play-scrubbing" || next === "play-stress"
          ? {
              id: "play",
              title: t.play.start,
              icon: "play",
              area: "top",
              render: () => <RunControls play={play} run={mockRun as any} />,
            }
          : {
              id: "play",
              title: t.play.start,
              icon: "play",
              area: "top",
              render: () => <div data-idle-play="">Play</div>,
            };
      extensionsStore.set({ panels: [topPanel] });
      setMode(next);
    };
    (window as any).__triggerAssetToast = () => {
      const failures = Array.from({ length: 25 }, (_, i) => {
        const path = "audio/sfx/fire-pepper-mill-" + (i + 1) + ".mp3";
        return {
          handle: i + 1,
          kind: "sound",
          path,
          reason: '[assets] "' + path + '" is in the subpackage "sfx"; await platform.loadSubpackage("sfx") first',
        };
      });
      editor.report(
        new AssetLoadError({
          kind: "sound",
          path: "audio/sfx/fire-pepper-mill-1.mp3",
          failures,
        }),
      );
    };
    (window as any).__triggerRawServerToast = (text: string) => {
      notices.add({ title: t.error.INTERNAL, description: text, type: "error" });
    };
    (window as any).__getConsoleState = () => ({
      opens: consoleOpens,
      focuses: consoleFocuses,
      activeConsoleFocus: document.activeElement?.hasAttribute("data-console-focus-target") ?? false,
    });
    (window as any).__getRunEnvMode = () => playState.state.runEnv.mode;
    (window as any).__setDemoMode("play-paused");
    (window as any).__harnessReady = true;
  }, []);

  return (
    <DesktopBridgeProvider value={null}>
      <EditorProvider value={editor}>
        <CodeBridgeProvider value={codeBridge}>
          <NavigationProvider value={navService}>
            <TooltipProvider>
              <div style={{ display: "flex", flexDirection: "column", height: "100%", paddingInline: 4 }}>
                <TopBar shell={shell} running={isPlaying} services={services} />
                {isPlaying && <PlayDebugControls play={play} run={mockRun as any} />}
                <div style={{ flex: 1, background: "#181825", borderRadius: 8, marginTop: 4 }}>
                  <button type="button" data-console-focus-target="" tabIndex={-1} style={{ width: 1, height: 1, opacity: 0 }}>
                    Console
                  </button>
                </div>
                <NoticeList
                  notices={notices}
                  label={t.app.notices}
                  closeLabel={t.app.close}
                  labels={t.notices}
                  onOpenConsole={() => {
                    editor.showPanel("console");
                    const el = document.querySelector("[data-console-focus-target]") as HTMLElement | null;
                    if (el) el.focus();
                    consoleFocuses += 1;
                  }}
                />
              </div>
            </TooltipProvider>
          </NavigationProvider>
        </CodeBridgeProvider>
      </EditorProvider>
    </DesktopBridgeProvider>
  );
}

(window as any).__taktenWindowChrome = {
  desktop: true,
  platform: "darwin",
  titleBarStyle: "hiddenInset",
  windowControls: "native-left",
  focused: true,
  fullScreen: false,
  maximized: false,
  trafficLightInsetLeft: 86,
};

createRoot(document.getElementById("root")!).render(<Harness />);
`,
      );

      const styles = editorStyles();
      const resolveWorkspace: import("bun").BunPlugin = {
        name: "resolve-playbar-toast-workspace",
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
            `<!doctype html><html><head><meta charset="utf-8"><style>${resetCss}\n${bundleCss}</style></head><body><div id="root" style="height:100%"></div><script type="module" src="/bundle.js"></script></body></html>`,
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
          if (await view.evaluate(expr)) return;
          await Bun.sleep(20);
        }
        throw new Error(`Timed out waiting for: ${label}`);
      };

      try {
        const viewports = [
          [1440, 900],
          [1280, 800],
          [1024, 768],
        ] as const;
        const modes = [
          "edit",
          "code",
          "play-running",
          "play-paused",
          "play-scrubbing",
          "play-stress",
        ] as const;

        for (const [width, height] of viewports) {
          const view = await openWebView({ width, height });
          try {
            await view.navigate(`http://127.0.0.1:${server.port}/`);
            await waitFor(view, "Boolean(window.__harnessReady)", "harness ready");
            for (const mode of modes) {
              await view.evaluate(`window.__setDemoMode(${JSON.stringify(mode)})`);
              await Bun.sleep(30);
              const report = (await view.evaluate(`(() => {
                const vw = window.innerWidth;
                const vh = window.innerHeight;
                const header = document.querySelector("header");
                const debugBar = document.querySelector("[data-play-debug-bar]");
                const toRect = (id, el) => {
                  const r = el.getBoundingClientRect();
                  return { id, left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
                };
                const overlaps = [];
                const overflows = [];
                const collapsedSelects = [];
                const checkContainer = (name, rootEl) => {
                  if (!rootEl) return [];
                  const items = [...rootEl.querySelectorAll("button, [role=combobox], [role=slider], [role=tablist], [data-play-live-edits], [data-play-status], [data-play-steps], [data-code-context], [data-save-state-trigger]")]
                    .filter((el) => {
                      const r = el.getBoundingClientRect();
                      return r.width > 0 && r.height > 0 && !el.parentElement?.closest("button");
                    });
                  const rects = items.map((el, i) => toRect(name + ":" + (el.getAttribute("aria-label") || el.textContent?.trim() || i), el));
                  for (const r of rects) {
                    if (r.left < -0.5 || r.right > vw + 0.5 || r.top < -0.5 || r.bottom > vh + 0.5) {
                      overflows.push(r.id + " [" + r.left.toFixed(1) + "," + r.right.toFixed(1) + "] vs vw=" + vw);
                    }
                  }
                  for (let i = 0; i < rects.length; i++) {
                    for (let j = i + 1; j < rects.length; j++) {
                      const a = rects[i];
                      const b = rects[j];
                      if (items[i].contains(items[j]) || items[j].contains(items[i])) continue;
                      const hx = Math.min(a.right, b.right) - Math.max(a.left, b.left);
                      const vy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
                      if (hx > 1 && vy > 1) {
                        overlaps.push(a.id + " [" + a.left.toFixed(1) + ".." + a.right.toFixed(1) + "," + a.top.toFixed(1) + ".." + a.bottom.toFixed(1) + "] <-> " + b.id + " [" + b.left.toFixed(1) + ".." + b.right.toFixed(1) + "," + b.top.toFixed(1) + ".." + b.bottom.toFixed(1) + "] (" + hx.toFixed(1) + "px)");
                      }
                    }
                  }
                  return rects;
                };
                const topControls = checkContainer("top", header);
                const debugControls = checkContainer("debug", debugBar);
                for (const sel of document.querySelectorAll("[role=combobox]")) {
                  const r = sel.getBoundingClientRect();
                  if (r.width < 56) {
                    collapsedSelects.push((sel.getAttribute("aria-label") || "select") + " width=" + r.width.toFixed(1));
                  }
                }
                const docTrigger = header?.querySelector('[aria-haspopup="dialog"]');
                const docMenuWidth = docTrigger ? docTrigger.getBoundingClientRect().width : 0;
                const saveStateEl = header?.querySelector("[data-save-state-trigger]");
                const saveStateRect = saveStateEl ? toRect("saveState", saveStateEl) : null;
                const topBarRect = toRect("header", header);
                const debugBarRect = debugBar ? toRect("debugBar", debugBar) : null;
                if (debugBarRect && debugBarRect.top < topBarRect.bottom - 0.5) {
                  overlaps.push("debugBar overlaps header");
                }
                return {
                  mode: ${JSON.stringify(mode)},
                  width: vw,
                  height: vh,
                  topBarRect,
                  debugBarRect,
                  docMenuWidth,
                  saveStateRect,
                  controls: [...topControls, ...debugControls],
                  overlaps,
                  overflows,
                  collapsedSelects,
                };
              })()`)) as ModeGeometryReport;

              expect(report.overlaps).toEqual([]);
              expect(report.overflows).toEqual([]);
              expect(report.collapsedSelects).toEqual([]);
              expect(report.docMenuWidth).toBeGreaterThanOrEqual(80);
              if (report.saveStateRect) {
                expect(report.saveStateRect.right).toBeLessThanOrEqual(report.topBarRect.right);
                expect(report.saveStateRect.width).toBeGreaterThanOrEqual(60);
              }
              if (mode.startsWith("play-")) {
                expect(report.debugBarRect).not.toBeNull();
              }
            }

            // Also verify Windows custom-right caption buttons at 1024px & 1440px in play-stress mode
            if (width === 1024 || width === 1440) {
              await view.evaluate(`window.__setChrome({
                desktop: true,
                platform: "win32",
                titleBarStyle: "hiddenInset",
                windowControls: "custom-right",
                focused: true,
                fullScreen: false,
                maximized: false,
                trafficLightInsetLeft: 0,
              })`);
              await view.evaluate(`window.__setDemoMode("play-stress")`);
              await Bun.sleep(30);
              const winReport = (await view.evaluate(`(() => {
                const vw = window.innerWidth;
                const header = document.querySelector("header");
                const items = [...header.querySelectorAll("button, [role=combobox], [role=tablist], [data-save-state-trigger]")]
                  .filter((el) => {
                    const r = el.getBoundingClientRect();
                    return r.width > 0 && r.height > 0 && !el.parentElement?.closest("button");
                  });
                const rects = items.map((el, i) => {
                  const r = el.getBoundingClientRect();
                  return { id: el.getAttribute("aria-label") || el.textContent?.trim() || String(i), left: r.left, right: r.right, top: r.top, bottom: r.bottom };
                });
                const overlaps = [];
                for (let i = 0; i < rects.length; i++) {
                  for (let j = i + 1; j < rects.length; j++) {
                    if (items[i].contains(items[j]) || items[j].contains(items[i])) continue;
                    const hx = Math.min(rects[i].right, rects[j].right) - Math.max(rects[i].left, rects[j].left);
                    const vy = Math.min(rects[i].bottom, rects[j].bottom) - Math.max(rects[i].top, rects[j].top);
                    if (hx > 1 && vy > 1) overlaps.push(rects[i].id + " <-> " + rects[j].id);
                  }
                }
                const overflows = rects.filter((r) => r.left < -0.5 || r.right > vw + 0.5).map((r) => r.id);
                return { overlaps, overflows, hasMinBtn: Boolean(header.querySelector('button[aria-label="Minimize"]')) };
              })()`)) as {
                readonly overlaps: readonly string[];
                readonly overflows: readonly string[];
                readonly hasMinBtn: boolean;
              };
              expect(winReport.hasMinBtn).toBe(true);
              expect(winReport.overlaps).toEqual([]);
              expect(winReport.overflows).toEqual([]);
            }
          } finally {
            view.close();
          }
        }

        // Sandbox menu keyboard/click interaction & Toast interaction + swipe-ignore + clipboard rejection + console focus + dedupe
        const toastView = await openWebView({ width: 1024, height: 768 });
        try {
          await toastView.navigate(`http://127.0.0.1:${server.port}/`);
          await waitFor(toastView, "Boolean(window.__harnessReady)", "toast harness ready");

          // 1. Sandbox menu lists both modes with active checkmark and toggles Live Dev (C-19 + C-09)
          const pausedPauseIcon = (await toastView.evaluate(
            `document.querySelector('[aria-label^="Pause"],[aria-label^="Resume"]')?.querySelector('path')?.getAttribute('d') || ""`,
          )) as string;
          expect(pausedPauseIcon).toContain("12.8"); // play triangle path when paused (C-09)

          await toastView.evaluate(`document.querySelector('[data-play-env-trigger]').click()`);
          await waitFor(
            toastView,
            "Boolean(document.querySelector('[role=menuitem]'))",
            "sandbox menu open",
          );
          const menuTexts = (await toastView.evaluate(
            `[...document.querySelectorAll('[role=menuitem]')].map((el) => el.textContent || "")`,
          )) as string[];
          expect(menuTexts.some((txt) => txt.includes("✓") && txt.includes("Sandbox"))).toBe(true);
          expect(menuTexts.some((txt) => txt.includes(t.play.sandbox.switchToLive))).toBe(true);
          await toastView.evaluate(`(() => {
            const item = [...document.querySelectorAll('[role=menuitem]')].find((el) => el.textContent?.includes(${JSON.stringify(t.play.sandbox.switchToLive)}));
            if (item) item.click();
          })()`);
          await waitFor(
            toastView,
            `window.__getRunEnvMode() === "live-dev"`,
            "switched to live-dev",
          );

          // 2. Duplicate editor.report calls deduplicate into a single active toast card
          await toastView.evaluate(
            `(() => { window.__triggerAssetToast(); window.__triggerAssetToast(); })()`,
          );
          await waitFor(
            toastView,
            "Boolean(document.querySelector('[data-notice-root]'))",
            "asset notice mounted",
          );
          await Bun.sleep(40);
          expect(
            await toastView.evaluate(`document.querySelectorAll('[data-notice-root]').length`),
          ).toBe(1);

          // 3. Collapsed geometry + swipe-ignore horizontal drag inside [data-notice-details]
          const collapsed = (await toastView.evaluate(`(() => {
            const root = document.querySelector("[data-notice-root]");
            const r = root.getBoundingClientRect();
            return {
              height: r.height,
              width: r.width,
              inViewport: r.top >= 0 && r.left >= 0 && r.right <= window.innerWidth + 0.5 && r.bottom <= window.innerHeight + 0.5,
              text: root.textContent || "",
            };
          })()`)) as {
            readonly height: number;
            readonly width: number;
            readonly inViewport: boolean;
            readonly text: string;
          };
          expect(collapsed.height).toBeLessThanOrEqual(140);
          expect(collapsed.width).toBeLessThanOrEqual(460);
          expect(collapsed.inViewport).toBe(true);
          expect(collapsed.text).toContain(NOTICE_COPY.en.assetLoadTitle);
          expect(collapsed.text).toContain("25");

          await toastView.evaluate(`document.querySelector("[data-notice-toggle]").click()`);
          await waitFor(
            toastView,
            "Boolean(document.querySelector('[data-notice-details]'))",
            "notice details expanded",
          );

          const expanded = (await toastView.evaluate(`(() => {
            const root = document.querySelector("[data-notice-root]");
            const details = document.querySelector("[data-notice-details]");
            const rr = root.getBoundingClientRect();
            const cs = getComputedStyle(details);
            return {
              scrollHeight: details.scrollHeight,
              clientHeight: details.clientHeight,
              userSelect: cs.userSelect || cs.webkitUserSelect || "",
              swipeIgnore: details.hasAttribute("data-base-ui-swipe-ignore"),
              inViewport: rr.top >= 0 && rr.left >= 0 && rr.right <= window.innerWidth + 0.5 && rr.bottom <= window.innerHeight + 0.5,
            };
          })()`)) as {
            readonly scrollHeight: number;
            readonly clientHeight: number;
            readonly userSelect: string;
            readonly swipeIgnore: boolean;
            readonly inViewport: boolean;
          };
          expect(expanded.scrollHeight).toBeGreaterThan(expanded.clientHeight);
          expect(expanded.clientHeight).toBeLessThanOrEqual(280);
          expect(expanded.userSelect).toBe("text");
          expect(expanded.swipeIgnore).toBe(true);
          expect(expanded.inViewport).toBe(true);

          // Horizontal drag (> 80px) inside [data-notice-details] must NOT dismiss toast
          await toastView.evaluate(`(() => {
            const details = document.querySelector("[data-notice-details]");
            const r = details.getBoundingClientRect();
            const y = r.top + 16;
            details.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerId: 1, clientX: r.left + 8, clientY: y }));
            details.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, cancelable: true, pointerId: 1, clientX: r.left + 96, clientY: y }));
            details.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, pointerId: 1, clientX: r.left + 96, clientY: y }));
          })()`);
          await Bun.sleep(60);
          expect(
            await toastView.evaluate(`Boolean(document.querySelector('[data-notice-root]'))`),
          ).toBe(true);
          expect(
            await toastView.evaluate(
              `document.querySelector('[data-notice-root]')?.hasAttribute('data-swiping')`,
            ),
          ).toBe(false);

          // 4. Clipboard rejection fallback does not mark copied, while resolved clipboard does
          await toastView.evaluate(`(() => {
            Object.defineProperty(navigator, "clipboard", {
              configurable: true,
              value: { writeText: () => Promise.reject(new Error("denied")) },
            });
          })()`);
          await toastView.evaluate(`document.querySelector("[data-notice-copy]").click()`);
          await Bun.sleep(40);
          expect(
            await toastView.evaluate(
              `document.querySelector("[data-notice-copy]")?.textContent || ""`,
            ),
          ).toBe(NOTICE_COPY.en.copy);

          await toastView.evaluate(`(() => {
            Object.defineProperty(navigator, "clipboard", {
              configurable: true,
              value: { writeText: (txt) => { window.__lastCopied = txt; return Promise.resolve(); } },
            });
          })()`);
          await toastView.evaluate(`document.querySelector("[data-notice-copy]").click()`);
          await waitFor(toastView, "Boolean(window.__lastCopied)", "copied to clipboard");
          expect(
            await toastView.evaluate(
              `document.querySelector("[data-notice-copy]")?.textContent || ""`,
            ),
          ).toBe(NOTICE_COPY.en.copied);

          // 5. Console button opens AND focuses console
          await toastView.evaluate(`document.querySelector("[data-notice-console]").click()`);
          const consoleState = (await toastView.evaluate(`window.__getConsoleState()`)) as {
            readonly opens: number;
            readonly focuses: number;
            readonly activeConsoleFocus: boolean;
          };
          expect(consoleState.opens).toBe(1);
          expect(consoleState.focuses).toBe(1);
          expect(consoleState.activeConsoleFocus).toBe(true);

          // 6. Single-expanded coordination + viewport scroll bounds when second toast arrives
          await toastView.evaluate(`window.__triggerRawServerToast("Line 1\\nLine 2\\nLine 3")`);
          await waitFor(
            toastView,
            `document.querySelectorAll('[data-notice-root]').length === 2`,
            "two toasts mounted",
          );
          await toastView.evaluate(`(() => {
            const toggles = [...document.querySelectorAll('[data-notice-toggle]')];
            if (toggles[0]) toggles[0].click();
          })()`);
          await Bun.sleep(40);
          const expandedCount = (await toastView.evaluate(
            `document.querySelectorAll('[data-notice-expanded="true"]').length`,
          )) as number;
          expect(expandedCount).toBe(1);

          // Dismiss both cleanly
          await toastView.evaluate(`(() => {
            for (const btn of document.querySelectorAll("[data-notice-root] button[aria-label='" + ${JSON.stringify(t.app.close)} + "']")) {
              btn.click();
            }
          })()`);
          await waitFor(
            toastView,
            "!document.querySelector('[data-notice-root]')",
            "notices dismissed",
          );
        } finally {
          toastView.close();
        }
      } finally {
        server.stop(true);
      }
    },
    EDITOR_TEST_BUILD_TIMEOUT_MS,
  );
});
