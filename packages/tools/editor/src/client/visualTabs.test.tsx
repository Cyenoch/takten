import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { openWebView } from "@takten/tools-host";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ComponentRegistry, parseDocument } from "@takten/scene";
import type { ClientState, HistoryItem, SessionClient } from "@takten/session/client";
import { definePlugin, PluginHost } from "@takten/tools-host/plugins";
import { Context, Effect, Layer, Scope } from "effect";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { EditableProject } from "../project";
import { editorStyles } from "../styles";
import { compileEditorTestModule, EDITOR_TEST_BUILD_TIMEOUT_MS } from "../ui/testBundle";
import type { Picker as PickerType, TooltipProvider as TooltipProviderType } from "../ui";
import { installTestDom } from "../ui/testDomHarness";
import type {
  clearPickerMemory as ClearPickerMemoryType,
  createPickerScrollController as CreatePickerScrollControllerType,
  orderPickerItems as OrderPickerItemsType,
  readPickerMemory as ReadPickerMemoryType,
  writePickerMemory as WritePickerMemoryType,
} from "../ui/pickerModel";
import type {
  App as AppType,
  DocumentMenu as DocumentMenuType,
  SaveState as SaveStateType,
  Shell as ShellType,
  TopBar as TopBarType,
  ViewModeSwitch as ViewModeSwitchType,
} from "./app";
import type { FileKind } from "./assets/kinds";
import type { CodeBridgeProvider as CodeBridgeProviderType } from "./code/context";
import type { CodeLspBridge } from "./code/lspBridge";
import type { CodeWorkspaceStore as CodeWorkspaceStoreType } from "./code/store";
import type {
  registerInternalCodeOpener as RegisterInternalCodeOpenerType,
  openCodeLocation as OpenCodeLocationType,
} from "./codeIntel";
import type { createCommandDialogStore as CreateCommandDialogStoreType } from "./commandDialog";
import { createDesktopBridge } from "./desktopBridge";
import type { EditorService, EditorServiceKey as EditorServiceKeyType } from "./editor";
import type { EditorProvider as EditorProviderType } from "./hooks";
import type {
  createDocumentPlugin as CreateDocumentPluginType,
  createEditorCloseTabOrDiffHandler as CreateEditorCloseTabOrDiffHandlerType,
} from "./main";
import type { ServiceClient } from "./service";
import type { ServicesController as ServicesControllerType } from "./servicesState";
import type { runShortcut as RunShortcutType } from "./shortcuts";
import { Store } from "./store";
import type {
  buildDocumentSwitcherModel as BuildDocumentSwitcherModelType,
  buildVisualTabMenuItems as BuildVisualTabMenuItemsType,
  collectUnsavedSummary as CollectUnsavedSummaryType,
  computeTabDropIndex as ComputeTabDropIndexType,
  disambiguateTabLabels as DisambiguateTabLabelsType,
  performSaveAll as PerformSaveAllType,
  requestCloseVisualTabOrPrompt as RequestCloseVisualTabOrPromptType,
  resolveVisualTabDropIndicator as ResolveVisualTabDropIndicatorType,
  VisualDocTabs as VisualDocTabsType,
} from "./visualTabs";
import type { WindowControlAction } from "./windowChrome";

setDefaultTimeout(30_000);

interface CompiledBundle {
  readonly EditorService: typeof EditorService;
  readonly EditorServiceKey: typeof EditorServiceKeyType;
  readonly EditorProvider: typeof EditorProviderType;
  readonly CodeBridgeProvider: typeof CodeBridgeProviderType;
  readonly CodeWorkspaceStore: typeof CodeWorkspaceStoreType;
  readonly ServicesController: typeof ServicesControllerType;
  readonly TooltipProvider: typeof TooltipProviderType;
  readonly Picker: typeof PickerType;
  readonly clearPickerMemory: typeof ClearPickerMemoryType;
  readonly createPickerScrollController: typeof CreatePickerScrollControllerType;
  readonly orderPickerItems: typeof OrderPickerItemsType;
  readonly readPickerMemory: typeof ReadPickerMemoryType;
  readonly writePickerMemory: typeof WritePickerMemoryType;
  readonly DocumentMenu: typeof DocumentMenuType;
  readonly SaveState: typeof SaveStateType;
  readonly ViewModeSwitch: typeof ViewModeSwitchType;
  readonly TopBar: typeof TopBarType;
  readonly Shell: typeof ShellType;
  readonly App: typeof AppType;
  readonly createDocumentPlugin: typeof CreateDocumentPluginType;
  readonly createEditorCloseTabOrDiffHandler: typeof CreateEditorCloseTabOrDiffHandlerType;
  readonly createCommandDialogStore: typeof CreateCommandDialogStoreType;
  readonly registerInternalCodeOpener: typeof RegisterInternalCodeOpenerType;
  readonly openCodeLocation: typeof OpenCodeLocationType;
  readonly runShortcut: typeof RunShortcutType;
  readonly VisualDocTabs: typeof VisualDocTabsType;
  readonly disambiguateTabLabels: typeof DisambiguateTabLabelsType;
  readonly computeTabDropIndex: typeof ComputeTabDropIndexType;
  readonly resolveVisualTabDropIndicator: typeof ResolveVisualTabDropIndicatorType;
  readonly buildVisualTabMenuItems: typeof BuildVisualTabMenuItemsType;
  readonly buildDocumentSwitcherModel: typeof BuildDocumentSwitcherModelType;
  readonly collectUnsavedSummary: typeof CollectUnsavedSummaryType;
  readonly performSaveAll: typeof PerformSaveAllType;
  readonly requestCloseVisualTabOrPrompt: typeof RequestCloseVisualTabOrPromptType;
  readonly css: string;
}

let mods: CompiledBundle;

beforeAll(async () => {
  const clientDir = import.meta.dir;
  const editorSrcDir = dirname(clientDir);
  // Ensure react-dom/client boots with a real DOM before caching module-level capabilities.
  const domBoot = installTestDom();
  try {
    const { mods: imported, css } = await compileEditorTestModule<Omit<CompiledBundle, "css">>({
      resolveFrom: clientDir,
      ssrStore: true,
      code: `
export { EditorService, EditorServiceKey } from ${JSON.stringify(join(clientDir, "editor.ts"))};
export { EditorProvider } from ${JSON.stringify(join(clientDir, "hooks.ts"))};
export { CodeBridgeProvider } from ${JSON.stringify(join(clientDir, "code", "context.ts"))};
export { CodeWorkspaceStore } from ${JSON.stringify(join(clientDir, "code", "store.ts"))};
export { ServicesController } from ${JSON.stringify(join(clientDir, "servicesState.ts"))};
export { TooltipProvider, Picker } from ${JSON.stringify(join(editorSrcDir, "ui", "index.ts"))};
export { clearPickerMemory, createPickerScrollController, orderPickerItems, readPickerMemory, writePickerMemory } from ${JSON.stringify(join(editorSrcDir, "ui", "pickerModel.ts"))};
export { DocumentMenu, SaveState, ViewModeSwitch, TopBar, Shell, App } from ${JSON.stringify(join(clientDir, "app.tsx"))};
export { createDocumentPlugin, createEditorCloseTabOrDiffHandler } from ${JSON.stringify(join(clientDir, "main.tsx"))};
export { createCommandDialogStore } from ${JSON.stringify(join(clientDir, "commandDialog/index.ts"))};
export { registerInternalCodeOpener, openCodeLocation } from ${JSON.stringify(join(clientDir, "codeIntel.ts"))};
export { runShortcut } from ${JSON.stringify(join(clientDir, "shortcuts.ts"))};
export {
  VisualDocTabs,
  disambiguateTabLabels,
  computeTabDropIndex,
  resolveVisualTabDropIndicator,
  buildVisualTabMenuItems,
  buildDocumentSwitcherModel,
  collectUnsavedSummary,
  performSaveAll,
  requestCloseVisualTabOrPrompt,
} from ${JSON.stringify(join(clientDir, "visualTabs.tsx"))};
`,
    });
    mods = { ...imported, css };
  } finally {
    domBoot.cleanup();
  }
}, EDITOR_TEST_BUILD_TIMEOUT_MS);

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

function cssRulesForClasses(css: string, classAttr: string): string {
  const classes = classAttr.split(/\s+/).filter(Boolean);
  const matched: string[] = [];
  for (const cls of classes) {
    const escaped = cls.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`\\.${escaped}(?![\\w-])[^{]*\\{[^}]*\\}`, "g");
    const hits = css.match(re);
    if (hits) matched.push(...hits);
  }
  return matched.join("\n");
}

function makeHarness(
  options: {
    readonly projectName?: string;
    readonly startScene?: string;
    readonly scenes?: readonly string[];
    readonly prefabs?: readonly string[];
    readonly dataFiles?: readonly string[];
    readonly unsaved?: readonly string[];
    readonly connection?: ClientState["connection"];
  } = {},
) {
  const registry = new ComponentRegistry();
  const documents = new Map<string, ReturnType<typeof parseDocument>>();
  for (const path of options.scenes ?? [
    "scenes/main.scene",
    "scenes/f9/room-01.scene",
    "scenes/f9/room-02.scene",
  ]) {
    documents.set(path, parseDocument(JSON.stringify({ entities: { root: {} } }), path, registry));
  }
  for (const path of options.prefabs ?? ["prefabs/enemies/slime.prefab"]) {
    documents.set(
      path,
      parseDocument(JSON.stringify({ root: "root", entities: { root: {} } }), path, registry),
    );
  }
  const data = new Map<string, { readonly columns: readonly []; readonly rows: readonly [] }>();
  for (const path of options.dataFiles ?? ["data/items.csv"]) {
    data.set(path, { columns: [], rows: [] });
  }

  const startScene = options.startScene ?? "scenes/main.scene";
  const connectionStore = new Store<ClientState>({
    connection: options.connection ?? "open",
    source: "user:test",
    documents,
    assets: [],
    data: data as never,
    startScene,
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
      canUndo: false,
      canRedo: false,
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
    name: options.projectName ?? "test-game",
    assetsFolder: "assets/",
    startScene,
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
    post: async () => ({}),
    requestJson: async () => ({}),
  } as unknown as ServiceClient;

  const editor = new mods.EditorService({ connection, project, service });
  return { editor, connectionStore, requests, registry };
}

async function mountTestPlugins(
  editor: EditorService,
  bridge: CodeLspBridge,
  extraKinds: readonly FileKind[] = [],
) {
  const scope = Effect.runSync(Scope.make());
  const hostContext = await Effect.runPromise(
    Layer.build(PluginHost.layer).pipe(Scope.provide(scope)),
  );
  const host = Context.get(hostContext, PluginHost);
  const editorServicePlugin = definePlugin({
    name: "editor-service",
    provides: [mods.EditorServiceKey] as const,
    layer: () => Layer.succeed(mods.EditorServiceKey, editor),
  });
  const extraKindsPlugin = definePlugin({
    name: "extra-kinds",
    requires: [mods.EditorServiceKey] as const,
    layer: () =>
      Layer.effectDiscard(
        Effect.gen(function* () {
          const ed = yield* mods.EditorServiceKey;
          for (const kind of extraKinds) {
            yield* ed.fileKind(kind, "extra-kinds");
          }
        }),
      ),
  });
  await Effect.runPromise(
    host
      .loadAll([
        { plugin: editorServicePlugin },
        {
          plugin: mods.createDocumentPlugin(mods.createCommandDialogStore(), bridge),
        },
        { plugin: extraKindsPlugin },
      ])
      .pipe(Scope.provide(scope)),
  );
  return {
    dispose: () => Effect.runPromise(Scope.close(scope, undefined as never)),
  };
}

describe("Visual document tabs, document switcher, and Save All", () => {
  let prevLocalStorage: PropertyDescriptor | undefined;
  let prevSessionStorage: PropertyDescriptor | undefined;
  let prevDocument: PropertyDescriptor | undefined;

  beforeEach(() => {
    mods.clearPickerMemory();
    prevLocalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    prevSessionStorage = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
    prevDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
    Object.defineProperty(globalThis, "localStorage", { value: makeStorage(), configurable: true });
    Object.defineProperty(globalThis, "sessionStorage", {
      value: makeStorage(),
      configurable: true,
    });
    Object.defineProperty(globalThis, "document", {
      value: { getElementById: () => null, querySelector: () => null },
      configurable: true,
    });
  });

  afterEach(() => {
    if (prevLocalStorage) Object.defineProperty(globalThis, "localStorage", prevLocalStorage);
    else delete (globalThis as Record<string, unknown>).localStorage;
    if (prevSessionStorage) Object.defineProperty(globalThis, "sessionStorage", prevSessionStorage);
    else delete (globalThis as Record<string, unknown>).sessionStorage;
    if (prevDocument) Object.defineProperty(globalThis, "document", prevDocument);
    else delete (globalThis as Record<string, unknown>).document;
  });

  test("opening scenes/prefabs/tables appends tabs without duplicates, closing selects neighbor, and reorder/closeOthers/closeRight work", async () => {
    const { editor } = makeHarness({ dataFiles: ["data/items.csv"] });
    const codeStore = new mods.CodeWorkspaceStore();
    const fakeBridge = { store: codeStore } as unknown as CodeLspBridge;
    const mounted = await mountTestPlugins(editor, fakeBridge, [
      {
        files: ".csv",
        title: "Tables",
        icon: "grid",
        view: () => null,
      },
    ]);
    try {
      expect(editor.ui.state.openTabs).toEqual([]);

      editor.open("scenes/main.scene");
      editor.openTab("prefabs/enemies/slime.prefab");
      editor.open("data/items.csv");
      // Re-opening an existing tab must NOT duplicate or reorder it.
      editor.open("scenes/main.scene");
      expect(editor.ui.state.openTabs).toEqual([
        "scenes/main.scene",
        "prefabs/enemies/slime.prefab",
        "data/items.csv",
      ]);
      expect(editor.ui.state.file).toBe("scenes/main.scene");

      // Background openTab({ activate: false }) appends without changing active file.
      editor.openTab("scenes/f9/room-01.scene", { activate: false });
      expect(editor.ui.state.openTabs).toEqual([
        "scenes/main.scene",
        "prefabs/enemies/slime.prefab",
        "data/items.csv",
        "scenes/f9/room-01.scene",
      ]);
      expect(editor.ui.state.file).toBe("scenes/main.scene");

      // Reorder tabs cleanly.
      editor.reorderTab(3, 1);
      expect(editor.ui.state.openTabs).toEqual([
        "scenes/main.scene",
        "scenes/f9/room-01.scene",
        "prefabs/enemies/slime.prefab",
        "data/items.csv",
      ]);
      expect(mods.computeTabDropIndex(0, 2, "before")).toBe(1);
      expect(mods.computeTabDropIndex(0, 2, "after")).toBe(2);
      expect(mods.computeTabDropIndex(2, 0, "before")).toBe(0);
      expect(mods.computeTabDropIndex(2, 0, "after")).toBe(1);

      // Drag indicator suppresses self and adjacent no-op edges and resolves by path.
      const tabsNow = editor.ui.state.openTabs;
      expect(mods.resolveVisualTabDropIndicator(tabsNow, tabsNow[0]!, 0, "before")).toBeNull();
      expect(mods.resolveVisualTabDropIndicator(tabsNow, tabsNow[0]!, 1, "before")).toBeNull();
      expect(mods.resolveVisualTabDropIndicator(tabsNow, tabsNow[0]!, 1, "after")).toEqual({
        index: 1,
        side: "after",
      });
      expect(mods.resolveVisualTabDropIndicator(tabsNow, "missing.scene", 1, "after")).toBeNull();

      // Closing middle active tab selects right neighbor.
      editor.open("scenes/f9/room-01.scene");
      editor.closeTab("scenes/f9/room-01.scene");
      expect(editor.ui.state.openTabs).toEqual([
        "scenes/main.scene",
        "prefabs/enemies/slime.prefab",
        "data/items.csv",
      ]);
      expect(editor.ui.state.file).toBe("prefabs/enemies/slime.prefab");

      // Closing rightmost active tab selects left neighbor.
      editor.open("data/items.csv");
      editor.closeTab("data/items.csv");
      expect(editor.ui.state.openTabs).toEqual([
        "scenes/main.scene",
        "prefabs/enemies/slime.prefab",
      ]);
      expect(editor.ui.state.file).toBe("prefabs/enemies/slime.prefab");

      // closeTabsToRight and closeOtherTabs
      editor.open("data/items.csv");
      editor.closeTabsToRight("scenes/main.scene");
      expect(editor.ui.state.openTabs).toEqual(["scenes/main.scene"]);
      expect(editor.ui.state.file).toBe("scenes/main.scene");

      editor.open("prefabs/enemies/slime.prefab");
      editor.open("data/items.csv");
      editor.closeOtherTabs("prefabs/enemies/slime.prefab");
      expect(editor.ui.state.openTabs).toEqual(["prefabs/enemies/slime.prefab"]);
      expect(editor.ui.state.file).toBe("prefabs/enemies/slime.prefab");

      // Closing last remaining tab leaves 0 tabs and file: null.
      editor.closeTab("prefabs/enemies/slime.prefab");
      expect(editor.ui.state.openTabs).toEqual([]);
      expect(editor.ui.state.file).toBeNull();
    } finally {
      await mounted.dispose();
    }
  });

  test("persists openTabs per project in sessionStorage and handles deleted/renamed documents cleanly", () => {
    // Seed sessionStorage with duplicate and deleted entries for project-a, plus separate project-b entry.
    sessionStorage.setItem(
      "takten-editor.visualTabs.project-a",
      JSON.stringify([
        "scenes/main.scene",
        "scenes/deleted.scene",
        "scenes/main.scene",
        123,
        "scenes/f9/room-01.scene",
      ]),
    );
    sessionStorage.setItem(
      "takten-editor.visualTabs.project-b",
      JSON.stringify(["scenes/other.scene"]),
    );

    const { editor, connectionStore, registry } = makeHarness({
      projectName: "project-a",
      scenes: ["scenes/main.scene", "scenes/f9/room-01.scene", "scenes/f9/room-02.scene"],
    });

    // Deduplicated and pruned against live connection documents.
    expect(editor.ui.state.openTabs).toEqual(["scenes/main.scene", "scenes/f9/room-01.scene"]);
    expect(sessionStorage.getItem("takten-editor.visualTabs.project-b")).toBe(
      JSON.stringify(["scenes/other.scene"]),
    );

    // Open room-01, then simulate asset.rename of scenes/f9 -> scenes/f10.
    editor.open("scenes/f9/room-01.scene");
    const docsAfterRename = new Map(connectionStore.state.documents);
    const oldDoc = docsAfterRename.get("scenes/f9/room-01.scene")!;
    docsAfterRename.delete("scenes/f9/room-01.scene");
    docsAfterRename.set(
      "scenes/f10/room-01.scene",
      parseDocument(
        JSON.stringify({ entities: oldDoc.entities }),
        "scenes/f10/room-01.scene",
        registry,
      ),
    );
    const renameEntry: HistoryItem = {
      id: 1,
      source: "user:test",
      label: "asset.rename",
      time: Date.now(),
      commands: [{ name: "asset.rename", input: { from: "scenes/f9", to: "scenes/f10" } }],
      applied: true,
      moves: [{ from: "scenes/f9", to: "scenes/f10" }],
      values: [],
      changes: 0,
    };
    connectionStore.set({ documents: docsAfterRename, history: [renameEntry] });
    editor.syncOpenDocuments();

    expect(editor.ui.state.openTabs).toEqual(["scenes/main.scene", "scenes/f10/room-01.scene"]);
    expect(editor.ui.state.file).toBe("scenes/f10/room-01.scene");

    // Deleting active document falls back to neighbor tab without leaving stale entries.
    const docsAfterDelete = new Map(connectionStore.state.documents);
    docsAfterDelete.delete("scenes/f10/room-01.scene");
    connectionStore.set({ documents: docsAfterDelete });
    editor.syncOpenDocuments();
    expect(editor.ui.state.openTabs).toEqual(["scenes/main.scene"]);
    expect(editor.ui.state.file).toBe("scenes/main.scene");

    // Re-creating a new EditorService for project-a restores persisted openTabs from sessionStorage.
    const { editor: restored } = makeHarness({
      projectName: "project-a",
      scenes: ["scenes/main.scene"],
    });
    expect(restored.ui.state.openTabs).toEqual(["scenes/main.scene"]);
  });

  test("replays multi-step chained rename undos newest-first, ignores corrupt/unavailable sessionStorage, and prunes non-viewable data paths", async () => {
    // 1. Corrupt JSON and throwing sessionStorage fail safely without throwing.
    sessionStorage.setItem("takten-editor.visualTabs.corrupt-proj", "{invalid-json");
    const { editor: corruptEditor } = makeHarness({ projectName: "corrupt-proj" });
    expect(corruptEditor.ui.state.openTabs).toEqual([]);

    const origStorage = globalThis.sessionStorage;
    Object.defineProperty(globalThis, "sessionStorage", {
      value: {
        getItem: () => {
          throw new Error("storage disabled");
        },
        setItem: () => {
          throw new Error("storage quota");
        },
      },
      configurable: true,
    });
    try {
      const { editor: safeEditor } = makeHarness({ projectName: "blocked-proj" });
      safeEditor.open("scenes/main.scene");
      expect(safeEditor.ui.state.openTabs).toEqual(["scenes/main.scene"]);
    } finally {
      Object.defineProperty(globalThis, "sessionStorage", {
        value: origStorage,
        configurable: true,
      });
    }

    // 2. Multi-step chained rename undo (A -> B, then B -> C, both undone together) resolves C -> A.
    const {
      editor: chainEditor,
      connectionStore: chainConn,
      registry: chainReg,
    } = makeHarness({
      projectName: "chain-proj",
      scenes: ["scenes/a.scene", "scenes/main.scene"],
    });
    chainEditor.open("scenes/a.scene");

    const docsB = new Map(chainConn.state.documents);
    docsB.delete("scenes/a.scene");
    docsB.set(
      "scenes/b.scene",
      parseDocument(JSON.stringify({ entities: { root: {} } }), "scenes/b.scene", chainReg),
    );
    const step1: HistoryItem = {
      id: 1,
      source: "user:test",
      label: "asset.rename",
      time: 1,
      commands: [{ name: "asset.rename", input: { from: "scenes/a.scene", to: "scenes/b.scene" } }],
      applied: true,
      moves: [{ from: "scenes/a.scene", to: "scenes/b.scene" }],
      values: [],
      changes: 0,
    };
    chainConn.set({ documents: docsB, history: [step1] });
    chainEditor.syncOpenDocuments();
    expect(chainEditor.ui.state.openTabs).toEqual(["scenes/b.scene"]);

    const docsC = new Map(chainConn.state.documents);
    docsC.delete("scenes/b.scene");
    docsC.set(
      "scenes/c.scene",
      parseDocument(JSON.stringify({ entities: { root: {} } }), "scenes/c.scene", chainReg),
    );
    const step2: HistoryItem = {
      id: 2,
      source: "user:test",
      label: "asset.rename",
      time: 2,
      commands: [{ name: "asset.rename", input: { from: "scenes/b.scene", to: "scenes/c.scene" } }],
      applied: true,
      moves: [{ from: "scenes/b.scene", to: "scenes/c.scene" }],
      values: [],
      changes: 0,
    };
    chainConn.set({ documents: docsC, history: [step1, step2] });
    chainEditor.syncOpenDocuments();
    expect(chainEditor.ui.state.openTabs).toEqual(["scenes/c.scene"]);
    expect(chainEditor.ui.state.file).toBe("scenes/c.scene");

    // Undo BOTH step 1 and step 2 in one update: C must become A (not B!).
    const docsRestoredA = new Map(chainConn.state.documents);
    docsRestoredA.delete("scenes/c.scene");
    docsRestoredA.set(
      "scenes/a.scene",
      parseDocument(JSON.stringify({ entities: { root: {} } }), "scenes/a.scene", chainReg),
    );
    chainConn.set({
      documents: docsRestoredA,
      history: [
        { ...step1, applied: false },
        { ...step2, applied: false },
      ],
    });
    chainEditor.syncOpenDocuments();
    expect(chainEditor.ui.state.openTabs).toEqual(["scenes/a.scene"]);
    expect(chainEditor.ui.state.file).toBe("scenes/a.scene");

    // 3. Non-viewable data path (e.g. .curve.json) in sessionStorage never throws and is pruned once fileKinds loads.
    sessionStorage.setItem(
      "takten-editor.visualTabs.data-guard",
      JSON.stringify(["assets/ease.curve.json", "scenes/main.scene"]),
    );
    const { editor: dataGuardEditor } = makeHarness({
      projectName: "data-guard",
      scenes: ["scenes/main.scene"],
      dataFiles: ["assets/ease.curve.json"],
    });
    // Calling syncOpenDocuments when active file disappears onto non-viewable neighbor must not throw.
    dataGuardEditor.ui.set({ file: "scenes/missing.scene" });
    dataGuardEditor.syncOpenDocuments();
    expect(dataGuardEditor.ui.state.file).toBe("scenes/main.scene");

    const codeStore = new mods.CodeWorkspaceStore();
    const mounted = await mountTestPlugins(
      dataGuardEditor,
      { store: codeStore } as unknown as CodeLspBridge,
      [{ files: ".curve.json", asset: "curve", title: "Curve", icon: "line" }],
    );
    try {
      dataGuardEditor.syncOpenDocuments();
      expect(dataGuardEditor.ui.state.openTabs).toEqual(["scenes/main.scene"]);
    } finally {
      await mounted.dispose();
    }
  });

  test("Cmd/Ctrl+W in Visual mode closes only active visual tab, guards unsaved, and is a strict no-op at 0 tabs", () => {
    const { editor, connectionStore } = makeHarness({
      scenes: ["scenes/main.scene", "scenes/f9/room-01.scene"],
    });
    const codeStore = new mods.CodeWorkspaceStore();
    const fakeCodeBridge = { store: codeStore } as unknown as CodeLspBridge;
    const controls: WindowControlAction[] = [];

    const closeHandler = mods.createEditorCloseTabOrDiffHandler(codeStore, fakeCodeBridge, editor);
    const desktopBridge = createDesktopBridge({
      isDesktop: true,
      perform: () => {},
      closeActiveTabOrDiff: closeHandler,
      windowControl: (action) => controls.push(action),
    });

    editor.open("scenes/main.scene");
    editor.open("scenes/f9/room-01.scene");

    // Mark room-01 unsaved: unmounted close fails safe (keeps tab open, never closes window).
    connectionStore.set({
      status: { ...connectionStore.state.status, unsaved: ["scenes/f9/room-01.scene"] },
    });
    desktopBridge.handleMenuCommand("window.closeTabOrWindow");
    expect(controls).toEqual([]);
    expect(editor.ui.state.openTabs).toEqual(["scenes/main.scene", "scenes/f9/room-01.scene"]);

    // Clear unsaved: Cmd/Ctrl+W closes active visual tab and selects neighbor.
    connectionStore.set({
      status: { ...connectionStore.state.status, unsaved: [] },
    });
    desktopBridge.handleMenuCommand("window.closeTabOrWindow");
    expect(controls).toEqual([]);
    expect(editor.ui.state.openTabs).toEqual(["scenes/main.scene"]);
    expect(editor.ui.state.file).toBe("scenes/main.scene");

    // Close last remaining visual tab.
    desktopBridge.handleMenuCommand("window.closeTabOrWindow");
    expect(controls).toEqual([]);
    expect(editor.ui.state.openTabs).toEqual([]);
    expect(editor.ui.state.file).toBeNull();

    // At 0 open tabs: strict safe no-op, NEVER closes project window!
    expect(closeHandler()).toBe(false);
    desktopBridge.handleMenuCommand("window.closeTabOrWindow");
    expect(controls).toEqual([]);
    expect(editor.ui.state.openTabs).toEqual([]);

    // Cmd/Ctrl+Shift+W (window.closeWindow) exclusively closes the project window.
    desktopBridge.handleMenuCommand("window.closeWindow");
    expect(controls).toEqual(["close"]);
    desktopBridge.dispose();
  });

  test("disambiguates colliding leaf tab names and renders 30px VisualDocTabs with startScene badge, dirty dot, and full ContextMenu", () => {
    const labels = mods.disambiguateTabLabels([
      "scenes/main.scene",
      "scenes/act1/f1/room.scene",
      "scenes/act2/f1/room.scene",
      "scenes/boss.scene",
      "scenes/boss.prefab",
    ]);
    expect(labels.get("scenes/main.scene")).toBe("main");
    expect(labels.get("scenes/act1/f1/room.scene")).toBe("act1/f1/room");
    expect(labels.get("scenes/act2/f1/room.scene")).toBe("act2/f1/room");
    expect(labels.get("scenes/boss.scene")).toBe("scenes/boss.scene");
    expect(labels.get("scenes/boss.prefab")).toBe("scenes/boss.prefab");

    const { editor } = makeHarness({
      startScene: "scenes/main.scene",
      scenes: ["scenes/main.scene", "scenes/f1/room.scene", "scenes/f2/room.scene"],
      unsaved: ["scenes/f1/room.scene"],
    });
    editor.open("scenes/main.scene");
    editor.open("scenes/f1/room.scene");
    editor.open("scenes/f2/room.scene");

    const html = renderToStaticMarkup(
      createElement(
        mods.EditorProvider,
        { value: editor },
        createElement(mods.TooltipProvider, null, createElement(mods.VisualDocTabs)),
      ),
    );
    expect(html).toContain('data-visual-tabs=""');
    expect(html).toContain("f1/room");
    expect(html).toContain("f2/room");
    expect(html).toContain('data-entry-badge=""');
    expect(html).toContain("Entry");
    expect(html).toContain('data-dirty-dot=""');

    // Verify 30px height and user-select: none on the visual tab strip.
    const stripClass = /data-visual-tabs="" class="([^"]+)"/.exec(html)?.[1] ?? "";
    const stripCss = cssRulesForClasses(mods.css, stripClass);
    expect(stripCss).toContain("user-select:none");
    expect(stripCss).toMatch(/height:var\(--x/);

    // Verify all 5 context menu actions and callbacks.
    const events: string[] = [];
    const openedCode: Array<{ file: string }> = [];
    const unregisterCode = mods.registerInternalCodeOpener((loc) => {
      openedCode.push({ file: loc.file });
    });
    const origShowPanel = editor.showPanel.bind(editor);
    editor.showPanel = (id) => {
      events.push(`panel:${id}`);
      if (id !== "assets") origShowPanel(id);
    };
    const origFocusAsset = editor.focusAsset.bind(editor);
    editor.focusAsset = (file) => {
      events.push(`focus:${file}`);
      origFocusAsset(file);
    };
    try {
      const menu = mods.buildVisualTabMenuItems({
        path: "scenes/f1/room.scene",
        index: 1,
        openTabs: editor.ui.state.openTabs,
        onClose: (p) => events.push(`close:${p}`),
        onCloseOthers: (p) => editor.closeOtherTabs(p),
        onCloseRight: (p) => editor.closeTabsToRight(p),
        onRevealInAssets: (p) => editor.focusAsset(p),
        onOpenInCode: (p) => mods.openCodeLocation(editor, { file: p }),
      });
      expect(menu.closeActions.map((a) => a.title)).toEqual([
        "Close",
        "Close Others",
        "Close to the Right",
      ]);
      expect(menu.navigationActions.map((a) => a.title)).toEqual([
        "Reveal in Assets",
        "Open in Code",
      ]);

      menu.navigationActions[0]!.run();
      menu.navigationActions[1]!.run();
      expect(events).toEqual(["focus:scenes/f1/room.scene", "panel:assets"]);
      expect(editor.focusedAsset.state.current?.file).toBe("scenes/f1/room.scene");
      expect(openedCode).toEqual([{ file: "scenes/f1/room.scene" }]);

      menu.closeActions[2]!.run();
      expect(editor.ui.state.openTabs).toEqual(["scenes/main.scene", "scenes/f1/room.scene"]);
      menu.closeActions[1]!.run();
      expect(editor.ui.state.openTabs).toEqual(["scenes/f1/room.scene"]);
    } finally {
      unregisterCode();
    }
  });

  test("DocumentSwitcher provides scope tabs, cross-tab search merge, opaque sticky folder headers, short leaf names, Entry badge, fixed order, and scrollMemoryKey", async () => {
    const { editor } = makeHarness({
      startScene: "scenes/main.scene",
      scenes: ["scenes/main.scene", "scenes/f9/room-01.scene", "scenes/f9/room-02.scene"],
      prefabs: ["prefabs/enemies/slime.prefab"],
      dataFiles: ["data/items.csv"],
      unsaved: ["scenes/f9/room-02.scene"],
    });
    const codeStore = new mods.CodeWorkspaceStore();
    const fakeBridge = { store: codeStore } as unknown as CodeLspBridge;
    const mounted = await mountTestPlugins(editor, fakeBridge, [
      { files: ".csv", title: "Tables", icon: "grid", view: () => null },
    ]);
    try {
      editor.open("scenes/f9/room-02.scene");
      editor.open("scenes/main.scene");

      const model = mods.buildDocumentSwitcherModel({
        files: [
          ...editor.connection.state.documents.keys(),
          ...editor.connection.state.data.keys(),
        ],
        fileKinds: editor.extensions.state.fileKinds,
        canOpen: (path) => editor.canOpen(path),
        matchesKind: (kind, path) =>
          typeof kind.files === "string" ? path.endsWith(kind.files) : kind.files.test(path),
        startScene: editor.project.startScene,
        unsaved: new Set(["scenes/f9/room-02.scene"]),
        recentFiles: editor.ui.state.recentFiles,
      });

      expect(model.tabs.map((t) => `${t.id}:${t.label}:${t.count}`)).toEqual([
        "browse:All:5",
        "scene:Scenes:3",
        "prefab:Prefabs:1",
        "data:Data:1",
        "recent:Recent:2",
      ]);

      // Fixed spatial order: selecting scenes/f9/room-02.scene does NOT hoist it above room-01.
      const browse = mods.orderPickerItems(
        model.items,
        model.first,
        "",
        "scenes/f9/room-02.scene",
        "browse",
      );
      expect(browse.sections.map((s) => s.title)).toEqual([
        "data",
        "prefabs/enemies",
        "scenes",
        "scenes/f9",
      ]);
      expect(browse.order.map((item) => `${item.title}:${item.hint ?? ""}`)).toEqual([
        "items:",
        "slime:",
        "main:Entry",
        "room-01:",
        "room-02:Unsaved",
      ]);

      // Cross-tab search: while on "prefab" tab, typing "room" searches across all tabs without duplicates.
      const searched = mods.orderPickerItems(model.items, model.first, "room", undefined, "prefab");
      expect(searched.order.map((i) => i.id)).toEqual([
        "scenes/f9/room-01.scene",
        "scenes/f9/room-02.scene",
      ]);

      // Recent tab preserves most-recent-first order.
      const recentBrowse = mods.orderPickerItems(model.items, model.first, "", undefined, "recent");
      expect(recentBrowse.order.map((i) => i.id)).toEqual([
        "scenes/main.scene",
        "scenes/f9/room-02.scene",
      ]);

      // Render Picker with scrollMemoryKey="document-switcher" and verify sticky opaque folder headings.
      const pickerHtml = renderToStaticMarkup(
        createElement(mods.Picker, {
          scrollMemoryKey: "document-switcher",
          tabs: model.tabs,
          defaultTab: model.defaultTab,
          first: model.first,
          items: model.items,
          current: "scenes/main.scene",
          placeholder: "Choose File",
          empty: "No matching files",
          onPick: () => {},
        }),
      );
      expect(pickerHtml).toContain("scenes/f9");
      expect(pickerHtml).toContain("Entry");
      const headingClass =
        /data-picker-sticky-heading="" class="([^"]+)"/.exec(pickerHtml)?.[1] ?? "";
      const headingCss = cssRulesForClasses(mods.css, headingClass);
      expect(headingCss).toContain("position:sticky");
      expect(headingCss).toContain("top:0");
      expect(headingCss).toContain("background-color:");

      // scrollMemoryKey="document-switcher" preserves scroll offset across reopen cycles.
      const ctrl1 = mods.createPickerScrollController("document-switcher");
      const scroller = { scrollTop: 0 };
      ctrl1.tryRestore(scroller, {
        query: "",
        hasSections: true,
        isGrid: false,
        gridMeasured: false,
      });
      scroller.scrollTop = 164;
      ctrl1.onScroll(164, "");
      expect(mods.readPickerMemory("document-switcher")?.scrollTop).toBe(164);

      const ctrl2 = mods.createPickerScrollController("document-switcher");
      const reopened = { scrollTop: 0 };
      expect(
        ctrl2.tryRestore(reopened, {
          query: "",
          hasSections: true,
          isGrid: false,
          gridMeasured: false,
        }),
      ).toBe("restored");
      expect(reopened.scrollTop).toBe(164);
    } finally {
      await mounted.dispose();
    }
  });

  test("ViewModeSwitch shows inactive-mode dirty dot, SaveState shows popover trigger, CodeState docks under TopBar, and saveAll flushes both code and visual docs", async () => {
    const { editor, connectionStore, requests } = makeHarness({
      unsaved: ["scenes/main.scene"],
    });
    const codeStore = new mods.CodeWorkspaceStore();
    const savedCodeFiles: string[] = [];
    const codeBridge = {
      store: codeStore,
      saveFile: async (file: string) => {
        savedCodeFiles.push(file);
        codeStore.patchTab(file, { dirty: false });
        return true;
      },
      enterCodeMode: () => codeStore.setMode("code"),
      handoffCleanManagedTabs: async () => {},
      canUndoActiveEditor: () => false,
      canRedoActiveEditor: () => false,
      canFindInActiveEditor: () => false,
    } as unknown as CodeLspBridge;

    const mounted = await mountTestPlugins(editor, codeBridge);
    try {
      codeStore.upsertTab({
        file: "src/player.ts",
        languageId: "typescript",
        text: "export const hp = 2;",
        savedText: "export const hp = 1;",
        baseHash: "h1",
        version: 2,
        savedVersion: 1,
        dirty: true,
        readOnly: false,
        access: "rw",
        ownerSessionId: "s1",
        managed: false,
      });
      codeStore.upsertTab({
        file: "src/readonly.ts",
        languageId: "typescript",
        text: "const ro = true;",
        baseHash: "h2",
        version: 1,
        savedVersion: 1,
        dirty: true,
        readOnly: true,
        access: "ro",
        ownerSessionId: "s1",
        managed: false,
      });

      const renderSwitch = () =>
        renderToStaticMarkup(
          createElement(
            mods.EditorProvider,
            { value: editor },
            createElement(
              mods.CodeBridgeProvider,
              { value: codeBridge },
              createElement(
                mods.TooltipProvider,
                null,
                createElement(mods.ViewModeSwitch),
                createElement(mods.SaveState),
              ),
            ),
          ),
        );

      // Visual mode with dirty code tab -> shows dot on inactive "Code" tab, not on active "Scene" tab.
      codeStore.setMode("visual");
      const visualHtml = renderSwitch();
      expect(visualHtml).toContain('data-inactive-dirty="code"');
      expect(visualHtml).not.toContain('data-inactive-dirty="visual"');
      expect(visualHtml).toContain('data-save-state-trigger=""');
      expect(visualHtml).toContain("3 unsaved files");

      // Code mode with unsaved visual doc -> shows dot on inactive "Scene" tab, not on active "Code" tab.
      codeStore.setMode("code");
      const codeHtml = renderSwitch();
      expect(codeHtml).toContain('data-inactive-dirty="visual"');
      expect(codeHtml).not.toContain('data-inactive-dirty="code"');

      // saveAll action (Mod+Alt+S) is reachable via runShortcut in BOTH Visual and Code modes (including macOS Option+S)
      // and flushes writable dirty code tabs AND visual session save.
      const saveAllAction = editor.extensions.state.actions.find((a) => a.id === "saveAll");
      expect(saveAllAction).toBeDefined();
      expect(saveAllAction?.shortcut).toBe("Mod+Alt+S");
      expect(editor.blocked(saveAllAction!)).toBeNull();

      const fakeTarget = { closest: () => null } as unknown as EventTarget;
      const isMac = /Mac|iP(?:hone|ad|od)/.test(globalThis.navigator?.platform ?? "");
      const makeOptSEvent = (target: EventTarget) => {
        let prevented = false;
        return {
          key: isMac ? "ß" : "s",
          code: "KeyS",
          metaKey: isMac,
          ctrlKey: !isMac,
          shiftKey: false,
          altKey: true,
          isComposing: false,
          keyCode: 0,
          defaultPrevented: false,
          target,
          preventDefault: () => {
            prevented = true;
          },
          wasPrevented: () => prevented,
        } as unknown as KeyboardEvent & { wasPrevented(): boolean };
      };
      const codeTarget = {
        closest: (selector: string) => (selector === "[data-code-editor]" ? {} : null),
      } as unknown as EventTarget;
      const evVisual = makeOptSEvent(fakeTarget);
      expect(mods.runShortcut(evVisual, editor, "visual")?.id).toBe("saveAll");
      expect(evVisual.wasPrevented()).toBe(true);
      const evCode = makeOptSEvent(codeTarget);
      expect(mods.runShortcut(evCode, editor, "code")?.id).toBe("saveAll");
      expect(evCode.wasPrevented()).toBe(true);

      await saveAllAction!.run();
      expect(savedCodeFiles).toEqual(["src/player.ts"]);
      expect(requests).toEqual([{ type: "save" }]);

      // Clear remaining unsaved states -> saveAll becomes blocked.
      codeStore.patchTab("src/readonly.ts", { dirty: false });
      connectionStore.set({ status: { ...connectionStore.state.status, unsaved: [] } });
      expect(editor.blocked(saveAllAction!)).not.toBeNull();

      // App mounts VisualDocTabs directly above <main data-canvas> in Visual mode,
      // hides it in Code mode, flattens main top corners when visual tabs are visible,
      // and docks CodeState directly under TopBar (not position:fixed).
      editor.open("scenes/main.scene");
      const shell = new mods.Shell();
      shell.set({ code: { error: "src/main.ts(1,1): error TS2304" } });
      const commandDialog = mods.createCommandDialogStore();
      const naming = new Store({ open: false });

      codeStore.setMode("visual");
      const appVisualHtml = renderToStaticMarkup(
        createElement(
          mods.EditorProvider,
          { value: editor },
          createElement(
            mods.CodeBridgeProvider,
            { value: codeBridge },
            createElement(mods.App, { shell, commandDialog, naming }),
          ),
        ),
      );
      const headerEnd = appVisualHtml.indexOf("</header>");
      const alertStart = appVisualHtml.indexOf('role="alert"');
      const tabsStart = appVisualHtml.indexOf('data-visual-tabs=""');
      const mainStart = appVisualHtml.indexOf("<main");
      expect(headerEnd).toBeGreaterThan(-1);
      expect(alertStart).toBeGreaterThan(headerEnd);
      expect(tabsStart).toBeGreaterThan(alertStart);
      expect(mainStart).toBeGreaterThan(tabsStart);

      const alertClass = /class="([^"]+)" role="alert"/.exec(appVisualHtml)?.[1] ?? "";
      const alertCss = cssRulesForClasses(mods.css, alertClass);
      expect(alertCss).not.toContain("position:fixed");

      const mainClass = /<main[^>]*class="([^"]+)"/.exec(appVisualHtml)?.[1] ?? "";
      const mainCss = cssRulesForClasses(mods.css, mainClass);
      expect(mainCss).toContain("border-start-start-radius:0");
      expect(mainCss).toContain("border-start-end-radius:0");

      // When openTabs === [], main restores rounded top corners.
      editor.closeTab("scenes/main.scene");
      const appNoTabsHtml = renderToStaticMarkup(
        createElement(
          mods.EditorProvider,
          { value: editor },
          createElement(
            mods.CodeBridgeProvider,
            { value: codeBridge },
            createElement(mods.App, { shell, commandDialog, naming }),
          ),
        ),
      );
      expect(appNoTabsHtml).not.toContain('data-visual-tabs=""');
      const mainNoTabsClass = /<main[^>]*class="([^"]+)"/.exec(appNoTabsHtml)?.[1] ?? "";
      expect(cssRulesForClasses(mods.css, mainNoTabsClass)).not.toContain(
        "border-start-start-radius:0",
      );

      editor.open("scenes/main.scene");
      codeStore.setMode("code");
      const appCodeHtml = renderToStaticMarkup(
        createElement(
          mods.EditorProvider,
          { value: editor },
          createElement(
            mods.CodeBridgeProvider,
            { value: codeBridge },
            createElement(mods.App, { shell, commandDialog, naming }),
          ),
        ),
      );
      expect(appCodeHtml).not.toContain('data-visual-tabs=""');
    } finally {
      await mounted.dispose();
    }
  });

  test("performSaveAll isolates per-file code save failures and coalesces concurrent runs", async () => {
    const { editor, connectionStore } = makeHarness({
      unsaved: ["scenes/main.scene"],
    });
    editor.unfinished.set({ files: new Map([["scenes/main.scene", "missing sprite"]]) });

    let saveRpcCount = 0;
    let releaseSave!: () => void;
    const saveGate = new Promise<void>((resolve) => {
      releaseSave = resolve;
    });
    (editor.connection as unknown as { request: (msg: unknown) => Promise<unknown> }).request =
      async (msg: unknown) => {
        if ((msg as { type?: string }).type === "save") {
          saveRpcCount += 1;
          await saveGate;
        }
        return {};
      };

    const codeStore = new mods.CodeWorkspaceStore();
    for (const file of ["src/fail.ts", "src/ok.ts"]) {
      codeStore.upsertTab({
        file,
        languageId: "typescript",
        text: "export const x = 2;",
        savedText: "export const x = 1;",
        baseHash: "h",
        version: 2,
        savedVersion: 1,
        dirty: true,
        readOnly: false,
        access: "rw",
        ownerSessionId: "s1",
        managed: false,
      });
    }

    const recordedNotices: Array<{ readonly title?: string; readonly description?: string }> = [];
    const origAddNotice = editor.notices.add.bind(editor.notices);
    editor.notices.add = (opts) => {
      recordedNotices.push({
        ...(typeof opts.title === "string" ? { title: opts.title } : {}),
        ...(typeof opts.description === "string" ? { description: opts.description } : {}),
      });
      return origAddNotice(opts);
    };

    const attemptedCodeSaves: string[] = [];
    const codeBridge = {
      store: codeStore,
      saveFile: async (file: string) => {
        attemptedCodeSaves.push(file);
        if (file === "src/fail.ts") throw new Error("disk write failed");
        codeStore.patchTab(file, { dirty: false });
        return true;
      },
    };

    // Trigger two concurrent performSaveAll runs while visual save is in flight.
    const p1 = mods.performSaveAll(editor, codeBridge);
    const p2 = mods.performSaveAll(editor, codeBridge);
    expect(p1).toBe(p2);

    await Bun.sleep(10);
    // Failing src/fail.ts must NOT abort src/ok.ts or visual save RPC.
    expect(attemptedCodeSaves).toEqual(["src/fail.ts", "src/ok.ts"]);
    expect(codeStore.tabOf("src/ok.ts")?.dirty).toBe(false);
    expect(codeStore.tabOf("src/fail.ts")?.dirty).toBe(true);
    expect(saveRpcCount).toBe(1);
    expect(recordedNotices.some((n) => n.description?.includes("disk write failed"))).toBe(true);

    releaseSave();
    await Promise.all([p1, p2]);
    // Only ONE notWritten notice emitted across the coalesced run.
    const notWrittenNotices = recordedNotices.filter((n) => n.description === "missing sprite");
    expect(notWrittenNotices).toHaveLength(1);

    // After coalesced run settles, a subsequent save starts cleanly.
    connectionStore.set({
      status: { ...connectionStore.state.status, unsaved: ["scenes/main.scene"] },
    });
    await mods.performSaveAll(editor, codeBridge);
    expect(saveRpcCount).toBe(2);
  });

  test("VisualDocTabs keyboard navigation, unsaved close dialog error handling & re-entrancy, and SaveState popover interactions work in real WebView DOM", async () => {
    const clientDir = import.meta.dir;
    const editorSrcDir = dirname(clientDir);
    const uiDir = join(editorSrcDir, "ui");
    const harnessDir = await mkdtemp(join(tmpdir(), "takten-visual-tabs-dom-"));
    const harnessEntry = join(harnessDir, "harness.tsx");
    await Bun.write(
      harnessEntry,
      `
import { createRoot } from "react-dom/client";
import { ComponentRegistry, parseDocument } from "@takten/scene";
import { Effect } from "effect";
import { EditorService } from ${JSON.stringify(join(clientDir, "editor.ts"))};
import { EditorProvider } from ${JSON.stringify(join(clientDir, "hooks.ts"))};
import { CodeBridgeProvider } from ${JSON.stringify(join(clientDir, "code", "context.ts"))};
import { CodeWorkspaceStore } from ${JSON.stringify(join(clientDir, "code", "store.ts"))};
import { SaveState } from ${JSON.stringify(join(clientDir, "app.tsx"))};
import { VisualDocTabs } from ${JSON.stringify(join(clientDir, "visualTabs.tsx"))};
import { Store } from ${JSON.stringify(join(clientDir, "store.ts"))};
import { TooltipProvider } from ${JSON.stringify(join(uiDir, "index.ts"))};

const registry = new ComponentRegistry();
const scenes = ["scenes/main.scene", "scenes/f9/room-01.scene", "scenes/f9/room-02.scene"];
const documents = new Map(
  scenes.map((path) => [path, parseDocument(JSON.stringify({ entities: { root: {} } }), path, registry)]),
);
const connectionStore = new Store({
  connection: "open",
  source: "user:test",
  documents,
  assets: [],
  data: new Map(),
  startScene: "scenes/main.scene",
  assetsFolder: "assets",
  catalog: { commands: [], definitions: {}, components: {}, presets: [] },
  status: {
    unsaved: ["scenes/f9/room-01.scene", "scenes/f9/room-02.scene"],
    conflicts: [],
    diskProblems: [],
    canUndo: false,
    canRedo: false,
    busy: null,
  },
  history: [],
});

let failSave = true;
const connection = Object.assign(connectionStore, {
  ready: async () => {},
  dispose: () => {},
  run: async () => ({}),
  drag: () => ({ update: () => {}, commit: async () => {}, bail: () => {} }),
  request: async (msg: { type?: string }) => {
    if (msg.type === "save") {
      if (failSave) throw new Error("simulated save conflict");
      connectionStore.set({
        status: { ...connectionStore.state.status, unsaved: [] },
      });
    }
    return {};
  },
});

const editor = new EditorService({
  connection: connection as never,
  project: {
    name: "dom-test",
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
    game: { inputs: [], configure: () => Effect.die("unused") },
  },
  service: { get: async () => ({}), post: async () => ({}), requestJson: async () => ({}) } as never,
});

const codeStore = new CodeWorkspaceStore();
codeStore.upsertTab({
  file: "src/player.ts",
  languageId: "typescript",
  text: "const hp = 2;",
  savedText: "const hp = 1;",
  baseHash: "h1",
  version: 2,
  savedVersion: 1,
  dirty: true,
  readOnly: false,
  access: "rw",
  ownerSessionId: "s1",
  managed: false,
});
const openedCodeCalls: Array<{ file: string; opts: unknown }> = [];
const codeBridge = {
  store: codeStore,
  openFile: async (file: string, opts: unknown) => {
    openedCodeCalls.push({ file, opts });
  },
  saveFile: async () => true,
  enterCodeMode: () => codeStore.setMode("code"),
  handoffCleanManagedTabs: async () => {},
};

editor.open("scenes/main.scene");
editor.open("scenes/f9/room-01.scene");
editor.open("scenes/f9/room-02.scene");
editor.open("scenes/main.scene");

const recordedNotices: Array<{ readonly title?: string; readonly description?: string }> = [];
const origAddNotice = editor.notices.add.bind(editor.notices);
editor.notices.add = (opts) => {
  recordedNotices.push(opts);
  return origAddNotice(opts);
};

(window as unknown as Record<string, unknown>).__test = {
  editor,
  recordedNotices,
  openedCodeCalls,
  setFailSave: (next: boolean) => {
    failSave = next;
  },
};

const rootEl = document.getElementById("root")!;
createRoot(rootEl).render(
  <EditorProvider value={editor}>
    <CodeBridgeProvider value={codeBridge as never}>
      <TooltipProvider>
        <div style={{ display: "flex", flexDirection: "column", gap: 8, padding: 12 }}>
          <SaveState />
          <VisualDocTabs />
        </div>
      </TooltipProvider>
    </CodeBridgeProvider>
  </EditorProvider>,
);
`,
    );

    const styles = editorStyles();
    const resolveWorkspace: import("bun").BunPlugin = {
      name: "resolve-visual-tabs-browser",
      setup(build) {
        build.onResolve({ filter: /^[^./]/ }, (args) => {
          if (args.path.startsWith("node:") || args.path.startsWith("bun:")) return undefined;
          try {
            return { path: Bun.resolveSync(args.path, clientDir) };
          } catch {
            return undefined;
          }
        });
      },
    };
    const built = await Bun.build({
      entrypoints: [harnessEntry],
      outdir: harnessDir,
      naming: "harness.js",
      target: "browser",
      plugins: [resolveWorkspace, styles.plugin],
    });
    if (!built.success) {
      await rm(harnessDir, { recursive: true, force: true });
      throw new Error(built.logs.map((l) => l.message).join("\n"));
    }
    const js = await built.outputs.find((o) => o.kind === "entry-point")!.text();
    const resetCss = await Bun.file(join(uiDir, "reset.css")).text();
    const css = await styles.css();
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/harness.js") {
          return new Response(js, { headers: { "content-type": "text/javascript" } });
        }
        return new Response(
          `<!doctype html><html><head><meta charset="utf-8"><style>${resetCss}\n${css}</style></head><body><div id="root"></div><script type="module" src="/harness.js"></script></body></html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      },
    });

    const view = await openWebView({ width: 900, height: 600 });
    try {
      await view.navigate(`http://127.0.0.1:${server.port}/`);
      for (let i = 0; i < 60; i++) {
        const ready = await view.evaluate(`Boolean(document.querySelector('[data-visual-tabs]'))`);
        if (ready) break;
        await Bun.sleep(25);
      }

      // 1. Roving tabIndex & ArrowRight / ArrowLeft / End / Home keyboard navigation.
      const initialTabs = (await view.evaluate(`(() => {
        const tabs = [...document.querySelectorAll('[data-visual-tabs] [role="tab"]')];
        return tabs.map((t) => ({ path: t.getAttribute('data-visual-tab'), tabIndex: t.tabIndex, selected: t.getAttribute('aria-selected') }));
      })()`)) as Array<{ path: string; tabIndex: number; selected: string }>;
      expect(initialTabs).toEqual([
        { path: "scenes/main.scene", tabIndex: 0, selected: "true" },
        { path: "scenes/f9/room-01.scene", tabIndex: -1, selected: "false" },
        { path: "scenes/f9/room-02.scene", tabIndex: -1, selected: "false" },
      ]);

      await view.evaluate(`(() => {
        const first = document.querySelector('[data-visual-tab="scenes/main.scene"]');
        first.focus();
        first.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      })()`);
      await Bun.sleep(20);
      expect(await view.evaluate(`window.__test.editor.ui.state.file`)).toBe(
        "scenes/f9/room-01.scene",
      );
      expect(await view.evaluate(`document.activeElement?.getAttribute('data-visual-tab')`)).toBe(
        "scenes/f9/room-01.scene",
      );

      await view.evaluate(`(() => {
        document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
      })()`);
      await Bun.sleep(20);
      expect(await view.evaluate(`window.__test.editor.ui.state.file`)).toBe(
        "scenes/f9/room-02.scene",
      );

      await view.evaluate(`(() => {
        document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
      })()`);
      await Bun.sleep(20);
      expect(await view.evaluate(`window.__test.editor.ui.state.file`)).toBe("scenes/main.scene");

      // 2. Unsaved close dialog: re-entrancy guard + failed save reports notice & keeps dialog open + retry succeeds.
      await view.evaluate(`(() => {
        const btn = document.querySelector('[data-visual-tab="scenes/f9/room-01.scene"] button');
        btn.click();
      })()`);
      await Bun.sleep(30);
      expect(await view.evaluate(`Boolean(document.querySelector('[role="dialog"]'))`)).toBe(true);
      expect(await view.evaluate(`document.querySelector('[role="dialog"]').innerText`)).toContain(
        "scenes/f9/room-01.scene",
      );

      // Attempting to close a second dirty tab while dialog is open must NOT overwrite the dialog target.
      await view.evaluate(`(() => {
        const btn2 = document.querySelector('[data-visual-tab="scenes/f9/room-02.scene"] button');
        btn2.click();
      })()`);
      await Bun.sleep(20);
      expect(await view.evaluate(`document.querySelector('[role="dialog"]').innerText`)).toContain(
        "scenes/f9/room-01.scene",
      );

      // Click "Save & Close" while save fails -> error goes to editor.notices, no unhandled rejection, dialog stays open.
      await view.evaluate(`(() => {
        const btns = [...document.querySelectorAll('[role="dialog"] button')];
        btns.find((b) => b.innerText.includes('Save & Close')).click();
      })()`);
      await Bun.sleep(40);
      expect(await view.evaluate(`Boolean(document.querySelector('[role="dialog"]'))`)).toBe(true);
      expect(
        await view.evaluate(
          `window.__test.recordedNotices.some((n) => n.description?.includes('simulated save conflict'))`,
        ),
      ).toBe(true);
      expect(await view.evaluate(`window.__test.editor.ui.state.openTabs`)).toEqual([
        "scenes/main.scene",
        "scenes/f9/room-01.scene",
        "scenes/f9/room-02.scene",
      ]);

      // Allow save to succeed and retry "Save & Close" -> dialog closes and room-01 closes cleanly.
      await view.evaluate(`(() => {
        window.__test.setFailSave(false);
        const btns = [...document.querySelectorAll('[role="dialog"] button')];
        btns.find((b) => b.innerText.includes('Save & Close')).click();
      })()`);
      for (let i = 0; i < 30; i++) {
        const openDialog = await view.evaluate(
          `Boolean(document.querySelector('[role="dialog"]'))`,
        );
        if (!openDialog) break;
        await Bun.sleep(20);
      }
      expect(await view.evaluate(`Boolean(document.querySelector('[role="dialog"]'))`)).toBe(false);
      expect(await view.evaluate(`window.__test.editor.ui.state.openTabs`)).toEqual([
        "scenes/main.scene",
        "scenes/f9/room-02.scene",
      ]);

      // 3. SaveState popover: pinned header outside scroll container + click code file invokes openFile({ switchMode: true }).
      await view.evaluate(`document.querySelector('[data-save-state-trigger]').click()`);
      await Bun.sleep(30);
      const popoverInfo = (await view.evaluate(`(() => {
        const head = document.querySelector('[data-save-state-header]');
        const scroll = head?.parentElement?.querySelector('[data-scroll-fade]');
        const codeRow = [...document.querySelectorAll('[data-save-state-header] ~ * button')].find((b) => b.innerText.includes('src/player.ts'));
        codeRow?.click();
        return { hasHeader: Boolean(head), hasSeparateScroll: Boolean(scroll && !scroll.contains(head)) };
      })()`)) as { hasHeader: boolean; hasSeparateScroll: boolean };
      expect(popoverInfo).toEqual({ hasHeader: true, hasSeparateScroll: true });
      await Bun.sleep(20);
      expect(await view.evaluate(`window.__test.openedCodeCalls`)).toEqual([
        { file: "src/player.ts", opts: { switchMode: true, activate: true } },
      ]);
    } finally {
      await view.close();
      server.stop(true);
      await rm(harnessDir, { recursive: true, force: true });
    }
  });
});
