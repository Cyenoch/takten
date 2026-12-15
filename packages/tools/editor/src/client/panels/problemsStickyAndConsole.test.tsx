import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openWebView } from "@takten/tools-host";

import { serveMonacoAsset } from "../../monacoBundle";
import { editorStyles } from "../../styles";
import { t } from "../messages";

setDefaultTimeout(60_000);

let tempDir = "";
let server: ReturnType<typeof Bun.serve> | null = null;
let origin = "";
let view: Bun.WebView;

beforeAll(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "takten-track-a-webview-"));
  const clientDir = join(import.meta.dir, "..");
  const uiDir = join(clientDir, "..", "ui");
  const entry = join(tempDir, "harness.tsx");

  await Bun.write(
    entry,
    `
import { Component, createElement, type ReactNode, useState } from "react";
import { createRoot } from "react-dom/client";

import { applyTheme, PopupRoot, TooltipProvider } from ${JSON.stringify(join(uiDir, "index.ts"))};
import { CodeBridgeProvider } from ${JSON.stringify(join(clientDir, "code", "context.ts"))};
import { GitPanel } from ${JSON.stringify(join(clientDir, "code", "GitPanel.tsx"))};
import { CodeLspBridge } from ${JSON.stringify(join(clientDir, "code", "lspBridge.ts"))};
import {
  loadMonaco,
  syncMonacoTheme,
  TAKTEN_MONACO_THEMES,
} from ${JSON.stringify(join(clientDir, "code", "monacoLoader.ts"))};
import { SearchPanel } from ${JSON.stringify(join(clientDir, "code", "SearchPanel.tsx"))};
import { CodeWorkspaceStore } from ${JSON.stringify(join(clientDir, "code", "store.ts"))};
import { CodeUsagesContent } from ${JSON.stringify(join(clientDir, "codeUsages.tsx"))};
import { ConsoleLog } from ${JSON.stringify(join(clientDir, "console", "log.ts"))};
import { ConsolePanel } from ${JSON.stringify(join(clientDir, "console", "panel.tsx"))};
import { EMPTY_CONTENT_META } from ${JSON.stringify(join(clientDir, "contentState.ts"))};
import { EditorProvider } from ${JSON.stringify(join(clientDir, "hooks.ts"))};
import { codeDiagnostics } from ${JSON.stringify(join(clientDir, "codeIntel.ts"))};
import { ProblemsPanel } from ${JSON.stringify(join(clientDir, "panels", "problems.tsx"))};
import { Store } from ${JSON.stringify(join(clientDir, "store.ts"))};

applyTheme("dark", "compact");

const openedLocations: Array<{ file: string; line?: number; column?: number; external?: boolean }> = [];
(window as unknown as Record<string, unknown>).__openedLocations = openedLocations;
(window as unknown as Record<string, unknown>).__TAKTEN_MONACO_THEMES = TAKTEN_MONACO_THEMES;
(window as unknown as Record<string, unknown>).__loadMonaco = loadMonaco;
(window as unknown as Record<string, unknown>).__syncMonacoTheme = syncMonacoTheme;

const stackFrames: Record<string, { main: { file: string; line: number; at: string } | null; frames: unknown[] }> = {
  "stack:player": {
    main: { file: "src/player.ts", line: 42, at: "src/player.ts:42:1" },
    frames: [{ file: "src/player.ts", line: 42, at: "src/player.ts:42:1", name: "updatePlayer" }],
  },
  "stack:boss": {
    main: { file: "src/enemy/boss.ts", line: 128, at: "src/enemy/boss.ts:128:3" },
    frames: [{ file: "src/enemy/boss.ts", line: 128, at: "src/enemy/boss.ts:128:3", name: "spawnBoss" }],
  },
};

function makeEditor() {
  const noopStore = new Store<Record<string, unknown>>({});
  return {
    connection: new Store({
      connection: "open",
      documents: new Map(),
      data: new Map(),
      assets: [],
      history: [],
      status: {
        conflicts: [
          {
            file: "scenes/conflict_with_a_very_long_filename_that_may_truncate_inside_narrow_docks.scene",
            version: "v1",
            reason: "changed",
            issues: [],
            steps: 2,
            answers: ["editor", "disk"],
            places: [
              {
                path: ["entities", "hero", "Transform", "x"],
                editor: 1234567890123456789,
                disk: 9876543210987654321,
              },
            ],
          },
        ],
        diskProblems: [],
        unsaved: [],
        canUndo: false,
        canRedo: false,
      },
      source: {},
      generatedFiles: [],
    }),
    ui: new Store({ file: null, selection: [], propertySearch: "" }),
    running: new Store({ resolved: null, before: null }),
    extensions: new Store({ panels: [], fileKinds: [], icons: [], dataFiles: [], actions: [] }),
    contentMeta: new Store(EMPTY_CONTENT_META),
    contentSnapshot: new Store({
      mainTables: {},
      runtimeTables: {},
      subpackages: {},
      subpackageTables: {},
      localePayloads: {},
    }),
    codeRefSnapshot: new Store({ current: null }),
    tasks: new Store({
      tasks: [],
      runningCount: 0,
      failedCount: 0,
      staleCount: 0,
      completedJobCount: 0,
    }),
    pose: new Store({ shown: null, values: {} }),
    view: new Store({ current: null }),
    marks: noopStore,
    viewport: new Store({ grid: true, snap: true, lighting: true, gridSize: 16, tool: "select" }),
    project: { assetsFolder: "public/assets/", generatedFiles: [] },
    registry: { list: () => [], get: () => undefined },
    document: { kind: "none" },
    allDataKinds: [],
    problemsOf: () => [],
    nameOf: (_file: string, id: string) => id || "entity",
    sourceDocument: () => ({ entities: new Map(), instances: new Map() }),
    canOpen: () => false,
    open: () => {},
    goTo: () => {},
    focusCell: () => {},
    showPanel: () => {},
    report: () => {},
    attempt: async (p: Promise<unknown>) => p,
    service: {
      post: async (path: string, body: Record<string, unknown>) => {
        if (path === "/_editor/stack") {
          return stackFrames[String(body.stack ?? "")] ?? { main: null, frames: [] };
        }
        if (path === "/_editor/open") {
          openedLocations.push({
            file: String(body.file ?? ""),
            ...(typeof body.line === "number" ? { line: body.line } : {}),
            ...(typeof body.column === "number" ? { column: body.column } : {}),
            ...(typeof body.external === "boolean" ? { external: body.external } : {}),
          });
          return { ok: true };
        }
        if (path === "/_editor/code/search") {
          if (String(body.query ?? "") === "many") {
            return {
              query: "many",
              totalMatches: 242,
              fileCount: 3,
              truncated: false,
              results: [
                ...Array.from({ length: 120 }, (_, i) => ({
                  file: "src/alpha.ts",
                  line: i + 1,
                  column: 7,
                  matchLength: 4,
                  lineText: \`const manyAlpha\${i} = true;\`,
                })),
                ...Array.from({ length: 120 }, (_, i) => ({
                  file: "src/beta.ts",
                  line: i + 1,
                  column: 7,
                  matchLength: 4,
                  lineText: \`const manyBeta\${i} = true;\`,
                })),
                {
                  file: "src/gamma.ts",
                  line: 3,
                  column: 7,
                  matchLength: 4,
                  lineText: "const manyGamma = true;",
                },
                {
                  file: "src/gamma.ts",
                  line: 8,
                  column: 7,
                  matchLength: 4,
                  lineText: "const manyDelta = true;",
                },
              ],
            };
          }
          return {
            query: String(body.query ?? ""),
            totalMatches: 22,
            fileCount: 3,
            truncated: false,
            results: [
              ...Array.from({ length: 10 }, (_, i) => ({
                file: "src/alpha.ts",
                line: i + 1,
                column: 7,
                matchLength: 5,
                lineText: \`const alpha\${i} = true;\`,
              })),
              ...Array.from({ length: 10 }, (_, i) => ({
                file: "src/beta.ts",
                line: i + 1,
                column: 7,
                matchLength: 5,
                lineText: \`const alphaBeta\${i} = true;\`,
              })),
              {
                file: "src/gamma.ts",
                line: 3,
                column: 7,
                matchLength: 5,
                lineText: "const alphaGamma = true;",
              },
              {
                file: "src/gamma.ts",
                line: 8,
                column: 7,
                matchLength: 5,
                lineText: "const alphaDelta = true;",
              },
            ],
          };
        }
        return {};
      },
    },
  };
}

const editor = makeEditor();

const diags = [
  ...Array.from({ length: 20 }, (_, i) => ({
    file: "src/fileA.ts",
    line: i + 1,
    column: 1,
    endLine: i + 1,
    endColumn: 5,
    severity: "error" as const,
    message:
      i === 0
        ? "Very long truncated diagnostic message ".repeat(20) + "END_OF_LONG_DIAGNOSTIC"
        : i === 1
          ? "Short diag"
          : \`Diagnostic A-\${i} with enough text to test row focus scrolling and selection\`,
    code: \`TS\${1000 + i}\`,
    source: "ts" as const,
  })),
  ...Array.from({ length: 20 }, (_, i) => ({
    file: "src/fileB.ts",
    line: i + 1,
    column: 1,
    endLine: i + 1,
    endColumn: 5,
    severity: "warning" as const,
    message: \`Diagnostic B-\${i}\`,
    code: \`TS\${2000 + i}\`,
    source: "ts" as const,
  })),
  ...Array.from({ length: 20 }, (_, i) => ({
    file: "src/fileC.ts",
    line: i + 1,
    column: 1,
    endLine: i + 1,
    endColumn: 5,
    severity: "error" as const,
    message: \`Diagnostic C-\${i}\`,
    code: \`TS\${3000 + i}\`,
    source: "ts" as const,
  })),
];
codeDiagnostics.set({ status: "ready", diagnostics: diags, reason: null });

const consoleLog = new ConsoleLog();
consoleLog.state.set({
  entries: [
    {
      id: 1,
      place: "edit",
      stack: "",
      count: 1,
      past: false,
      rewound: false,
      record: {
        timestamp: 1_700_000_000_000,
        level: "info",
        category: ["takten", "render"],
        message: ["Plain row without count step or source frame"],
        rawMessage: "Plain row without count step or source frame",
        properties: {},
      },
    },
    {
      id: 2,
      place: "edit",
      stack: "",
      count: 42,
      past: false,
      rewound: false,
      record: {
        timestamp: 1_700_000_000_100,
        level: "warning",
        category: ["takten", "physics"],
        message: ["Repeated row with count 42 and step 123457"],
        rawMessage: "Repeated row with count 42 and step 123457",
        properties: { step: 123456 },
      },
    },
    {
      id: 3,
      place: "edit",
      stack: "stack:player",
      count: 1,
      past: false,
      rewound: false,
      record: {
        timestamp: 1_700_000_000_200,
        level: "info",
        category: ["takten", "player"],
        message: ["Row with step 88 and player source frame"],
        rawMessage: "Row with step 88 and player source frame",
        properties: { step: 87 },
      },
    },
    {
      id: 4,
      place: "edit",
      stack: "stack:boss",
      count: 7,
      past: false,
      rewound: false,
      record: {
        timestamp: 1_700_000_000_300,
        level: "error",
        category: ["takten", "boss"],
        message: ["Row with count 7 and boss source frame"],
        rawMessage: "Row with count 7 and boss source frame",
        properties: {},
      },
    },
  ],
});
const playService = { state: new Store({ run: null }) };

const codeStore = new CodeWorkspaceStore();
codeStore.set({
  gitStatus: {
    kind: "ready",
    repo: {
      kind: "ready",
      branch: "main",
      head: "1234567",
      staged: [{ path: "src/added.ts", status: "added", indexCode: "A", worktreeCode: " " }],
      unstaged: [{ path: "src/mod.ts", status: "modified", indexCode: " ", worktreeCode: "M" }],
      untracked: [{ path: "src/new.ts", status: "untracked", indexCode: "?", worktreeCode: "?" }],
      truncated: false,
    },
  },
});
const codeBridge = new CodeLspBridge("tok", editor as never, codeStore);

const usageLocations = [
  ...Array.from({ length: 12 }, (_, i) => ({
    file: "src/hero.ts",
    line: i + 10,
    column: 3,
    preview: \`hero.callSite\${i}()\`,
  })),
  ...Array.from({ length: 12 }, (_, i) => ({
    file: "src/world.ts",
    line: i + 20,
    column: 5,
    preview: \`world.callSite\${i}()\`,
  })),
];

function Harness() {
  const [mode, setMode] = useState("problems");
  (window as unknown as Record<string, unknown>).__setMode = setMode;
  return (
    <TooltipProvider>
      <PopupRoot>
        <EditorProvider value={editor as never}>
          <CodeBridgeProvider value={codeBridge}>
            <div style={{ padding: 8, background: "var(--tk-panel, #1e1e2e)" }}>
              {mode === "problems" && (
                <div id="panel-box" style={{ width: 640, height: 260, background: "#1e1e2e" }}>
                  <ProblemsPanel />
                </div>
              )}
              {mode === "usages" && (
                <div id="usages-box" style={{ width: 620, height: 240, display: "flex", flexDirection: "column", background: "#313244" }}>
                  <CodeUsagesContent
                    editor={editor as never}
                    title="Code usages of Sprite (24)"
                    onClose={() => {}}
                    state={{
                      status: "ready",
                      kind: "component",
                      requestId: 1,
                      revision: 1,
                      label: "Sprite",
                      locations: usageLocations,
                    }}
                  />
                </div>
              )}
              {mode === "console" && (
                <div id="console-box" style={{ width: 400, height: 240, background: "#1e1e2e" }}>
                  <ConsolePanel log={consoleLog} play={playService as never} />
                </div>
              )}
              {mode === "search" && (
                <div id="search-box" style={{ width: 380, height: 220, background: "#1e1e2e" }}>
                  <SearchPanel />
                </div>
              )}
              {mode === "git" && (
                <div id="git-box" style={{ width: 380, height: 220, background: "#1e1e2e" }}>
                  <GitPanel />
                </div>
              )}
              {mode === "monaco" && (
                <div id="monaco-host" style={{ width: 600, height: 220 }} />
              )}
              <div id="selection-probes">
                <input id="probe-input" defaultValue="hello" />
                <pre id="probe-pre">pre</pre>
                <span id="probe-plain">plain</span>
                <span id="probe-selectable" data-selectable="true">selectable</span>
              </div>
            </div>
          </CodeBridgeProvider>
        </EditorProvider>
      </PopupRoot>
    </TooltipProvider>
  );
}

class HarnessBoundary extends Component<{ children: ReactNode }, { error: string | null }> {
  override state = { error: null as string | null };
  static getDerivedStateFromError(err: unknown) {
    return { error: err instanceof Error ? err.stack ?? err.message : String(err) };
  }
  override componentDidCatch(err: unknown) {
    ((window as unknown as Record<string, unknown>).__errors as string[]).push(
      err instanceof Error ? err.stack ?? err.message : String(err),
    );
  }
  override render() {
    if (this.state.error) return <pre id="harness-error">{this.state.error}</pre>;
    return this.props.children;
  }
}

createRoot(document.getElementById("root")!).render(
  createElement(HarnessBoundary, null, createElement(Harness)),
);

(window as unknown as Record<string, unknown>).__mountProblemsInto = (
  targetDoc: Document,
  host: HTMLElement,
) => {
  applyTheme("dark", "compact", targetDoc);
  const root = createRoot(host);
  root.render(
    createElement(
      TooltipProvider,
      null,
      createElement(
        PopupRoot,
        null,
        createElement(
          EditorProvider,
          { value: editor as never },
          createElement(ProblemsPanel),
        ),
      ),
    ),
  );
  return () => root.unmount();
};
`,
  );

  const styles = editorStyles();
  const resolveExternal: import("bun").BunPlugin = {
    name: "resolve-track-a-browser-externals",
    setup(build) {
      build.onResolve({ filter: /^\/code\/monaco\// }, (args) => ({
        path: args.path,
        external: true,
      }));
      build.onResolve({ filter: /^[^./]/ }, (args) => {
        if (args.path.startsWith("/")) return undefined;
        if (args.importer.endsWith("/harness.tsx") || args.importer === entry) {
          return { path: Bun.resolveSync(args.path, clientDir) };
        }
        return undefined;
      });
    },
  };
  const built = await Bun.build({
    entrypoints: [entry],
    outdir: tempDir,
    naming: "harness.js",
    target: "browser",
    plugins: [resolveExternal, styles.plugin],
  });
  if (!built.success) throw new Error(built.logs.map((l) => l.message).join("\n"));
  const harnessJs = await built.outputs.find((o) => o.kind === "entry-point")!.text();
  const css = await styles.css();
  const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>${css}</style>
<script>
window.__errors = [];
window.addEventListener("error", (e) => window.__errors.push(String(e.message || e.error || e)));
window.addEventListener("unhandledrejection", (e) => window.__errors.push(String(e.reason)));
</script>
</head>
<body>
<div id="root"></div>
<script type="module" src="/harness.js"></script>
</body>
</html>`;

  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/") {
        return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
      }
      if (url.pathname === "/harness.js") {
        return new Response(harnessJs, {
          headers: { "content-type": "text/javascript; charset=utf-8" },
        });
      }
      if (url.pathname.startsWith("/code/monaco/")) {
        return serveMonacoAsset(url.pathname.slice("/code/monaco/".length));
      }
      return new Response("Not found", { status: 404 });
    },
  });
  origin = `http://127.0.0.1:${server.port}`;

  view = await openWebView({ width: 900, height: 600, chrome: true });
  await view.navigate(origin);
  try {
    await waitFor(`Boolean(document.getElementById("probe-plain"))`, "harness mount", 5_000);
  } catch (err) {
    const errors = await view.evaluate(`window.__errors`);
    const body = await view.evaluate(`document.body.innerText`);
    throw new Error(
      `${String(err)} | page errors: ${JSON.stringify(errors)} | body: ${String(body)}`,
    );
  }
});

afterAll(async () => {
  view?.close();
  server?.stop(true);
  if (tempDir) await rm(tempDir, { recursive: true, force: true });
});

async function waitFor<T>(expr: string, label: string, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = (await view.evaluate(expr)) as T | null | undefined | false;
    if (val) return val as T;
    await Bun.sleep(30);
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

async function setMode(mode: string): Promise<void> {
  await view.evaluate(`window.__setMode(${JSON.stringify(mode)})`);
}

async function pressShiftTab(): Promise<void> {
  await view.cdp("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "Tab",
    code: "Tab",
    windowsVirtualKeyCode: 9,
    modifiers: 8,
  });
  await view.cdp("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "Tab",
    code: "Tab",
    windowsVirtualKeyCode: 9,
    modifiers: 8,
  });
}

async function moveMouse(x: number, y: number): Promise<void> {
  await view.cdp("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x,
    y,
  });
}

describe("Problems panel and console behavior in Chromium", () => {
  test("reset.css locks user-select: none globally and opts in text selection on explicit selectors", async () => {
    const result = (await view.evaluate(`(() => {
      const s = (id) => getComputedStyle(document.getElementById(id)).userSelect;
      return {
        body: getComputedStyle(document.body).userSelect,
        plain: s("probe-plain"),
        input: s("probe-input"),
        pre: s("probe-pre"),
        selectable: s("probe-selectable"),
      };
    })()`)) as Record<string, string>;

    expect(result.body).toBe("none");
    expect(result.plain).toBe("none");
    expect(result.input).toBe("text");
    expect(result.pre).toBe("text");
    expect(result.selectable).toBe("text");
  });

  test("ProblemsPanel: scroll-padding-top + Tab/Shift+Tab never hides focused row behind sticky header, top ScrollFade is inset, tooltips work on first hover & keyboard focus, and conflicts have zero native title", async () => {
    await setMode("problems");
    await waitFor(
      `Boolean(document.querySelector('#panel-box li[data-index="8"] button'))`,
      "problems list",
    );

    // Verify conflict rows have zero native title attributes.
    const conflictTitles = (await view.evaluate(
      `document.querySelectorAll('#panel-box [title]').length`,
    )) as number;
    expect(conflictTitles).toBe(0);

    // 1. ScrollFade inset + opaque sticky header when scrolled.
    const scrollInfo = (await view.evaluate(`(() => {
      const scroller = document.querySelector('#panel-box [data-scroll-fade]');
      scroller.scrollTop = 208;
      scroller.dispatchEvent(new Event('scroll'));
      return {
        attr: scroller.getAttribute('data-scroll-fade'),
        fadeTop: scroller.hasAttribute('data-fade-top'),
        scrollPaddingTop: getComputedStyle(scroller).scrollPaddingTop,
        fadeTopInset: getComputedStyle(scroller).getPropertyValue('--fade-top-inset').trim(),
      };
    })()`)) as {
      attr: string;
      fadeTop: boolean;
      scrollPaddingTop: string;
      fadeTopInset: string;
    };
    expect(scrollInfo.attr).toBe("inset");
    expect(scrollInfo.scrollPaddingTop).toBe("28px");
    expect(scrollInfo.fadeTopInset).toBe("calc(26px + 1px)");

    await waitFor(
      `Boolean(document.querySelector('#panel-box li[data-sticky-group="true"]') && document.querySelector('#panel-box [data-scroll-fade]')?.hasAttribute('data-fade-top'))`,
      "sticky header and fade-top active",
    );

    const stickyOpacity = (await view.evaluate(`(() => {
      const scroller = document.querySelector('#panel-box [data-scroll-fade]');
      const sticky = document.querySelector('#panel-box li[data-sticky-group="true"]');
      const sRect = scroller.getBoundingClientRect();
      const hRect = sticky.getBoundingClientRect();
      return {
        scrollerTop: sRect.top,
        stickyTop: hRect.top,
        stickyBottom: hRect.bottom,
        stickyHeight: hRect.height,
        maskImage: getComputedStyle(scroller).maskImage || getComputedStyle(scroller).webkitMaskImage,
        stickyBg: getComputedStyle(sticky).backgroundColor,
      };
    })()`)) as {
      scrollerTop: number;
      stickyTop: number;
      stickyBottom: number;
      stickyHeight: number;
      maskImage: string;
      stickyBg: string;
    };
    expect(stickyOpacity.stickyBg).toBe("rgb(30, 30, 46)");
    // Inset mask keeps [0, var(--fade-top-inset)] at solid #000 (opaque) before starting fade below sticky header.
    expect(stickyOpacity.maskImage).toContain("rgb(0, 0, 0) 0px, rgb(0, 0, 0) 27px");

    // 2. Scroll an entry row under the sticky header, focus previous row, and Tab onto it: must reveal below sticky header!
    const targetTabIndex = (await view.evaluate(`(() => {
      const scroller = document.querySelector('#panel-box [data-scroll-fade]');
      const row6 = document.querySelector('#panel-box li[data-index="6"]');
      const sRect = scroller.getBoundingClientRect();
      scroller.scrollTop += row6.getBoundingClientRect().top - sRect.top + 4;
      const btn5 = document.querySelector('#panel-box li[data-index="5"] button');
      btn5.focus();
      return "6";
    })()`)) as string;
    await view.press("Tab");

    const afterTab = (await view.evaluate(`(() => {
      const active = document.activeElement;
      const li = active?.closest('li[data-index]');
      const sticky = document.querySelector('#panel-box li[data-sticky-group="true"]');
      if (!sticky) throw new Error("missing sticky header after Tab: " + document.querySelector('#panel-box ul')?.innerHTML.slice(0, 200));
      return {
        index: li?.getAttribute('data-index'),
        top: active.getBoundingClientRect().top,
        stickyBottom: sticky.getBoundingClientRect().bottom,
        scrollTop: document.querySelector('#panel-box [data-scroll-fade]').scrollTop,
      };
    })()`)) as { index: string; top: number; stickyBottom: number; scrollTop: number };

    expect(afterTab.index).toBe(targetTabIndex);
    expect(afterTab.top).toBeGreaterThanOrEqual(afterTab.stickyBottom - 0.5);

    // 3. Scroll row 6 partially under the sticky header and Shift+Tab from row 7 back to row 6.
    await view.evaluate(`(() => {
      const scroller = document.querySelector('#panel-box [data-scroll-fade]');
      const row6 = document.querySelector('#panel-box li[data-index="6"]');
      const sRect = scroller.getBoundingClientRect();
      scroller.scrollTop += row6.getBoundingClientRect().top - sRect.top + 4;
      document.querySelector('#panel-box li[data-index="7"] button').focus();
      return true;
    })()`);
    await pressShiftTab();

    const afterShiftTab = (await view.evaluate(`(() => {
      const active = document.activeElement;
      const li = active?.closest('li[data-index]');
      const sticky = document.querySelector('#panel-box li[data-sticky-group="true"]');
      if (!sticky) throw new Error("missing sticky header after Shift+Tab");
      return {
        index: li?.getAttribute('data-index'),
        top: active.getBoundingClientRect().top,
        stickyBottom: sticky.getBoundingClientRect().bottom,
      };
    })()`)) as { index: string; top: number; stickyBottom: number };

    expect(afterShiftTab.index).toBe("6");
    expect(afterShiftTab.top).toBeGreaterThanOrEqual(afterShiftTab.stickyBottom - 0.5);

    // 4. First hover on truncated diagnostic text shows tooltip after delay; non-truncated does not.
    await view.evaluate(`(() => {
      const scroller = document.querySelector('#panel-box [data-scroll-fade]');
      scroller.scrollTop = 0;
      document.activeElement?.blur?.();
      return true;
    })()`);
    await waitFor(
      `Boolean(document.querySelector('#panel-box li[data-index="3"] [data-truncated-text]'))`,
      "long diagnostic row mounted",
    );

    const hoverTargets = (await view.evaluate(`(() => {
      const spans = [...document.querySelectorAll('#panel-box [data-truncated-text]')];
      const longSpan = spans.find((el) => el.textContent.includes('END_OF_LONG_DIAGNOSTIC'));
      const shortSpan = spans.find((el) => el.textContent === 'Short diag (TS1001)');
      if (!longSpan || !shortSpan) throw new Error("missing spans: " + spans.map((s) => s.textContent.slice(0, 20)).join(", "));
      const lr = longSpan.getBoundingClientRect();
      const sr = shortSpan.getBoundingClientRect();
      return {
        longOverflow: longSpan.scrollWidth > longSpan.clientWidth,
        shortOverflow: shortSpan.scrollWidth > shortSpan.clientWidth,
        longX: lr.left + 40,
        longY: lr.top + lr.height / 2,
        shortX: sr.left + 10,
        shortY: sr.top + sr.height / 2,
      };
    })()`)) as {
      longOverflow: boolean;
      shortOverflow: boolean;
      longX: number;
      longY: number;
      shortX: number;
      shortY: number;
    };

    expect(hoverTargets.longOverflow).toBe(true);
    expect(hoverTargets.shortOverflow).toBe(false);

    // First hover on non-truncated short diagnostic -> stays closed past the shared 500 ms TooltipProvider delay.
    await moveMouse(hoverTargets.shortX, hoverTargets.shortY);
    await Bun.sleep(650);
    const shortTooltipText = (await view.evaluate(
      `document.querySelector('[role="tooltip"], [data-base-ui-portal] [data-open]')?.textContent ?? null`,
    )) as string | null;
    expect(shortTooltipText).toBeNull();

    // First hover on truncated long diagnostic -> tooltip opens via the shared 500 ms TooltipProvider delay.
    await moveMouse(hoverTargets.longX, hoverTargets.longY);
    const firstHoverTooltip = await waitFor<string>(
      `[...document.querySelectorAll('[data-open]')].map((el) => el.textContent).find((t) => t && t.includes('END_OF_LONG_DIAGNOSTIC')) ?? null`,
      "first-hover tooltip for truncated diagnostic",
      2_500,
    );
    expect(firstHoverTooltip).toContain("END_OF_LONG_DIAGNOSTIC");

    // Move mouse away and verify keyboard Tab focus on the long diagnostic row opens tooltip with full text.
    await moveMouse(2, 2);
    await Bun.sleep(100);
    await view.evaluate(`(() => {
      document.querySelector('#panel-box li[data-index="2"] button').focus();
      return true;
    })()`);
    await view.press("Tab");
    const focusTooltip = await waitFor<string>(
      `[...document.querySelectorAll('[data-open]')].map((el) => el.textContent).find((t) => t && t.includes('END_OF_LONG_DIAGNOSTIC')) ?? null`,
      "keyboard-focus tooltip on RowButton",
      2_500,
    );
    expect(focusTooltip).toContain("END_OF_LONG_DIAGNOSTIC");
  });

  test("CodeUsagesContent: Tab and Shift+Tab on RowButton and external-open IconButton never land behind sticky header", async () => {
    await setMode("usages");
    await waitFor(
      `Boolean(document.querySelector('#usages-box section button'))`,
      "usages rendered",
    );

    // Scroll down so section 1 sticky header is pinned at the top and covers row 4's position.
    await view.evaluate(`(() => {
      const list = document.querySelector('#usages-box section').parentElement;
      const rows = [...document.querySelectorAll('#usages-box section:first-of-type > div')];
      // row 0 is sticky section header; row 1..n are rowWrap divs
      const targetWrap = rows[4];
      const listRect = list.getBoundingClientRect();
      list.scrollTop = targetWrap.offsetTop - listRect.top + 4;
      // Focus row 3's external-open button, then Tab to row 4's RowButton (which sits under sticky header!).
      rows[3].querySelectorAll('button')[1].focus();
      return true;
    })()`);

    await view.press("Tab");
    const tabRowButton = (await view.evaluate(`(() => {
      const list = document.querySelector('#usages-box section').parentElement;
      const header = document.querySelector('#usages-box section [data-sticky-header="true"]');
      return {
        tag: document.activeElement?.tagName,
        top: document.activeElement.getBoundingClientRect().top,
        stickyBottom: header.getBoundingClientRect().bottom,
        scrollPaddingTop: getComputedStyle(list).scrollPaddingTop,
      };
    })()`)) as { tag: string; top: number; stickyBottom: number; scrollPaddingTop: string };
    expect(tabRowButton.scrollPaddingTop).toBe("28px");
    expect(tabRowButton.top).toBeGreaterThanOrEqual(tabRowButton.stickyBottom - 0.5);

    // Now test Shift+Tab onto an external-open IconButton sitting under the sticky header.
    await view.evaluate(`(() => {
      const list = document.querySelector('#usages-box section').parentElement;
      const rows = [...document.querySelectorAll('#usages-box section:first-of-type > div')];
      const listRect = list.getBoundingClientRect();
      list.scrollTop = rows[4].offsetTop - listRect.top + 4;
      // Focus row 5's RowButton, then Shift+Tab to row 4's external-open IconButton!
      rows[5].querySelectorAll('button')[0].focus();
      return true;
    })()`);

    await pressShiftTab();
    const shiftTabExtBtn = (await view.evaluate(`(() => {
      const header = document.querySelector('#usages-box section [data-sticky-header="true"]');
      return {
        ariaLabel: document.activeElement?.getAttribute('aria-label'),
        top: document.activeElement.getBoundingClientRect().top,
        stickyBottom: header.getBoundingClientRect().bottom,
      };
    })()`)) as { ariaLabel: string; top: number; stickyBottom: number };
    expect(shiftTabExtBtn.ariaLabel).toBe("Open in External Editor");
    expect(shiftTabExtBtn.top).toBeGreaterThanOrEqual(shiftTabExtBtn.stickyBottom - 0.5);
  });

  test("ConsolePanel: message never collapses to 0px at 400px dock width and place aligns across rows with/without count, step, and source frames", async () => {
    await setMode("console");
    await waitFor(
      `document.querySelectorAll('#console-box li').length === 4 && document.body.innerText.includes('src/enemy/boss.ts:128')`,
      "console rows and async source frames resolved",
    );

    const measure = async (widthPx: number) => {
      await view.evaluate(`(document.getElementById('console-box').style.width = '${widthPx}px')`);
      await Bun.sleep(60);
      return (await view.evaluate(`(() => {
        const rows = [...document.querySelectorAll('#console-box li > div')];
        return rows.map((row) => {
          const spans = [...row.querySelectorAll(':scope > span, :scope > div > span')];
          const place = spans.find((el) => el.textContent === ${JSON.stringify(t.console.place.edit)});
          const msg = row.querySelector('[data-selectable="true"] span');
          const rowRect = row.getBoundingClientRect();
          const placeRect = place.getBoundingClientRect();
          const msgRect = msg.getBoundingClientRect();
          return {
            rowRight: rowRect.right,
            msgWidth: msgRect.width,
            placeLeft: placeRect.left,
            placeRight: placeRect.right,
            placeHeight: placeRect.height,
            placeWhiteSpace: getComputedStyle(place).whiteSpace,
          };
        });
      })()`)) as Array<{
        rowRight: number;
        msgWidth: number;
        placeLeft: number;
        placeRight: number;
        placeHeight: number;
        placeWhiteSpace: string;
      }>;
    };

    const narrow = await measure(400);
    expect(narrow).toHaveLength(4);
    for (const row of narrow) {
      expect(row.msgWidth).toBeGreaterThan(50);
      expect(row.placeWhiteSpace).toBe("nowrap");
      expect(row.placeHeight).toBeLessThanOrEqual(24);
      expect(row.placeRight).toBeLessThanOrEqual(row.rowRight + 0.5);
      expect(Math.abs(row.placeLeft - narrow[0]!.placeLeft)).toBeLessThan(0.5);
    }

    const wide = await measure(630);
    expect(wide).toHaveLength(4);
    for (const row of wide) {
      expect(row.msgWidth).toBeGreaterThan(120);
      expect(row.placeWhiteSpace).toBe("nowrap");
      expect(Math.abs(row.placeLeft - wide[0]!.placeLeft)).toBeLessThan(0.5);
    }
  });

  test("SearchPanel: single roving tabIndex, arrow navigation, inset ScrollFade, and sticky header reveal", async () => {
    await setMode("search");
    await waitFor(`Boolean(document.querySelector('#search-box input'))`, "search panel");

    await view.evaluate(`(() => {
      const input = document.querySelector('#search-box input');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, 'alpha');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await view.press("Enter");

    await waitFor(
      `document.querySelectorAll('#search-box [role="treeitem"]').length >= 6`,
      "search results rendered",
    );

    const initial = (await view.evaluate(`(() => {
      const tree = document.querySelector('#search-box [role="tree"]');
      const items = [...tree.querySelectorAll('[role="treeitem"]')];
      const zeroTabs = items.filter((el) => el.tabIndex === 0);
      return {
        fadeAttr: tree.getAttribute('data-scroll-fade'),
        scrollPaddingTop: getComputedStyle(tree).scrollPaddingTop,
        fadeTopInset: getComputedStyle(tree).getPropertyValue('--fade-top-inset').trim(),
        zeroTabCount: zeroTabs.length,
        allOthersMinusOne: items.filter((el) => el !== zeroTabs[0]).every((el) => el.tabIndex === -1),
        firstTitle: zeroTabs[0]?.getAttribute('title'),
      };
    })()`)) as {
      fadeAttr: string;
      scrollPaddingTop: string;
      fadeTopInset: string;
      zeroTabCount: number;
      allOthersMinusOne: boolean;
      firstTitle: string;
    };

    expect(initial.fadeAttr).toBe("inset");
    expect(initial.scrollPaddingTop).toBe("28px");
    expect(initial.fadeTopInset).toBe("calc(26px + 1px)");
    expect(initial.zeroTabCount).toBe(1);
    expect(initial.allOthersMinusOne).toBe(true);
    expect(initial.firstTitle).toBe("src/alpha.ts");

    // ArrowDown from SearchInput focuses first treeitem; ArrowDown moves to match; Enter opens it.
    await view.evaluate(`document.querySelector('#search-box input').focus()`);
    await view.press("ArrowDown");
    await view.press("ArrowDown");
    await view.press("Enter");

    const openedAfterEnter = (await view.evaluate(`window.__openedLocations.at(-1)`)) as {
      file: string;
      line?: number;
      column?: number;
    };
    expect(openedAfterEnter).toEqual({ file: "src/alpha.ts", line: 1, column: 7 });

    // Single roving tab stop: pressing Tab exits the tree instead of stepping through every match row.
    await view.press("Tab");
    const exitedTreeOnSingleTab = (await view.evaluate(`(() => {
      const tree = document.querySelector('#search-box [role="tree"]');
      return !tree.contains(document.activeElement);
    })()`)) as boolean;
    expect(exitedTreeOnSingleTab).toBe(true);

    // ArrowLeft moves back to parent file; ArrowLeft again collapses src/alpha.ts.
    await view.evaluate(
      `document.querySelector('#search-box [role="treeitem"][tabindex="0"]')?.focus()`,
    );
    await view.press("ArrowLeft");
    const onParent = (await view.evaluate(
      `document.activeElement?.getAttribute('title')`,
    )) as string;
    expect(onParent).toBe("src/alpha.ts");

    await view.press("ArrowLeft");
    const collapsedExpanded = (await view.evaluate(
      `document.activeElement?.getAttribute('aria-expanded')`,
    )) as string;
    expect(collapsedExpanded).toBe("false");

    // Expand back, scroll down into matches, and verify ArrowUp reveals covered item below sticky header.
    await view.press("ArrowRight");
    await waitFor(
      `Boolean(document.querySelector('#search-box [role="treeitem"][title="src/alpha.ts:8:7"]'))`,
      "expanded matches visible",
    );
    await view.evaluate(`(() => {
      const tree = document.querySelector('#search-box [role="tree"]');
      tree.scrollTop = 104;
      tree.querySelector('[role="treeitem"][title="src/alpha.ts:6:7"]')?.focus();
      return true;
    })()`);
    await view.press("ArrowUp");
    const afterSearchArrowUp = (await view.evaluate(`(() => {
      const sticky = document.querySelector('#search-box [data-sticky-group="true"]');
      return {
        title: document.activeElement?.getAttribute('title'),
        top: document.activeElement.getBoundingClientRect().top,
        stickyBottom: sticky.getBoundingClientRect().bottom,
      };
    })()`)) as { title: string; top: number; stickyBottom: number };
    expect(afterSearchArrowUp.title).toBe("src/alpha.ts:5:7");
    expect(afterSearchArrowUp.top).toBeGreaterThanOrEqual(afterSearchArrowUp.stickyBottom - 0.5);
  });

  test("SearchPanel: wheel-scrolling 1800px past 242 results preserves focused row in tree and ArrowDown navigates cleanly", async () => {
    await setMode("search");
    await waitFor(`Boolean(document.querySelector('#search-box input'))`, "search panel");

    await view.evaluate(`(() => {
      const input = document.querySelector('#search-box input');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, 'many');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await view.press("Enter");

    await waitFor(`document.body.innerText.includes('242 matches')`, "242 search results rendered");

    // Focus src/alpha.ts:1:7 via keyboard.
    await view.evaluate(`document.querySelector('#search-box input').focus()`);
    await view.press("ArrowDown");
    await view.press("ArrowDown");
    const beforeWheel = (await view.evaluate(`(() => {
      const tree = document.querySelector('#search-box [role="tree"]');
      const r = tree.getBoundingClientRect();
      return {
        title: document.activeElement?.getAttribute('title'),
        x: r.left + r.width / 2,
        y: r.top + r.height / 2,
      };
    })()`)) as { title: string; x: number; y: number };
    expect(beforeWheel.title).toBe("src/alpha.ts:1:7");

    // Wheel scroll 1800px down far past the virtual unmount window.
    await view.cdp("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: beforeWheel.x,
      y: beforeWheel.y,
      deltaX: 0,
      deltaY: 1800,
    });
    await waitFor(
      `document.querySelector('#search-box [role="tree"]').scrollTop >= 1500`,
      "wheel scrolled >= 1500px",
    );

    const afterWheel = (await view.evaluate(`(() => {
      const tree = document.querySelector('#search-box [role="tree"]');
      const active = document.activeElement;
      const zeroTabs = [...tree.querySelectorAll('[role="treeitem"]')].filter((el) => el.tabIndex === 0);
      return {
        inTree: tree.contains(active),
        tag: active?.tagName,
        title: active?.getAttribute('title'),
        scrollTop: tree.scrollTop,
        zeroTabCount: zeroTabs.length,
      };
    })()`)) as {
      inTree: boolean;
      tag: string;
      title: string | null;
      scrollTop: number;
      zeroTabCount: number;
    };
    expect(afterWheel.inTree).toBe(true);
    expect(afterWheel.tag).toBe("DIV");
    expect(afterWheel.title).toBe("src/alpha.ts:1:7");
    expect(afterWheel.scrollTop).toBeGreaterThanOrEqual(1500);
    expect(afterWheel.zeroTabCount).toBe(1);

    // Press ArrowDown from off-screen active match -> advances to src/alpha.ts:2:7 and scrolls below sticky header.
    await view.press("ArrowDown");
    const afterDown = (await view.evaluate(`(() => {
      const tree = document.querySelector('#search-box [role="tree"]');
      const sticky = tree.querySelector('[data-sticky-group="true"]');
      const active = document.activeElement;
      return {
        inTree: tree.contains(active),
        title: active?.getAttribute('title'),
        top: active.getBoundingClientRect().top,
        stickyBottom: sticky.getBoundingClientRect().bottom,
      };
    })()`)) as { inTree: boolean; title: string | null; top: number; stickyBottom: number };
    expect(afterDown.inTree).toBe(true);
    expect(afterDown.title).toBe("src/alpha.ts:2:7");
    expect(afterDown.top).toBeGreaterThanOrEqual(afterDown.stickyBottom - 0.5);

    // Clicking the parent file header while a child match is focused moves focus to the file header (never BODY).
    await view.evaluate(
      `document.querySelector('#search-box [role="treeitem"][title="src/alpha.ts"]').click()`,
    );
    const afterCollapse = (await view.evaluate(`(() => {
      const tree = document.querySelector('#search-box [role="tree"]');
      const active = document.activeElement;
      return {
        inTree: tree.contains(active),
        title: active?.getAttribute('title'),
        expanded: active?.getAttribute('aria-expanded'),
      };
    })()`)) as { inTree: boolean; title: string | null; expanded: string | null };
    expect(afterCollapse.inTree).toBe(true);
    expect(afterCollapse.title).toBe("src/alpha.ts");
    expect(afterCollapse.expanded).toBe("false");
  });

  test("ProblemsPanel: secondary-document (popped-out iframe) focus({ preventScroll: true }) reveals row from behind sticky header", async () => {
    const setup = (await view.evaluate(`(() => {
      const frame = document.createElement('iframe');
      frame.id = 'popout-frame';
      frame.style.width = '660px';
      frame.style.height = '280px';
      frame.style.border = '0';
      document.body.appendChild(frame);
      const doc = frame.contentDocument;
      doc.open();
      doc.write('<!doctype html><html><head><style>' + document.querySelector('style').textContent + '</style></head><body><div id="pop-host" style="width:640px;height:260px;"></div></body></html>');
      doc.close();
      const host = doc.getElementById('pop-host');
      window.__unmountPopout = window.__mountProblemsInto(doc, host);
      return true;
    })()`)) as boolean;
    expect(setup).toBe(true);

    await waitFor(
      `Boolean(document.getElementById('popout-frame')?.contentDocument?.querySelector('li[data-index="8"] button'))`,
      "secondary document problems rows mounted",
    );

    const probe = (await view.evaluate(`(() => {
      const frame = document.getElementById('popout-frame');
      const doc = frame.contentDocument;
      const win = frame.contentWindow;
      const scroller = doc.querySelector('[data-scroll-fade]');
      const row7 = doc.querySelector('li[data-index="7"]');
      const sRect = scroller.getBoundingClientRect();
      // Scroll so row 7 sits behind the sticky header (top inside [sRect.top, stickyBottom]).
      scroller.scrollTop += row7.getBoundingClientRect().top - sRect.top + 4;
      const sticky = doc.querySelector('li[data-sticky-group="true"]');
      const btn7 = doc.querySelector('li[data-index="7"] button');
      const beforeTop = btn7.getBoundingClientRect().top;
      const beforeScroll = scroller.scrollTop;
      const isMainElement = btn7 instanceof window.Element;
      const isOwnerElement = btn7 instanceof win.Element;
      btn7.focus({ preventScroll: true });
      const afterTop = btn7.getBoundingClientRect().top;
      const stickyBottom = sticky.getBoundingClientRect().bottom;
      const afterScroll = scroller.scrollTop;
      window.__unmountPopout?.();
      frame.remove();
      return {
        isMainElement,
        isOwnerElement,
        beforeTop,
        afterTop,
        stickyBottom,
        beforeScroll,
        afterScroll,
      };
    })()`)) as {
      isMainElement: boolean;
      isOwnerElement: boolean;
      beforeTop: number;
      afterTop: number;
      stickyBottom: number;
      beforeScroll: number;
      afterScroll: number;
    };

    expect(probe.isMainElement).toBe(false);
    expect(probe.isOwnerElement).toBe(true);
    expect(probe.beforeTop).toBeLessThan(probe.stickyBottom);
    expect(probe.afterScroll).toBeLessThan(probe.beforeScroll);
    expect(probe.afterTop).toBeGreaterThanOrEqual(probe.stickyBottom - 0.5);
  });

  test("GitPanel: renders sticky opaque headers and color.success for added files", async () => {
    await setMode("git");
    await waitFor(
      `Boolean(document.querySelector('#git-box [data-sticky-header="true"]'))`,
      "git panel",
    );

    const gitInfo = (await view.evaluate(`(() => {
      const header = document.querySelector('#git-box [data-sticky-header="true"]');
      const addedBadge = [...document.querySelectorAll('#git-box span')].find((el) => el.textContent === 'A');
      return {
        headerBg: getComputedStyle(header).backgroundColor,
        headerPosition: getComputedStyle(header).position,
        addedColor: getComputedStyle(addedBadge).color,
      };
    })()`)) as { headerBg: string; headerPosition: string; addedColor: string };

    expect(gitInfo.headerPosition).toBe("sticky");
    expect(gitInfo.headerBg).toBe("rgb(30, 30, 46)");
    // #a6e3a1 in Mocha dark scheme -> rgb(166, 227, 161)
    expect(gitInfo.addedColor).toBe("rgb(166, 227, 161)");
  });

  test("monacoLoader: mounted Monaco editor applies dotted editor.lineHighlightBackground in takten-dark and takten-light", async () => {
    await setMode("monaco");
    await waitFor(`Boolean(document.getElementById('monaco-host'))`, "monaco host");

    const colors = (await view.evaluate(`(async () => {
      const monaco = await window.__loadMonaco();
      const host = document.getElementById('monaco-host');
      const editor = monaco.editor.create(host, {
        value: 'const a = 1;\\nconst b = 2;\\n',
        language: 'javascript',
      });
      window.__syncMonacoTheme(monaco, 'dark');
      await new Promise((r) => setTimeout(r, 80));
      const darkLine = host.querySelector('.view-overlays .current-line');
      const darkBg = darkLine ? getComputedStyle(darkLine).backgroundColor : null;
      const darkEditorBg = getComputedStyle(host.querySelector('.monaco-editor')).backgroundColor;

      window.__syncMonacoTheme(monaco, 'light');
      await new Promise((r) => setTimeout(r, 80));
      const lightLine = host.querySelector('.view-overlays .current-line');
      const lightBg = lightLine ? getComputedStyle(lightLine).backgroundColor : null;
      const lightEditorBg = getComputedStyle(host.querySelector('.monaco-editor')).backgroundColor;

      const themes = window.__TAKTEN_MONACO_THEMES;
      const darkKey = themes['takten-dark'].colors['editor.lineHighlightBackground'];
      const lightKey = themes['takten-light'].colors['editor.lineHighlightBackground'];
      const darkRulesCount = themes['takten-dark'].rules.length;
      const lightRulesCount = themes['takten-light'].rules.length;
      editor.dispose();
      return {
        darkKey,
        lightKey,
        darkBg,
        lightBg,
        darkEditorBg,
        lightEditorBg,
        darkRulesCount,
        lightRulesCount,
      };
    })()`)) as {
      darkKey: string;
      lightKey: string;
      darkBg: string | null;
      lightBg: string | null;
      darkEditorBg: string;
      lightEditorBg: string;
      darkRulesCount: number;
      lightRulesCount: number;
    };

    expect(colors.darkKey).toBe("#262739");
    expect(colors.lightKey).toBe("#e6e9ef");
    expect(colors.darkEditorBg).toBe("rgb(30, 30, 46)");
    expect(colors.darkBg).toBe("rgb(38, 39, 57)");
    expect(colors.lightEditorBg).toBe("rgb(239, 241, 245)");
    expect(colors.lightBg).toBe("rgb(230, 233, 239)");
    expect(colors.darkRulesCount).toBeGreaterThan(0);
    expect(colors.lightRulesCount).toBeGreaterThan(0);
  });
});
