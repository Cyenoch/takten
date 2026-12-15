import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ComponentRegistry, parseDocument } from "@takten/scene";
import type { ClientState, SessionClient } from "@takten/session/client";
import { openWebView } from "@takten/tools-host";
import { definePlugin, PluginHost } from "@takten/tools-host/plugins";
import { Context, Effect, Layer, Scope } from "effect";
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { externalMonacoPlugin, serveMonacoAsset } from "../../monacoBundle";
import { editorStyles } from "../../styles";
import { installTestDom } from "../../ui/testDomHarness";
import type { EditableProject } from "../../project";
import type { TooltipProvider as TooltipProviderType } from "../../ui";
import type {
  ActionButton as ActionButtonType,
  DocumentMenu as DocumentMenuType,
  SaveState as SaveStateType,
  Shell as ShellType,
  TopBar as TopBarType,
  ViewModeSwitch as ViewModeSwitchType,
} from "../app";
import type { EditorProvider as EditorProviderType } from "../hooks";
import type { EditorService } from "../editor";
import type {
  createDocumentPlugin as CreateDocumentPluginType,
  shouldShowComponentsPanel as ShouldShowComponentsPanelType,
} from "../main";
import type { createCommandDialogStore as CreateCommandDialogStoreType } from "../commandDialog";
import { COMMAND_DIALOG_MESSAGES } from "../commandDialog/messages";
import type { ServicesController } from "../servicesState";
import type { ServiceClient } from "../service";
import { Store } from "../store";
import { t } from "../messages";
import type {
  buildCodeTabMenuItems as BuildCodeTabMenuItemsType,
  planCloseOtherTabs as PlanCloseOtherTabsType,
  planCloseSavedTabs as PlanCloseSavedTabsType,
  planCloseTabsToRight as PlanCloseTabsToRightType,
} from "./CodeWorkspace";
import type { CodeBridgeProvider as CodeBridgeProviderType } from "./context";
import type { CodeLspBridge as CodeLspBridgeType } from "./lspBridge";
import type { CodeTab, CodeWorkspaceStore as CodeWorkspaceStoreType } from "./store";

setDefaultTimeout(30_000);

interface CompiledCodeUxBundle {
  readonly ActionButton: typeof ActionButtonType;
  readonly DocumentMenu: typeof DocumentMenuType;
  readonly SaveState: typeof SaveStateType;
  readonly ViewModeSwitch: typeof ViewModeSwitchType;
  readonly TopBar: typeof TopBarType;
  readonly Shell: typeof ShellType;
  readonly TooltipProvider: typeof TooltipProviderType;
  readonly EditorService: typeof EditorService;
  readonly EditorServiceKey: typeof import("../editor").EditorServiceKey;
  readonly EditorProvider: typeof EditorProviderType;
  readonly CodeBridgeProvider: typeof CodeBridgeProviderType;
  readonly CodeLspBridge: typeof CodeLspBridgeType;
  readonly CodeWorkspaceStore: typeof CodeWorkspaceStoreType;
  readonly buildCodeTabMenuItems: typeof BuildCodeTabMenuItemsType;
  readonly planCloseOtherTabs: typeof PlanCloseOtherTabsType;
  readonly planCloseSavedTabs: typeof PlanCloseSavedTabsType;
  readonly planCloseTabsToRight: typeof PlanCloseTabsToRightType;
  readonly createDocumentPlugin: typeof CreateDocumentPluginType;
  readonly shouldShowComponentsPanel: typeof ShouldShowComponentsPanelType;
  readonly createCommandDialogStore: typeof CreateCommandDialogStoreType;
  readonly ServicesController: typeof ServicesController;
  readonly Store: typeof Store;
}

let compiledDir = "";
let compiledCss = "";
let compiled: CompiledCodeUxBundle;
let createRootFn: typeof import("react-dom/client").createRoot;

beforeAll(async () => {
  compiledDir = await mkdtemp(join(tmpdir(), "takten-code-ux-"));
  const codeDir = import.meta.dir;
  const clientDir = dirname(codeDir);
  const entry = join(compiledDir, "entry.src.ts");
  await Bun.write(
    entry,
    `
export {
  ActionButton,
  DocumentMenu,
  SaveState,
  ViewModeSwitch,
  TopBar,
  Shell,
} from ${JSON.stringify(join(clientDir, "app.tsx"))};
export { TooltipProvider } from ${JSON.stringify(join(dirname(clientDir), "ui/index.ts"))};
export { EditorService, EditorServiceKey } from ${JSON.stringify(join(clientDir, "editor.ts"))};
export { EditorProvider } from ${JSON.stringify(join(clientDir, "hooks.ts"))};
export { CodeBridgeProvider } from ${JSON.stringify(join(codeDir, "context.ts"))};
export { CodeLspBridge } from ${JSON.stringify(join(codeDir, "lspBridge.ts"))};
export { CodeWorkspaceStore } from ${JSON.stringify(join(codeDir, "store.ts"))};
export {
  buildCodeTabMenuItems,
  planCloseOtherTabs,
  planCloseSavedTabs,
  planCloseTabsToRight,
} from ${JSON.stringify(join(codeDir, "CodeWorkspace.tsx"))};
export {
  createDocumentPlugin,
  shouldShowComponentsPanel,
} from ${JSON.stringify(join(clientDir, "main.tsx"))};
export { createCommandDialogStore } from ${JSON.stringify(join(clientDir, "commandDialog/index.ts"))};
export { ServicesController } from ${JSON.stringify(join(clientDir, "servicesState.ts"))};
export { Store } from ${JSON.stringify(join(clientDir, "store.ts"))};
`,
  );
  const styles = editorStyles();
  const ssrStoreSupport: import("bun").BunPlugin = {
    name: "ssr-store-snapshot",
    setup(build) {
      build.onLoad({ filter: /[\\/]client[\\/]store\.ts$/ }, async ({ path }) => {
        const text = await Bun.file(path).text();
        return {
          contents: text.replace(
            "useSyncExternalStore(store.subscribe, () => select(store.state))",
            "useSyncExternalStore(store.subscribe, () => select(store.state), () => select(store.state))",
          ),
          loader: "ts",
        };
      });
    },
  };
  const resolveExternal: import("bun").BunPlugin = {
    name: "resolve-code-ux-externals",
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
    plugins: [ssrStoreSupport, resolveExternal, styles.plugin],
  });
  if (!built.success) {
    throw new Error(built.logs.map((l) => l.message).join("\n"));
  }
  compiledCss = await styles.css();
  const outFile = built.outputs.find((o) => o.kind === "entry-point")?.path;
  if (!outFile) throw new Error("missing compiled code UX bundle");
  // Ensure react-dom/client boots with a real DOM before caching module-level capabilities.
  const domBoot = installTestDom();
  try {
    ({ createRoot: createRootFn } = await import("react-dom/client"));
    compiled = (await import(outFile)) as CompiledCodeUxBundle;
  } finally {
    domBoot.cleanup();
  }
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

function makeEditorHarness(
  options: {
    readonly canUndo?: boolean;
    readonly canRedo?: boolean;
    readonly unsaved?: readonly string[];
    readonly servicePost?: ServiceClient["post"];
  } = {},
) {
  const registry = new ComponentRegistry();
  const sceneDoc = parseDocument(
    JSON.stringify({
      entities: {
        root: {},
        hero: { parent: "root" },
      },
    }),
    "scenes/main.scene",
    registry,
  );
  const documents = new Map([["scenes/main.scene", sceneDoc]]);
  const connectionStore = new Store<ClientState>({
    connection: "open",
    source: "user:test",
    documents,
    assets: [],
    data: new Map(),
    startScene: "scenes/main.scene",
    assetsFolder: "assets",
    catalog: {
      commands: [],
      definitions: {},
      components: {},
      presets: [],
    },
    status: {
      unsaved: options.unsaved ?? [],
      conflicts: [],
      diskProblems: [],
      canUndo: options.canUndo ?? false,
      canRedo: options.canRedo ?? false,
      undoLabel: null,
      redoLabel: null,
      depth: 0,
      revision: 0,
      busy: null,
    },
    history: [],
  });

  const requests: unknown[] = [];
  const connection = Object.assign(connectionStore, {
    ready: async () => {},
    dispose: () => {},
    run: async () => ({}),
    drag: () => ({ update: () => {}, commit: async () => {}, bail: () => {} }),
    request: async (msg: unknown) => {
      requests.push(msg);
      return {};
    },
  }) as unknown as SessionClient;

  const project: EditableProject = {
    name: "test-game",
    assetsFolder: "assets/",
    startScene: "scenes/main.scene",
    codeHash: "hash",
    viewSize: { width: 640, height: 360 },
    playedByCode: [],
    services: [],
    generatedFiles: [],
    commands: new Set(),
    registry,
    dataKinds: [],
    animationEvents: [],
    game: {
      inputs: [],
      configure: () => Effect.die("unused"),
    },
  };

  const service = {
    get: async () => ({}),
    post:
      options.servicePost ??
      (async () => ({
        ok: true,
        baseHash: "hash-v2",
      })),
    requestJson: async () => ({}),
  } as unknown as ServiceClient;

  const editor = new compiled.EditorService({ connection, project, service });
  return { editor, connectionStore, requests };
}

function makeFakeMonaco(initialFiles: Record<string, string>) {
  const models = new Map<
    string,
    {
      readonly uri: { readonly scheme: string; readonly authority: string; readonly path: string };
      value: string;
      history: string[];
      redoStack: string[];
      disposed: boolean;
      getValue(): string;
      setValue(next: string): void;
      canUndo(): boolean;
      canRedo(): boolean;
      undo(): void;
      redo(): void;
      isDisposed(): boolean;
      dispose(): void;
    }
  >();

  let focusedEditor = false;
  const triggered: string[] = [];
  const findRuns: number[] = [];

  const getOrMakeModel = (path: string, initialValue: string) => {
    const existing = models.get(path);
    if (existing && !existing.disposed) return existing;
    const model = {
      uri: { scheme: "takten-code", authority: "", path },
      value: initialValue,
      history: [] as string[],
      redoStack: [] as string[],
      disposed: false,
      getValue: () => model.value,
      setValue(next: string) {
        if (next === model.value) return;
        model.history.push(model.value);
        model.redoStack = [];
        model.value = next;
      },
      canUndo: () => model.history.length > 0,
      canRedo: () => model.redoStack.length > 0,
      undo() {
        const prev = model.history.pop();
        if (prev === undefined) return;
        model.redoStack.push(model.value);
        model.value = prev;
      },
      redo() {
        const next = model.redoStack.pop();
        if (next === undefined) return;
        model.history.push(model.value);
        model.value = next;
      },
      isDisposed: () => model.disposed,
      dispose() {
        model.disposed = true;
      },
    };
    models.set(path, model);
    return model;
  };

  for (const [file, text] of Object.entries(initialFiles)) {
    const path = file.startsWith("/") ? file : `/${file}`;
    getOrMakeModel(path, text);
  }

  let currentModelPath = Object.keys(initialFiles)[0]
    ? `/${Object.keys(initialFiles)[0]!.replace(/^\/+/, "")}`
    : "";

  const editorInstance = {
    getModel: () => models.get(currentModelPath) ?? null,
    focus() {
      focusedEditor = true;
    },
    trigger(_source: string | null | undefined, handlerId: string) {
      triggered.push(handlerId);
      const model = models.get(currentModelPath);
      if (!model) return;
      if (handlerId === "undo") model.undo();
      else if (handlerId === "redo") model.redo();
    },
    getAction(id: string) {
      if (id !== "actions.find") return null;
      return {
        run: async () => {
          findRuns.push(findRuns.length + 1);
        },
      };
    },
  };

  const monaco = {
    Uri: {
      from({ scheme, authority = "", path }: { scheme: string; authority?: string; path: string }) {
        return { scheme, authority, path };
      },
    },
    languages: {
      CompletionItemKind: {},
      SymbolKind: {},
      registerLinkProvider: () => ({ dispose() {} }),
      registerCompletionItemProvider: () => ({ dispose() {} }),
      registerHoverProvider: () => ({ dispose() {} }),
      registerDefinitionProvider: () => ({ dispose() {} }),
      registerTypeDefinitionProvider: () => ({ dispose() {} }),
      registerReferenceProvider: () => ({ dispose() {} }),
      registerDocumentSymbolProvider: () => ({ dispose() {} }),
      registerRenameProvider: () => ({ dispose() {} }),
      registerSignatureHelpProvider: () => ({ dispose() {} }),
    },
    editor: {
      registerCommand: () => ({ dispose() {} }),
      registerEditorOpener: () => ({ dispose() {} }),
      MarkerSeverity: { Error: 8, Warning: 4, Info: 2, Hint: 1 },
      getModel(uri: { path: string }) {
        const model = models.get(uri.path);
        return model && !model.disposed ? model : null;
      },
      getModels() {
        return [...models.values()].filter((m) => !m.disposed);
      },
      getEditors() {
        return [editorInstance];
      },
      setModelMarkers() {},
    },
  };

  return {
    monaco,
    setActiveModel(file: string) {
      currentModelPath = `/${file.replace(/^\/+/, "")}`;
    },
    wasFocused: () => focusedEditor,
    triggered,
    findRuns,
    getModel: (file: string) => models.get(`/${file.replace(/^\/+/, "")}`)!,
  };
}

function extractRuleBody(css: string, className: string): string {
  const escaped = className.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`\\.${escaped}(?::[^\\s{]+)?\\{([^}]+)\\}`).exec(css);
  return match?.[1] ?? "";
}

function classTokensOf(html: string, tagPattern: RegExp): string[] {
  const match = tagPattern.exec(html);
  if (!match) return [];
  const classAttr = /class="([^"]+)"/.exec(match[0]);
  return classAttr ? classAttr[1]!.split(/\s+/).filter(Boolean) : [];
}

async function mountDocumentPlugin(
  editor: EditorService,
  bridge: InstanceType<typeof compiled.CodeLspBridge>,
) {
  const scope = Effect.runSync(Scope.make());
  const hostContext = await Effect.runPromise(
    Layer.build(PluginHost.layer).pipe(Scope.provide(scope)),
  );
  const host = Context.get(hostContext, PluginHost);
  const editorServicePlugin = definePlugin({
    name: "editor-service",
    provides: [compiled.EditorServiceKey] as const,
    layer: () => Layer.succeed(compiled.EditorServiceKey, editor),
  });
  await Effect.runPromise(
    host
      .loadAll([
        { plugin: editorServicePlugin },
        {
          plugin: compiled.createDocumentPlugin(compiled.createCommandDialogStore(), bridge),
        },
      ])
      .pipe(Scope.provide(scope)),
  );
  return {
    dispose: () => Effect.runPromise(Scope.close(scope, undefined as never)),
  };
}

describe("Code view UX contracts", () => {
  let prevLocalStorage: PropertyDescriptor | undefined;
  let prevSessionStorage: PropertyDescriptor | undefined;
  let prevWindow: PropertyDescriptor | undefined;
  let prevDocument: PropertyDescriptor | undefined;
  let prevFetch: typeof globalThis.fetch | undefined;

  beforeEach(() => {
    prevLocalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    prevSessionStorage = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
    prevWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    prevDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
    prevFetch = globalThis.fetch;

    const local = makeStorage();
    const session = makeStorage();
    Object.defineProperty(globalThis, "localStorage", { value: local, configurable: true });
    Object.defineProperty(globalThis, "sessionStorage", { value: session, configurable: true });
    Object.defineProperty(globalThis, "document", {
      value: { getElementById: () => null },
      configurable: true,
    });
    Object.defineProperty(globalThis, "window", {
      value: {
        innerWidth: 1280,
        innerHeight: 800,
        addEventListener: () => {},
        removeEventListener: () => {},
      },
      configurable: true,
    });
  });

  afterEach(() => {
    const restore = (
      key: "localStorage" | "sessionStorage" | "window" | "document",
      desc?: PropertyDescriptor,
    ) => {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as Record<string, unknown>)[key];
    };
    restore("localStorage", prevLocalStorage);
    restore("sessionStorage", prevSessionStorage);
    restore("window", prevWindow);
    restore("document", prevDocument);
    if (prevFetch) globalThis.fetch = prevFetch;
  });

  test("[P1-2] editing code enables TopBar save + updates SaveState, and undoing back to savedText clears dirty + updates baseline on save", async () => {
    const { editor } = makeEditorHarness();
    const codeStore = new compiled.CodeWorkspaceStore();
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: true, baseHash: "hash-v2" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as unknown as typeof fetch;
    const bridge = new compiled.CodeLspBridge("tok", editor, codeStore, {
      baseOrigin: "http://127.0.0.1:4317",
    });
    const plugin = await mountDocumentPlugin(editor, bridge);

    try {
      const initialDisk = "export const speed = 10;\n";
      codeStore.setMode("code");
      codeStore.upsertTab({
        file: "src/main.ts",
        languageId: "typescript",
        text: initialDisk,
        baseHash: "hash-v1",
        version: 1,
        savedVersion: 1,
        dirty: false,
        readOnly: false,
        access: "rw",
        ownerSessionId: "s1",
        managed: false,
      });

      const renderBar = () =>
        renderToStaticMarkup(
          createElement(
            compiled.EditorProvider,
            { value: editor },
            createElement(
              compiled.CodeBridgeProvider,
              { value: bridge },
              createElement(
                compiled.TooltipProvider,
                null,
                createElement(compiled.ActionButton, { id: "save", icon: "save" }),
                createElement(compiled.SaveState),
              ),
            ),
          ),
        );

      // Initially clean: TopBar save disabled & SaveState empty
      const cleanHtml = renderBar();
      expect(cleanHtml).toContain('aria-disabled="true"');
      expect(cleanHtml).not.toContain(t.app.unsavedFiles(1));

      // User types a space -> dirty becomes true -> TopBar save enabled & SaveState shows 1 unsaved file
      const editedText = "export const speed = 10; \n";
      bridge.applyLocalEdits("src/main.ts", [{ text: editedText }], editedText);
      expect(codeStore.tabOf("src/main.ts")?.dirty).toBe(true);
      const dirtyHtml = renderBar();
      expect(dirtyHtml).toContain('aria-disabled="false"');
      expect(dirtyHtml).toContain(t.app.unsavedFiles(1));

      // User undoes back to exact disk baseline -> dirty clears, save disabled, SaveState empty
      bridge.applyLocalEdits("src/main.ts", [{ text: initialDisk }], initialDisk);
      const afterUndo = codeStore.tabOf("src/main.ts")!;
      expect(afterUndo.dirty).toBe(false);
      expect(afterUndo.version).toBe(afterUndo.savedVersion);
      const undoneHtml = renderBar();
      expect(undoneHtml).toContain('aria-disabled="true"');
      expect(undoneHtml).not.toContain(t.app.unsavedFiles(1));

      // Edit again and save -> savedText baseline advances to newly saved text
      const savedNextText = "export const speed = 25;\n";
      bridge.applyLocalEdits("src/main.ts", [{ text: savedNextText }], savedNextText);
      expect(codeStore.tabOf("src/main.ts")?.dirty).toBe(true);
      const ok = await bridge.saveFile("src/main.ts");
      expect(ok).toBe(true);
      expect(codeStore.tabOf("src/main.ts")?.dirty).toBe(false);
      expect(codeStore.tabOf("src/main.ts")?.savedText).toBe(savedNextText);

      // Subsequent edit + undo to NEW savedText clears dirty, while reverting to old v1 stays dirty!
      bridge.applyLocalEdits("src/main.ts", [{ text: initialDisk }], initialDisk);
      expect(codeStore.tabOf("src/main.ts")?.dirty).toBe(true);
      bridge.applyLocalEdits("src/main.ts", [{ text: savedNextText }], savedNextText);
      expect(codeStore.tabOf("src/main.ts")?.dirty).toBe(false);

      // Explicit fallback rule: tab without verified savedText baseline stays dirty on edits
      codeStore.upsertTab({
        file: "src/no-baseline.ts",
        languageId: "typescript",
        text: "const a = 1;",
        baseHash: "h",
        version: 1,
        savedVersion: 0,
        dirty: true,
        readOnly: false,
        access: "rw",
        ownerSessionId: "s1",
        managed: false,
      });
      bridge.applyLocalEdits("src/no-baseline.ts", [{ text: "const a = 1;" }], "const a = 1;");
      expect(codeStore.tabOf("src/no-baseline.ts")?.dirty).toBe(true);

      // Conflict clears savedText baseline so undoing to old disk text stays dirty until loadDiskConflict
      codeStore.patchTab("src/main.ts", {
        savedText: undefined,
        dirty: true,
        conflict: { diskText: "export const speed = 99;\n", baseHash: "hash-v3" },
      });
      bridge.applyLocalEdits("src/main.ts", [{ text: savedNextText }], savedNextText);
      expect(codeStore.tabOf("src/main.ts")?.dirty).toBe(true);
      await bridge.loadDiskConflict("src/main.ts");
      expect(codeStore.tabOf("src/main.ts")?.dirty).toBe(false);
      expect(codeStore.tabOf("src/main.ts")?.savedText).toBe("export const speed = 99;\n");

      // R2-1: Delayed online conflict revert RPC superseded by a newer buffer edit must NOT overwrite
      // the newer draft, preserves dirty/undo state, and returns "stale"; failed RPC returns "failed".
      {
        const conflictSockets: Array<{
          readonly send: (msg: string) => void;
          readonly reply: (reqId: string, ok: boolean, resultOrError: unknown) => void;
        }> = [];
        const wsStore = new compiled.CodeWorkspaceStore();
        wsStore.setMode("code");
        const wsBridge = new compiled.CodeLspBridge("tok", editor, wsStore, {
          wsUrl: "ws://127.0.0.1:1/_editor/lsp/ws",
          createWebSocket: () => {
            const ws = {
              readyState: WebSocket.OPEN,
              onopen: null as (() => void) | null,
              onmessage: null as ((ev: { data: string }) => void) | null,
              onerror: null as (() => void) | null,
              onclose: null as ((ev: { code: number; reason: string }) => void) | null,
              sent: [] as Array<Record<string, unknown>>,
              send(raw: string) {
                this.sent.push(JSON.parse(raw) as Record<string, unknown>);
              },
              close() {},
            };
            conflictSockets.push({
              send: (raw) => ws.send(raw),
              reply: (reqId, ok, payload) => {
                ws.onmessage?.({
                  data: JSON.stringify(
                    ok
                      ? { type: "response", reqId, ok: true, result: payload }
                      : { type: "response", reqId, ok: false, error: payload },
                  ),
                });
              },
            });
            queueMicrotask(() => ws.onopen?.());
            return ws as unknown as WebSocket;
          },
        });
        await Bun.sleep(5);
        wsBridge.start();
        await Bun.sleep(5);
        wsStore.upsertTab({
          file: "src/race.ts",
          languageId: "typescript",
          text: "const v1 = 1;\n",
          savedText: undefined,
          baseHash: "h1",
          version: 10,
          savedVersion: 1,
          dirty: true,
          readOnly: false,
          access: "rw",
          ownerSessionId: "s1",
          managed: false,
          conflict: { diskText: "const remote = 0;\n", baseHash: "hr" },
        });
        const replacements: string[] = [];
        wsBridge.onModelTextReplaced((f, txt) => replacements.push(`${f}:${txt}`));
        const reqPromise = wsBridge.loadDiskConflict("src/race.ts", { notifyOnError: false });
        await Bun.sleep(5);

        // Superseding buffer edit arrives while revertDocument RPC is still in flight.
        wsBridge.applyLocalEdits(
          "src/race.ts",
          [{ text: "const newer = 99;\n" }],
          "const newer = 99;\n",
        );
        const sock = conflictSockets[0]!;
        const lastReq = [
          ...(wsBridge as unknown as { pending: Map<string, unknown> }).pending.keys(),
        ];
        expect(lastReq.length).toBeGreaterThan(0);
        sock.reply(lastReq[lastReq.length - 1]!, true, {
          ok: true,
          serverVersion: 12,
          text: "const remote = 0;\n",
          baseHash: "hr2",
        });
        const staleOutcome = await reqPromise;
        expect(staleOutcome.status).toBe("stale");
        expect(wsStore.tabOf("src/race.ts")?.text).toBe("const newer = 99;\n");
        expect(wsStore.tabOf("src/race.ts")?.dirty).toBe(true);
        expect(wsStore.tabOf("src/race.ts")?.conflict?.diskText).toBe("const remote = 0;\n");
        expect(replacements).toEqual([]);

        // Failed conflict RPC keeps buffer & conflict recoverable and reports error notice when enabled.
        const addedNoticeTitles: string[] = [];
        const origAddNotice = editor.notices.add.bind(editor.notices);
        editor.notices.add = ((opts: { readonly title?: string }) => {
          addedNoticeTitles.push(String(opts?.title ?? ""));
          return origAddNotice(opts as Parameters<typeof origAddNotice>[0]);
        }) as typeof editor.notices.add;
        try {
          const failPromise = wsBridge.loadDiskConflict("src/race.ts");
          await Bun.sleep(5);
          const failReq = [
            ...(wsBridge as unknown as { pending: Map<string, unknown> }).pending.keys(),
          ];
          sock.reply(failReq[failReq.length - 1]!, false, { message: "Disk locked" });
          const failOutcome = await failPromise;
          expect(failOutcome.status).toBe("failed");
          expect(failOutcome.error).toContain("Disk locked");
          expect(addedNoticeTitles).toContain("Failed to load src/race.ts from disk");
          expect(wsStore.tabOf("src/race.ts")?.text).toBe("const newer = 99;\n");

          // R3-1: An intervening external conflict notification during loadDiskConflict RPC
          // must abort applying older RPC text and preserve the newer external conflict snapshot.
          const currentBeforeExtRace = wsStore.tabOf("src/race.ts")!;
          expect(currentBeforeExtRace.conflict).toBeDefined();
          const extRacePromise = wsBridge.loadDiskConflict("src/race.ts");
          await Bun.sleep(5);
          // Simulate externalDoc conflict arriving mid-flight with no local buffer version/text change.
          const sockWs = (
            wsBridge as unknown as { socket: { onmessage: (ev: { data: string }) => void } }
          ).socket;
          sockWs.onmessage({
            data: JSON.stringify({
              type: "externalDoc",
              file: "src/race.ts",
              kind: "conflict",
              diskText: "const newestExternal = 777;\n",
              diskHash: "h-newest",
            }),
          });
          const extReqIds = [
            ...(wsBridge as unknown as { pending: Map<string, unknown> }).pending.keys(),
          ];
          sock.reply(extReqIds[extReqIds.length - 1]!, true, {
            ok: true,
            serverVersion: 15,
            text: "const olderRpcDisk = 1;\n",
            baseHash: "h-older-rpc",
          });
          const extOutcome = await extRacePromise;
          expect(extOutcome.status).toBe("stale");
          expect(wsStore.tabOf("src/race.ts")?.text).toBe("const newer = 99;\n");
          expect(wsStore.tabOf("src/race.ts")?.dirty).toBe(true);
          expect(wsStore.tabOf("src/race.ts")?.conflict).toEqual({
            diskText: "const newestExternal = 777;\n",
            baseHash: "h-newest",
          });

          // R3-1 combined: Even if a local edit also occurred mid-flight alongside the newer
          // external conflict, the stale-local branch must NOT overwrite the newer external snapshot.
          const combinedRacePromise = wsBridge.loadDiskConflict("src/race.ts", {
            notifyOnError: false,
          });
          await Bun.sleep(5);
          wsBridge.applyLocalEdits(
            "src/race.ts",
            [{ text: "const newer2 = 100;\n" }],
            "const newer2 = 100;\n",
          );
          sockWs.onmessage({
            data: JSON.stringify({
              type: "externalDoc",
              file: "src/race.ts",
              kind: "conflict",
              diskText: null,
              diskHash: null,
            }),
          });
          const combReqIds = [
            ...(wsBridge as unknown as { pending: Map<string, unknown> }).pending.keys(),
          ];
          sock.reply(combReqIds[combReqIds.length - 1]!, true, {
            ok: true,
            serverVersion: 16,
            text: "const staleRpcSnapshot = 2;\n",
            baseHash: "h-stale-rpc",
          });
          const combinedOutcome = await combinedRacePromise;
          expect(combinedOutcome.status).toBe("stale");
          expect(wsStore.tabOf("src/race.ts")?.text).toBe("const newer2 = 100;\n");
          expect(wsStore.tabOf("src/race.ts")?.conflict).toEqual({
            diskText: null,
            baseHash: null,
          });
        } finally {
          editor.notices.add = origAddNotice;
        }
        wsBridge.dispose();

        // R3-2: Offline unavailable snapshot (diskText=null, baseHash=null) fails recoverably
        // without wiping local draft; real offline empty file (diskText="", non-null hash) applies cleanly.
        const offlineStore = new compiled.CodeWorkspaceStore();
        offlineStore.setMode("code");
        const offlineBridge = new compiled.CodeLspBridge("tok", editor, offlineStore);
        offlineStore.upsertTab({
          file: "src/deleted-offline.ts",
          languageId: "typescript",
          text: "export const onlyCopy = true;\n",
          savedText: undefined,
          baseHash: "h-orig",
          version: 4,
          savedVersion: 1,
          dirty: true,
          readOnly: false,
          access: "rw",
          ownerSessionId: "s1",
          managed: false,
          conflict: { diskText: null, baseHash: null },
        });
        offlineStore.upsertTab(
          {
            file: "src/empty-offline.ts",
            languageId: "typescript",
            text: "export const tempDraft = 1;\n",
            savedText: undefined,
            baseHash: "h-orig",
            version: 2,
            savedVersion: 1,
            dirty: true,
            readOnly: false,
            access: "rw",
            ownerSessionId: "s1",
            managed: false,
            conflict: { diskText: "", baseHash: "h-empty-file" },
          },
          false,
        );
        const offlineNotices: string[] = [];
        const origAddOffline = editor.notices.add.bind(editor.notices);
        editor.notices.add = ((opts: { readonly title?: string }) => {
          offlineNotices.push(String(opts?.title ?? ""));
          return origAddOffline(opts as Parameters<typeof origAddOffline>[0]);
        }) as typeof editor.notices.add;
        try {
          const nullOutcome = await offlineBridge.loadDiskConflict("src/deleted-offline.ts");
          expect(nullOutcome.status).toBe("failed");
          expect(offlineStore.tabOf("src/deleted-offline.ts")?.text).toBe(
            "export const onlyCopy = true;\n",
          );
          expect(offlineStore.tabOf("src/deleted-offline.ts")?.dirty).toBe(true);
          expect(offlineStore.tabOf("src/deleted-offline.ts")?.conflict).toEqual({
            diskText: null,
            baseHash: null,
          });
          expect(offlineNotices).toContain("Failed to load src/deleted-offline.ts from disk");

          const emptyOutcome = await offlineBridge.loadDiskConflict("src/empty-offline.ts");
          expect(emptyOutcome.status).toBe("applied");
          expect(offlineStore.tabOf("src/empty-offline.ts")?.text).toBe("");
          expect(offlineStore.tabOf("src/empty-offline.ts")?.dirty).toBe(false);
          expect(offlineStore.tabOf("src/empty-offline.ts")?.baseHash).toBe("h-empty-file");
          expect(offlineStore.tabOf("src/empty-offline.ts")?.conflict).toBeUndefined();
        } finally {
          editor.notices.add = origAddOffline;
        }
        offlineBridge.dispose();
      }
    } finally {
      await plugin.dispose();
    }
  });

  test("[P1-7] code mode routes TopBar undo/redo/find to active Monaco editor and never touches hidden visual scene", async () => {
    const { editor, requests } = makeEditorHarness({ canUndo: true, canRedo: true });
    editor.open("scenes/main.scene");
    editor.select(["hero"]);
    const shownPanels: string[] = [];
    const origShowPanel = editor.showPanel.bind(editor);
    editor.showPanel = (id: string) => {
      shownPanels.push(id);
      origShowPanel(id);
    };

    const codeStore = new compiled.CodeWorkspaceStore();
    const bridge = new compiled.CodeLspBridge("tok", editor, codeStore);
    const fakeMonaco = makeFakeMonaco({ "src/main.ts": "const x = 1;" });
    bridge.attachMonaco(fakeMonaco.monaco as never);
    codeStore.upsertTab({
      file: "src/main.ts",
      languageId: "typescript",
      text: "const x = 1;",
      baseHash: "h1",
      version: 1,
      savedVersion: 1,
      dirty: false,
      readOnly: false,
      access: "rw",
      ownerSessionId: "s1",
      managed: false,
    });
    codeStore.setMode("code");

    const plugin = await mountDocumentPlugin(editor, bridge);
    try {
      const undoAction = editor.extensions.state.actions.find((a) => a.id === "undo")!;
      const redoAction = editor.extensions.state.actions.find((a) => a.id === "redo")!;
      const findAction = editor.extensions.state.actions.find((a) => a.id === "find")!;
      const selectAllAction = editor.extensions.state.actions.find((a) => a.id === "selectAll")!;
      const discardUndoAction = editor.extensions.state.actions.find(
        (a) => a.id === "discardUndo",
      )!;

      // Even though visual scene has canUndo/canRedo = true, code model has no undo/redo stack yet -> blocked!
      expect(editor.blocked(undoAction)).not.toBeNull();
      expect(editor.blocked(redoAction)).not.toBeNull();
      expect(editor.blocked(selectAllAction)).not.toBeNull();
      expect(editor.blocked(discardUndoAction)).not.toBeNull();

      const renderUndoRedo = () =>
        renderToStaticMarkup(
          createElement(
            compiled.EditorProvider,
            { value: editor },
            createElement(
              compiled.CodeBridgeProvider,
              { value: bridge },
              createElement(
                compiled.TooltipProvider,
                null,
                createElement(compiled.ActionButton, { id: "undo", icon: "undo" }),
                createElement(compiled.ActionButton, { id: "redo", icon: "redo" }),
              ),
            ),
          ),
        );
      expect(renderUndoRedo()).not.toContain('aria-disabled="false"');

      // Make an edit on the Monaco model -> code undo becomes available & routes ONLY to Monaco
      const model = fakeMonaco.getModel("src/main.ts");
      model.setValue("const x = 2;");
      expect(editor.blocked(undoAction)).toBeNull();
      expect(editor.blocked(redoAction)).not.toBeNull();
      expect(renderUndoRedo()).toContain(`aria-label="${t.action.undo}"`);
      expect(renderUndoRedo()).toContain('aria-disabled="false"');

      undoAction.run();
      expect(fakeMonaco.triggered).toEqual(["undo"]);
      expect(model.getValue()).toBe("const x = 1;");
      expect(requests).toEqual([]);
      expect(editor.blocked(redoAction)).toBeNull();

      redoAction.run();
      expect(fakeMonaco.triggered).toEqual(["undo", "redo"]);
      expect(model.getValue()).toBe("const x = 2;");
      expect(requests).toEqual([]);

      // Find in code mode invokes Monaco find and NEVER switches left panel to "entities"
      expect(editor.blocked(findAction)).toBeNull();
      findAction.run();
      expect(fakeMonaco.wasFocused()).toBe(true);
      expect(fakeMonaco.findRuns).toEqual([1]);
      expect(shownPanels).toEqual([]);

      // When no code tab is open, find is safely blocked instead of opening entity search
      codeStore.removeTab("src/main.ts");
      expect(editor.blocked(findAction)).not.toBeNull();
      expect(editor.blocked(undoAction)).not.toBeNull();

      // Switching back to visual mode restores visual undo/redo/find/selectAll immediately
      codeStore.setMode("visual");
      expect(editor.blocked(undoAction)).toBeNull();
      expect(editor.blocked(redoAction)).toBeNull();
      expect(editor.blocked(selectAllAction)).toBeNull();
      expect(editor.blocked(findAction)).toBeNull();
      await undoAction.run();
      expect(requests).toEqual([{ type: "undo" }]);
      findAction.run();
      expect(shownPanels).toEqual(["entities"]);
      await Bun.sleep(10);
    } finally {
      await plugin.dispose();
    }
  });

  test("[P2-5] auto-hides right components inspector in code mode unless pinned and distinguishes TopBar code context", async () => {
    const { editor } = makeEditorHarness();
    const codeStore = new compiled.CodeWorkspaceStore();
    const bridge = new compiled.CodeLspBridge("tok", editor, codeStore);
    const plugin = await mountDocumentPlugin(editor, bridge);
    const stopCodeLook = codeStore.subscribe(() => editor.workspace.look());
    const stopFollow = editor.workspace.follow();

    try {
      editor.open("scenes/main.scene");
      editor.select(["hero"]);
      expect(compiled.shouldShowComponentsPanel("visual", 1)).toBe(true);
      expect(compiled.shouldShowComponentsPanel("code", 1)).toBe(false);

      // Visual mode with selected hero -> right region shows components panel
      expect(
        editor.workspace.state.regions.right.groups.some((g) => g.tabs.includes("components")),
      ).toBe(true);

      // Enter code mode -> components panel auto-hides so code gets full width
      codeStore.setMode("code");
      expect(
        editor.workspace.state.regions.right.groups.some((g) => g.tabs.includes("components")),
      ).toBe(false);

      // Explicit user pin is respected even in code mode
      editor.workspace.pin("components", true);
      expect(
        editor.workspace.state.regions.right.groups.some((g) => g.tabs.includes("components")),
      ).toBe(true);

      // Unpin in code mode hides it again, and switching back to visual mode restores it automatically
      editor.workspace.pin("components", false);
      expect(
        editor.workspace.state.regions.right.groups.some((g) => g.tabs.includes("components")),
      ).toBe(false);
      codeStore.setMode("visual");
      expect(
        editor.workspace.state.regions.right.groups.some((g) => g.tabs.includes("components")),
      ).toBe(true);

      // TopBar renders visual DocumentMenu in visual mode without [data-code-context],
      // and renders active code file + dirty dot + muted DocumentMenu in code mode
      const shell = new compiled.Shell();
      const services = new compiled.ServicesController({
        requestJson: async () => ({ ok: true, status: 200, data: null, text: "" }),
        wsProtocols: (p) => [p],
        baseHref: () => "http://127.0.0.1:4317/",
        connectWebSocket: () => ({ close: () => {} }),
      });
      const renderTopBar = () =>
        renderToStaticMarkup(
          createElement(
            compiled.EditorProvider,
            { value: editor },
            createElement(
              compiled.CodeBridgeProvider,
              { value: bridge },
              createElement(
                compiled.TooltipProvider,
                null,
                createElement(compiled.TopBar, { shell, running: false, services }),
              ),
            ),
          ),
        );

      const visualTopHtml = renderTopBar();
      expect(visualTopHtml).not.toContain("data-code-context");
      expect(visualTopHtml).toContain("scenes/main");

      codeStore.setMode("code");
      codeStore.upsertTab({
        file: "src/main.ts",
        languageId: "typescript",
        text: "const x = 1;",
        baseHash: "h1",
        version: 1,
        savedVersion: 1,
        dirty: false,
        readOnly: false,
        access: "rw",
        ownerSessionId: "s1",
        managed: false,
      });
      bridge.applyLocalEdits("src/main.ts", [{ text: "const x = 2;" }], "const x = 2;");

      const codeTopHtml = renderTopBar();
      expect(codeTopHtml).toContain("data-code-context");
      expect(codeTopHtml).toContain("src/main.ts");
      expect(codeTopHtml).toContain("Current visual document: scenes/main");
    } finally {
      stopCodeLook();
      stopFollow();
      await plugin.dispose();
    }
  });

  test("[P1-2 Must-Fix #1] undoing back to clean clears server dirty via revertDocument so renameEntry, deleteEntry, external refresh, and reconnect succeed without 409", async () => {
    const serverDocs = new Map<
      string,
      { diskText: string; text: string; baseHash: string; version: number; dirty: boolean }
    >([
      [
        "src/main.ts",
        {
          diskText: "export const a = 1;\n",
          text: "export const a = 1;\n",
          baseHash: "h1",
          version: 1,
          dirty: false,
        },
      ],
      [
        "src/del.ts",
        {
          diskText: "export const d = 1;\n",
          text: "export const d = 1;\n",
          baseHash: "hd1",
          version: 1,
          dirty: false,
        },
      ],
    ]);
    const sentRpcTypes: string[] = [];

    class FakeLspSocket {
      static readonly OPEN = 1;
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onclose: (() => void) | null = null;

      emitWelcome(sessionId = "sess-1", resumeSecret = "sec-1") {
        this.onmessage?.({
          data: JSON.stringify({
            type: "welcome",
            sessionId,
            resumeSecret,
            lspGeneration: 1,
          }),
        });
      }

      emitExternalRefreshed(file: string, nextText: string, nextHash: string) {
        const doc = serverDocs.get(file);
        if (!doc) return;
        if (doc.dirty) {
          this.onmessage?.({
            data: JSON.stringify({
              type: "externalDoc",
              file,
              kind: "conflict",
              diskText: nextText,
              diskHash: nextHash,
            }),
          });
          return;
        }
        doc.diskText = nextText;
        doc.text = nextText;
        doc.baseHash = nextHash;
        doc.version += 1;
        this.onmessage?.({
          data: JSON.stringify({
            type: "externalDoc",
            file,
            kind: "refreshed",
            diskText: nextText,
            diskHash: nextHash,
            serverVersion: doc.version,
          }),
        });
      }

      send(raw: string) {
        const frame = JSON.parse(raw) as Record<string, unknown>;
        const reqId = String(frame["reqId"] ?? "");
        const type = String(frame["type"] ?? "");
        sentRpcTypes.push(type);
        const file = typeof frame["file"] === "string" ? frame["file"] : "";
        const respond = (result: unknown) => {
          queueMicrotask(() => {
            this.onmessage?.({
              data: JSON.stringify({ type: "response", reqId, ok: true, result }),
            });
          });
        };

        if (type === "openDocument") {
          const doc = serverDocs.get(file)!;
          respond({
            file,
            serverVersion: doc.version,
            lspGeneration: 1,
            text: doc.text,
            baseHash: doc.baseHash,
            dirty: doc.dirty,
            access: "rw",
            ownerSessionId: "sess-1",
            managed: false,
          });
          return;
        }
        if (type === "changeDocument") {
          const doc = serverDocs.get(file)!;
          const nextVer = Number(frame["version"]);
          const changes = frame["changes"] as Array<{ text: string }>;
          doc.version = nextVer;
          doc.text = changes[changes.length - 1]!.text;
          doc.dirty = true;
          respond({ ok: true, serverVersion: doc.version });
          return;
        }
        if (type === "revertDocument") {
          const doc = serverDocs.get(file)!;
          doc.text = doc.diskText;
          doc.dirty = false;
          doc.version += 1;
          respond({
            ok: true,
            serverVersion: doc.version,
            text: doc.diskText,
            baseHash: doc.baseHash,
          });
          return;
        }
        if (type === "closeDocument") {
          respond({ file, closed: true });
          return;
        }
        if (type === "resumeSession") {
          respond({ resumed: true });
          return;
        }
        respond({ ok: true });
      }

      close() {
        this.readyState = 3;
      }
    }

    const sockets: FakeLspSocket[] = [];
    const { editor } = makeEditorHarness({
      servicePost: async (path, body) => {
        const b = body as Record<string, string>;
        if (path === "/_editor/code/read") {
          const doc = serverDocs.get(b["file"]!)!;
          return { text: doc.diskText, baseHash: doc.baseHash, readOnly: false, managed: false };
        }
        if (path === "/_editor/code/tree") return { entries: [] };
        if (path === "/_editor/code/rename") {
          const doc = serverDocs.get(b["from"]!)!;
          if (doc.dirty) {
            throw new Error(`409 UNSAVED_FILE: ${b["from"]} has unsaved edits`);
          }
          serverDocs.delete(b["from"]!);
          serverDocs.set(b["to"]!, { ...doc });
          return { ok: true };
        }
        if (path === "/_editor/code/delete") {
          const doc = serverDocs.get(b["path"]!)!;
          if (doc.dirty) {
            throw new Error(`409 UNSAVED_FILE: ${b["path"]} has unsaved edits`);
          }
          serverDocs.delete(b["path"]!);
          return { ok: true };
        }
        return { ok: true };
      },
    });

    const codeStore = new compiled.CodeWorkspaceStore();
    const bridge = new compiled.CodeLspBridge("tok", editor, codeStore, {
      wsUrl: "ws://127.0.0.1:0/lsp",
      createWebSocket: () => {
        const sock = new FakeLspSocket();
        sockets.push(sock);
        queueMicrotask(() => {
          sock.onopen?.();
          sock.emitWelcome();
        });
        return sock as unknown as WebSocket;
      },
    });
    const stopBridge = bridge.start();
    try {
      await Bun.sleep(10);
      await bridge.openFile("src/main.ts");
      await bridge.openFile("src/del.ts");

      // Edit then undo back to savedText -> outbound sends changeDocument then revertDocument (NOT changeDocument!)
      bridge.applyLocalEdits(
        "src/main.ts",
        [{ text: "export const a = 2;\n" }],
        "export const a = 2;\n",
      );
      await Bun.sleep(10);
      expect(serverDocs.get("src/main.ts")?.dirty).toBe(true);

      sentRpcTypes.length = 0;
      bridge.applyLocalEdits(
        "src/main.ts",
        [{ text: "export const a = 1;\n" }],
        "export const a = 1;\n",
      );
      expect(codeStore.tabOf("src/main.ts")?.dirty).toBe(false);
      // Immediately trigger renameEntry without manual sleep: renameEntry awaits outboundQueueByFile!
      await bridge.renameEntry("src/main.ts", "src/renamed.ts");
      expect(sentRpcTypes).toContain("revertDocument");
      expect(sentRpcTypes).not.toContain("changeDocument");
      expect(serverDocs.has("src/renamed.ts")).toBe(true);
      expect(serverDocs.get("src/renamed.ts")?.dirty).toBe(false);

      // External disk refresh after undo-to-clean updates cleanly without false conflict
      sockets[0]!.emitExternalRefreshed("src/renamed.ts", "export const a = 99;\n", "h2");
      expect(codeStore.tabOf("src/renamed.ts")?.dirty).toBe(false);
      expect(codeStore.tabOf("src/renamed.ts")?.conflict).toBeUndefined();
      expect(codeStore.tabOf("src/renamed.ts")?.text).toBe("export const a = 99;\n");

      // Edit then undo on src/del.ts -> deleteEntry awaits outboundQueueByFile and succeeds without 409
      bridge.applyLocalEdits(
        "src/del.ts",
        [{ text: "export const d = 2;\n" }],
        "export const d = 2;\n",
      );
      await Bun.sleep(10);
      bridge.applyLocalEdits(
        "src/del.ts",
        [{ text: "export const d = 1;\n" }],
        "export const d = 1;\n",
      );
      await bridge.deleteEntry("src/del.ts");
      expect(serverDocs.has("src/del.ts")).toBe(false);

      // Reconnect clean branch clears stale server dirty flag if file was undone while offline
      bridge.applyLocalEdits(
        "src/renamed.ts",
        [{ text: "export const a = 100;\n" }],
        "export const a = 100;\n",
      );
      await Bun.sleep(10);
      expect(serverDocs.get("src/renamed.ts")?.dirty).toBe(true);
      // Simulate offline undo before reconnect
      sockets[0]!.readyState = 3;
      sockets[0]!.onclose?.();
      bridge.applyLocalEdits(
        "src/renamed.ts",
        [{ text: "export const a = 99;\n" }],
        "export const a = 99;\n",
      );
      expect(codeStore.tabOf("src/renamed.ts")?.dirty).toBe(false);
      // Wait for reconnect welcome + resyncTabsAfterReconnect
      await Bun.sleep(450);
      expect(serverDocs.get("src/renamed.ts")?.dirty).toBe(false);
      expect(codeStore.tabOf("src/renamed.ts")?.dirty).toBe(false);
      expect(codeStore.tabOf("src/renamed.ts")?.text).toBe("export const a = 99;\n");
    } finally {
      stopBridge();
    }
  });

  test("[P1-2 Must-Fix #R2-1] rapid Undo -> Redo -> Undo while initial revertDocument is in flight keeps monotonic version and clears server dirty", async () => {
    const serverDocs = new Map<
      string,
      { diskText: string; text: string; baseHash: string; version: number; dirty: boolean }
    >([["src/main.ts", { diskText: "a", text: "a", baseHash: "h1", version: 1, dirty: false }]]);
    let holdFirstRevert = true;
    let releaseFirstRevert: (() => void) | null = null;
    let revertCount = 0;

    class RaceSocket {
      static readonly OPEN = 1;
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onclose: (() => void) | null = null;

      send(raw: string) {
        const frame = JSON.parse(raw) as Record<string, unknown>;
        const reqId = String(frame["reqId"] ?? "");
        const type = String(frame["type"] ?? "");
        const file = typeof frame["file"] === "string" ? frame["file"] : "";
        const respond = (result: unknown) => {
          queueMicrotask(() => {
            this.onmessage?.({
              data: JSON.stringify({ type: "response", reqId, ok: true, result }),
            });
          });
        };

        if (type === "openDocument") {
          const doc = serverDocs.get(file)!;
          respond({
            file,
            serverVersion: doc.version,
            lspGeneration: 1,
            text: doc.text,
            baseHash: doc.baseHash,
            dirty: doc.dirty,
            access: "rw",
            ownerSessionId: "sess-1",
            managed: false,
          });
          return;
        }
        if (type === "changeDocument") {
          const doc = serverDocs.get(file)!;
          doc.version = Number(frame["version"]);
          const changes = frame["changes"] as Array<{ text: string }>;
          doc.text = changes[changes.length - 1]!.text;
          doc.dirty = true;
          respond({ ok: true, serverVersion: doc.version });
          return;
        }
        if (type === "revertDocument") {
          revertCount += 1;
          const doc = serverDocs.get(file)!;
          const finish = () => {
            doc.text = doc.diskText;
            doc.dirty = false;
            doc.version += 1;
            respond({
              ok: true,
              serverVersion: doc.version,
              text: doc.diskText,
              baseHash: doc.baseHash,
            });
          };
          if (holdFirstRevert) {
            holdFirstRevert = false;
            releaseFirstRevert = finish;
          } else {
            finish();
          }
          return;
        }
        respond({ ok: true });
      }

      close() {
        this.readyState = 3;
      }
    }

    const { editor } = makeEditorHarness({
      servicePost: async (path, body) => {
        const b = body as Record<string, string>;
        if (path === "/_editor/code/read") {
          const doc = serverDocs.get(b["file"]!)!;
          return { text: doc.diskText, baseHash: doc.baseHash, readOnly: false, managed: false };
        }
        if (path === "/_editor/code/tree") return { entries: [] };
        if (path === "/_editor/code/rename") {
          const doc = serverDocs.get(b["from"]!)!;
          if (doc.dirty) throw new Error(`409 UNSAVED_FILE: ${b["from"]}`);
          serverDocs.delete(b["from"]!);
          serverDocs.set(b["to"]!, { ...doc });
          return { ok: true };
        }
        return { ok: true };
      },
    });

    const codeStore = new compiled.CodeWorkspaceStore();
    const bridge = new compiled.CodeLspBridge("tok", editor, codeStore, {
      wsUrl: "ws://127.0.0.1:0/lsp",
      createWebSocket: () => {
        const sock = new RaceSocket();
        queueMicrotask(() => {
          sock.onopen?.();
          sock.onmessage?.({
            data: JSON.stringify({
              type: "welcome",
              sessionId: "sess-1",
              resumeSecret: "sec-1",
              lspGeneration: 1,
            }),
          });
        });
        return sock as unknown as WebSocket;
      },
    });
    const stopBridge = bridge.start();
    try {
      await Bun.sleep(10);
      await bridge.openFile("src/main.ts");

      // v2: edit "ab" and let server receive changeDocument(v2)
      bridge.applyLocalEdits("src/main.ts", [{ text: "ab" }], "ab");
      await Bun.sleep(10);
      expect(serverDocs.get("src/main.ts")?.dirty).toBe(true);

      // v3: first Undo enters outbound queue and holds revertDocument in-flight
      bridge.applyLocalEdits("src/main.ts", [{ text: "a" }], "a");
      await Bun.sleep(5);
      expect(releaseFirstRevert).not.toBeNull();

      // While v3 revertDocument is still in-flight, user rapidly does Redo (v4) -> Undo (v5)!
      bridge.applyLocalEdits("src/main.ts", [{ text: "ab" }], "ab");
      bridge.applyLocalEdits("src/main.ts", [{ text: "a" }], "a");
      expect(codeStore.tabOf("src/main.ts")?.version).toBe(5);
      expect(codeStore.tabOf("src/main.ts")?.dirty).toBe(false);

      // Release v3's in-flight revertDocument: MUST NOT regress tab.version from 5 back to 3!
      releaseFirstRevert!();
      await Bun.sleep(20);
      expect(codeStore.tabOf("src/main.ts")?.version).toBeGreaterThanOrEqual(5);
      expect(codeStore.tabOf("src/main.ts")?.dirty).toBe(false);
      expect(revertCount).toBe(2);
      expect(serverDocs.get("src/main.ts")?.dirty).toBe(false);

      // Rename MUST succeed with zero 409!
      await bridge.renameEntry("src/main.ts", "src/renamed.ts");
      expect(serverDocs.has("src/renamed.ts")).toBe(true);
    } finally {
      stopBridge();
    }
  });

  test("[P1-2 Must-Fix #R2-2] resyncTabsAfterReconnect never overwrites clean offline-undone text or pollutes savedText when revertDocument fails", async () => {
    const serverDocs = new Map<
      string,
      { diskText: string; text: string; baseHash: string; version: number; dirty: boolean }
    >([["src/main.ts", { diskText: "a", text: "a", baseHash: "h1", version: 1, dirty: false }]]);
    let revertAttempt = 0;

    class FlakyReconnectSocket {
      static readonly OPEN = 1;
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onclose: (() => void) | null = null;

      emitWelcome(sessionId: string) {
        this.onmessage?.({
          data: JSON.stringify({
            type: "welcome",
            sessionId,
            resumeSecret: "sec",
            lspGeneration: 1,
          }),
        });
      }

      send(raw: string) {
        const frame = JSON.parse(raw) as Record<string, unknown>;
        const reqId = String(frame["reqId"] ?? "");
        const type = String(frame["type"] ?? "");
        const file = typeof frame["file"] === "string" ? frame["file"] : "";
        const respondOk = (result: unknown) => {
          queueMicrotask(() => {
            this.onmessage?.({
              data: JSON.stringify({ type: "response", reqId, ok: true, result }),
            });
          });
        };
        const respondErr = (message: string) => {
          queueMicrotask(() => {
            this.onmessage?.({
              data: JSON.stringify({ type: "response", reqId, ok: false, error: { message } }),
            });
          });
        };

        if (type === "openDocument") {
          const doc = serverDocs.get(file)!;
          respondOk({
            file,
            serverVersion: doc.version,
            lspGeneration: 1,
            text: doc.text,
            baseHash: doc.baseHash,
            dirty: doc.dirty,
            access: "rw",
            ownerSessionId: "sess-1",
            managed: false,
          });
          return;
        }
        if (type === "changeDocument") {
          const doc = serverDocs.get(file)!;
          doc.version = Number(frame["version"]);
          const changes = frame["changes"] as Array<{ text: string }>;
          doc.text = changes[changes.length - 1]!.text;
          doc.dirty = true;
          respondOk({ ok: true, serverVersion: doc.version });
          return;
        }
        if (type === "revertDocument") {
          revertAttempt += 1;
          if (revertAttempt === 1) {
            respondOk({
              ok: false,
              serverVersion: serverDocs.get(file)!.version,
              text: "",
              baseHash: "",
            });
            return;
          }
          if (revertAttempt === 2) {
            respondErr("transient revert failure");
            return;
          }
          const doc = serverDocs.get(file)!;
          doc.text = doc.diskText;
          doc.dirty = false;
          doc.version += 1;
          respondOk({
            ok: true,
            serverVersion: doc.version,
            text: doc.diskText,
            baseHash: doc.baseHash,
          });
          return;
        }
        if (type === "resumeSession") {
          respondOk({ resumed: true });
          return;
        }
        respondOk({ ok: true });
      }

      close() {
        this.readyState = 3;
      }
    }

    const sockets: FlakyReconnectSocket[] = [];
    const { editor } = makeEditorHarness({
      servicePost: async (path, body) => {
        const b = body as Record<string, string>;
        if (path === "/_editor/code/read") {
          const doc = serverDocs.get(b["file"]!)!;
          return { text: doc.diskText, baseHash: doc.baseHash, readOnly: false, managed: false };
        }
        return { ok: true };
      },
    });

    const codeStore = new compiled.CodeWorkspaceStore();
    const bridge = new compiled.CodeLspBridge("tok", editor, codeStore, {
      wsUrl: "ws://127.0.0.1:0/lsp",
      reconnectInitialDelayMs: 20,
      retrySyncDelayMs: 15,
      createWebSocket: () => {
        const sock = new FlakyReconnectSocket();
        const idx = sockets.length;
        sockets.push(sock);
        queueMicrotask(() => {
          sock.onopen?.();
          sock.emitWelcome(`sess-${idx + 1}`);
        });
        return sock as unknown as WebSocket;
      },
    });
    const stopBridge = bridge.start();
    try {
      await Bun.sleep(10);
      await bridge.openFile("src/main.ts");

      // Edit online "a" -> "b" so server holds dirty buffer "b"
      bridge.applyLocalEdits("src/main.ts", [{ text: "b" }], "b");
      await Bun.sleep(10);
      expect(serverDocs.get("src/main.ts")?.dirty).toBe(true);
      expect(serverDocs.get("src/main.ts")?.text).toBe("b");

      // Disconnect and undo offline back to clean "a"
      sockets[0]!.readyState = 3;
      sockets[0]!.onclose?.();
      bridge.applyLocalEdits("src/main.ts", [{ text: "a" }], "a");
      expect(codeStore.tabOf("src/main.ts")?.dirty).toBe(false);
      expect(codeStore.tabOf("src/main.ts")?.text).toBe("a");

      // Reconnect attempt #1: revertDocument returns { ok: false } -> MUST NOT overwrite "a" with "b"!
      await Bun.sleep(45);
      expect(revertAttempt).toBeGreaterThanOrEqual(1);
      expect(codeStore.tabOf("src/main.ts")?.text).toBe("a");
      expect(codeStore.tabOf("src/main.ts")?.savedText).toBe("a");
      expect(codeStore.tabOf("src/main.ts")?.dirty).toBe(false);

      // Scheduled retry attempt #2 throws transient error, attempt #3 succeeds and clears server dirty!
      await Bun.sleep(80);
      expect(revertAttempt).toBeGreaterThanOrEqual(3);
      expect(serverDocs.get("src/main.ts")?.dirty).toBe(false);
      expect(codeStore.tabOf("src/main.ts")?.text).toBe("a");
      expect(codeStore.tabOf("src/main.ts")?.savedText).toBe("a");
      expect(codeStore.tabOf("src/main.ts")?.dirty).toBe(false);
    } finally {
      stopBridge();
    }
  });

  test("[P1-2 Must-Fix #2] saveFile 409 conflict and keepLocalConflict clear savedText so failed retry + undo never clears dirty", async () => {
    const { editor } = makeEditorHarness();
    const codeStore = new compiled.CodeWorkspaceStore();
    let saveCalls = 0;
    globalThis.fetch = (async () => {
      saveCalls += 1;
      if (saveCalls === 1) {
        return new Response(
          JSON.stringify({
            conflict: true,
            diskText: "v_disk",
            baseHash: "h_disk",
          }),
          { status: 409, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("500 simulated save error", { status: 500 });
    }) as unknown as typeof fetch;

    const bridge = new compiled.CodeLspBridge("tok", editor, codeStore, {
      baseOrigin: "http://127.0.0.1:4317",
    });

    codeStore.upsertTab({
      file: "src/main.ts",
      languageId: "typescript",
      text: "v1",
      baseHash: "h1",
      version: 1,
      savedVersion: 1,
      dirty: false,
      readOnly: false,
      access: "rw",
      ownerSessionId: "s1",
      managed: false,
    });

    bridge.applyLocalEdits("src/main.ts", [{ text: "v2" }], "v2");
    expect(codeStore.tabOf("src/main.ts")?.dirty).toBe(true);

    // 1. First save hits 409 conflict -> conflict set AND savedText cleared
    const savedFirst = await bridge.saveFile("src/main.ts");
    expect(savedFirst).toBe(false);
    expect(codeStore.tabOf("src/main.ts")?.conflict).toEqual({
      diskText: "v_disk",
      baseHash: "h_disk",
    });
    expect(codeStore.tabOf("src/main.ts")?.savedText).toBeUndefined();

    // 2. keepLocalConflict clears conflict & updates baseHash, then follow-up save fails with 500
    await bridge.keepLocalConflict("src/main.ts");
    const afterKeepFail = codeStore.tabOf("src/main.ts")!;
    expect(afterKeepFail.conflict).toBeUndefined();
    expect(afterKeepFail.baseHash).toBe("h_disk");
    expect(afterKeepFail.savedText).toBeUndefined();
    expect(afterKeepFail.dirty).toBe(true);

    // 3. User undoes back to stale pre-conflict "v1" -> dirty MUST remain true (disk has "v_disk")!
    bridge.applyLocalEdits("src/main.ts", [{ text: "v1" }], "v1");
    expect(codeStore.tabOf("src/main.ts")?.dirty).toBe(true);
  });

  test("[P1-5] ViewModeSwitch prevents vertical wrapping on narrow viewports while DocumentMenu allows shrinking", () => {
    const { editor } = makeEditorHarness();
    editor.open("scenes/main.scene");
    const codeStore = new compiled.CodeWorkspaceStore();
    const bridge = new compiled.CodeLspBridge("tok", editor, codeStore);

    const html = renderToStaticMarkup(
      createElement(
        compiled.EditorProvider,
        { value: editor },
        createElement(
          compiled.CodeBridgeProvider,
          { value: bridge },
          createElement(
            compiled.TooltipProvider,
            null,
            createElement(compiled.ViewModeSwitch),
            createElement(compiled.DocumentMenu),
          ),
        ),
      ),
    );

    const switchClasses = classTokensOf(html, /<div[^>]*role="tablist"[^>]*>/);
    const switchCss = switchClasses.map((c) => extractRuleBody(compiledCss, c)).join(";");
    expect(switchCss).toContain("flex-shrink:0");

    const tabMatch = /<button[^>]*role="tab"[^>]*>/.exec(html);
    expect(tabMatch).not.toBeNull();
    const tabClasses = /class="([^"]+)"/.exec(tabMatch![0])![1]!.split(/\s+/);
    const tabCss = tabClasses.map((c) => extractRuleBody(compiledCss, c)).join(";");
    expect(tabCss).toContain("flex-shrink:0");
    expect(tabCss).toContain("white-space:nowrap");

    const docBtnMatch = /<button[^>]*aria-haspopup="dialog"[^>]*>/.exec(html);
    expect(docBtnMatch).not.toBeNull();
    const docClasses = /class="([^"]+)"/.exec(docBtnMatch![0])![1]!.split(/\s+/);
    const docCss = docClasses.map((c) => extractRuleBody(compiledCss, c)).join(";");
    expect(docCss).toContain("min-width:0");
    expect(docCss).toContain("flex-shrink:1");
  });

  test("shouldShowComponentsPanel truth table covers visual cold-start, non-entity docs, and code mode", () => {
    expect(compiled.shouldShowComponentsPanel("visual", 1)).toBe(true);
    expect(compiled.shouldShowComponentsPanel("visual", 1, false)).toBe(true);
    expect(compiled.shouldShowComponentsPanel("visual", 1, true)).toBe(true);
    expect(compiled.shouldShowComponentsPanel("visual", 0, true)).toBe(true);
    expect(compiled.shouldShowComponentsPanel("visual", 0, false)).toBe(true);
    expect(compiled.shouldShowComponentsPanel("visual", 0)).toBe(true);
    expect(compiled.shouldShowComponentsPanel("visual", 0, false, false)).toBe(false);
    expect(compiled.shouldShowComponentsPanel("visual", 1, true, false)).toBe(false);
    expect(compiled.shouldShowComponentsPanel("code", 1, false)).toBe(false);
    expect(compiled.shouldShowComponentsPanel("code", 1, true)).toBe(false);
    expect(compiled.shouldShowComponentsPanel("code", 0, true)).toBe(false);
    expect(compiled.shouldShowComponentsPanel("code", 0, false)).toBe(false);
  });

  test("Workspace keeps components inspector open on deselection, respects manual close/fold, and hides in code mode", async () => {
    const { editor } = makeEditorHarness();
    const codeStore = new compiled.CodeWorkspaceStore();
    const bridge = new compiled.CodeLspBridge("tok", editor, codeStore);
    const plugin = await mountDocumentPlugin(editor, bridge);
    const stopCodeLook = codeStore.subscribe(() => editor.workspace.look());
    const stopFollow = editor.workspace.follow();

    try {
      // Cold start on a visual scene shows the Inspector immediately with the empty-selection state.
      editor.open("scenes/main.scene");
      expect(editor.workspace.isOpen("components")).toBe(true);
      expect(
        editor.workspace.state.regions.right.groups.some((g) => g.tabs.includes("components")),
      ).toBe(true);

      // Selecting an entity keeps the right components inspector open.
      editor.select(["hero"]);
      expect(editor.workspace.isOpen("components")).toBe(true);
      expect(
        editor.workspace.state.regions.right.groups.some((g) => g.tabs.includes("components")),
      ).toBe(true);

      // Clearing selection keeps components open (shows EmptyInspector with zero layout jump).
      editor.select([]);
      expect(editor.workspace.isOpen("components")).toBe(true);
      expect(
        editor.workspace.state.regions.right.groups.some((g) => g.tabs.includes("components")),
      ).toBe(true);

      // Switching to code mode hides inspector; returning to visual mode restores it.
      codeStore.setMode("code");
      expect(editor.workspace.isOpen("components")).toBe(false);
      codeStore.setMode("visual");
      expect(editor.workspace.isOpen("components")).toBe(true);

      // Non-scene/prefab documents (e.g. tileset) hide the empty entity Inspector.
      editor.ui.set({ file: "tiles/cave.tileset.json" });
      editor.workspace.look();
      expect(editor.workspace.isOpen("components")).toBe(false);
      editor.open("scenes/main.scene");
      expect(editor.workspace.isOpen("components")).toBe(true);

      // Folding right region keeps it closed across look() calls.
      editor.select(["hero"]);
      expect(editor.workspace.isOpen("components")).toBe(true);
      editor.select([]);
      expect(editor.workspace.isOpen("components")).toBe(true);
      editor.workspace.toggle("right");
      expect(editor.workspace.isOpen("components")).toBe(false);
      editor.workspace.look();
      expect(editor.workspace.isOpen("components")).toBe(false);

      // Expanding right region and closing the panel explicitly keeps it closed across look() calls.
      editor.workspace.expand("right");
      editor.workspace.pin("components", false);
      editor.select(["hero"]);
      expect(editor.workspace.isOpen("components")).toBe(true);
      editor.select([]);
      expect(editor.workspace.isOpen("components")).toBe(true);
      editor.workspace.close("components");
      expect(editor.workspace.isOpen("components")).toBe(false);
      editor.workspace.look();
      expect(editor.workspace.isOpen("components")).toBe(false);
    } finally {
      stopCodeLook();
      stopFollow();
      await plugin.dispose();
    }
  });

  test("Code tab close planners and context menu items separate clean vs dirty tabs and enforce Revert File guards", () => {
    const makeTab = (file: string, dirty: boolean, extra: Partial<CodeTab> = {}): CodeTab => ({
      file,
      languageId: "typescript",
      text: "const x = 1;",
      baseHash: "h1",
      version: 1,
      savedVersion: 1,
      dirty,
      readOnly: false,
      access: "rw",
      ownerSessionId: "s1",
      managed: false,
      migration: { status: "none" },
      ...extra,
    });

    const tabs: readonly CodeTab[] = [
      makeTab("src/a.ts", false),
      makeTab("src/b.ts", true),
      makeTab("src/c.ts", false),
      makeTab("src/d.ts", true),
    ];

    expect(compiled.planCloseOtherTabs(tabs, "src/b.ts")).toEqual({
      cleanToClose: ["src/a.ts", "src/c.ts"],
      dirtyToPrompt: ["src/d.ts"],
    });
    expect(compiled.planCloseTabsToRight(tabs, "src/b.ts")).toEqual({
      cleanToClose: ["src/c.ts"],
      dirtyToPrompt: ["src/d.ts"],
    });
    expect(compiled.planCloseSavedTabs(tabs)).toEqual(["src/a.ts", "src/c.ts"]);

    const cleanMenu = compiled.buildCodeTabMenuItems({
      tab: tabs[0]!,
      index: 0,
      tabs,
      onClose: () => {},
      onCloseOthers: () => {},
      onCloseRight: () => {},
      onCloseSaved: () => {},
      onRevertFile: () => {},
      onRevealInFiles: () => {},
    });
    expect(cleanMenu.closeActions.map((a) => a.title)).toEqual([
      "Close",
      "Close Others",
      "Close to the Right",
      "Close Saved",
    ]);
    expect(cleanMenu.fileActions.map((a) => a.title)).toEqual(["Revert File", "Reveal in Files"]);
    expect(cleanMenu.fileActions.find((a) => a.id === "tab.revertFile")?.disabled).toBe(true);

    const dirtyMenu = compiled.buildCodeTabMenuItems({
      tab: tabs[1]!,
      index: 1,
      tabs,
      onClose: () => {},
      onCloseOthers: () => {},
      onCloseRight: () => {},
      onCloseSaved: () => {},
      onRevertFile: () => {},
      onRevealInFiles: () => {},
    });
    expect(dirtyMenu.fileActions.find((a) => a.id === "tab.revertFile")?.disabled).toBe(false);
  });

  test("[P2-C Part B] CodeLspBridge.openFile updates focusSeq on explicit jumps only, and CodeWorkspace focuses Monaco & manages transient reveal flash cleanly", async () => {
    const codeDir = import.meta.dir;
    const clientDir = dirname(codeDir);
    const uiDir = join(dirname(clientDir), "ui");

    // 1. Verify CodeLspBridge.openFile focusSeq semantics.
    const { editor } = makeEditorHarness({
      servicePost: async (path, body) => {
        if (path === "/_editor/code/read") {
          const file = (body as { readonly file: string }).file;
          return {
            text: `// ${file}\nline2\nline3\nline4\n`,
            baseHash: `h-${file}`,
            readOnly: false,
            managed: false,
          };
        }
        return { ok: true };
      },
    });
    const codeStore = new compiled.CodeWorkspaceStore();
    const bridge = new compiled.CodeLspBridge("tok", editor, codeStore);

    // Background open with activate: false or switchMode: false must NOT set focusSeq.
    await bridge.openFile("src/bg.ts", { activate: false, switchMode: false });
    expect(codeStore.tabOf("src/bg.ts")?.focusSeq).toBeUndefined();
    await bridge.openFile("src/bg2.ts", { switchMode: false });
    expect(codeStore.tabOf("src/bg2.ts")?.focusSeq).toBeUndefined();

    // Explicit open sets focusSeq; opening same file again without line increments focusSeq;
    // clicking same diagnostic twice increments both pendingReveal.seq and focusSeq.
    await bridge.openFile("src/a.ts", { line: 2, column: 1 });
    const seq1 = codeStore.tabOf("src/a.ts")?.focusSeq;
    const rev1 = codeStore.tabOf("src/a.ts")?.pendingReveal?.seq;
    expect(seq1).toBe(1);
    expect(rev1).toBe(1);

    await bridge.openFile("src/a.ts", { line: 2, column: 1 });
    const seq2 = codeStore.tabOf("src/a.ts")?.focusSeq;
    const rev2 = codeStore.tabOf("src/a.ts")?.pendingReveal?.seq;
    expect(seq2).toBe(2);
    expect(rev2).toBe(2);

    await bridge.openFile("src/a.ts");
    const seq3 = codeStore.tabOf("src/a.ts")?.focusSeq;
    expect(seq3).toBe(3);

    // 2. Verify CodeWorkspace Monaco focus + transient reveal flash decoration + reduced-motion CSS + cleanups.
    expect(compiledCss).toContain("@media (prefers-reduced-motion: reduce)");

    const wsTempDir = await mkdtemp(join(tmpdir(), "takten-cw-flash-"));
    const wsEntry = join(wsTempDir, "entry.ts");
    await Bun.write(
      wsEntry,
      `
export { CodeWorkspace } from ${JSON.stringify(join(codeDir, "CodeWorkspace.tsx"))};
export { CodeBridgeProvider } from ${JSON.stringify(join(codeDir, "context.ts"))};
export { CodeLspBridge } from ${JSON.stringify(join(codeDir, "lspBridge.ts"))};
export { CodeWorkspaceStore } from ${JSON.stringify(join(codeDir, "store.ts"))};
export { EditorProvider } from ${JSON.stringify(join(clientDir, "hooks.ts"))};
export { EditorService } from ${JSON.stringify(join(clientDir, "editor.ts"))};
export { TooltipProvider } from ${JSON.stringify(join(uiDir, "index.ts"))};
`,
    );

    const flashTestStyles = editorStyles();
    let mockMode: "collection" | "delta" | "headless" = "collection";
    let focusCalls = 0;
    let clearCalls = 0;
    const setPositionLines: number[] = [];
    let deltaCalls: Array<{ readonly oldIds: readonly string[]; readonly nextCount: number }> = [];
    const activeDecorations: Array<{ readonly range: unknown; readonly options: unknown }> = [];

    const mockMonacoPlugin: import("bun").BunPlugin = {
      name: "mock-monaco-loader",
      setup(build) {
        build.onLoad({ filter: /[\\/]monacoLoader\.ts$/ }, () => ({
          contents: `
export function syncMonacoTheme() {}
export async function configureContentJsonSchemas() {}
export async function loadMonaco() {
  return globalThis.__testMonacoFactory();
}
`,
          loader: "ts",
        }));
      },
    };
    const resolveExt: import("bun").BunPlugin = {
      name: "resolve-cw-flash-externals",
      setup(build) {
        build.onResolve(
          {
            filter:
              /^(?:effect(?:\/.*)?|@takten\/.*|react(?:-dom)?(?:\/.*)?|@base-ui\/react(?:\/.*)?|@tanstack\/.*)$/,
          },
          (args) => ({
            path: Bun.resolveSync(args.path, clientDir),
            external: true,
          }),
        );
      },
    };
    const built = await Bun.build({
      entrypoints: [wsEntry],
      outdir: wsTempDir,
      naming: "bundle.mjs",
      target: "bun",
      plugins: [mockMonacoPlugin, resolveExt, flashTestStyles.plugin],
    });
    if (!built.success) throw new Error(built.logs.map((l) => l.message).join("\n"));
    const outFile = built.outputs.find((o) => o.kind === "entry-point")!.path;

    const prevStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    const prevSession = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      writable: true,
      value: makeStorage(),
    });
    Object.defineProperty(globalThis, "sessionStorage", {
      configurable: true,
      writable: true,
      value: makeStorage(),
    });
    const dom = installTestDom();
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    const pendingFlashTimers = new Map<number, () => void>();
    let nextTimerId = 1;
    let activeFlashTimerCount = 0;

    (globalThis as Record<string, unknown>).__testMonacoFactory = () => {
      const models = new Map<string, Record<string, unknown>>();
      return {
        Uri: {
          from({
            scheme = "takten-code",
            authority = "",
            path,
          }: {
            scheme?: string;
            authority?: string;
            path: string;
          }) {
            return { scheme, authority, path };
          },
        },
        languages: {
          CompletionItemKind: {},
          SymbolKind: {},
          registerLinkProvider: () => ({ dispose() {} }),
          registerCompletionItemProvider: () => ({ dispose() {} }),
          registerHoverProvider: () => ({ dispose() {} }),
          registerDefinitionProvider: () => ({ dispose() {} }),
          registerTypeDefinitionProvider: () => ({ dispose() {} }),
          registerReferenceProvider: () => ({ dispose() {} }),
          registerDocumentSymbolProvider: () => ({ dispose() {} }),
          registerRenameProvider: () => ({ dispose() {} }),
          registerSignatureHelpProvider: () => ({ dispose() {} }),
        },
        editor: {
          MarkerSeverity: { Error: 8, Warning: 4, Info: 2, Hint: 1 },
          CursorChangeReason: { Explicit: 3 },
          registerCommand: () => ({ dispose() {} }),
          registerEditorOpener: () => ({ dispose() {} }),
          registerLinkOpener: () => ({ dispose() {} }),
          setModelMarkers() {},
          getEditors: () => [],
          getModel(uri: { path: string }) {
            return models.get(uri.path) ?? null;
          },
          getModels() {
            return [...models.values()];
          },
          createModel(text: string, _lang: string, uri: { path: string }) {
            let val = text;
            const m = {
              uri,
              disposed: false,
              getValue: () => val,
              setValue(next: string) {
                val = next;
              },
              getLineCount: () => val.split("\n").length,
              getFullModelRange: () => ({
                startLineNumber: 1,
                startColumn: 1,
                endLineNumber: 1,
                endColumn: 1,
              }),
              onDidChangeContent: () => ({ dispose() {} }),
              isDisposed: () => m.disposed,
              dispose() {
                m.disposed = true;
                models.delete(uri.path);
              },
            };
            models.set(uri.path, m);
            return m;
          },
          create() {
            let currentModel: Record<string, unknown> | null = null;
            const ed: Record<string, unknown> = {
              getModel: () => currentModel,
              setModel: (m: Record<string, unknown> | null) => {
                currentModel = m;
              },
              updateOptions() {},
              layout() {},
              revealPositionInCenter() {},
              setPosition(pos: { readonly lineNumber: number }) {
                setPositionLines.push(pos.lineNumber);
              },
              focus() {
                focusCalls++;
              },
              dispose() {},
            };
            if (mockMode === "collection") {
              ed.createDecorationsCollection = (
                decs: ReadonlyArray<{ readonly range: unknown; readonly options: unknown }>,
              ) => {
                activeDecorations.push(...decs);
                return {
                  clear() {
                    clearCalls++;
                    activeDecorations.length = 0;
                  },
                };
              };
            } else if (mockMode === "delta") {
              ed.deltaDecorations = (
                oldIds: readonly string[],
                next: ReadonlyArray<{ readonly range: unknown; readonly options: unknown }>,
              ) => {
                deltaCalls.push({ oldIds, nextCount: next.length });
                return next.length > 0 ? ["dec-1"] : [];
              };
            }
            return ed;
          },
        },
      };
    };

    try {
      const wsMods = (await import(outFile)) as {
        readonly CodeWorkspace: typeof import("./CodeWorkspace").CodeWorkspace;
        readonly CodeBridgeProvider: typeof CodeBridgeProviderType;
        readonly CodeLspBridge: typeof CodeLspBridgeType;
        readonly CodeWorkspaceStore: typeof CodeWorkspaceStoreType;
        readonly EditorProvider: typeof EditorProviderType;
        readonly EditorService: typeof EditorService;
        readonly TooltipProvider: typeof TooltipProviderType;
      };
      const readCalls: string[] = [];
      const { editor: wsEditor } = makeEditorHarness({
        servicePost: async (path, body) => {
          if (path === "/_editor/code/read") {
            const file = (body as { readonly file: string }).file;
            readCalls.push(file);
            if (file.startsWith("assets/bin-")) {
              return {
                text: "",
                binary: true,
                bytes: 256,
                baseHash: `h-${file}`,
                readOnly: true,
                managed: false,
              };
            }
            if (file.endsWith(".clip.json")) {
              return {
                text: `${JSON.stringify({ duration: 0.2, rate: 60, loop: false, tracks: {} }, null, 2)}\n`,
                baseHash: `h-${file}`,
                readOnly: false,
                managed: false,
              };
            }
            return {
              text: "line1\nline2\nline3\nline4\nline5\n",
              baseHash: `h-${file}`,
              readOnly: false,
              managed: false,
            };
          }
          return { ok: true };
        },
      });
      const wsStore = new wsMods.CodeWorkspaceStore();
      const wsBridge = new wsMods.CodeLspBridge("tok", wsEditor, wsStore);
      const host = dom.doc.createElement("div");
      dom.doc.body.appendChild(host);
      const root = createRootFn(host as unknown as Element);

      globalThis.setTimeout = ((fn: () => void, ms?: number) => {
        if (ms === 1200) {
          const id = nextTimerId++;
          activeFlashTimerCount++;
          pendingFlashTimers.set(id, () => {
            pendingFlashTimers.delete(id);
            activeFlashTimerCount--;
            fn();
          });
          return id as unknown as ReturnType<typeof setTimeout>;
        }
        return origSetTimeout(fn, ms);
      }) as typeof setTimeout;
      globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
        const num = id as unknown as number;
        if (pendingFlashTimers.delete(num)) {
          activeFlashTimerCount--;
          return;
        }
        origClearTimeout(id);
      }) as typeof clearTimeout;

      const renderWs = (hidden: boolean) =>
        act(async () => {
          root.render(
            createElement(
              wsMods.TooltipProvider,
              null,
              createElement(
                wsMods.EditorProvider,
                { value: wsEditor },
                createElement(
                  wsMods.CodeBridgeProvider,
                  { value: wsBridge },
                  createElement(wsMods.CodeWorkspace, { scheme: "dark", hidden }),
                ),
              ),
            ),
          );
          await new Promise((r) => origSetTimeout(r, 0));
        });

      await wsBridge.openFile("src/one.ts", { line: 3, column: 2 });
      await renderWs(false);
      await act(async () => {
        await new Promise((r) => origSetTimeout(r, 10));
      });
      expect(focusCalls).toBe(1);
      expect(activeDecorations).toHaveLength(1);
      expect((activeDecorations[0]!.range as { startLineNumber: number }).startLineNumber).toBe(3);
      expect(activeFlashTimerCount).toBe(1);

      // Re-open same file WITHOUT line -> focuses Monaco again cleanly.
      await act(async () => {
        await wsBridge.openFile("src/one.ts");
        await new Promise((r) => origSetTimeout(r, 10));
      });
      expect(focusCalls).toBe(2);

      // Re-reveal new line -> clears prior decoration and timer before applying new flash.
      await act(async () => {
        await wsBridge.openFile("src/one.ts", { line: 4, column: 1 });
        await new Promise((r) => origSetTimeout(r, 10));
      });
      expect(focusCalls).toBe(3);
      expect(clearCalls).toBe(1);
      expect(activeDecorations).toHaveLength(1);
      expect((activeDecorations[0]!.range as { startLineNumber: number }).startLineNumber).toBe(4);
      expect(activeFlashTimerCount).toBe(1);

      // Firing the 1.2s timer cleans up the decoration cleanly.
      const [timerCb] = [...pendingFlashTimers.values()];
      await act(async () => {
        timerCb?.();
      });
      expect(clearCalls).toBe(2);
      expect(activeDecorations).toHaveLength(0);
      expect(activeFlashTimerCount).toBe(0);

      // Hiding workspace during active flash clears decoration and cancels timer immediately.
      await act(async () => {
        await wsBridge.openFile("src/one.ts", { line: 2, column: 1 });
        await new Promise((r) => origSetTimeout(r, 10));
      });
      expect(activeDecorations).toHaveLength(1);
      expect(activeFlashTimerCount).toBe(1);
      await renderWs(true);
      expect(activeDecorations).toHaveLength(0);
      expect(activeFlashTimerCount).toBe(0);

      // Switching tabs clears prior flash; unmount also cleans up active flash & timer.
      await renderWs(false);
      await act(async () => {
        await wsBridge.openFile("src/one.ts", { line: 2, column: 1 });
        await new Promise((r) => origSetTimeout(r, 10));
      });
      expect(activeFlashTimerCount).toBe(1);
      await act(async () => {
        await wsBridge.openFile("src/two.ts");
        await new Promise((r) => origSetTimeout(r, 10));
      });
      expect(activeDecorations).toHaveLength(0);
      expect(activeFlashTimerCount).toBe(0);

      // MF-3: Lined open with switchMode: false or activate: false updates caret/reveal without stealing Monaco focus.
      const focusBeforeQuiet = focusCalls;
      await act(async () => {
        await wsBridge.openFile("src/two.ts", { line: 4, column: 1, switchMode: false });
        await new Promise((r) => origSetTimeout(r, 10));
      });
      expect(setPositionLines.at(-1)).toBe(4);
      expect(focusCalls).toBe(focusBeforeQuiet);

      await act(async () => {
        await wsBridge.openFile("src/two.ts", { line: 2, column: 1, activate: false });
        await new Promise((r) => origSetTimeout(r, 10));
      });
      expect(setPositionLines.at(-1)).toBe(2);
      expect(focusCalls).toBe(focusBeforeQuiet);

      await act(async () => {
        await wsBridge.openFile("src/inactive-bg.ts", { line: 3, column: 1, activate: false });
        wsStore.setActiveFile("src/inactive-bg.ts");
        await new Promise((r) => origSetTimeout(r, 10));
      });
      expect(wsStore.state.activeFile).toBe("src/inactive-bg.ts");
      expect(setPositionLines.at(-1)).toBe(3);
      expect(focusCalls).toBe(focusBeforeQuiet);

      await renderWs(true);
      await act(async () => {
        await wsBridge.openFile("src/hidden-bg.ts", { line: 5, column: 1, switchMode: false });
        await new Promise((r) => origSetTimeout(r, 10));
      });
      await renderWs(false);
      expect(wsStore.state.activeFile).toBe("src/hidden-bg.ts");
      expect(setPositionLines.at(-1)).toBe(5);
      expect(focusCalls).toBe(focusBeforeQuiet);

      await act(async () => {
        await wsBridge.openFile("src/two.ts", { line: 5, column: 1 });
        await new Promise((r) => origSetTimeout(r, 10));
      });
      expect(activeFlashTimerCount).toBe(1);
      await act(async () => {
        root.unmount();
      });
      expect(activeDecorations).toHaveLength(0);
      expect(activeFlashTimerCount).toBe(0);

      // Verify deltaDecorations fallback and headless mock without decoration APIs.
      mockMode = "delta";
      deltaCalls = [];
      const host2 = dom.doc.createElement("div");
      dom.doc.body.appendChild(host2);
      const root2 = createRootFn(host2 as unknown as Element);
      await act(async () => {
        root2.render(
          createElement(
            wsMods.TooltipProvider,
            null,
            createElement(
              wsMods.EditorProvider,
              { value: wsEditor },
              createElement(
                wsMods.CodeBridgeProvider,
                { value: wsBridge },
                createElement(wsMods.CodeWorkspace, { scheme: "dark", hidden: false }),
              ),
            ),
          ),
        );
        await new Promise((r) => origSetTimeout(r, 10));
      });
      await act(async () => {
        await wsBridge.openFile("src/two.ts", { line: 3, column: 1 });
        await new Promise((r) => origSetTimeout(r, 10));
      });
      expect(deltaCalls.some((c) => c.nextCount === 1)).toBe(true);
      await act(async () => {
        root2.unmount();
      });
      expect(deltaCalls.some((c) => c.oldIds.includes("dec-1") && c.nextCount === 0)).toBe(true);

      mockMode = "headless";
      const host3 = dom.doc.createElement("div");
      dom.doc.body.appendChild(host3);
      const root3 = createRootFn(host3 as unknown as Element);
      await act(async () => {
        root3.render(
          createElement(
            wsMods.TooltipProvider,
            null,
            createElement(
              wsMods.EditorProvider,
              { value: wsEditor },
              createElement(
                wsMods.CodeBridgeProvider,
                { value: wsBridge },
                createElement(wsMods.CodeWorkspace, { scheme: "dark", hidden: false }),
              ),
            ),
          ),
        );
        await new Promise((r) => origSetTimeout(r, 10));
      });
      await act(async () => {
        await wsBridge.openFile("src/two.ts", { line: 1, column: 1 });
        await new Promise((r) => origSetTimeout(r, 10));
      });
      await act(async () => {
        root3.unmount();
      });

      // B-13 & B-12c: CodeWorkspace renders image/audio/font viewers for binary files and Open in Animation for .clip.json
      const shownPanels: string[] = [];
      wsEditor.showPanel = (id) => {
        shownPanels.push(id);
      };
      const host4 = dom.doc.createElement("div");
      dom.doc.body.appendChild(host4);
      const root4 = createRootFn(host4 as unknown as Element);
      const origAudio = globalThis.Audio;
      const origAudioContext = (globalThis as { AudioContext?: unknown }).AudioContext;
      const origFetch = globalThis.fetch;
      const origFontFace = (globalThis as { FontFace?: unknown }).FontFace;
      const origFonts = (dom.doc as { fonts?: unknown }).fonts;
      let audioPlayCount = 0;
      let audioPauseCount = 0;
      const loadedFaces = new Set<unknown>();
      globalThis.Audio = class {
        preload = "";
        currentTime = 0;
        duration = 1;
        play() {
          audioPlayCount++;
          return Promise.resolve();
        }
        pause() {
          audioPauseCount++;
        }
      } as unknown as typeof Audio;
      globalThis.fetch = (async () =>
        new Response(new ArrayBuffer(0), { status: 404 })) as unknown as typeof fetch;
      (globalThis as { FontFace?: unknown }).FontFace = class {
        loaded = Promise.resolve(this);
        load() {
          return this.loaded;
        }
      };
      (dom.doc as { fonts?: unknown }).fonts = {
        add(face: unknown) {
          loadedFaces.add(face);
        },
        delete(face: unknown) {
          loadedFaces.delete(face);
        },
      };
      const renderBinaryWs = (hidden: boolean) =>
        act(async () => {
          root4.render(
            createElement(
              wsMods.TooltipProvider,
              null,
              createElement(
                wsMods.EditorProvider,
                { value: wsEditor },
                createElement(
                  wsMods.CodeBridgeProvider,
                  { value: wsBridge },
                  createElement(wsMods.CodeWorkspace, { scheme: "dark", hidden }),
                ),
              ),
            ),
          );
          await new Promise((r) => origSetTimeout(r, 10));
        });
      try {
        await renderBinaryWs(false);

        await act(async () => {
          await wsBridge.openFile("assets/bin-hero.png");
          await new Promise((r) => origSetTimeout(r, 10));
        });
        expect(host4.querySelector('[data-binary-viewer="image"]')).not.toBeNull();
        expect(host4.textContent).not.toContain("Text editing is unavailable");

        await act(async () => {
          await wsBridge.openFile("assets/bin-sfx.mp3");
          await new Promise((r) => origSetTimeout(r, 10));
        });
        expect(host4.querySelector('[data-binary-viewer="audio"]')).not.toBeNull();
        const playBtn = host4.querySelector('button[aria-label="Play audio preview"]')!;
        await act(async () => {
          playBtn.click();
          await Promise.resolve();
        });
        expect(audioPlayCount).toBeGreaterThanOrEqual(1);
        const pausesBeforeHide = audioPauseCount;

        // Binary media outside public/assets/ previews via /_editor/code/raw without hitting /_editor/code/read
        const fetchedUrls: string[] = [];
        globalThis.fetch = (async (input: string | URL | Request) => {
          fetchedUrls.push(String(input));
          return new Response(new ArrayBuffer(0), { status: 404 });
        }) as unknown as typeof fetch;
        (globalThis as { AudioContext?: unknown }).AudioContext = class {
          decodeAudioData() {
            return Promise.resolve({ numberOfChannels: 0, duration: 0 });
          }
          close() {
            return Promise.resolve();
          }
        };
        const rawReadCallsBefore = readCalls.length;
        await act(async () => {
          await wsBridge.openFile("art/raw/audio/previews/large-track.mp3");
          await new Promise((r) => origSetTimeout(r, 10));
        });
        expect(host4.querySelector('[data-binary-viewer="audio"]')).not.toBeNull();
        expect(host4.textContent).toContain("large-track.mp3");
        expect(fetchedUrls).toContain(
          "/_editor/code/raw?file=art%2Fraw%2Faudio%2Fpreviews%2Flarge-track.mp3",
        );
        expect(readCalls.length).toBe(rawReadCallsBefore);

        // Switching Code -> Scene mode (hidden=true) unmounts BinaryFileViewer and pauses active audio
        await renderBinaryWs(true);
        expect(host4.querySelector('[data-binary-viewer="audio"]')).toBeNull();
        expect(audioPauseCount).toBeGreaterThan(pausesBeforeHide);

        await renderBinaryWs(false);
        await act(async () => {
          await wsBridge.openFile("assets/bin-ui.woff2");
          await new Promise((r) => origSetTimeout(r, 10));
        });
        expect(host4.querySelector('[data-binary-viewer="font"]')).not.toBeNull();
        expect(host4.querySelector("[data-font-preview]")?.textContent).toContain("AaBbCc");
        expect(loadedFaces.size).toBe(1);

        // Switching Code -> Scene mode (hidden=true) also unmounts FontSpecimenPreview and unregisters FontFace
        await renderBinaryWs(true);
        expect(host4.querySelector('[data-binary-viewer="font"]')).toBeNull();
        expect(loadedFaces.size).toBe(0);

        await renderBinaryWs(false);
        await act(async () => {
          await wsBridge.openFile("assets/strike.clip.json");
          await new Promise((r) => origSetTimeout(r, 10));
        });
        const openInAnimBtn = host4
          .querySelectorAll("button")
          .find((b) => b.textContent.includes(t.animation.openInAnimation));
        expect(openInAnimBtn).toBeDefined();
        await act(async () => {
          openInAnimBtn!.click();
        });
        expect(shownPanels).toContain("animation");
      } finally {
        globalThis.Audio = origAudio;
        if (origAudioContext === undefined) {
          Reflect.deleteProperty(globalThis as Record<string, unknown>, "AudioContext");
        } else {
          (globalThis as { AudioContext?: unknown }).AudioContext = origAudioContext;
        }
        globalThis.fetch = origFetch;
        if (origFontFace === undefined) {
          Reflect.deleteProperty(globalThis as Record<string, unknown>, "FontFace");
        } else {
          (globalThis as { FontFace?: unknown }).FontFace = origFontFace;
        }
        if (origFonts === undefined) {
          Reflect.deleteProperty(dom.doc as unknown as Record<string, unknown>, "fonts");
        } else {
          (dom.doc as { fonts?: unknown }).fonts = origFonts;
        }
        await act(async () => {
          root4.unmount();
        });
      }
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
      Reflect.deleteProperty(globalThis as Record<string, unknown>, "__testMonacoFactory");
      dom.cleanup();
      if (prevStorage) Object.defineProperty(globalThis, "localStorage", prevStorage);
      else Reflect.deleteProperty(globalThis, "localStorage");
      if (prevSession) Object.defineProperty(globalThis, "sessionStorage", prevSession);
      else Reflect.deleteProperty(globalThis, "sessionStorage");
      await rm(wsTempDir, { recursive: true, force: true });
    }
  });

  test("openFile cancels cleanly via AbortSignal before resolve and commits when uncancelled", async () => {
    let pending = null as {
      resolve: (text: string) => void;
      signal: AbortSignal | undefined;
    } | null;
    let holdNext = false;
    const { editor } = makeEditorHarness({
      servicePost: async (path, body, signal) => {
        if (path !== "/_editor/code/read") return { ok: true };
        const file = (body as { readonly file: string }).file;
        if (file === "src/other.ts" && holdNext) {
          holdNext = false;
          const text = await new Promise<string>((resolve) => {
            pending = { resolve, signal };
          });
          return { text, baseHash: `h:${text}`, readOnly: false, managed: false };
        }
        return {
          text: `// initial ${file}\n`,
          baseHash: `h:${file}`,
          readOnly: false,
          managed: false,
        };
      },
    });
    const codeStore = new compiled.CodeWorkspaceStore();
    const bridge = new compiled.CodeLspBridge("tok", editor, codeStore);
    const navEvents: string[] = [];
    bridge.setNavigationHooks({
      captureBeforeNavigation() {
        navEvents.push("capture");
      },
      captureCodeOrigin() {},
      onCodeFileOpened(file, opts) {
        navEvents.push(`opened:${file}:${opts?.line ?? ""}:${opts?.column ?? ""}`);
      },
      onCodeDiffOpened() {},
      onPathsRenamed() {},
      onPathsDeleted() {},
    });

    await bridge.openFile("src/other.ts", { activate: false, switchMode: false });
    await bridge.openFile("src/main.ts");
    codeStore.setMode("visual");
    navEvents.length = 0;

    holdNext = true;
    const acAborted = new AbortController();
    const abortedOpen = bridge.openFile("src/other.ts", {
      line: 22,
      column: 3,
      signal: acAborted.signal,
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(pending?.signal).toBe(acAborted.signal);
    acAborted.abort();
    pending?.resolve("// late stale text\n");
    await abortedOpen;

    expect(codeStore.state.activeFile).toBe("src/main.ts");
    expect(codeStore.state.mode).toBe("visual");
    expect(codeStore.tabOf("src/other.ts")?.text).toBe("// initial src/other.ts\n");
    expect(navEvents).toEqual([]);

    holdNext = true;
    const acOk = new AbortController();
    const okOpen = bridge.openFile("src/other.ts", { line: 22, column: 3, signal: acOk.signal });
    await new Promise((r) => setTimeout(r, 0));
    pending?.resolve("// refreshed src/other.ts\n");
    await okOpen;

    expect(codeStore.state.activeFile).toBe("src/other.ts");
    expect(codeStore.state.mode).toBe("code");
    expect(codeStore.tabOf("src/other.ts")?.text).toBe("// refreshed src/other.ts\n");
    expect(codeStore.tabOf("src/other.ts")?.pendingReveal).toMatchObject({ line: 22, column: 3 });
    expect(navEvents).toEqual(["capture", "opened:src/other.ts:22:3"]);
  });

  test("closed or replaced tab stays closed/unpatched and skips stale openDocument RPCs when read resolves late", async () => {
    const heldReads: Array<(text: string) => void> = [];
    let holdNextOtherRead = false;
    const wsCalls: Array<{ readonly type: string; readonly file: string }> = [];

    class ConnectedRefreshSocket {
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: ((err: unknown) => void) | null = null;

      emitWelcome() {
        queueMicrotask(() => {
          this.onmessage?.({
            data: JSON.stringify({
              type: "event",
              event: "welcome",
              payload: { lspGeneration: 1, docs: [] },
            }),
          });
        });
      }

      send(raw: string) {
        const frame = JSON.parse(raw) as Record<string, unknown>;
        const reqId = String(frame["reqId"] ?? "");
        const type = String(frame["type"] ?? "");
        const file = typeof frame["file"] === "string" ? frame["file"] : "";
        wsCalls.push({ type, file });
        queueMicrotask(() => {
          this.onmessage?.({
            data: JSON.stringify(
              type === "openDocument"
                ? {
                    type: "response",
                    reqId,
                    ok: true,
                    result: {
                      file,
                      serverVersion: 1,
                      lspGeneration: 1,
                      text: `// ws ${file}\n`,
                      baseHash: `h:ws:${file}`,
                      dirty: false,
                      access: "rw",
                      ownerSessionId: "sess-1",
                      managed: false,
                    },
                  }
                : { type: "response", reqId, ok: true, result: { ok: true } },
            ),
          });
        });
      }

      close() {
        this.readyState = 3;
      }
    }

    const { editor } = makeEditorHarness({
      servicePost: async (path, body) => {
        if (path !== "/_editor/code/read") return { ok: true };
        const file = (body as { readonly file: string }).file;
        if (file === "src/other.ts" && holdNextOtherRead) {
          holdNextOtherRead = false;
          const text = await new Promise<string>((resolve) => {
            heldReads.push(resolve);
          });
          return { text, baseHash: `h:${text}`, readOnly: false, managed: false };
        }
        return {
          text: `// ws ${file}\n`,
          baseHash: `h:ws:${file}`,
          readOnly: false,
          managed: false,
        };
      },
    });

    const codeStore = new compiled.CodeWorkspaceStore();
    const bridge = new compiled.CodeLspBridge("tok", editor, codeStore, {
      wsUrl: "ws://127.0.0.1:0/lsp",
      createWebSocket: () => {
        const sock = new ConnectedRefreshSocket();
        queueMicrotask(() => {
          sock.onopen?.();
          sock.emitWelcome();
        });
        return sock as unknown as WebSocket;
      },
    });
    const navEvents: string[] = [];
    bridge.setNavigationHooks({
      captureBeforeNavigation() {
        navEvents.push("capture");
      },
      captureCodeOrigin() {},
      onCodeFileOpened(file) {
        navEvents.push(`opened:${file}`);
      },
      onCodeDiffOpened() {},
      onPathsRenamed() {},
      onPathsDeleted() {},
    });

    const diffStub = {
      file: "src/main.ts",
      mode: "working-vs-staged" as const,
      languageId: "typescript",
      originalLabel: "Index",
      modifiedLabel: "Working",
      originalText: "old",
      modifiedText: "new",
      originalBinary: false,
      modifiedBinary: false,
      truncated: false,
    };

    const stopBridge = bridge.start();
    try {
      await Bun.sleep(10);

      // 1. Closing a clean tab while HTTP read is pending keeps it closed and sends zero openDocument RPCs.
      await bridge.openFile("src/other.ts", { activate: false, switchMode: false });
      await bridge.openFile("src/main.ts");
      codeStore.setActiveDiff(diffStub);
      codeStore.setMode("visual");
      wsCalls.length = 0;
      navEvents.length = 0;

      holdNextOtherRead = true;
      const pendingClosed = bridge.openFile("src/other.ts", {
        line: 15,
        column: 1,
        signal: new AbortController().signal,
      });
      await new Promise((r) => setTimeout(r, 0));
      await bridge.closeTab("src/other.ts");
      wsCalls.length = 0;

      heldReads.shift()!("// stale close payload\n");
      await pendingClosed;
      await Bun.sleep(10);

      expect(
        wsCalls.filter((c) => c.type === "openDocument" && c.file === "src/other.ts"),
      ).toHaveLength(0);
      expect(codeStore.tabOf("src/other.ts")).toBeUndefined();
      expect(codeStore.state.activeFile).toBe("src/main.ts");
      expect(codeStore.state.activeDiff?.file).toBe("src/main.ts");
      expect(codeStore.state.mode).toBe("visual");
      expect(navEvents).toEqual([]);

      // 2. Closing and reopening while HTTP read is pending preserves replacement tab without stale activation.
      await bridge.openFile("src/other.ts", { activate: false, switchMode: false });
      await bridge.openFile("src/main.ts");
      codeStore.setActiveDiff(diffStub);
      codeStore.setMode("visual");
      wsCalls.length = 0;
      navEvents.length = 0;

      holdNextOtherRead = true;
      const pendingReplaced = bridge.openFile("src/other.ts", {
        line: 22,
        column: 1,
        signal: new AbortController().signal,
      });
      await new Promise((r) => setTimeout(r, 0));
      await bridge.closeTab("src/other.ts");
      await bridge.openFile("src/other.ts", { activate: false, switchMode: false });
      wsCalls.length = 0;

      heldReads.shift()!("// stale replace payload\n");
      await pendingReplaced;
      await Bun.sleep(10);

      expect(
        wsCalls.filter((c) => c.type === "openDocument" && c.file === "src/other.ts"),
      ).toHaveLength(0);
      expect(codeStore.tabOf("src/other.ts")?.text).toBe("// ws src/other.ts\n");
      expect(codeStore.state.activeFile).toBe("src/main.ts");
      expect(codeStore.state.activeDiff?.file).toBe("src/main.ts");
      expect(codeStore.state.mode).toBe("visual");
      expect(navEvents).toEqual([]);
    } finally {
      stopBridge();
    }
  });

  test("Browser interaction: CodeWorkspace preserves Monaco state across hidden mode switches, supports Save and Close / context menu / diff Escape, QuickOpen Alt+Enter, and ShortcutGuide", async () => {
    const codeDir = import.meta.dir;
    const clientDir = dirname(codeDir);
    const editorSrcDir = dirname(clientDir);
    const browserDir = join(compiledDir, "browser-107");
    const entry = join(compiledDir, "browser-107-entry.tsx");

    await Bun.write(
      entry,
      `
import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { ComponentRegistry, parseDocument } from "@takten/scene";
import { NoticeList, TooltipProvider } from ${JSON.stringify(join(editorSrcDir, "ui/index.ts"))};
import { EditorProvider } from ${JSON.stringify(join(clientDir, "hooks.ts"))};
import { registerInternalCodeOpener } from ${JSON.stringify(join(clientDir, "codeIntel.ts"))};
import { EditorService } from ${JSON.stringify(join(clientDir, "editor.ts"))};
import { CodeBridgeProvider } from ${JSON.stringify(join(codeDir, "context.ts"))};
import { CodeWorkspace } from ${JSON.stringify(join(codeDir, "CodeWorkspace.tsx"))};
import { CodeLspBridge } from ${JSON.stringify(join(codeDir, "lspBridge.ts"))};
import { FilesPanel } from ${JSON.stringify(join(codeDir, "FilesPanel.tsx"))};
import { CommandDialog, createCommandDialogStore } from ${JSON.stringify(join(clientDir, "commandDialog/index.ts"))};
import { CodeWorkspaceStore } from ${JSON.stringify(join(codeDir, "store.ts"))};
import { createShortcutGuide, ShortcutGuide } from ${JSON.stringify(join(clientDir, "shortcutGuide.tsx"))};
import { Store } from ${JSON.stringify(join(clientDir, "store.ts"))};

const registry = new ComponentRegistry();
const sceneDoc = parseDocument(JSON.stringify({ entities: { root: {} } }), "scenes/main.scene", registry);
const connectionStore = new Store({
  connection: "open",
  source: "user:test",
  documents: new Map([["scenes/main.scene", sceneDoc]]),
  assets: ["assets/hero.png"],
  data: new Map(),
  startScene: "scenes/main.scene",
  assetsFolder: "assets",
  catalog: { commands: [], definitions: {}, components: {}, presets: [] },
  status: { unsaved: [], conflicts: [], diskProblems: [], canUndo: false, canRedo: false, busy: null },
  history: [],
});
const connection = Object.assign(connectionStore, {
  ready: async () => {},
  dispose: () => {},
  run: async () => ({}),
  drag: () => ({ update: () => {}, commit: async () => {}, bail: () => {} }),
  request: async () => ({}),
});

window.__openedVisual = [];
window.__shownPanels = [];
window.__saveFail = true;
window.__saveCalls = 0;

const service = {
  get: async () => ({}),
  post: async (path, body) => {
    if (path === "/_editor/code/read") {
      if (body?.file === "scenes/main.scene") {
        return { text: '{"entities":{"root":{}}}\\n', baseHash: "hs1", readOnly: false, managed: true };
      }
      if (body?.file === "src/deep/b.ts") {
        return { text: "export const b = 1;\\n", baseHash: "hb1", readOnly: false, managed: false };
      }
      return { text: "export const a = 1;\\n", baseHash: "h1", readOnly: false, managed: false };
    }
    return { ok: true };
  },
  requestJson: async () => ({}),
};

const editor = new EditorService({
  connection,
  project: {
    name: "p0b-test",
    assetsFolder: "assets/",
    startScene: "scenes/main.scene",
    codeHash: "h",
    viewSize: { width: 640, height: 360 },
    playedByCode: [],
    services: [],
    generatedFiles: [],
    commands: new Set(),
    registry,
    dataKinds: [],
    animationEvents: [],
    game: { inputs: [], configure: () => { throw new Error("unused"); } },
  },
  service,
});

const origOpen = editor.open.bind(editor);
editor.open = (file, opts) => {
  window.__openedVisual.push(file);
  origOpen(file, opts);
};
const origShowPanel = editor.showPanel.bind(editor);
editor.showPanel = (id) => {
  window.__shownPanels.push(id);
  origShowPanel(id);
};
editor.extensions.set({
  ...editor.extensions.state,
  actions: [
    { id: "save", title: "Save", shortcut: "Mod+S", run: () => {} },
    { id: "play.toggle", title: "Play", shortcut: "Mod+Enter", run: () => {} },
    { id: "help.shortcuts", title: "Keyboard Shortcuts", shortcut: "Mod+/", run: () => {} },
    { id: "help.shortcuts.question", title: "Keyboard Shortcuts", shortcut: "?", hidden: true, run: () => {} },
  ],
});

const codeStore = new CodeWorkspaceStore();
codeStore.setMode("code");
const extraEntries = Array.from({ length: 18 }, (_, i) => ({
  path: \`src/z_\${String(i).padStart(2, "0")}.ts\`,
  name: \`z_\${String(i).padStart(2, "0")}.ts\`,
  kind: "file",
  readOnly: false,
  muted: false,
  managed: false,
}));
codeStore.applyTree([
  { path: "scenes", name: "scenes", kind: "dir", readOnly: false, muted: false, managed: false },
  { path: "scenes/main.scene", name: "main.scene", kind: "file", readOnly: false, muted: false, managed: true },
  { path: "src", name: "src", kind: "dir", readOnly: false, muted: false, managed: false },
  { path: "src/a.ts", name: "a.ts", kind: "file", readOnly: false, muted: false, managed: false },
  { path: "src/deep", name: "deep", kind: "dir", readOnly: false, muted: false, managed: false },
  { path: "src/deep/b.ts", name: "b.ts", kind: "file", readOnly: false, muted: false, managed: false },
  ...extraEntries,
  { path: "assets", name: "assets", kind: "dir", readOnly: false, muted: false, managed: false },
  { path: "assets/hero.png", name: "hero.png", kind: "file", readOnly: false, muted: false, managed: false },
]);
codeStore.upsertTab({
  file: "src/a.ts",
  languageId: "typescript",
  text: "export const a = 1;\\n",
  savedText: "export const a = 1;\\n",
  baseHash: "h1",
  version: 1,
  savedVersion: 1,
  dirty: false,
  readOnly: false,
  access: "rw",
  ownerSessionId: "s1",
  managed: false,
});
codeStore.upsertTab({
  file: "src/deep/b.ts",
  languageId: "typescript",
  text: "export const b = 1;\\n",
  savedText: "export const b = 1;\\n",
  baseHash: "hb1",
  version: 1,
  savedVersion: 1,
  dirty: false,
  readOnly: false,
  access: "rw",
  ownerSessionId: "s1",
  managed: false,
}, false);
codeStore.upsertTab({
  file: "src/migrating.ts",
  languageId: "typescript",
  text: "export const migrating = true;\\n",
  savedText: "export const migrating = false;\\n",
  baseHash: "hm1",
  version: 2,
  savedVersion: 1,
  dirty: true,
  readOnly: false,
  access: "rw",
  ownerSessionId: "s1",
  managed: false,
  migration: { status: "pending_migration", toPath: "src/migrating_next.ts" },
}, false);
codeStore.setActiveFile("src/a.ts");

const bridge = new CodeLspBridge("tok", editor, codeStore, { baseOrigin: window.location.origin });
registerInternalCodeOpener((loc) =>
  bridge.openFile(loc.file, {
    ...(loc.line !== undefined ? { line: loc.line } : {}),
    ...(loc.column !== undefined ? { column: loc.column } : {}),
  }),
);
const commandDialog = createCommandDialogStore();
const shortcutGuide = createShortcutGuide();

window.__bridge = bridge;
window.__codeStore = codeStore;
window.__commandDialog = commandDialog;
window.__shortcutGuide = shortcutGuide;
window.__closeDelayGate = null;

const origCloseTab = bridge.closeTab.bind(bridge);
bridge.closeTab = async (file, opts) => {
  if (window.__closeDelayGate && window.__closeDelayGate.file === file) {
    await window.__closeDelayGate.promise;
  }
  return origCloseTab(file, opts);
};

let setShowFilesPanelRef = null;
window.__setShowFilesPanel = (next) => setShowFilesPanelRef?.(next);

function Harness() {
  const mode = codeStore.state.mode;
  const [showFilesPanel, setShowFilesPanel] = useState(true);
  setShowFilesPanelRef = setShowFilesPanel;
  const [, setTick] = useState(0);
  useEffect(() => codeStore.subscribe(() => setTick((t) => t + 1)), []);
  return (
    <EditorProvider value={editor}>
      <CodeBridgeProvider value={bridge}>
        <TooltipProvider>
          <button
            id="shortcut-guide-launcher"
            type="button"
            onClick={() => shortcutGuide.set({ open: true })}
          >
            Shortcuts
          </button>
          <button
            id="quickopen-launcher"
            type="button"
            onClick={() => commandDialog.openQuickOpen()}
          >
            QuickOpen
          </button>
          <div style={{ display: "flex", width: "960px", height: "600px" }}>
            <div style={{ width: "260px", height: "600px", display: "flex", flexDirection: "column" }}>
              {showFilesPanel && <FilesPanel />}
            </div>
            <div style={{ position: "relative", flex: 1, height: "600px" }}>
              <CodeWorkspace scheme="dark" hidden={mode !== "code"} />
            </div>
          </div>
          <CommandDialog store={commandDialog} />
          <ShortcutGuide guide={shortcutGuide} />
          <NoticeList notices={editor.notices} label="Notices" closeLabel="Close" />
        </TooltipProvider>
      </CodeBridgeProvider>
    </EditorProvider>
  );
}

createRoot(document.getElementById("root")).render(<Harness />);
`,
    );

    const monacoMock = `
const models = new Map();
const viewStates = new WeakMap();
let editorCreates = 0;
let editorDisposes = 0;
let restoreCalls = [];

window.__monacoStats = () => ({ editorCreates, editorDisposes, restoreCalls: [...restoreCalls] });

class Emitter {
  constructor() { this.listeners = new Set(); }
  add(fn) { this.listeners.add(fn); return { dispose: () => this.listeners.delete(fn) }; }
  fire(ev) { for (const fn of this.listeners) fn(ev); }
}

export const Uri = {
  from({ scheme, authority = "", path }) {
    return { scheme, authority, path, toString: () => scheme + "://" + authority + path };
  },
};

export const languages = {
  CompletionItemKind: {},
  SymbolKind: {},
  register: () => {},
  setMonarchTokensProvider: () => {},
  registerLinkProvider: () => ({ dispose() {} }),
  registerCompletionItemProvider: () => ({ dispose() {} }),
  registerHoverProvider: () => ({ dispose() {} }),
  registerDefinitionProvider: () => ({ dispose() {} }),
  registerTypeDefinitionProvider: () => ({ dispose() {} }),
  registerReferenceProvider: () => ({ dispose() {} }),
  registerDocumentSymbolProvider: () => ({ dispose() {} }),
  registerRenameProvider: () => ({ dispose() {} }),
  registerSignatureHelpProvider: () => ({ dispose() {} }),
};

export const editor = {
  MarkerSeverity: { Error: 8, Warning: 4, Info: 2, Hint: 1 },
  CursorChangeReason: { Explicit: 3 },
  defineTheme: () => {},
  setTheme: () => {},
  registerCommand: () => ({ dispose() {} }),
  registerEditorOpener: () => ({ dispose() {} }),
  registerLinkOpener: () => ({ dispose() {} }),
  setModelMarkers: () => {},
  createModel(text, languageId, uri) {
    const emitter = new Emitter();
    const model = {
      uri,
      value: text,
      history: [],
      redoStack: [],
      disposed: false,
      getValue: () => model.value,
      setValue(next) {
        model.value = next;
        emitter.fire({ changes: [{ range: { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 }, text: next }] });
      },
      applyEdits(edits) {
        for (const e of edits) model.value = e.text;
        emitter.fire({ changes: edits.map((e) => ({ range: e.range, text: e.text })) });
      },
      pushEditOperations(_sel, edits) {
        model.history.push(model.value);
        for (const e of edits) model.value = e.text;
        emitter.fire({ changes: edits.map((e) => ({ range: e.range, text: e.text })) });
      },
      getFullModelRange: () => ({ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 }),
      canUndo: () => model.history.length > 0,
      canRedo: () => model.redoStack.length > 0,
      undo() {
        const prev = model.history.pop();
        if (prev === undefined) return;
        model.redoStack.push(model.value);
        model.value = prev;
      },
      redo() {},
      onDidChangeContent: (fn) => emitter.add(fn),
      isDisposed: () => model.disposed,
      dispose() { model.disposed = true; models.delete(uri.scheme + ":" + uri.path); },
    };
    models.set(uri.scheme + ":" + uri.path, model);
    return model;
  },
  getModel: (uri) => {
    const m = models.get(uri.scheme + ":" + uri.path);
    return m && !m.disposed ? m : null;
  },
  getModels: () => [...models.values()].filter((m) => !m.disposed),
  getEditors: () => window.__activeEditor ? [window.__activeEditor] : [],
  create(host) {
    editorCreates += 1;
    let boundModel = null;
    let scrollTop = 0;
    let cursor = { lineNumber: 1, column: 1 };
    const cursorEmitter = new Emitter();
    const inst = {
      getModel: () => boundModel,
      setModel(m) { boundModel = m; },
      updateOptions() {},
      layout() {},
      focus() {},
      getPosition: () => cursor,
      setPosition(pos) { cursor = pos; },
      revealPositionInCenter(pos) { cursor = pos; },
      setScrollTop(v) { scrollTop = v; },
      getScrollTop: () => scrollTop,
      saveViewState: () => ({ cursor: { ...cursor }, scrollTop }),
      restoreViewState(state) {
        if (!state) return;
        cursor = { ...state.cursor };
        scrollTop = state.scrollTop;
        restoreCalls.push({ path: boundModel?.uri?.path ?? null, state });
      },
      onDidChangeCursorPosition: (fn) => cursorEmitter.add(fn),
      trigger: (_src, id) => { if (id === "undo") boundModel?.undo(); },
      getAction: () => null,
      dispose() { editorDisposes += 1; },
    };
    window.__activeEditor = inst;
    return inst;
  },
  createDiffEditor() {
    let diffModel = null;
    return {
      setModel(m) { diffModel = m; },
      getModel: () => diffModel,
      layout() {},
      dispose() {},
    };
  },
};
`;

    const styles = editorStyles();
    const resolveWorkspace: import("bun").BunPlugin = {
      name: "resolve-code-ux-browser",
      setup(build) {
        build.onResolve({ filter: /^[^./]/ }, (args) => {
          if (args.path.startsWith("node:") || args.path.startsWith("bun:")) return undefined;
          try {
            return { path: Bun.resolveSync(args.path, codeDir) };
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
      plugins: [resolveWorkspace, externalMonacoPlugin, styles.plugin],
    });
    if (!built.success) throw new Error(built.logs.map((l) => l.message).join("\n"));
    const bundleText = await Bun.file(join(browserDir, "bundle.js")).text();
    const resetCss = await Bun.file(join(editorSrcDir, "ui/reset.css")).text();
    const bundleCss = await styles.css();

    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/bundle.js") {
          return new Response(bundleText, { headers: { "content-type": "text/javascript" } });
        }
        if (url.pathname === "/code/monaco/monaco.js") {
          return new Response(monacoMock, { headers: { "content-type": "text/javascript" } });
        }
        if (url.pathname === "/code/monaco/monaco.css") {
          return new Response("", { headers: { "content-type": "text/css" } });
        }
        if (url.pathname === "/_editor/code/save") {
          return (async () => {
            const body = await req.text();
            if (body.includes("FAIL_DELAYED")) {
              await Bun.sleep(80);
              return new Response("Simulated disk write error", { status: 500 });
            }
            if (body.includes("FAIL_SAVE")) {
              return new Response("Simulated disk write error", { status: 500 });
            }
            return new Response(JSON.stringify({ ok: true, baseHash: "h2" }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          })();
        }
        return new Response(
          `<!doctype html><html><head><meta charset="utf-8"><style>${resetCss}\n${bundleCss}</style></head><body><div id="root"></div><script type="module" src="/bundle.js"></script></body></html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      },
    });

    const view = await openWebView({ width: 1000, height: 700 });
    const evalWait = async (expr: string, label: string) => {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        if (await view.evaluate(expr)) return;
        await Bun.sleep(20);
      }
      throw new Error(`Timed out waiting for: ${label}`);
    };

    try {
      await view.navigate(`http://127.0.0.1:${server.port}/`);
      await evalWait(
        `Boolean(window.__activeEditor && window.__activeEditor.getModel())`,
        "Monaco editor bound",
      );

      // 1. Edit src/a.ts, set cursor & scrollTop, switch to src/deep/b.ts and back -> viewState restored!
      await view.evaluate(`(() => {
        const ed = window.__activeEditor;
        const m = ed.getModel();
        m.pushEditOperations([], [{ range: m.getFullModelRange(), text: "export const a = 2; // FAIL_DELAYED\\n" }], () => null);
        ed.setPosition({ lineNumber: 12, column: 5 });
        ed.setScrollTop(240);
        document.querySelector('[role="tab"][title="src/deep/b.ts"]').click();
      })()`);
      await evalWait(
        `window.__activeEditor?.getModel()?.uri?.path === "/src/deep/b.ts"`,
        "switched to src/deep/b.ts",
      );

      await view.evaluate(`document.querySelector('[role="tab"][title="src/a.ts"]').click()`);
      await evalWait(
        `window.__activeEditor?.getModel()?.uri?.path === "/src/a.ts"`,
        "switched back to src/a.ts",
      );
      const afterTabSwitch = (await view.evaluate(`({
        pos: window.__activeEditor.getPosition(),
        scrollTop: window.__activeEditor.getScrollTop(),
        canUndo: window.__activeEditor.getModel().canUndo(),
      })`)) as { pos: { lineNumber: number; column: number }; scrollTop: number; canUndo: boolean };
      expect(afterTabSwitch.pos).toEqual({ lineNumber: 12, column: 5 });
      expect(afterTabSwitch.scrollTop).toBe(240);
      expect(afterTabSwitch.canUndo).toBe(true);

      // 2. Code -> Visual -> Code keeps CodeWorkspace mounted (hidden) and preserves editor, undo stack, and viewState!
      await view.evaluate(`window.__codeStore.setMode("visual")`);
      await evalWait(
        `Boolean(document.querySelector('[hidden]') && !document.querySelector('[data-code-editor]'))`,
        "CodeWorkspace hidden",
      );
      const statsWhileHidden = (await view.evaluate(`window.__monacoStats()`)) as {
        editorCreates: number;
        editorDisposes: number;
      };
      expect(statsWhileHidden.editorCreates).toBe(1);
      expect(statsWhileHidden.editorDisposes).toBe(0);

      await view.evaluate(`window.__codeStore.setMode("code")`);
      await evalWait(
        `Boolean(document.querySelector('[data-code-editor]'))`,
        "CodeWorkspace restored",
      );
      const afterModeSwitch = (await view.evaluate(`({
        stats: window.__monacoStats(),
        pos: window.__activeEditor.getPosition(),
        scrollTop: window.__activeEditor.getScrollTop(),
        canUndo: window.__activeEditor.getModel().canUndo(),
      })`)) as {
        stats: { editorCreates: number; editorDisposes: number };
        pos: { lineNumber: number; column: number };
        scrollTop: number;
        canUndo: boolean;
      };
      expect(afterModeSwitch.stats.editorCreates).toBe(1);
      expect(afterModeSwitch.stats.editorDisposes).toBe(0);
      expect(afterModeSwitch.pos).toEqual({ lineNumber: 12, column: 5 });
      expect(afterModeSwitch.scrollTop).toBe(240);
      expect(afterModeSwitch.canUndo).toBe(true);

      // 3a. pending_migration tab disables Save and Close while keeping Cancel and Discard usable
      await view.evaluate(`(() => {
        const tab = document.querySelector('[role="tab"][title="src/migrating.ts"]');
        tab.dispatchEvent(new MouseEvent("auxclick", { button: 1, bubbles: true }));
      })()`);
      await evalWait(
        `Boolean([...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === "Save and Close"))`,
        "pending_migration Save and Close button visible",
      );
      const migrationSaveDisabled = await view.evaluate(`(() => {
        const saveBtn = [...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === "Save and Close");
        const discardBtn = [...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === "Discard and close");
        const cancelBtn = [...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === "Cancel");
        return {
          saveDisabled: Boolean(saveBtn?.disabled),
          discardDisabled: Boolean(discardBtn?.disabled),
          cancelDisabled: Boolean(cancelBtn?.disabled),
        };
      })()`);
      expect(migrationSaveDisabled).toEqual({
        saveDisabled: true,
        discardDisabled: false,
        cancelDisabled: false,
      });
      await view.evaluate(
        `[...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === "Discard and close").click()`,
      );
      await evalWait(
        `!document.querySelector('[role="tab"][title="src/migrating.ts"]') && !document.querySelector('[role="dialog"]')`,
        "pending_migration discarded cleanly",
      );

      // 3b. Middle-click directly on the real span[role="button"] close control prevents default, bubbles to tab close, locks dialog closeDisabled during delayed save, keeps tab on error, closes on success!
      const closeIconMouseDown = await view.evaluate(`(() => {
        const tab = document.querySelector('[role="tab"][title="src/a.ts"]');
        const closeControl = tab?.querySelector('span[role="button"][aria-label^="Close"]');
        if (!closeControl) return { found: false, defaultPrevented: false };
        const downEv = new MouseEvent("mousedown", { button: 1, bubbles: true, cancelable: true });
        closeControl.dispatchEvent(downEv);
        closeControl.dispatchEvent(new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true }));
        return { found: true, defaultPrevented: downEv.defaultPrevented };
      })()`);
      expect(closeIconMouseDown).toEqual({ found: true, defaultPrevented: true });
      await evalWait(
        `Boolean([...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === "Save and Close"))`,
        "Save and Close button visible",
      );
      await view.evaluate(
        `[...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === "Save and Close").click()`,
      );
      await evalWait(
        `document.querySelector('[role="dialog"] button[aria-label="Close"]')?.getAttribute("aria-disabled") === "true"`,
        "Dialog close button disabled while submitting",
      );
      // Pressing Escape while closeDisabled is true must keep dialog open.
      await view.evaluate(
        `document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`,
      );
      await evalWait(
        `Boolean(document.querySelector('[role="dialog"] [role="alert"]'))`,
        "Save failure alert shown inside dialog",
      );
      expect(
        await view.evaluate(`Boolean(document.querySelector('[role="tab"][title="src/a.ts"]'))`),
      ).toBe(true);

      // Fix text so save succeeds, then click "Save and Close" -> saves and closes tab!
      await view.evaluate(`(() => {
        const m = window.__activeEditor.getModel();
        m.pushEditOperations([], [{ range: m.getFullModelRange(), text: "export const a = 2;\\n" }], () => null);
        [...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === "Save and Close").click();
      })()`);
      await evalWait(
        `!document.querySelector('[role="tab"][title="src/a.ts"]') && !document.querySelector('[role="dialog"]')`,
        "Save and Close closed src/a.ts after save succeeded",
      );

      // 4. ContextMenu on tab: Revert File (with confirmation dialog) + Reveal in Files (clears filter & expands collapsed dirs)
      await view.evaluate(`(() => {
        const m = window.__activeEditor.getModel();
        m.pushEditOperations([], [{ range: m.getFullModelRange(), text: "export const b = 999;\\n" }], () => null);
      })()`);
      await evalWait(
        `Boolean(document.querySelector('[role="tab"][title="src/deep/b.ts"] [aria-label="Unsaved"]'))`,
        "src/deep/b.ts dirty",
      );
      await view.evaluate(`(() => {
        const tab = document.querySelector('[role="tab"][title="src/deep/b.ts"]');
        tab.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 40, clientY: 20 }));
      })()`);
      await evalWait(
        `Boolean([...document.querySelectorAll('[role="menuitem"]')].find((m) => m.textContent?.includes("Revert File")))`,
        "ContextMenu opened",
      );
      const menuLabels = (await view.evaluate(
        `[...document.querySelectorAll('[role="menuitem"]')].map((el) => el.textContent?.trim() ?? "")`,
      )) as string[];
      expect(menuLabels).toEqual([
        "Close",
        "Close Others",
        "Close to the Right",
        "Close Saved",
        "Revert File",
        "Reveal in Files",
      ]);

      await view.evaluate(
        `[...document.querySelectorAll('[role="menuitem"]')].find((m) => m.textContent?.includes("Revert File")).click()`,
      );
      await evalWait(
        `Boolean([...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === "Revert"))`,
        "Revert confirmation dialog opened",
      );
      // Cancel preserves dirty edits
      await view.evaluate(
        `[...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === "Cancel").click()`,
      );
      await evalWait(`!document.querySelector('[role="dialog"]')`, "Revert cancel closed dialog");
      expect(
        await view.evaluate(
          `Boolean(document.querySelector('[role="tab"][title="src/deep/b.ts"] [aria-label="Unsaved"]'))`,
        ),
      ).toBe(true);

      // Confirm reverts draft and clears dirty dot
      await view.evaluate(`(() => {
        const tab = document.querySelector('[role="tab"][title="src/deep/b.ts"]');
        tab.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 40, clientY: 20 }));
      })()`);
      await evalWait(
        `Boolean([...document.querySelectorAll('[role="menuitem"]')].find((m) => m.textContent?.includes("Revert File")))`,
        "ContextMenu reopened for Revert confirm",
      );
      await view.evaluate(
        `[...document.querySelectorAll('[role="menuitem"]')].find((m) => m.textContent?.includes("Revert File")).click()`,
      );
      await evalWait(
        `Boolean([...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === "Revert"))`,
        "Revert confirmation dialog reopened",
      );
      await view.evaluate(
        `[...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === "Revert").click()`,
      );
      await evalWait(
        `!document.querySelector('[role="tab"][title="src/deep/b.ts"] [aria-label="Unsaved"]') && !document.querySelector('[role="dialog"]')`,
        "Revert File cleared dirty",
      );

      // Put an excluding filter in FilesPanel, then trigger Reveal in Files -> clears filter, expands src/deep, selects & scrolls row into view!
      await view.evaluate(`(() => {
        const filterInput = document.querySelector('input[aria-label="Filter files"]');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(filterInput, "nomatch-filter");
        filterInput.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);
      await evalWait(
        `document.querySelectorAll('[role="treeitem"]').length === 0`,
        "FilesPanel filter excluded all rows",
      );
      await view.evaluate(`(() => {
        const tab = document.querySelector('[role="tab"][title="src/deep/b.ts"]');
        tab.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 40, clientY: 20 }));
      })()`);
      await evalWait(
        `Boolean([...document.querySelectorAll('[role="menuitem"]')].find((m) => m.textContent?.includes("Reveal in Files")))`,
        "Reveal in Files menuitem",
      );
      await view.evaluate(
        `[...document.querySelectorAll('[role="menuitem"]')].find((m) => m.textContent?.includes("Reveal in Files")).click()`,
      );
      await evalWait(
        `window.__shownPanels.includes("files") && Boolean(document.querySelector('[role="treeitem"][aria-selected="true"]'))`,
        "Reveal in Files cleared filter, expanded ancestors, and selected treeitem",
      );
      const revealedTree = (await view.evaluate(`(() => {
        const filterVal = document.querySelector('input[aria-label="Filter files"]')?.value ?? null;
        const selected = document.querySelector('[role="treeitem"][aria-selected="true"]');
        const tree = document.querySelector('[role="tree"]');
        const sRect = selected?.getBoundingClientRect();
        const tRect = tree?.getBoundingClientRect();
        return {
          filterVal,
          text: selected?.textContent ?? "",
          visibleInScroll: Boolean(sRect && tRect && sRect.top >= tRect.top - 1 && sRect.bottom <= tRect.bottom + 1),
        };
      })()`)) as { filterVal: string | null; text: string; visibleInScroll: boolean };
      expect(revealedTree.filterVal).toBe("");
      expect(revealedTree.text).toContain("b.ts");
      expect(revealedTree.visibleInScroll).toBe(true);

      // R2-3: Completed reveal is acknowledged so unmounting/remounting FilesPanel does NOT replay it!
      expect(await view.evaluate(`window.__codeStore.state.pendingFilesReveal`)).toBeNull();
      await view.evaluate(`(() => {
        window.__codeStore.setActiveFile("src/z_00.ts");
        window.__setShowFilesPanel(false);
      })()`);
      await evalWait(`!document.querySelector('[role="tree"]')`, "FilesPanel unmounted");
      await view.evaluate(`window.__setShowFilesPanel(true)`);
      await evalWait(`Boolean(document.querySelector('[role="tree"]'))`, "FilesPanel remounted");
      const afterRemount = (await view.evaluate(`(() => {
        const rows = [...document.querySelectorAll('[role="treeitem"]')].map((r) => r.getAttribute("title") || r.textContent || "");
        const selected = document.querySelector('[role="treeitem"][aria-selected="true"]')?.textContent ?? "";
        return { rows, selected };
      })()`)) as { rows: string[]; selected: string };
      expect(afterRemount.rows.some((r) => r.includes("b.ts"))).toBe(false);
      expect(afterRemount.selected).toContain("z_00.ts");

      // R2-2: Switching to Visual mode mid-release cancels in-flight Close Others with zero modal over Visual,
      // and navigating / opening Git Diff mid-release prevents keepActiveFile override.
      await view.evaluate(`(() => {
        window.__codeStore.upsertTab({
          file: "src/clean-delay.ts",
          languageId: "typescript",
          text: "// c\\n",
          savedText: "// c\\n",
          baseHash: "hc",
          version: 1,
          savedVersion: 1,
          dirty: false,
          readOnly: false,
          access: "rw",
          ownerSessionId: "s1",
          managed: false,
        }, false);
        window.__codeStore.upsertTab({
          file: "src/dirty-after.ts",
          languageId: "typescript",
          text: "// edited\\n",
          savedText: "// orig\\n",
          baseHash: "hd",
          version: 2,
          savedVersion: 1,
          dirty: true,
          readOnly: false,
          access: "rw",
          ownerSessionId: "s1",
          managed: false,
        }, false);
        let release;
        const promise = new Promise((r) => { release = r; });
        window.__closeDelayGate = { file: "src/clean-delay.ts", promise, release };
        const tab = document.querySelector('[role="tab"][title="src/deep/b.ts"]');
        tab.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 40, clientY: 20 }));
      })()`);
      await evalWait(
        `Boolean([...document.querySelectorAll('[role="menuitem"]')].find((m) => m.textContent?.trim() === "Close Others"))`,
        "Close Others menuitem visible",
      );
      await view.evaluate(
        `[...document.querySelectorAll('[role="menuitem"]')].find((m) => m.textContent?.trim() === "Close Others").click()`,
      );
      await view.evaluate(`(() => {
        window.__codeStore.setMode("visual");
        window.__closeDelayGate.release();
      })()`);
      await Bun.sleep(60);
      expect(await view.evaluate(`document.querySelector('[role="dialog"]')`)).toBeNull();
      expect(await view.evaluate(`window.__codeStore.state.mode`)).toBe("visual");

      await view.evaluate(`(() => {
        window.__codeStore.setMode("code");
        window.__codeStore.upsertTab({
          file: "src/clean-delay.ts",
          languageId: "typescript",
          text: "// c\\n",
          savedText: "// c\\n",
          baseHash: "hc",
          version: 1,
          savedVersion: 1,
          dirty: false,
          readOnly: false,
          access: "rw",
          ownerSessionId: "s1",
          managed: false,
        }, false);
        window.__codeStore.removeTab("src/dirty-after.ts");
        let release;
        const promise = new Promise((r) => { release = r; });
        window.__closeDelayGate = { file: "src/clean-delay.ts", promise, release };
        const tab = document.querySelector('[role="tab"][title="src/deep/b.ts"]');
        tab.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 40, clientY: 20 }));
      })()`);
      await evalWait(
        `Boolean([...document.querySelectorAll('[role="menuitem"]')].find((m) => m.textContent?.trim() === "Close Others"))`,
        "Close Others menuitem reopened",
      );
      await view.evaluate(
        `[...document.querySelectorAll('[role="menuitem"]')].find((m) => m.textContent?.trim() === "Close Others").click()`,
      );
      await view.evaluate(`(() => {
        window.__codeStore.setActiveDiff({
          file: "src/deep/b.ts",
          mode: "working",
          languageId: "typescript",
          originalLabel: "HEAD",
          modifiedLabel: "Working Tree",
          originalText: "a",
          modifiedText: "b",
          originalBinary: false,
          modifiedBinary: false,
          truncated: false,
        });
        window.__closeDelayGate.release();
      })()`);
      await Bun.sleep(60);
      expect(
        await view.evaluate(
          `Boolean(window.__codeStore.state.activeDiff && document.querySelector('button[aria-label="Close diff"]'))`,
        ),
      ).toBe(true);
      await view.evaluate(`(() => { window.__closeDelayGate = null; })()`);

      // 5. Escape closes active Git Diff tab cleanly
      await view.evaluate(`window.__codeStore.setActiveDiff({
        file: "src/deep/b.ts",
        mode: "working",
        languageId: "typescript",
        originalLabel: "HEAD",
        modifiedLabel: "Working Tree",
        originalText: "a",
        modifiedText: "b",
        originalBinary: false,
        modifiedBinary: false,
        truncated: false,
      })`);
      await evalWait(
        `Boolean(document.querySelector('button[aria-label="Close diff"]'))`,
        "diff opened",
      );
      await view.evaluate(
        `document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`,
      );
      await evalWait(
        `!document.querySelector('button[aria-label="Close diff"]')`,
        "Escape closed diff",
      );

      // 6. CommandDialog quickOpen sticky sections + combobox ARIA + focus retention + focus restore + Alt+Enter / secondary button
      await view.evaluate(`(() => {
        const launcher = document.getElementById("quickopen-launcher");
        launcher.focus();
        launcher.click();
      })()`);
      await evalWait(
        `document.querySelectorAll('[data-command-sticky-header]').length >= 3 && document.activeElement === document.querySelector('[role="dialog"] input[role="combobox"]')`,
        "CommandDialog quickOpen sticky sections and combobox focus",
      );
      await view.evaluate(`(() => {
        const input = document.querySelector('[role="dialog"] input[role="combobox"]');
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      })()`);
      await evalWait(
        `!document.querySelector('[role="dialog"]') && document.activeElement?.id === "quickopen-launcher"`,
        "CommandDialog Escape restores initiating focus to launcher",
      );

      await view.evaluate(`window.__commandDialog.openQuickOpen()`);
      await evalWait(
        `document.querySelectorAll('[data-command-sticky-header]').length >= 3`,
        "CommandDialog quickOpen reopened with sticky sections",
      );
      const comboboxAria = (await view.evaluate(`(() => {
        const input = document.querySelector('[role="dialog"] input');
        const listbox = document.querySelector('[role="dialog"] [role="listbox"]');
        const firstActiveId = input?.getAttribute("aria-activedescendant") ?? "";
        const h = document.querySelector('[data-command-sticky-header]');
        return {
          role: input?.getAttribute("role"),
          expanded: input?.getAttribute("aria-expanded"),
          controlsMatch: Boolean(listbox && input?.getAttribute("aria-controls") === listbox.id),
          firstActiveId,
          activeElMatches: Boolean(firstActiveId && document.getElementById(firstActiveId)),
          stickyPos: h ? getComputedStyle(h).position : null,
        };
      })()`)) as {
        role: string | null;
        expanded: string | null;
        controlsMatch: boolean;
        firstActiveId: string;
        activeElMatches: boolean;
        stickyPos: string | null;
      };
      expect(comboboxAria.role).toBe("combobox");
      expect(comboboxAria.expanded).toBe("true");
      expect(comboboxAria.controlsMatch).toBe(true);
      expect(comboboxAria.activeElMatches).toBe(true);
      expect(comboboxAria.stickyPos).toBe("sticky");

      // Should-Fix #5: Constrained viewport keeps listbox overflowing (`scrollHeight > clientHeight > 0`) with header/footer unclipped.
      const overflowGeometry = (await view.evaluate(`(() => {
        const card = document.querySelector('[data-command-dialog]');
        const header = card?.firstElementChild ?? null;
        const list = card?.querySelector('[role="listbox"]') ?? null;
        const footer = card?.lastElementChild ?? null;
        const cRect = card?.getBoundingClientRect() ?? null;
        const hdrRect = header?.getBoundingClientRect() ?? null;
        const lRect = list?.getBoundingClientRect() ?? null;
        const ftrRect = footer?.getBoundingClientRect() ?? null;
        return {
          clientHeight: list?.clientHeight ?? 0,
          scrollHeight: list?.scrollHeight ?? 0,
          unclipped: Boolean(
            cRect &&
              hdrRect &&
              lRect &&
              ftrRect &&
              hdrRect.height > 0 &&
              ftrRect.height > 0 &&
              hdrRect.top >= cRect.top - 1 &&
              ftrRect.bottom <= cRect.bottom + 1 &&
              hdrRect.bottom <= lRect.top + 1 &&
              lRect.bottom <= ftrRect.top + 1,
          ),
        };
      })()`)) as { clientHeight: number; scrollHeight: number; unclipped: boolean };
      expect(overflowGeometry.clientHeight).toBeGreaterThan(0);
      expect(overflowGeometry.scrollHeight).toBeGreaterThan(overflowGeometry.clientHeight);
      expect(overflowGeometry.unclipped).toBe(true);

      // Scroll down to option index 15, then click Commands -> All -> focus stays on combobox input and active option at index 0 scrolls back into view!
      await view.evaluate(`(() => {
        const input = document.querySelector('[role="dialog"] input');
        for (let i = 0; i < 15; i++) {
          input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
        }
      })()`);
      await evalWait(
        `Boolean(document.querySelector('[role="dialog"] [data-highlighted]')?.textContent?.includes("z_"))`,
        "ArrowDown scrolled CommandDialog quickOpen list down",
      );
      await view.evaluate(`(() => {
        document.querySelector('[role="dialog"] [data-scope-tab="commands"]')?.click();
      })()`);
      await evalWait(
        `document.querySelector('[role="dialog"] [data-scope-tab="commands"]')?.getAttribute("aria-selected") === "true" && document.activeElement === document.querySelector('[role="dialog"] input[role="combobox"]')`,
        "focus stayed on combobox after clicking Commands scope tab",
      );
      await view.evaluate(`(() => {
        document.querySelector('[role="dialog"] [data-scope-tab="all"]')?.click();
      })()`);
      await evalWait(
        `(() => {
          if (document.querySelector('[role="dialog"] [data-scope-tab="all"]')?.getAttribute("aria-selected") !== "true") return false;
          const list = document.querySelector('[role="dialog"] [role="listbox"]');
          const highlighted = list?.querySelector('[data-highlighted]');
          const lRect = list?.getBoundingClientRect();
          const hRect = highlighted?.getBoundingClientRect();
          return Boolean(lRect && hRect && hRect.top >= lRect.top - 1 && hRect.bottom <= lRect.bottom + 1);
        })()`,
        "active option scrolled back into view after switching back to All scope tab",
      );
      const afterScopeToggle = (await view.evaluate(`(() => {
        const input = document.querySelector('[role="dialog"] input[role="combobox"]');
        const list = document.querySelector('[role="dialog"] [role="listbox"]');
        const highlighted = list?.querySelector('[data-highlighted]');
        const lRect = list?.getBoundingClientRect();
        const hRect = highlighted?.getBoundingClientRect();
        return {
          focused: document.activeElement === input,
          scrollOk: Boolean(lRect && hRect && hRect.top >= lRect.top - 1 && hRect.bottom <= lRect.bottom + 1),
        };
      })()`)) as { focused: boolean; scrollOk: boolean };
      expect(afterScopeToggle).toEqual({ focused: true, scrollOk: true });

      // Re-enter quickOpen mode, filter and click Clear search -> focus stays on combobox input!
      await view.evaluate(`window.__commandDialog.openQuickOpen()`);
      await view.evaluate(`(() => {
        const input = document.querySelector('[role="dialog"] input[role="combobox"]');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(input, "z_01");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);
      const clearSelector = JSON.stringify(
        `[role="dialog"] button[aria-label="${COMMAND_DIALOG_MESSAGES.labels.clearSearch}"]`,
      );
      await evalWait(
        `Boolean(document.querySelector(${clearSelector}))`,
        "Clear search button visible",
      );
      await view.evaluate(`document.querySelector(${clearSelector}).click()`);
      await evalWait(
        `document.querySelector('[role="dialog"] input[role="combobox"]')?.value === "" && document.activeElement === document.querySelector('[role="dialog"] input[role="combobox"]')`,
        "Clear search kept focus on combobox input",
      );

      // Click inline secondary source button -> opens scenes/main.scene in Code Workspace
      await evalWait(
        `Boolean(document.querySelector('[data-quickopen-open-source="scenes/main.scene"]'))`,
        "inline source button visible for main.scene",
      );
      await view.evaluate(
        `document.querySelector('[data-quickopen-open-source="scenes/main.scene"]').click()`,
      );
      await evalWait(
        `!document.querySelector('[role="dialog"]') && window.__codeStore.state.activeFile === "scenes/main.scene"`,
        "secondary button opened scene in code",
      );

      // Reopen QuickOpen, filter "main.scene", press Enter -> opens in Visual Editor!
      await view.evaluate(`window.__commandDialog.openQuickOpen()`);
      await evalWait(
        `Boolean(document.querySelector('[role="dialog"] input'))`,
        "CommandDialog quickOpen reopened",
      );
      await view.evaluate(`(() => {
        const input = document.querySelector('[role="dialog"] input');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(input, "main.scene");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);
      await evalWait(
        `document.querySelectorAll('[role="dialog"] [role="option"]').length === 1`,
        "filtered to main.scene",
      );
      await view.evaluate(`(() => {
        const input = document.querySelector('[role="dialog"] input');
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      })()`);
      await evalWait(
        `window.__openedVisual.includes("scenes/main.scene")`,
        "Enter opened main.scene in visual",
      );

      // Reopen QuickOpen, filter "main.scene", press Alt+Enter -> opens source directly in Code Workspace!
      await view.evaluate(`(() => {
        window.__codeStore.setActiveFile("src/deep/b.ts");
        window.__commandDialog.openQuickOpen();
      })()`);
      await evalWait(
        `Boolean(document.querySelector('[role="dialog"] input'))`,
        "CommandDialog quickOpen reopened for Alt+Enter",
      );
      await view.evaluate(`(() => {
        const input = document.querySelector('[role="dialog"] input');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(input, "main.scene");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);
      await evalWait(
        `document.querySelectorAll('[role="dialog"] [role="option"]').length === 1`,
        "filtered to main.scene for Alt+Enter",
      );
      await view.evaluate(`(() => {
        const input = document.querySelector('[role="dialog"] input');
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", altKey: true, bubbles: true }));
      })()`);
      await evalWait(
        `!document.querySelector('[role="dialog"]') && window.__codeStore.state.activeFile === "scenes/main.scene"`,
        "Alt+Enter opened main.scene in code",
      );

      // 7. ShortcutGuide opens from focused launcher, focuses search input via Dialog focus, and restores focus to launcher on close
      await view.evaluate(`(() => {
        const launcher = document.getElementById("shortcut-guide-launcher");
        launcher.focus();
        launcher.click();
      })()`);
      await evalWait(
        `document.querySelectorAll('[data-shortcut-guide-item]').length >= 3 && document.activeElement === document.querySelector('[role="dialog"] input')`,
        "ShortcutGuide focused search input",
      );
      await view.evaluate(`(() => {
        const input = document.querySelector('[role="dialog"] input');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(input, "Play");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);
      await evalWait(
        `document.querySelectorAll('[data-shortcut-guide-item]').length === 1`,
        "ShortcutGuide filtered to Play",
      );
      await view.evaluate(
        `document.querySelector('[role="dialog"] button[aria-label="Close"]').click()`,
      );
      await evalWait(
        `!document.querySelector('[role="dialog"]') && document.activeElement?.id === "shortcut-guide-launcher"`,
        "ShortcutGuide closed via top-right close button and restored focus to launcher",
      );

      // 8. Hidden CodeWorkspace disposes clean managed scene models (and keeps them disposed across tab patches while hidden),
      //    detaches an active clean managed model, retains clean/dirty unmanaged TS models, and retains dirty managed drafts.
      await view.evaluate(`window.__codeStore.setMode("visual")`);
      await evalWait(
        `(async () => {
          if (document.querySelector('[data-code-editor]')) return false;
          const m = await import("/code/monaco/monaco.js");
          const paths = m.editor.getModels().map((mod) => mod.uri.path);
          return (
            !paths.includes("/scenes/main.scene") &&
            paths.includes("/src/deep/b.ts") &&
            window.__activeEditor?.getModel() === null
          );
        })()`,
        "clean managed scene model disposed and detached while hidden and clean TS model retained",
      );

      await view.evaluate(`window.__codeStore.patchTab("scenes/main.scene", { readOnly: true })`);
      await evalWait(
        `Boolean(document.querySelector('[role="tab"][title="scenes/main.scene"]')?.textContent?.includes("Read-only"))`,
        "post-hide readOnly patch committed on scenes/main.scene tab",
      );
      const afterHiddenPatch = (await view.evaluate(`(async () => {
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const m = await import("/code/monaco/monaco.js");
        const paths = m.editor.getModels().map((mod) => mod.uri.path);
        return {
          hasEditorDom: Boolean(document.querySelector('[data-code-editor]')),
          hasSceneModel: paths.includes("/scenes/main.scene"),
          hasTsModel: paths.includes("/src/deep/b.ts"),
          attachedModel: window.__activeEditor?.getModel() ?? null,
        };
      })()`)) as {
        hasEditorDom: boolean;
        hasSceneModel: boolean;
        hasTsModel: boolean;
        attachedModel: unknown;
      };
      expect(afterHiddenPatch).toEqual({
        hasEditorDom: false,
        hasSceneModel: false,
        hasTsModel: true,
        attachedModel: null,
      });

      await view.evaluate(`(() => {
        window.__codeStore.patchTab("scenes/main.scene", { readOnly: false });
        window.__codeStore.setMode("code");
      })()`);
      await evalWait(
        `(async () => {
          if (!document.querySelector('[data-code-editor]')) return false;
          const m = await import("/code/monaco/monaco.js");
          return m.editor.getModels().some((mod) => mod.uri.path === "/scenes/main.scene") &&
            window.__activeEditor?.getModel()?.uri?.path === "/scenes/main.scene";
        })()`,
        "clean managed scene model recreated and rebound on returning to Code mode",
      );

      await view.evaluate(`(() => {
        window.__codeStore.upsertTab({
          file: "scenes/other.scene",
          languageId: "json",
          text: '{"entities":{"sibling":{}}}\\n',
          savedText: '{"entities":{"sibling":{}}}\\n',
          baseHash: "hs2",
          version: 1,
          savedVersion: 1,
          dirty: false,
          readOnly: false,
          access: "rw",
          ownerSessionId: "s1",
          managed: true,
        }, false);
      })()`);
      await evalWait(
        `(async () => {
          const m = await import("/code/monaco/monaco.js");
          return m.editor.getModels().some((mod) => mod.uri.path === "/scenes/other.scene");
        })()`,
        "clean managed sibling scenes/other.scene model mounted before hide",
      );

      await view.evaluate(`(() => {
        const m = window.__activeEditor.getModel();
        m.pushEditOperations([], [{ range: m.getFullModelRange(), text: '{"entities":{"dirtyScene":{}}}\\n' }], () => null);
        window.__codeStore.setMode("visual");
      })()`);
      await evalWait(
        `(async () => {
          if (document.querySelector('[data-code-editor]')) return false;
          const m = await import("/code/monaco/monaco.js");
          const paths = m.editor.getModels().map((mod) => mod.uri.path);
          return !paths.includes("/scenes/other.scene") && paths.includes("/scenes/main.scene");
        })()`,
        "clean managed sibling disposed while dirty managed scene model retained under hidden CodeWorkspace",
      );
      const hiddenDirtyScene = (await view.evaluate(`(() => {
        const bound = window.__activeEditor?.getModel();
        return {
          boundPath: bound?.uri?.path ?? null,
          text: bound?.getValue?.() ?? null,
          dirty: window.__codeStore.tabOf("scenes/main.scene")?.dirty ?? false,
        };
      })()`)) as { boundPath: string | null; text: string | null; dirty: boolean };
      expect(hiddenDirtyScene).toEqual({
        boundPath: "/scenes/main.scene",
        text: '{"entities":{"dirtyScene":{}}}\n',
        dirty: true,
      });

      await view.evaluate(`window.__codeStore.setMode("code")`);
      await evalWait(
        `(async () => {
          if (!document.querySelector('[data-code-editor]')) return false;
          const m = await import("/code/monaco/monaco.js");
          return m.editor.getModels().some((mod) => mod.uri.path === "/scenes/other.scene");
        })()`,
        "clean sibling scene model recreated on return to Code mode",
      );
      const restoredDirtyScene = (await view.evaluate(`(() => {
        const bound = window.__activeEditor?.getModel();
        return {
          boundPath: bound?.uri?.path ?? null,
          text: bound?.getValue?.() ?? null,
          canUndo: bound?.canUndo?.() ?? false,
          dirty: window.__codeStore.tabOf("scenes/main.scene")?.dirty ?? false,
        };
      })()`)) as {
        boundPath: string | null;
        text: string | null;
        canUndo: boolean;
        dirty: boolean;
      };
      expect(restoredDirtyScene).toEqual({
        boundPath: "/scenes/main.scene",
        text: '{"entities":{"dirtyScene":{}}}\n',
        canUndo: true,
        dirty: true,
      });
    } finally {
      view.close();
      server.stop(true);
    }
  });

  test("Browser interaction: real App + bundled Monaco preserves cursor/scroll across toggle, enforces Mod+Enter/Mod+Shift+Enter vs Mod+/ comment toggle, owns diff Escape, and supports undoable conflict revert", async () => {
    const codeDir = import.meta.dir;
    const clientDir = dirname(codeDir);
    const editorSrcDir = dirname(clientDir);
    const browserDir = join(compiledDir, "browser-real-monaco");
    const entry = join(compiledDir, "browser-real-monaco-entry.tsx");

    const lines = Array.from(
      { length: 90 },
      (_, i) => `export const line${i + 1} = ${i + 1};`,
    ).join("\\n");

    await Bun.write(
      entry,
      `
import React from "react";
import { createRoot } from "react-dom/client";
import { ComponentRegistry, parseDocument } from "@takten/scene";
import { App } from ${JSON.stringify(join(clientDir, "app.tsx"))};
import { EditorProvider } from ${JSON.stringify(join(clientDir, "hooks.ts"))};
import { EditorService } from ${JSON.stringify(join(clientDir, "editor.ts"))};
import { createCommandDialogStore } from ${JSON.stringify(join(clientDir, "commandDialog/index.ts"))};
import { createShortcutGuide } from ${JSON.stringify(join(clientDir, "shortcutGuide.tsx"))};
import { Store } from ${JSON.stringify(join(clientDir, "store.ts"))};
import { CodeBridgeProvider } from ${JSON.stringify(join(codeDir, "context.ts"))};
import { CodeLspBridge } from ${JSON.stringify(join(codeDir, "lspBridge.ts"))};
import { CodeWorkspaceStore } from ${JSON.stringify(join(codeDir, "store.ts"))};
import { focusPanel } from ${JSON.stringify(join(clientDir, "layout/actions.ts"))};
import { NavigationProvider } from ${JSON.stringify(join(clientDir, "navigation/context.ts"))};
import { NavigationController } from ${JSON.stringify(join(clientDir, "navigation/controller.ts"))};

const registry = new ComponentRegistry();
const sceneDoc = parseDocument(JSON.stringify({ entities: { root: {} } }), "scenes/main.scene", registry);
const connectionStore = new Store({
  connection: "open",
  source: "user:test",
  documents: new Map([["scenes/main.scene", sceneDoc]]),
  assets: [],
  data: new Map(),
  startScene: "scenes/main.scene",
  assetsFolder: "assets",
  catalog: { commands: [], definitions: {}, components: {}, presets: [] },
  status: { unsaved: [], conflicts: [], diskProblems: [], canUndo: false, canRedo: false, busy: null },
  history: [],
});
const connection = Object.assign(connectionStore, {
  ready: async () => {},
  dispose: () => {},
  run: async () => ({}),
  drag: () => ({ update: () => {}, commit: async () => {}, bail: () => {} }),
  request: async () => ({}),
});

window.__firedActions = [];

const editor = new EditorService({
  connection,
  project: {
    name: "real-monaco-test",
    assetsFolder: "assets/",
    startScene: "scenes/main.scene",
    codeHash: "h",
    viewSize: { width: 640, height: 360 },
    playedByCode: [],
    services: [],
    generatedFiles: [],
    commands: new Set(),
    registry,
    dataKinds: [],
    animationEvents: [],
    game: { inputs: [], configure: () => { throw new Error("unused"); } },
  },
  service: {
    get: async () => ({}),
    post: async () => ({ text: "${lines}\\n", baseHash: "h1", readOnly: false, managed: false }),
    requestJson: async () => ({}),
  },
});

const shell = new Store({ scheme: "dark", density: "cozy", code: null });
const commandDialog = createCommandDialogStore();
const shortcutGuide = createShortcutGuide();
const naming = new Store({ open: false });

editor.extensions.set({
  ...editor.extensions.state,
  actions: [
    { id: "play.toggle", title: "Play", shortcut: "Mod+Enter", run: () => { window.__firedActions.push("play.toggle"); } },
    { id: "play.step", title: "Step", shortcut: "Mod+Shift+Enter", run: () => { window.__firedActions.push("play.step"); } },
    {
      id: "code.search",
      title: "Search in files",
      shortcut: "Mod+Shift+F",
      run: () => {
        focusPanel(editor.workspace, "search", { selector: "#code-search-input" });
      },
    },
    {
      id: "help.shortcuts",
      title: "Keyboard Shortcuts",
      shortcut: "Mod+/",
      run: () => {
        window.__firedActions.push("help.shortcuts");
        shortcutGuide.set({ open: !shortcutGuide.state.open });
      },
    },
  ],
});

const codeStore = new CodeWorkspaceStore();
codeStore.setMode("code");
codeStore.upsertTab({
  file: "src/main.ts",
  languageId: "typescript",
  text: "${lines}\\n",
  savedText: "${lines}\\n",
  baseHash: "h1",
  version: 1,
  savedVersion: 1,
  dirty: false,
  readOnly: false,
  access: "rw",
  ownerSessionId: "s1",
  managed: false,
});
codeStore.upsertTab({
  file: "src/other.ts",
  languageId: "typescript",
  text: "export const other = 1;\\n",
  savedText: "export const other = 1;\\n",
  baseHash: "ho1",
  version: 1,
  savedVersion: 1,
  dirty: false,
  readOnly: false,
  access: "rw",
  ownerSessionId: "s1",
  managed: false,
}, false);
codeStore.upsertTab({
  file: "src/conflict.ts",
  languageId: "typescript",
  text: "const localDraft = 42;\\n",
  savedText: undefined,
  baseHash: "hc1",
  version: 2,
  savedVersion: 1,
  dirty: true,
  readOnly: false,
  access: "rw",
  ownerSessionId: "s1",
  managed: false,
  conflict: { diskText: "const remoteDisk = 1;\\n", baseHash: "h-remote" },
}, false);
codeStore.setActiveFile("src/main.ts");

const bridge = new CodeLspBridge("tok", editor, codeStore, { baseOrigin: window.location.origin });
const nav = new NavigationController({ editor, codeBridge: bridge });
window.__codeStore = codeStore;
window.__shortcutGuide = shortcutGuide;
window.__commandDialog = commandDialog;
window.__editorService = editor;
import("/code/monaco/monaco.js").then((m) => {
  window.__monaco = m;
});

createRoot(document.getElementById("root")).render(
  <EditorProvider value={editor}>
    <CodeBridgeProvider value={bridge}>
      <NavigationProvider value={nav}>
        <App
          shell={shell}
          commandDialog={commandDialog}
          shortcutGuide={shortcutGuide}
          naming={naming}
        />
      </NavigationProvider>
    </CodeBridgeProvider>
  </EditorProvider>,
);
`,
    );

    const styles = editorStyles();
    const resolveWorkspace: import("bun").BunPlugin = {
      name: "resolve-real-monaco-browser",
      setup(build) {
        build.onResolve({ filter: /^[^./]/ }, (args) => {
          if (args.path.startsWith("node:") || args.path.startsWith("bun:")) return undefined;
          try {
            return { path: Bun.resolveSync(args.path, codeDir) };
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
      plugins: [resolveWorkspace, externalMonacoPlugin, styles.plugin],
    });
    if (!built.success) throw new Error(built.logs.map((l) => l.message).join("\n"));
    const bundleText = await Bun.file(join(browserDir, "bundle.js")).text();
    const resetCss = await Bun.file(join(editorSrcDir, "ui/reset.css")).text();
    const bundleCss = await styles.css();

    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/bundle.js") {
          return new Response(bundleText, { headers: { "content-type": "text/javascript" } });
        }
        if (url.pathname.startsWith("/code/monaco/")) {
          return serveMonacoAsset(url.pathname.slice("/code/monaco/".length));
        }
        return new Response(
          `<!doctype html><html><head><meta charset="utf-8"><style>${resetCss}\n${bundleCss}\nhtml, body, #root { width: 100%; height: 100%; margin: 0; }</style><script>window.__errors=[];window.addEventListener("error",(e)=>window.__errors.push(String(e.message||e.error||e)));window.addEventListener("unhandledrejection",(e)=>window.__errors.push(String(e.reason)));</script></head><body><div id="root"></div><script type="module" src="/bundle.js"></script></body></html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      },
    });

    const view = await openWebView({ width: 1024, height: 720 });
    const evalWait = async (expr: string, label: string) => {
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        if (await view.evaluate(expr)) return;
        await Bun.sleep(25);
      }
      const errs = await view.evaluate(`window.__errors`);
      const bodyText = (await view.evaluate(`document.body.innerText`)) as string | null;
      throw new Error(
        `Timed out waiting for: ${label} | errors=${JSON.stringify(errs)} | body=${JSON.stringify((bodyText ?? "").slice(0, 300))}`,
      );
    };

    try {
      await view.navigate(`http://127.0.0.1:${server.port}/`);
      await evalWait(
        `Boolean(window.__monaco?.editor?.getEditors?.()[0]?.getModel()?.uri?.path === "/src/main.ts")`,
        "real bundled Monaco inside App initialized",
      );

      // 1. Move cursor to non-default line/column, scroll down, edit model, switch tab & toggle Visual -> Code via real App ViewModeSwitch
      await view.evaluate(`(() => {
        const ed = window.__monaco.editor.getEditors()[0];
        ed.pushUndoStop();
        ed.executeEdits("test", [{ range: new window.__monaco.Range(1, 1, 1, 1), text: "// edited\\n" }]);
        ed.setPosition({ lineNumber: 45, column: 6 });
        ed.setScrollTop(280);
        document.querySelector('[role="tab"][title="src/other.ts"]').click();
      })()`);
      await evalWait(
        `window.__monaco.editor.getEditors()[0]?.getModel()?.uri?.path === "/src/other.ts"`,
        "switched to src/other.ts",
      );
      await view.evaluate(`document.querySelector('[role="tab"][title="src/main.ts"]').click()`);
      await evalWait(
        `window.__monaco.editor.getEditors()[0]?.getModel()?.uri?.path === "/src/main.ts"`,
        "switched back to src/main.ts",
      );

      await view.evaluate(
        `[...document.querySelectorAll('[role="tablist"] button[role="tab"]')].find((b) => b.getAttribute("aria-selected") === "false")?.click()`,
      );
      await evalWait(
        `window.__codeStore.state.mode === "visual" && !document.querySelector('[data-code-editor]')`,
        "App switched to Visual mode hiding CodeWorkspace",
      );
      await view.evaluate(
        `[...document.querySelectorAll('[role="tablist"] button[role="tab"]')].find((b) => b.getAttribute("aria-selected") === "false")?.click()`,
      );
      await evalWait(
        `window.__codeStore.state.mode === "code" && Boolean(document.querySelector('[data-code-editor]'))`,
        "App restored Code mode",
      );

      const realMonacoState = (await view.evaluate(`(() => {
        const ed = window.__monaco.editor.getEditors()[0];
        return {
          pos: ed.getPosition(),
          scrollTop: ed.getScrollTop(),
          canUndo: ed.getModel().canUndo(),
          lineCount: ed.getModel().getLineCount(),
        };
      })()`)) as {
        pos: { lineNumber: number; column: number };
        scrollTop: number;
        canUndo: boolean;
        lineCount: number;
      };
      expect(realMonacoState.pos).toEqual({ lineNumber: 45, column: 6 });
      expect(realMonacoState.scrollTop).toBeGreaterThan(200);
      expect(realMonacoState.canUndo).toBe(true);

      // 2. Focus real Monaco textarea: Mod+Enter & Mod+Shift+Enter invoke Play via App capture listener without newlines;
      //    Mod+/ stays owned by Monaco and actually toggles comment syntax on line 2!
      await view.evaluate(`(() => {
        const ed = window.__monaco.editor.getEditors()[0];
        ed.setPosition({ lineNumber: 2, column: 1 });
        ed.focus();
        const ta = document.querySelector('[data-code-editor] textarea');
        const isMac = /Mac|iP(?:hone|ad|od)/.test(navigator.platform);
        const mod = isMac ? { metaKey: true, ctrlKey: false } : { metaKey: false, ctrlKey: true };
        ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, ...mod, bubbles: true, cancelable: true }));
        ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, shiftKey: true, ...mod, bubbles: true, cancelable: true }));
        ta.dispatchEvent(new KeyboardEvent("keydown", { key: "/", code: "Slash", keyCode: 191, which: 191, ...mod, bubbles: true, cancelable: true }));
      })()`);
      await evalWait(`window.__firedActions.length === 2`, "Mod+Enter and Mod+Shift+Enter fired");
      await evalWait(
        `window.__monaco.editor.getEditors()[0].getModel().getLineContent(2).trimStart().startsWith("//")`,
        "native Mod+/ toggled comment on line 2",
      );
      const shortcutResult = (await view.evaluate(`(() => {
        const ed = window.__monaco.editor.getEditors()[0];
        return {
          actions: [...window.__firedActions],
          lineCount: ed.getModel().getLineCount(),
          line2: ed.getModel().getLineContent(2),
          guideOpen: window.__shortcutGuide.state.open,
        };
      })()`)) as { actions: string[]; lineCount: number; line2: string; guideOpen: boolean };
      expect(shortcutResult.actions).toEqual(["play.toggle", "play.step"]);
      expect(shortcutResult.lineCount).toBe(realMonacoState.lineCount);
      expect(shortcutResult.line2).toContain("// ");
      expect(shortcutResult.guideOpen).toBe(false);

      // 3. Outside [data-code-editor] on focused real App tab control: Mod+/ opens ShortcutGuide & focuses input; Escape on active input restores focus!
      await view.evaluate(`(() => {
        const launcher = [...document.querySelectorAll('[role="tablist"] button[role="tab"]')].find((b) => b.getAttribute("aria-selected") === "true");
        launcher.id = "app-code-tab-btn";
        launcher.focus();
        const isMac = /Mac|iP(?:hone|ad|od)/.test(navigator.platform);
        const mod = isMac ? { metaKey: true, ctrlKey: false } : { metaKey: false, ctrlKey: true };
        launcher.dispatchEvent(new KeyboardEvent("keydown", { key: "/", code: "Slash", keyCode: 191, which: 191, ...mod, bubbles: true, cancelable: true }));
      })()`);
      await evalWait(
        `document.querySelector('[role="dialog"] input') && document.activeElement === document.querySelector('[role="dialog"] input')`,
        "Mod+/ on App control opened ShortcutGuide and focused search input",
      );
      await view.evaluate(
        `document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, which: 27, bubbles: true, cancelable: true }))`,
      );
      await evalWait(
        `!document.querySelector('[role="dialog"]') && document.activeElement?.id === "app-code-tab-btn"`,
        "Escape closed ShortcutGuide and restored focus to App tab button",
      );

      // 4. R2-1 Real bundled-Monaco conflict revert: confirm "Revert File" clears conflict, marks clean, preserves canUndo(), and Undo restores prior local draft!
      await view.evaluate(
        `document.querySelector('[role="tab"][title="src/conflict.ts"]').click()`,
      );
      await evalWait(
        `window.__monaco.editor.getEditors()[0]?.getModel()?.uri?.path === "/src/conflict.ts"`,
        "switched to src/conflict.ts",
      );
      await view.evaluate(`(() => {
        const tab = document.querySelector('[role="tab"][title="src/conflict.ts"]');
        tab.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 40, clientY: 20 }));
      })()`);
      await evalWait(
        `Boolean([...document.querySelectorAll('[role="menuitem"]')].find((m) => m.textContent?.includes("Revert File")))`,
        "ContextMenu opened on src/conflict.ts",
      );
      await view.evaluate(
        `[...document.querySelectorAll('[role="menuitem"]')].find((m) => m.textContent?.includes("Revert File")).click()`,
      );
      await evalWait(
        `Boolean([...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === "Revert"))`,
        "Revert confirmation dialog opened for conflict tab",
      );
      await view.evaluate(
        `[...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === "Revert").click()`,
      );
      await evalWait(
        `!document.querySelector('[role="dialog"]') && window.__monaco.editor.getEditors()[0]?.getModel()?.getValue() === "const remoteDisk = 1;\\n"`,
        "conflict reverted to disk text",
      );
      const afterConflictRevert = (await view.evaluate(`(() => {
        const ed = window.__monaco.editor.getEditors()[0];
        const m = ed.getModel();
        const beforeUndo = { value: m.getValue(), canUndo: m.canUndo(), dirty: window.__codeStore.tabOf("src/conflict.ts")?.dirty };
        ed.trigger("test", "undo", null);
        return {
          beforeUndo,
          afterUndo: { value: m.getValue(), dirty: window.__codeStore.tabOf("src/conflict.ts")?.dirty },
        };
      })()`)) as {
        beforeUndo: { value: string; canUndo: boolean; dirty: boolean };
        afterUndo: { value: string; dirty: boolean };
      };
      expect(afterConflictRevert.beforeUndo).toEqual({
        value: "const remoteDisk = 1;\n",
        canUndo: true,
        dirty: false,
      });
      expect(afterConflictRevert.afterUndo).toEqual({
        value: "const localDraft = 42;\n",
        dirty: true,
      });

      // 4b. R3-2 in real App + Monaco: clicking "Load from disk" offline with unavailable snapshot (null/null)
      // leaves draft, dirty flag, and conflict intact and surfaces an observable notice.
      await view.evaluate(`(() => {
        window.__codeStore.patchTab("src/conflict.ts", {
          conflict: { diskText: null, baseHash: null },
        });
      })()`);
      await evalWait(
        `Boolean([...document.querySelectorAll('button')].find((b) => b.textContent === "Load from disk"))`,
        "Load from disk conflict banner button rendered",
      );
      await view.evaluate(
        `[...document.querySelectorAll('button')].find((b) => b.textContent === "Load from disk").click()`,
      );
      await evalWait(
        `document.body.innerText.includes("Failed to load src/conflict.ts from disk")`,
        "unavailable offline snapshot surfaced failure toast",
      );
      const afterNullLoad = (await view.evaluate(`(() => {
        const m = window.__monaco.editor.getEditors()[0]?.getModel();
        const t = window.__codeStore.tabOf("src/conflict.ts");
        return {
          modelText: m?.getValue(),
          dirty: t?.dirty,
          conflict: t?.conflict,
        };
      })()`)) as {
        modelText: string;
        dirty: boolean;
        conflict: { diskText: string | null; baseHash: string | null } | undefined;
      };
      expect(afterNullLoad).toEqual({
        modelText: "const localDraft = 42;\n",
        dirty: true,
        conflict: { diskText: null, baseHash: null },
      });

      // 5. R2-4 Comprehensive Git Diff Escape ownership inside real App:
      //    hidden workspace leaves diff open; open context menu / open modal consumes Escape without closing diff; bare Escape in visible Code mode closes diff!
      await view.evaluate(`window.__codeStore.setActiveDiff({
        file: "src/main.ts",
        mode: "working",
        languageId: "typescript",
        originalLabel: "HEAD",
        modifiedLabel: "Working Tree",
        originalText: "a",
        modifiedText: "b",
        originalBinary: false,
        modifiedBinary: false,
        truncated: false,
      })`);
      await evalWait(
        `Boolean(document.querySelector('button[aria-label="Close diff"]'))`,
        "Git Diff opened inside App",
      );

      // B-09 / B-17 / B-20: verify Monaco completion options, tab close titles, preserved code tabs alongside closable Diff tab, and diff hunk/view controls.
      await view.evaluate(`(() => {
        const modeBtn = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === "Inline");
        modeBtn?.click();
      })()`);
      await evalWait(
        `Boolean([...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === "Side-by-side"))`,
        "Inline toggle switched to Side-by-side label",
      );
      const diffAndTabState = (await view.evaluate(`(() => {
        const tabs = [...document.querySelectorAll('[role="tablist"][aria-label="Code tabs"] [role="tab"]')];
        const codeTabClose = document.querySelector('[aria-label="Close src/main.ts"]');
        const diffTabClose = document.querySelector('[aria-label="Close diff tab src/main.ts"]');
        const prevHunk = document.querySelector('button[aria-label="Previous hunk"]');
        const nextHunk = document.querySelector('button[aria-label="Next hunk"]');
        const ed = window.__monaco.editor.getEditors()[0];
        const opts = ed?.getRawOptions?.();
        return {
          hasMainTab: tabs.some((t) => t.getAttribute("title") === "src/main.ts"),
          hasDiffTab: tabs.some((t) => t.textContent?.includes("main.ts (Diff)")),
          codeCloseTitle: codeTabClose?.getAttribute("title"),
          diffCloseTitle: diffTabClose?.getAttribute("title"),
          hasPrevHunk: Boolean(prevHunk),
          hasNextHunk: Boolean(nextHunk),
          suggestOnTriggerCharacters: opts?.suggestOnTriggerCharacters,
          wordBasedSuggestions: opts?.wordBasedSuggestions,
        };
      })()`)) as {
        hasMainTab: boolean;
        hasDiffTab: boolean;
        codeCloseTitle: string | null;
        diffCloseTitle: string | null;
        hasPrevHunk: boolean;
        hasNextHunk: boolean;
        suggestOnTriggerCharacters: boolean | undefined;
        wordBasedSuggestions: string | undefined;
      };
      expect(diffAndTabState).toEqual({
        hasMainTab: true,
        hasDiffTab: true,
        codeCloseTitle: "Close",
        diffCloseTitle: "Close",
        hasPrevHunk: true,
        hasNextHunk: true,
        suggestOnTriggerCharacters: true,
        wordBasedSuggestions: "off",
      });

      // 5a. Hidden workspace (Visual mode): Escape must leave activeDiff intact!
      await view.evaluate(`window.__codeStore.setMode("visual")`);
      await evalWait(`window.__codeStore.state.mode === "visual"`, "App in visual mode");
      await view.evaluate(
        `document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))`,
      );
      await Bun.sleep(40);
      expect(await view.evaluate(`window.__codeStore.state.activeDiff?.file`)).toBe("src/main.ts");

      // 5b. Open context menu in Code mode: Escape closes menu WITHOUT closing diff!
      await view.evaluate(`window.__codeStore.setMode("code")`);
      await evalWait(
        `Boolean(document.querySelector('button[aria-label="Close diff"]'))`,
        "diff visible again",
      );
      await view.evaluate(`(() => {
        const tab = document.querySelector('[role="tab"][title="src/main.ts"]');
        tab.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 40, clientY: 20 }));
      })()`);
      await evalWait(`Boolean(document.querySelector('[role="menu"]'))`, "tab ContextMenu open");
      await view.evaluate(
        `document.querySelector('[role="menu"]').dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))`,
      );
      await evalWait(`!document.querySelector('[role="menu"]')`, "Escape closed ContextMenu");
      expect(await view.evaluate(`window.__codeStore.state.activeDiff?.file`)).toBe("src/main.ts");

      // 5c. Open modal dialog in Code mode: Escape closes modal WITHOUT closing diff!
      await view.evaluate(`window.__shortcutGuide.set({ open: true })`);
      await evalWait(
        `Boolean(document.querySelector('[role="dialog"] input'))`,
        "ShortcutGuide modal open",
      );
      await view.evaluate(
        `document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))`,
      );
      await evalWait(`!document.querySelector('[role="dialog"]')`, "Escape closed modal");
      expect(await view.evaluate(`window.__codeStore.state.activeDiff?.file`)).toBe("src/main.ts");

      // 5d. Bare Escape in visible Code mode closes diff cleanly!
      await view.evaluate(`(() => {
        const center = document.querySelector('main[data-region="center"]');
        center.focus();
        center.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      })()`);
      await evalWait(
        `!document.querySelector('button[aria-label="Close diff"]') && window.__codeStore.state.activeDiff === null`,
        "bare Escape closed Git Diff in visible Code mode",
      );

      // 6. P2-C SF-1: Real-browser post-close focus handoffs & delayed async cancellation.
      // 6a. code.search -> #code-search-input survives Base UI popup close & exit transition.
      await view.evaluate(`(() => {
        const panel = document.createElement("div");
        panel.dataset.panel = "search";
        const input = document.createElement("input");
        input.id = "code-search-input";
        panel.appendChild(input);
        document.body.appendChild(panel);
        window.__searchPanelStub = panel;
        const initiator = document.createElement("button");
        initiator.id = "p2c-browser-initiator";
        document.body.appendChild(initiator);
        initiator.focus();
        window.__commandDialog.openCommand("commands");
        window.__commandDialog.setQuery("Search in files");
      })()`);
      await evalWait(
        `document.activeElement?.matches('[role="combobox"]') && document.querySelector('[role="option"]')?.innerText.includes("Search in files")`,
        "CommandDialog opened on code.search",
      );
      await view.evaluate(
        `document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))`,
      );
      await evalWait(
        `window.__commandDialog.state.status === "closed" && document.activeElement?.id === "code-search-input"`,
        "code.search transferred focus to #code-search-input after close completion",
      );
      await Bun.sleep(200);
      expect(await view.evaluate(`document.activeElement?.id`)).toBe("code-search-input");

      // 6b. Quick Open main.scene -> switches to visual and focuses <main data-canvas> (never document.body).
      await view.evaluate(`(() => {
        window.__codeStore.applyTree([
          { path: "src/main.ts", name: "main.ts", kind: "file", readOnly: false, muted: false, managed: false },
          { path: "scenes/main.scene", name: "main.scene", kind: "file", readOnly: false, muted: false, managed: true },
        ]);
        document.getElementById("p2c-browser-initiator").focus();
        window.__commandDialog.openQuickOpen();
        window.__commandDialog.setQuery("main.scene");
      })()`);
      await evalWait(
        `document.activeElement?.matches('[role="combobox"]') && [...document.querySelectorAll('[role="option"]')].some((o) => o.innerText.includes("main.scene"))`,
        "QuickOpen matched main.scene",
      );
      await view.evaluate(
        `document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))`,
      );
      await evalWait(
        `window.__commandDialog.state.status === "closed" && window.__codeStore.state.mode === "visual" && document.activeElement?.matches('main[data-canvas]')`,
        "Quick Open main.scene focused main[data-canvas] after close",
      );

      // 6c. Switch to Code Workspace with NavigationProvider mounted -> lands focus in Monaco.
      await view.evaluate(`(() => {
        document.getElementById("p2c-browser-initiator").focus();
        window.__commandDialog.openCommand("commands");
        window.__commandDialog.setQuery("view.toCode");
      })()`);
      await evalWait(
        `document.activeElement?.matches('[role="combobox"]') && [...document.querySelectorAll('[role="option"]')].some((o) => o.dataset.commandRow === "view.toCode")`,
        "CommandDialog matched view.toCode",
      );
      await view.evaluate(
        `document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))`,
      );
      await evalWait(
        `window.__commandDialog.state.status === "closed" && window.__codeStore.state.mode === "code" && Boolean(document.activeElement?.closest('[data-code-editor]'))`,
        "Switch to Code Workspace with NavigationProvider focused Monaco",
      );

      // 6d. Delayed Quick Open aborted on Escape + reopen never steals focus or mutates caret/tabs on late resolve.
      await view.evaluate(`window.__codeStore.setActiveFile("src/main.ts")`);
      await evalWait(
        `window.__monaco.editor.getEditors()[0]?.getModel()?.uri?.path === "/src/main.ts"`,
        "switched active model back to src/main.ts for 6d",
      );
      await view.evaluate(`(() => {
        window.__monaco.editor.getEditors()[0].setPosition({ lineNumber: 3, column: 1 });
        window.__codeStore.applyTree([
          { path: "src/main.ts", name: "main.ts", kind: "file", readOnly: false, muted: false, managed: false },
          { path: "src/delayed.ts", name: "delayed.ts", kind: "file", readOnly: false, muted: false, managed: false },
        ]);
        const service = window.__editorService.service;
        const origPost = service.post;
        service.post = (...args) => {
          if (args[0] !== "/_editor/code/read") return origPost(...args);
          return new Promise((res) => {
            window.__finishDelayedRead = () => res(origPost(...args));
          });
        };
        document.getElementById("p2c-browser-initiator").focus();
        window.__commandDialog.openQuickOpen();
        window.__commandDialog.setQuery("delayed.ts:22:1");
      })()`);
      await evalWait(
        `document.activeElement?.matches('[role="combobox"]') && [...document.querySelectorAll('[role="option"]')].some((o) => o.innerText.includes("delayed.ts"))`,
        "QuickOpen matched delayed.ts",
      );
      await view.evaluate(
        `document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))`,
      );
      await evalWait(`Boolean(window.__finishDelayedRead)`, "delayed read request held pending");
      await view.evaluate(
        `document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))`,
      );
      await evalWait(
        `window.__commandDialog.state.status === "closed" && !document.querySelector('[role="dialog"]')`,
        "Escape dismissed dialog while delayed read pending",
      );
      await view.evaluate(`window.__commandDialog.openCommand()`);
      await evalWait(
        `document.activeElement?.matches('[role="combobox"]')`,
        "reopened dialog focused input",
      );
      await view.evaluate(`window.__finishDelayedRead()`);
      await Bun.sleep(200);
      const afterLateResolve = (await view.evaluate(`({
        status: window.__commandDialog.state.status,
        inDialog: Boolean(document.activeElement?.closest('[role="dialog"]')),
        activeFile: window.__codeStore.state.activeFile,
        hasDelayedTab: Boolean(window.__codeStore.tabOf("src/delayed.ts")),
        pos: window.__monaco.editor.getEditors()[0]?.getPosition(),
      })`)) as {
        status: string;
        inDialog: boolean;
        activeFile: string | null;
        hasDelayedTab: boolean;
        pos: { lineNumber: number; column: number };
      };
      expect(afterLateResolve.status).toBe("open");
      expect(afterLateResolve.inDialog).toBe(true);
      expect(afterLateResolve.activeFile).toBe("src/main.ts");
      expect(afterLateResolve.hasDelayedTab).toBe(false);
      expect(afterLateResolve.pos).toEqual({ lineNumber: 3, column: 1 });

      // 6e. Real trusted browser backdrop click closes dialog and restores initiator focus.
      await view.evaluate(
        `document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))`,
      );
      await evalWait(
        `window.__commandDialog.state.status === "closed" && !document.querySelector('[role="dialog"]')`,
        "closed reopened dialog before backdrop click test",
      );
      await view.evaluate(`(() => {
        document.getElementById("p2c-browser-initiator").focus();
        window.__commandDialog.openCommand();
      })()`);
      await evalWait(
        `document.activeElement?.matches('[role="combobox"]')`,
        "opened dialog for backdrop click",
      );
      await view.click(15, 20);
      await evalWait(
        `window.__commandDialog.state.status === "closed" && !document.querySelector('[role="dialog"]') && document.activeElement?.id === "p2c-browser-initiator"`,
        "trusted backdrop click dismissed dialog and restored initiator focus",
      );

      await view.evaluate(
        `(() => { window.__searchPanelStub?.remove(); document.getElementById("p2c-browser-initiator")?.remove(); })()`,
      );
    } finally {
      view.close();
      server.stop(true);
    }
  });
});
