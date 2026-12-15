import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ComponentRegistry, parseDocument } from "@takten/scene";
import type { ClientState, SessionClient } from "@takten/session/client";

import { editorStyles } from "../../styles";
import { withBootTestDom } from "../../ui/testDomHarness";
import type { openVisualEngineTarget as OpenVisualEngineTargetType } from "../code/engineLinksModel";
import type { CodeLspBridge as CodeLspBridgeType } from "../code/lspBridge";
import type { CodeWorkspaceStore as CodeWorkspaceStoreType } from "../code/store";
import type { EditorService } from "../editor";
import { t } from "../messages";
import type { EditableProject } from "../../project";
import type { ServiceClient } from "../service";
import { Store } from "../store";
import type { NavigationController as NavigationControllerType } from "./controller";
import { describeNavigationLocation } from "./model";

interface CompiledControllerBundle {
  readonly EditorService: typeof EditorService;
  readonly CodeLspBridge: typeof CodeLspBridgeType;
  readonly CodeWorkspaceStore: typeof CodeWorkspaceStoreType;
  readonly NavigationController: typeof NavigationControllerType;
  readonly openVisualEngineTarget: typeof OpenVisualEngineTargetType;
}

let compiledDir = "";
let compiled: CompiledControllerBundle;

beforeAll(async () => {
  compiledDir = await mkdtemp(join(tmpdir(), "takten-nav-ctrl-"));
  const navDir = import.meta.dir;
  const clientDir = dirname(navDir);
  const entry = join(compiledDir, "entry.src.ts");
  await Bun.write(
    entry,
    `
export { EditorService } from ${JSON.stringify(join(clientDir, "editor.ts"))};
export { CodeLspBridge } from ${JSON.stringify(join(clientDir, "code/lspBridge.ts"))};
export { CodeWorkspaceStore } from ${JSON.stringify(join(clientDir, "code/store.ts"))};
export { NavigationController } from ${JSON.stringify(join(navDir, "controller.ts"))};
export { openVisualEngineTarget } from ${JSON.stringify(join(clientDir, "code/engineLinksModel.ts"))};
`,
  );
  const styles = editorStyles();
  const resolveExternal: import("bun").BunPlugin = {
    name: "resolve-nav-ctrl-externals",
    setup(build) {
      build.onResolve(
        {
          filter:
            /^(?:effect(?:\/.*)?|@takten\/.*|react(?:-dom)?(?:\/.*)?|@base-ui\/react(?:\/.*)?|@tanstack\/.*|monaco-editor(?:\/.*)?|launch-editor)$/,
        },
        (args) => ({
          path: Bun.resolveSync(args.path, clientDir),
          external: true,
        }),
      );
    },
  };
  const built = await Bun.build({
    entrypoints: [entry],
    outdir: compiledDir,
    naming: "bundle.mjs",
    target: "bun",
    plugins: [resolveExternal, styles.plugin],
  });
  if (!built.success) {
    throw new Error(built.logs.map((l) => l.message).join("\n"));
  }
  const outFile = built.outputs.find((o) => o.kind === "entry-point")?.path;
  if (!outFile) throw new Error("missing compiled nav controller bundle");
  compiled = (await withBootTestDom(() => import(outFile))) as CompiledControllerBundle;
});

afterAll(() =>
  compiledDir ? rm(compiledDir, { recursive: true, force: true }) : Promise.resolve(),
);

function makeStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key) => map.get(key) ?? null,
    key: (index) => [...map.keys()][index] ?? null,
    removeItem: (key) => void map.delete(key),
    setItem: (key, value) => void map.set(key, value),
  };
}

function makeHarness(options?: {
  readonly files?: Record<
    string,
    { readonly text: string; readonly managed?: boolean; readonly visualDirty?: boolean }
  >;
  readonly servicePost?: ServiceClient["post"];
}) {
  const registry = new ComponentRegistry();
  const mainScene = parseDocument(
    JSON.stringify({
      entities: {
        root: {},
        hero: { parent: "root" },
      },
    }),
    "scenes/main.scene",
    registry,
  );
  const altScene = parseDocument(
    JSON.stringify({
      entities: {
        root: {},
        boss: { parent: "root" },
      },
    }),
    "scenes/alt.scene",
    registry,
  );
  const documents = new Map([
    ["scenes/main.scene", mainScene],
    ["scenes/alt.scene", altScene],
  ]);
  const data = new Map<string, Record<string, unknown>>([
    ["tables/units.csv", { goblin: { hp: 30 } }],
  ]);

  const connectionStore = new Store<ClientState>({
    connection: "open",
    source: "user:test",
    documents,
    assets: ["hero.png"],
    data,
    startScene: "scenes/main.scene",
    assetsFolder: "assets/",
    catalog: {
      commands: [],
      definitions: {},
      components: {},
      presets: [],
    },
    status: {
      unsaved: [],
      conflicts: [],
      diskProblems: [],
      canUndo: false,
      canRedo: false,
    },
    history: [],
    isWaiting: false,
  } as unknown as ClientState);

  const connection = {
    get state() {
      return connectionStore.state;
    },
    subscribe: (fn: () => void) => connectionStore.subscribe(fn),
    isWaiting: false,
  } as unknown as SessionClient;

  const project: EditableProject = {
    name: "nav-test",
    assetsFolder: "assets/",
    dataKinds: [],
    registry,
    commands: new Map(),
  } as unknown as EditableProject;

  const files = new Map<string, { text: string; managed?: boolean; visualDirty?: boolean }>(
    Object.entries(
      options?.files ?? {
        "src/enemy.ts": { text: "export const enemy = 1;\n".repeat(60) },
        "src/a.ts": { text: "export const a = 1;\n".repeat(30) },
        "src/b.ts": { text: "export const b = 2;\n".repeat(30) },
        "src/c.ts": { text: "export const c = 3;\n".repeat(30) },
      },
    ),
  );

  const defaultPost: ServiceClient["post"] = async (path, body, signal) => {
    if (signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    if (path === "/_editor/code/read") {
      const { file } = body as { readonly file: string };
      const entry = files.get(file);
      if (!entry) {
        throw new Error(`404 Not Found: ${file}`);
      }
      return {
        file,
        text: entry.text,
        baseHash: `hash:${file}:${entry.text.length}`,
        hasBom: false,
        readOnly: false,
        managed: Boolean(entry.managed),
        ...(entry.visualDirty ? { managedOwner: { mode: "visual", sessionId: "s1" } } : {}),
      };
    }
    if (path === "/_editor/code/rename") {
      const { from, to } = body as { readonly from: string; readonly to: string };
      for (const [key, val] of Array.from(files.entries())) {
        if (key === from || key.startsWith(`${from}/`)) {
          const next = key === from ? to : `${to}${key.slice(from.length)}`;
          files.delete(key);
          files.set(next, val);
        }
      }
      return { ok: true };
    }
    if (path === "/_editor/code/delete") {
      const { path: target } = body as { readonly path: string };
      for (const key of Array.from(files.keys())) {
        if (key === target || key.startsWith(`${target}/`)) {
          files.delete(key);
        }
      }
      return { ok: true };
    }
    if (path === "/_editor/code/tree") {
      return {
        entries: [...files.keys()].map((p) => ({ path: p, name: p, kind: "file" })),
      };
    }
    if (path === "/api/content/state") {
      return { snapshot: { tables: {}, i18n: {} }, meta: { tables: [], i18n: [] } };
    }
    return {};
  };

  const service = {
    get: async () => ({ snapshot: { tables: {}, i18n: {} }, meta: { tables: [], i18n: [] } }),
    post: options?.servicePost ?? defaultPost,
  } as unknown as ServiceClient;

  const editor = new compiled.EditorService({ connection, project, service });
  // Register a lightweight table view kind so `canOpen("tables/units.csv")` is true.
  (editor as unknown as { extensions: Store<{ fileKinds: unknown[] }> }).extensions.set({
    fileKinds: [
      {
        files: "csv",
        title: "Table",
        matches: (file: string) => file.endsWith(".csv"),
        view: () => null,
      },
    ],
  } as never);

  const codeStore = new compiled.CodeWorkspaceStore();
  const codeBridge = new compiled.CodeLspBridge("tok", editor, codeStore, {
    baseOrigin: "http://127.0.0.1:4317",
  });
  const nav = new compiled.NavigationController({ editor, codeBridge });
  editor.setNavigationRecorder(nav);
  codeBridge.setNavigationHooks(nav);

  return {
    editor,
    codeStore,
    codeBridge,
    nav,
    files,
    documents,
    connectionStore,
  };
}

describe("NavigationController", () => {
  let prevLocalStorage: PropertyDescriptor | undefined;
  let prevSessionStorage: PropertyDescriptor | undefined;
  let prevFetch: typeof globalThis.fetch;

  beforeEach(() => {
    prevLocalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    prevSessionStorage = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
    prevFetch = globalThis.fetch;
    Object.defineProperty(globalThis, "localStorage", { value: makeStorage(), configurable: true });
    Object.defineProperty(globalThis, "sessionStorage", {
      value: makeStorage(),
      configurable: true,
    });
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as unknown as typeof fetch;
  });

  afterEach(() => {
    if (prevLocalStorage) Object.defineProperty(globalThis, "localStorage", prevLocalStorage);
    else Reflect.deleteProperty(globalThis, "localStorage");
    if (prevSessionStorage) Object.defineProperty(globalThis, "sessionStorage", prevSessionStorage);
    else Reflect.deleteProperty(globalThis, "sessionStorage");
    globalThis.fetch = prevFetch;
  });

  test("cross-mode + reverse jump round-trip with zero ghost entries", async () => {
    const { editor, codeStore, codeBridge, nav } = makeHarness();

    // 1. Cold-start first scene open must NOT push history.
    editor.open("scenes/main.scene", { recordHistory: false });
    expect(nav.store.state.entries).toHaveLength(0);
    expect(nav.canGoBack).toBe(false);

    // 2. Open code file (auto-seeds scenes/main.scene as origin index 0).
    await codeBridge.openFile("src/enemy.ts", { line: 10, column: 1 });
    expect(codeStore.state.mode).toBe("code");
    expect(codeStore.state.activeFile).toBe("src/enemy.ts");

    // Simulate live Monaco cursor moving to line 42 before reverse jump.
    let liveCursor = { file: "src/enemy.ts", line: 42, column: 7 };
    nav.registerLiveCodeCursorGetter(() => liveCursor);
    nav.captureCodeOrigin("src/enemy.ts", 42, 7);

    // 3. Reverse jump Code -> Visual (`tables/units.csv`, goblin, hp) via openVisualEngineTarget.
    const outcome = compiled.openVisualEngineTarget(
      {
        kind: "table-row",
        file: "tables/units.csv",
        table: "units",
        rowId: "goblin",
        column: "hp",
        range: { startLine: 42, startColumn: 10, endLine: 42, endColumn: 20 },
      },
      editor,
      () => codeStore.setMode("visual"),
    );
    expect(outcome).toEqual({ ok: true });
    expect(codeStore.state.mode).toBe("visual");
    expect(editor.ui.state.file).toBe("tables/units.csv");
    expect(editor.focusedCell.state.current).toMatchObject({
      file: "tables/units.csv",
      rowId: "goblin",
      column: "hp",
    });

    // Exactly 3 entries with zero ghost entries (`scenes/main.scene` -> `src/enemy.ts:42` -> `tables/units.csv`).
    expect(nav.store.state.entries.map((e) => describeNavigationLocation(e.location))).toEqual([
      "scenes/main.scene",
      "src/enemy.ts:42",
      "tables/units.csv · goblin (hp)",
    ]);
    expect(nav.store.state.cursor).toBe(2);

    // 4. First back() -> returns to src/enemy.ts:42:7 in code mode.
    expect(await nav.back()).toBe(true);
    expect(codeStore.state.mode).toBe("code");
    expect(codeStore.state.activeFile).toBe("src/enemy.ts");
    expect(codeStore.tabOf("src/enemy.ts")?.pendingReveal).toMatchObject({ line: 42, column: 7 });
    expect(nav.store.state.cursor).toBe(1);

    // 5. Second back() -> returns to scenes/main.scene in visual mode.
    expect(await nav.back()).toBe(true);
    expect(codeStore.state.mode).toBe("visual");
    expect(editor.ui.state.file).toBe("scenes/main.scene");
    expect(nav.store.state.cursor).toBe(0);
    expect(nav.canGoBack).toBe(false);
    expect(nav.canGoForward).toBe(true);

    // 6. Two forward() calls reconstruct the full forward chain.
    expect(await nav.forward()).toBe(true);
    expect(codeStore.state.mode).toBe("code");
    expect(codeStore.state.activeFile).toBe("src/enemy.ts");
    expect(codeStore.tabOf("src/enemy.ts")?.pendingReveal).toMatchObject({ line: 42, column: 7 });

    expect(await nav.forward()).toBe(true);
    expect(codeStore.state.mode).toBe("visual");
    expect(editor.ui.state.file).toBe("tables/units.csv");
    expect(editor.focusedCell.state.current).toMatchObject({
      file: "tables/units.csv",
      rowId: "goblin",
      column: "hp",
    });
    expect(nav.canGoForward).toBe(false);
  });

  test("closed code tab is never deleted from history and reopens at stored line/column on back()", async () => {
    const { codeStore, codeBridge, nav } = makeHarness();

    await codeBridge.openFile("src/a.ts", { line: 18, column: 5 });
    await codeBridge.openFile("src/b.ts", { line: 3, column: 2 });
    expect(nav.store.state.entries).toHaveLength(2);

    const closed = await codeBridge.closeTab("src/a.ts");
    expect(closed).toBe(true);
    expect(codeStore.tabOf("src/a.ts")).toBeUndefined();
    // History MUST retain src/a.ts!
    expect(nav.store.state.entries).toHaveLength(2);
    expect(nav.canGoBack).toBe(true);

    expect(await nav.back()).toBe(true);
    expect(codeStore.state.activeFile).toBe("src/a.ts");
    expect(codeStore.tabOf("src/a.ts")).toBeDefined();
    expect(codeStore.tabOf("src/a.ts")?.pendingReveal).toMatchObject({ line: 18, column: 5 });
  });

  test("404 missing target is pruned, skipped in same direction, emits notice, and resets playback to idle", async () => {
    const { editor, codeStore, codeBridge, nav, files } = makeHarness();

    await codeBridge.openFile("src/a.ts", { line: 4, column: 1 });
    await codeBridge.openFile("src/b.ts", { line: 9, column: 1 });
    await codeBridge.openFile("src/c.ts", { line: 12, column: 1 });

    // Close b.ts tab and delete b.ts externally from disk.
    await codeBridge.closeTab("src/b.ts");
    files.delete("src/b.ts");

    const notices: string[] = [];
    const origAdd = editor.notices.add.bind(editor.notices);
    editor.notices.add = ((payload: { readonly title: string }) => {
      notices.push(payload.title);
      return origAdd(payload as never);
    }) as typeof editor.notices.add;

    // Back from c.ts skips missing b.ts and lands cleanly on a.ts.
    expect(await nav.back()).toBe(true);
    expect(codeStore.state.activeFile).toBe("src/a.ts");
    expect(nav.playback).toEqual({ phase: "idle" });
    expect(nav.store.state.entries.map((e) => e.location.file)).toEqual(["src/a.ts", "src/c.ts"]);
    expect(notices).toEqual([t.navigate.skippedMissing("src/b.ts:9")]);

    // If c.ts is also deleted externally, forward() skips c.ts and remains on a.ts.
    await codeBridge.closeTab("src/c.ts");
    files.delete("src/c.ts");
    expect(await nav.forward()).toBe(false);
    expect(codeStore.state.activeFile).toBe("src/a.ts");
    expect(nav.playback).toEqual({ phase: "idle" });
    expect(nav.canGoForward).toBe(false);
    expect(notices).toEqual([
      t.navigate.skippedMissing("src/b.ts:9"),
      t.navigate.skippedMissing("src/c.ts:12"),
    ]);
  });

  test("rapid back-back aborts stale async restore, ignores stale completion, and handles user jump interruption", async () => {
    const resolvers = new Map<
      string,
      { resolve: () => void; reject: (err: unknown) => void; aborted: boolean }
    >();
    const { codeStore, codeBridge, nav } = makeHarness({
      servicePost: async (path, body, signal) => {
        if (path === "/_editor/code/read") {
          const { file } = body as { readonly file: string };
          await new Promise<void>((resolve, reject) => {
            const entry = { resolve, reject, aborted: false };
            resolvers.set(file, entry);
            signal?.addEventListener(
              "abort",
              () => {
                entry.aborted = true;
                reject(new DOMException("Aborted", "AbortError"));
              },
              { once: true },
            );
          });
          return {
            file,
            text: `// ${file}\n`.repeat(20),
            baseHash: `h:${file}`,
            hasBom: false,
            readOnly: false,
            managed: false,
          };
        }
        return {};
      },
    });

    // Seed [a.ts, b.ts, c.ts] via record() and keep tabs closed so back() triggers async read.
    nav.record({ mode: "code", kind: "file", file: "src/a.ts", line: 2, column: 1 }, "file-switch");
    nav.record({ mode: "code", kind: "file", file: "src/b.ts", line: 5, column: 1 }, "file-switch");
    nav.record({ mode: "code", kind: "file", file: "src/c.ts", line: 8, column: 1 }, "file-switch");

    // Trigger rapid back-back without awaiting first.
    const firstBack = nav.back();
    expect(nav.playback.phase).toBe("restoring");
    const firstToken = nav.playback.phase === "restoring" ? nav.playback.token : -1;

    // Passive cursor event during restoring must be ignored.
    nav.onCodeCursorPosition("src/c.ts", 50, 1);
    expect(nav.store.state.entries.map((e) => e.location.file)).toEqual([
      "src/a.ts",
      "src/b.ts",
      "src/c.ts",
    ]);

    const secondBack = nav.back();
    expect(resolvers.get("src/b.ts")?.aborted).toBe(true);
    expect(nav.playback.phase).toBe("restoring");
    const secondToken = nav.playback.phase === "restoring" ? nav.playback.token : -1;
    expect(secondToken).toBeGreaterThan(firstToken);

    resolvers.get("src/a.ts")?.resolve();
    expect(await firstBack).toBe(false);
    expect(await secondBack).toBe(true);

    expect(nav.playback).toEqual({ phase: "idle" });
    expect(codeStore.state.activeFile).toBe("src/a.ts");
    expect(nav.store.state.cursor).toBe(0);

    // Now test explicit user jump interrupting an in-flight forward().
    resolvers.clear();
    const slowForward = nav.forward();
    expect(nav.playback.phase).toBe("restoring");
    expect(codeBridge.store.state.activeFile).toBe("src/a.ts");

    nav.record(
      { mode: "code", kind: "file", file: "src/enemy.ts", line: 12, column: 3 },
      "explicit-jump",
    );
    expect(resolvers.get("src/b.ts")?.aborted).toBe(true);
    expect(nav.playback).toEqual({ phase: "idle" });
    expect(await slowForward).toBe(false);
    expect(nav.store.state.entries.map((e) => e.location.file)).toEqual([
      "src/a.ts",
      "src/enemy.ts",
    ]);
  });

  test("user codeBridge.openFile() on already-open clean tab cancels in-flight nav.back() without activeFile/cursor desync", async () => {
    const readPending = new Map<
      string,
      { resolve: (text?: string) => void; reject: (err: unknown) => void; aborted: boolean }
    >();
    const { codeStore, codeBridge, nav } = makeHarness({
      servicePost: async (path, body, signal) => {
        if (path === "/_editor/code/read") {
          const { file } = body as { readonly file: string };
          const text = await new Promise<string>((resolve, reject) => {
            const entry = {
              resolve: (v = `// ${file}\n`) => resolve(v),
              reject,
              aborted: false,
            };
            readPending.set(file, entry);
            signal?.addEventListener(
              "abort",
              () => {
                entry.aborted = true;
                reject(new DOMException("Aborted", "AbortError"));
              },
              { once: true },
            );
          });
          return {
            file,
            text,
            baseHash: `h:${file}`,
            hasBom: false,
            readOnly: false,
            managed: false,
          };
        }
        return {};
      },
    });

    // Seed an already-open clean tab Z, plus closed history [a.ts, b.ts, c.ts] (at c.ts).
    codeStore.upsertTab(
      {
        file: "src/z.ts",
        languageId: "typescript",
        text: "// z\n",
        baseHash: "h:z",
        version: 1,
        savedVersion: 1,
        dirty: false,
        readOnly: false,
        access: "rw",
        ownerSessionId: "s1",
        managed: false,
      },
      false,
    );
    nav.record({ mode: "code", kind: "file", file: "src/a.ts", line: 1, column: 1 }, "file-switch");
    nav.record({ mode: "code", kind: "file", file: "src/b.ts", line: 5, column: 1 }, "file-switch");
    nav.record({ mode: "code", kind: "file", file: "src/c.ts", line: 8, column: 1 }, "file-switch");

    // 1. Start slow async back() to closed src/b.ts.
    const pendingBack = nav.back();
    expect(nav.playback.phase).toBe("restoring");
    expect(readPending.has("src/b.ts")).toBe(true);

    // 2. User clicks already-open clean tab src/z.ts while nav.back() is awaiting src/b.ts.
    //    `captureBeforeNavigation()` must cancel `nav.back()` immediately so src/b.ts cannot
    //    finish later while `refreshTabFromServer("src/z.ts")` is still in flight.
    const openZ = codeBridge.openFile("src/z.ts");
    expect(readPending.get("src/b.ts")?.aborted).toBe(true);
    expect(nav.playback).toEqual({ phase: "idle" });
    expect(codeStore.state.activeFile).toBe("src/z.ts");

    // Simulate src/b.ts transport attempting to resolve before src/z.ts server refresh finishes.
    readPending.get("src/b.ts")?.resolve();
    expect(await pendingBack).toBe(false);
    expect(codeStore.state.activeFile).toBe("src/z.ts");
    expect(codeStore.tabOf("src/b.ts")).toBeUndefined();

    readPending.get("src/z.ts")?.resolve("// z\n");
    await openZ;
    expect(codeStore.state.activeFile).toBe("src/z.ts");
    expect(nav.store.state.entries.map((e) => e.location.file)).toEqual([
      "src/a.ts",
      "src/b.ts",
      "src/c.ts",
      "src/z.ts",
    ]);
    expect(nav.store.state.cursor).toBe(3);
    expect(nav.store.state.entries[nav.store.state.cursor]?.location.file).toBe("src/z.ts");
  });

  test("user codeBridge.openGitDiff() cancels in-flight nav.back() to a diff and returns false on aborted restore", async () => {
    const diffPending = new Map<
      string,
      { resolve: () => void; reject: (err: unknown) => void; aborted: boolean }
    >();
    const { codeStore, codeBridge, nav } = makeHarness({
      servicePost: async (path, body, signal) => {
        if (path === "/_editor/git/show") {
          const { file, mode } = body as {
            readonly file: string;
            readonly mode: "working-vs-staged";
          };
          await new Promise<void>((resolve, reject) => {
            const entry = { resolve, reject, aborted: false };
            diffPending.set(file, entry);
            signal?.addEventListener(
              "abort",
              () => {
                entry.aborted = true;
                reject(new DOMException("Aborted", "AbortError"));
              },
              { once: true },
            );
          });
          return {
            ok: true,
            file,
            mode,
            originalLabel: "HEAD",
            modifiedLabel: "Working Tree",
            originalText: "old",
            modifiedText: "new",
            originalBinary: false,
            modifiedBinary: false,
            truncated: false,
          };
        }
        return {};
      },
    });

    nav.record({ mode: "code", kind: "file", file: "src/a.ts", line: 1, column: 1 }, "file-switch");
    nav.record(
      { mode: "code", kind: "diff", file: "src/b.ts", diffMode: "working-vs-staged" },
      "file-switch",
    );
    nav.record({ mode: "code", kind: "file", file: "src/c.ts", line: 4, column: 1 }, "file-switch");

    // Start slow async back() to diff(src/b.ts).
    const pendingBack = nav.back();
    expect(nav.playback.phase).toBe("restoring");
    expect(diffPending.has("src/b.ts")).toBe(true);

    // User clicks diff(src/z.ts) in GitPanel before diff(src/b.ts) resolves.
    const openDiffZ = codeBridge.openGitDiff("src/z.ts", "working-vs-staged");
    expect(diffPending.get("src/b.ts")?.aborted).toBe(true);
    expect(nav.playback).toEqual({ phase: "idle" });

    // Superseded nav.back() MUST resolve false rather than falsely returning true.
    expect(await pendingBack).toBe(false);

    diffPending.get("src/z.ts")?.resolve();
    await openDiffZ;
    expect(codeStore.state.activeDiff?.file).toBe("src/z.ts");
    expect(nav.store.state.entries.map((e) => e.location)).toEqual([
      { mode: "code", kind: "file", file: "src/a.ts", line: 1, column: 1 },
      { mode: "code", kind: "diff", file: "src/b.ts", diffMode: "working-vs-staged" },
      { mode: "code", kind: "file", file: "src/c.ts", line: 4, column: 1 },
      { mode: "code", kind: "diff", file: "src/z.ts", diffMode: "working-vs-staged" },
    ]);
    expect(nav.store.state.cursor).toBe(3);
  });

  test("forbidden auto-open, background sync, save, play, and internal open calls never pollute history", async () => {
    const { editor, codeStore, codeBridge, nav } = makeHarness();

    // Boot scene open with recordHistory: false
    editor.open("scenes/main.scene", { recordHistory: false });
    expect(nav.store.state.entries).toHaveLength(0);

    // Play internal restart/restore open with recordHistory: false
    editor.open("scenes/alt.scene", { recordHistory: false });
    expect(nav.store.state.entries).toHaveLength(0);

    // Background open with activate: false
    await codeBridge.openFile("src/a.ts", { switchMode: false, activate: false });
    expect(nav.store.state.entries).toHaveLength(0);

    // refreshCleanTabs & saveFile do not add entries
    await codeBridge.refreshCleanTabs();
    codeBridge.applyLocalEdits("src/a.ts", [{ text: "edited" }], "edited");
    await codeBridge.saveFile("src/a.ts");
    expect(nav.store.state.entries).toHaveLength(0);

    // goTo and focusCell seed the active origin scene and do NOT double-record via internal open()
    editor.goTo("scenes/main.scene", ["hero"]);
    expect(nav.store.state.entries.map((e) => e.location)).toEqual([
      {
        mode: "visual",
        kind: "document",
        file: "scenes/alt.scene",
        target: { kind: "none" },
      },
      {
        mode: "visual",
        kind: "document",
        file: "scenes/main.scene",
        target: { kind: "entities", entities: ["hero"] },
      },
    ]);

    editor.focusCell("tables/units.csv", "goblin", "hp");
    expect(nav.store.state.entries).toHaveLength(3);
    expect(nav.store.state.entries[2]?.location).toEqual({
      mode: "visual",
      kind: "document",
      file: "tables/units.csv",
      target: { kind: "cell", rowId: "goblin", column: "hp" },
    });

    // Regular canvas selection does not push, but updates origin anchor on leaving document.
    editor.open("scenes/main.scene");
    expect(nav.store.state.entries).toHaveLength(4);
    editor.select(["hero"]);
    expect(nav.store.state.entries).toHaveLength(4);
    editor.open("scenes/alt.scene");
    expect(nav.store.state.entries).toHaveLength(5);
    expect(nav.store.state.entries[3]?.location).toEqual({
      mode: "visual",
      kind: "document",
      file: "scenes/main.scene",
      target: { kind: "entities", entities: ["hero"] },
    });
    expect(codeStore.state.mode).toBe("visual");
  });

  test("safe cross-mode handoff calls handoffCleanManagedTabs before visual switch and preserves visual-dirty readOnly", async () => {
    const { editor, codeStore, codeBridge, nav } = makeHarness({
      files: {
        "tables/units.csv": {
          text: "id,hp\ngoblin,30\n",
          managed: true,
          visualDirty: true,
        },
        "src/a.ts": { text: "export const a = 1;\n" },
      },
    });

    const callOrder: string[] = [];
    const origHandoff = codeBridge.handoffCleanManagedTabs.bind(codeBridge);
    codeBridge.handoffCleanManagedTabs = async () => {
      callOrder.push("handoff");
      return origHandoff();
    };
    const origSetMode = codeStore.setMode.bind(codeStore);
    codeStore.setMode = (mode) => {
      callOrder.push(`setMode:${mode}`);
      origSetMode(mode);
    };

    editor.open("scenes/main.scene");
    await codeBridge.openFile("tables/units.csv", { line: 2, column: 1 });
    expect(codeStore.tabOf("tables/units.csv")?.readOnlyReason).toBe("visual-dirty");
    expect(codeStore.tabOf("tables/units.csv")?.readOnly).toBe(true);

    callOrder.length = 0;
    expect(await nav.back()).toBe(true);
    expect(callOrder).toEqual(["handoff", "setMode:visual"]);
    expect(editor.ui.state.file).toBe("scenes/main.scene");

    // Forward back to managed file preserves visual-dirty read-only guard.
    expect(await nav.forward()).toBe(true);
    expect(codeStore.state.mode).toBe("code");
    expect(codeStore.tabOf("tables/units.csv")?.readOnlyReason).toBe("visual-dirty");
  });

  test("renameEntry and deleteEntry update history paths and collapse adjacent duplicates", async () => {
    const { codeBridge, nav } = makeHarness({
      files: {
        "src/dir/a.ts": { text: "a" },
        "src/dir/b.ts": { text: "b" },
      },
    });

    await codeBridge.openFile("src/dir/a.ts", { line: 10, column: 2 });
    await codeBridge.openFile("src/dir/b.ts", { line: 20, column: 4 });
    await codeBridge.openFile("src/dir/a.ts", { line: 10, column: 2 });

    await codeBridge.renameEntry("src/dir", "src/next");
    expect(nav.store.state.entries.map((e) => e.location)).toEqual([
      { mode: "code", kind: "file", file: "src/next/a.ts", line: 10, column: 2 },
      { mode: "code", kind: "file", file: "src/next/b.ts", line: 20, column: 4 },
      { mode: "code", kind: "file", file: "src/next/a.ts", line: 10, column: 2 },
    ]);

    // Deleting the middle entry collapses [a, b(deleted), a] -> [a]
    await codeBridge.deleteEntry("src/next/b.ts");
    expect(nav.store.state.entries.map((e) => e.location)).toEqual([
      { mode: "code", kind: "file", file: "src/next/a.ts", line: 10, column: 2 },
    ]);
    expect(nav.store.state.cursor).toBe(0);
    expect(nav.canGoBack).toBe(false);
  });

  test("recordModeSwitch toggles modes with origin anchor capture and dispose aborts active restore", async () => {
    const { editor, codeStore, codeBridge, nav } = makeHarness();

    editor.open("scenes/main.scene", { recordHistory: false });
    await codeBridge.openFile("src/a.ts", { line: 5, column: 1 });
    nav.registerLiveCodeCursorGetter(() => ({ file: "src/a.ts", line: 25, column: 3 }));

    nav.recordModeSwitch("visual");
    expect(codeStore.state.mode).toBe("visual");
    expect(nav.store.state.entries.map((e) => describeNavigationLocation(e.location))).toEqual([
      "scenes/main.scene",
      "src/a.ts:25",
      "scenes/main.scene",
    ]);

    nav.recordModeSwitch("code");
    expect(codeStore.state.mode).toBe("code");
    expect(nav.store.state.entries.map((e) => describeNavigationLocation(e.location))).toEqual([
      "scenes/main.scene",
      "src/a.ts:25",
      "scenes/main.scene",
      "src/a.ts:25",
    ]);

    nav.dispose();
    expect(nav.playback).toEqual({ phase: "idle" });
    expect(await nav.back()).toBe(false);
  });

  test("closing target tab while nav.back() awaits refresh preserves active tab, diff, and history without skippedMissing notice so retry Back succeeds", async () => {
    let holdNextOtherRead = false;
    let releaseOtherRead: (() => void) | null = null;
    const { editor, codeStore, codeBridge, nav } = makeHarness({
      servicePost: async (path, body) => {
        if (path === "/_editor/code/read") {
          const { file } = body as { readonly file: string };
          if (file === "src/other.ts" && holdNextOtherRead) {
            holdNextOtherRead = false;
            await new Promise<void>((resolve) => {
              releaseOtherRead = resolve;
            });
          }
          return {
            file,
            text: Array.from({ length: 30 }, (_, i) => `// ${file}:${i + 1}`).join("\n"),
            baseHash: `h:${file}`,
            hasBom: false,
            readOnly: false,
            managed: false,
          };
        }
        return {};
      },
    });

    const notices: string[] = [];
    const origAdd = editor.notices.add.bind(editor.notices);
    editor.notices.add = ((payload: { readonly title: string }) => {
      notices.push(payload.title);
      return origAdd(payload as never);
    }) as typeof editor.notices.add;

    await codeBridge.openFile("src/other.ts", { line: 21, column: 1 });
    await codeBridge.openFile("src/main.ts", { line: 1, column: 1 });
    codeStore.setActiveDiff({
      file: "src/main.ts",
      mode: "working-vs-staged",
      languageId: "typescript",
      originalLabel: "Index",
      modifiedLabel: "Working",
      originalText: "old",
      modifiedText: "new",
      originalBinary: false,
      modifiedBinary: false,
      truncated: false,
    });

    holdNextOtherRead = true;
    const pendingBack = nav.back();
    await new Promise((r) => setTimeout(r, 0));
    expect(releaseOtherRead).not.toBeNull();

    await codeBridge.closeTab("src/other.ts");
    (releaseOtherRead as (() => void) | null)?.();
    releaseOtherRead = null;

    expect(await pendingBack).toBe(false);
    expect(codeStore.state.activeFile).toBe("src/main.ts");
    expect(codeStore.state.activeDiff?.file).toBe("src/main.ts");
    expect(codeStore.tabOf("src/other.ts")).toBeUndefined();
    expect(notices).toEqual([]);
    expect(nav.store.state.entries.map((e) => e.location.file)).toEqual([
      "src/other.ts",
      "src/main.ts",
    ]);
    expect(nav.store.state.cursor).toBe(1);
    expect(nav.canGoBack).toBe(true);

    // Subsequent Back re-opens the closed file cleanly.
    expect(await nav.back()).toBe(true);
    expect(codeStore.state.activeFile).toBe("src/other.ts");
    expect(codeStore.tabOf("src/other.ts")?.pendingReveal).toMatchObject({ line: 21, column: 1 });
  });
});
