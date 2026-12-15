import { afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { dirname, join } from "node:path";
import { ComponentRegistry, parseDocument } from "@takten/scene";
import type { ClientState, SessionClient } from "@takten/session/client";
import { Effect } from "effect";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";

import type { TooltipProvider as TooltipProviderType } from "../ui";
import type { EditableProject } from "../project";
import type * as ThemeModule from "../ui/theme";
import { compileEditorTestModule, EDITOR_TEST_BUILD_TIMEOUT_MS } from "../ui/testBundle";
import { installTestDom } from "../ui/testDomHarness";
import type { App as AppType, Shell as ShellType } from "./app";
import type { CodeWorkspace as CodeWorkspaceType } from "./code/CodeWorkspace";
import type { CodeBridgeProvider as CodeBridgeProviderType } from "./code/context";
import type { CodeLspBridge } from "./code/lspBridge";
import type * as MonacoLoaderModule from "./code/monacoLoader";
import type { CodeWorkspaceStore as CodeWorkspaceStoreType } from "./code/store";
import { COMMAND_DIALOG_MESSAGES } from "./commandDialog/messages";
import type { buildSubPageItems as BuildSubPageItemsType } from "./commandDialog/providers/subPages";
import type { createCommandDialogStore as CreateCommandDialogStoreType } from "./commandDialog/store";
import type { CommandDialogDataSource, CommandDialogHostActions } from "./commandDialog/types";
import type { EditorService as EditorServiceType } from "./editor";
import type { EditorProvider as EditorProviderType } from "./hooks";
import { DEFAULT_LOOK, LOOK_KEY, parseSavedLook, readSavedLook, writeSavedLook } from "./look";
import { t } from "./messages";
import type { startRepairMode as StartRepairModeType } from "./repairMain";
import type { ServiceClient } from "./service";
import { Store } from "./store";

setDefaultTimeout(30_000);

interface CompiledMods {
  readonly App: typeof AppType;
  readonly Shell: typeof ShellType;
  readonly CodeWorkspace: typeof CodeWorkspaceType;
  readonly CodeBridgeProvider: typeof CodeBridgeProviderType;
  readonly CodeWorkspaceStore: typeof CodeWorkspaceStoreType;
  readonly EditorProvider: typeof EditorProviderType;
  readonly EditorService: typeof EditorServiceType;
  readonly TooltipProvider: typeof TooltipProviderType;
  readonly createCommandDialogStore: typeof CreateCommandDialogStoreType;
  readonly buildSubPageItems: typeof BuildSubPageItemsType;
  readonly startRepairMode: typeof StartRepairModeType;
  readonly monacoLoader: typeof MonacoLoaderModule;
  readonly theme: typeof ThemeModule;
}

let mods: CompiledMods;
let createRootFn: typeof import("react-dom/client").createRoot;
let activeRoot: Root | null = null;
let activeDomCleanup: (() => void) | null = null;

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

function makeFakeMonaco(initialDark = true) {
  const definedThemes = new Map<string, unknown>();
  const setThemes: string[] = [];
  const fakeInstance = {
    getModel: () => null,
    setModel: () => {},
    focus: () => {},
    dispose: () => {},
    saveViewState: () => null,
    restoreViewState: () => {},
    onDidChangeModelContent: () => ({ dispose: () => {} }),
    onDidChangeCursorPosition: () => ({ dispose: () => {} }),
    addCommand: () => {},
  };
  const monaco = {
    KeyMod: { CtrlCmd: 1, Shift: 2 },
    KeyCode: { KeyS: 1, KeyW: 2 },
    Uri: {
      parse: (v: string) => ({ toString: () => v, scheme: "takten-code", path: v }),
      from: (v: { scheme: string; path: string }) => ({
        ...v,
        toString: () => `${v.scheme}://${v.path}`,
      }),
    },
    editor: {
      defineTheme: (name: string, data: unknown) => {
        definedThemes.set(name, data);
      },
      setTheme: (name: string) => {
        setThemes.push(name);
      },
      create: () => fakeInstance,
      createDiffEditor: () => ({
        setModel: () => {},
        dispose: () => {},
      }),
      createModel: () => ({
        uri: { scheme: "takten-code", path: "/file.ts" },
        isDisposed: () => false,
        dispose: () => {},
        getValue: () => "",
        setValue: () => {},
      }),
      getModel: () => null,
      getModels: () => [],
    },
    languages: {
      register: () => {},
      setMonarchTokensProvider: () => {},
      typescript: {
        typescriptDefaults: { setCompilerOptions: () => {} },
        javascriptDefaults: { setCompilerOptions: () => {} },
      },
    },
    jsonDefaults: {
      setDiagnosticsOptions: () => {},
    },
  };
  return { monaco, definedThemes, setThemes, initialDark };
}

function makeEditorFixture() {
  const registry = new ComponentRegistry();
  const documents = new Map([
    [
      "scenes/main.scene",
      parseDocument(JSON.stringify({ entities: { root: {} } }), "scenes/main.scene", registry),
    ],
  ]);
  const connectionStore = new Store<ClientState>({
    connection: "open",
    source: "user:test",
    documents,
    assets: [],
    data: new Map() as never,
    startScene: "scenes/main.scene",
    assetsFolder: "assets",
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
      undoLabel: null,
      redoLabel: null,
      depth: 0,
      revision: 0,
      busy: null,
    },
    history: [],
  });
  const connection = Object.assign(connectionStore, {
    ready: async () => {},
    dispose: () => {},
    run: async () => ({}),
    drag: () => ({ update: () => {}, commit: async () => {}, bail: () => {} }),
    request: async () => ({}),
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
    post: async () => ({}),
    requestJson: async () => ({}),
  } as unknown as ServiceClient;
  const editor = new mods.EditorService({ connection, project, service });

  const codeStore = new mods.CodeWorkspaceStore();
  codeStore.setMode("code");
  const codeBridge = {
    store: codeStore,
    attachMonaco: () => {},
    disposeUnmountedModels: () => {},
    handoffCleanManagedTabs: async () => {},
    enterCodeMode: () => codeStore.setMode("code"),
    openFile: async () => {},
    closeTab: () => true,
    closeGitDiff: () => {},
    saveFile: async () => true,
    applyLocalEdits: () => {},
    loadDiskConflict: async () => ({ ok: true as const }),
    onModelTextReplaced: () => () => {},
    refreshTree: async () => {},
  } as unknown as CodeLspBridge;

  return { editor, codeBridge, codeStore };
}

beforeAll(async () => {
  const clientDir = import.meta.dir;
  const editorSrcDir = dirname(clientDir);
  const domBoot = installTestDom();
  ({ createRoot: createRootFn } = await import("react-dom/client"));
  try {
    const patchLoadMonaco: import("bun").BunPlugin = {
      name: "dark-flavor-patch-load-monaco",
      setup(build) {
        build.onLoad({ filter: /[\\/]client[\\/]code[\\/]monacoLoader\.ts$/ }, async ({ path }) => {
          const source = await Bun.file(path).text();
          return {
            contents: source.replace(
              "const loaded = (await import(/* @vite-ignore */ moduleUrl)) as LoadedMonaco;",
              "const loaded = (globalThis as { __testDarkFlavorMonaco?: LoadedMonaco }).__testDarkFlavorMonaco ?? ((await import(/* @vite-ignore */ moduleUrl)) as LoadedMonaco);",
            ),
            loader: "ts",
          };
        });
      },
    };

    const { mods: imported } = await compileEditorTestModule<CompiledMods>({
      resolveFrom: clientDir,
      ssrStore: true,
      plugins: [patchLoadMonaco],
      code: `
export { App, Shell } from ${JSON.stringify(join(clientDir, "app.tsx"))};
export { CodeWorkspace } from ${JSON.stringify(join(clientDir, "code/CodeWorkspace.tsx"))};
export { CodeBridgeProvider } from ${JSON.stringify(join(clientDir, "code/context.ts"))};
export { CodeWorkspaceStore } from ${JSON.stringify(join(clientDir, "code/store.ts"))};
export { EditorProvider } from ${JSON.stringify(join(clientDir, "hooks.ts"))};
export { EditorService } from ${JSON.stringify(join(clientDir, "editor.ts"))};
export { TooltipProvider } from ${JSON.stringify(join(editorSrcDir, "ui/index.ts"))};
export { createCommandDialogStore } from ${JSON.stringify(join(clientDir, "commandDialog/store.ts"))};
export { buildSubPageItems } from ${JSON.stringify(join(clientDir, "commandDialog/providers/subPages.ts"))};
export { startRepairMode } from ${JSON.stringify(join(clientDir, "repairMain.tsx"))};
export * as monacoLoader from ${JSON.stringify(join(clientDir, "code/monacoLoader.ts"))};
export * as theme from ${JSON.stringify(join(editorSrcDir, "ui/theme.ts"))};
`,
    });
    mods = imported;
  } finally {
    domBoot.cleanup();
  }
}, EDITOR_TEST_BUILD_TIMEOUT_MS);

afterEach(() => {
  if (activeRoot) {
    act(() => {
      activeRoot?.unmount();
    });
    activeRoot = null;
  }
  activeDomCleanup?.();
  activeDomCleanup = null;
  delete (globalThis as { __testDarkFlavorMonaco?: unknown }).__testDarkFlavorMonaco;
  delete (globalThis as { MonacoEnvironment?: unknown }).MonacoEnvironment;
  delete (globalThis as { localStorage?: Storage }).localStorage;
});

describe("Catppuccin dark flavor selector UI", () => {
  test("LOOK_KEY parsing, persistence, and invalid-value fallback preserve valid fields", () => {
    expect(parseSavedLook(null)).toEqual({
      scheme: "dark",
      density: "compact",
      darkFlavor: "mocha",
    });
    expect(parseSavedLook(JSON.stringify({ scheme: "system" })).scheme).toBe("system");
    expect(parseSavedLook("")).toEqual(DEFAULT_LOOK);
    expect(parseSavedLook("{not valid json")).toEqual(DEFAULT_LOOK);
    expect(parseSavedLook("null")).toEqual(DEFAULT_LOOK);
    expect(parseSavedLook("[]")).toEqual(DEFAULT_LOOK);

    expect(
      parseSavedLook(JSON.stringify({ scheme: "dark", density: "roomy", darkFlavor: "unknown" })),
    ).toEqual({
      scheme: "dark",
      density: "roomy",
      darkFlavor: "mocha",
    });

    expect(
      parseSavedLook(JSON.stringify({ scheme: "bogus", density: 42, darkFlavor: "frappe" })),
    ).toEqual({
      scheme: "dark",
      density: "compact",
      darkFlavor: "frappe",
    });

    const storage = makeStorage();
    for (const darkFlavor of ["mocha", "macchiato", "frappe"] as const) {
      writeSavedLook({ scheme: "dark", density: "roomy", darkFlavor }, storage);
      expect(readSavedLook(storage)).toEqual({
        scheme: "dark",
        density: "roomy",
        darkFlavor,
      });
    }

    // Shell reads initial darkFlavor from LOOK_KEY and persists updates back to LOOK_KEY.
    const prevStorage = (globalThis as { localStorage?: Storage }).localStorage;
    (globalThis as { localStorage?: Storage }).localStorage = storage;
    try {
      storage.removeItem(LOOK_KEY);
      const untouched = new mods.Shell();
      untouched.set({ code: { error: null } });
      expect(storage.getItem(LOOK_KEY)).toBeNull();

      storage.setItem(
        LOOK_KEY,
        JSON.stringify({ scheme: "dark", density: "compact", darkFlavor: "macchiato" }),
      );
      const shell = new mods.Shell();
      expect(shell.state.darkFlavor).toBe("macchiato");

      shell.set({ darkFlavor: "frappe" });
      expect(readSavedLook(storage).darkFlavor).toBe("frappe");

      storage.setItem(LOOK_KEY, JSON.stringify({ scheme: "light", darkFlavor: "invalid" }));
      const fallbackShell = new mods.Shell();
      expect(fallbackShell.state.scheme).toBe("light");
      expect(fallbackShell.state.darkFlavor).toBe("mocha");
    } finally {
      if (prevStorage === undefined) {
        delete (globalThis as { localStorage?: Storage }).localStorage;
      } else {
        (globalThis as { localStorage?: Storage }).localStorage = prevStorage;
      }
    }
  });

  test("messages.ts exposes English dark flavor labels with zero CJK characters", () => {
    const labels = [
      t.app.darkFlavor.title,
      t.app.darkFlavor.mocha,
      t.app.darkFlavor.macchiato,
      t.app.darkFlavor.frappe,
      COMMAND_DIALOG_MESSAGES.sections.subAppearanceDarkFlavor,
      COMMAND_DIALOG_MESSAGES.commands.darkFlavorMocha,
      COMMAND_DIALOG_MESSAGES.commands.darkFlavorMacchiato,
      COMMAND_DIALOG_MESSAGES.commands.darkFlavorFrappe,
    ];
    expect(t.app.darkFlavor.mocha).toBe("Mocha");
    expect(t.app.darkFlavor.macchiato).toBe("Macchiato");
    expect(t.app.darkFlavor.frappe).toBe("Frappé");
    for (const label of labels) {
      expect(/[\u4e00-\u9fff]/.test(label)).toBe(false);
    }
  });

  test("theme-appearance sub-page lists Mocha/Macchiato/Frappé, marks active, disables without shell, and calls setAppearance", () => {
    const calls: Array<{
      readonly scheme?: "system" | "light" | "dark";
      readonly darkFlavor?: "mocha" | "macchiato" | "frappe";
      readonly density?: "compact" | "roomy";
    }> = [];
    const baseSource = {
      scheme: "dark",
      darkFlavor: "macchiato",
      density: "compact",
      hasShell: true,
    } as unknown as CommandDialogDataSource;
    const actions = {
      setAppearance: (patch: (typeof calls)[number]) => {
        calls.push(patch);
        return true;
      },
    } as unknown as CommandDialogHostActions;

    const { items } = mods.buildSubPageItems({ kind: "theme-appearance" }, baseSource, actions, {
      query: "",
    });

    const mocha = items.find((item) => item.id === "appearance:darkFlavor:mocha");
    const macchiato = items.find((item) => item.id === "appearance:darkFlavor:macchiato");
    const frappe = items.find((item) => item.id === "appearance:darkFlavor:frappe");

    expect(mocha?.title).toBe(COMMAND_DIALOG_MESSAGES.commands.darkFlavorMocha);
    expect(macchiato?.title).toBe(COMMAND_DIALOG_MESSAGES.commands.darkFlavorMacchiato);
    expect(frappe?.title).toBe(COMMAND_DIALOG_MESSAGES.commands.darkFlavorFrappe);
    expect(mocha?.section).toBe(COMMAND_DIALOG_MESSAGES.sections.subAppearanceDarkFlavor);

    expect(mocha?.badge).toBeUndefined();
    expect(macchiato?.badge).toBe(COMMAND_DIALOG_MESSAGES.badges.current);
    expect(macchiato?.badgeTone).toBe("accent");
    expect(frappe?.badge).toBeUndefined();

    expect(mocha?.primaryAction?.run?.()).toBe(true);
    expect(macchiato?.primaryAction?.run?.()).toBe(true);
    expect(frappe?.primaryAction?.run?.()).toBe(true);
    expect(calls).toEqual([
      { darkFlavor: "mocha" },
      { darkFlavor: "macchiato" },
      { darkFlavor: "frappe" },
    ]);

    // Default active flavor falls back to mocha when darkFlavor is omitted on older sources.
    const defaultResult = mods.buildSubPageItems(
      { kind: "theme-appearance" },
      { ...baseSource, darkFlavor: undefined },
      actions,
      { query: "" },
    );
    expect(defaultResult.items.find((i) => i.id === "appearance:darkFlavor:mocha")?.badge).toBe(
      COMMAND_DIALOG_MESSAGES.badges.current,
    );

    // Without a shell, dark flavor actions are disabled cleanly.
    const headlessResult = mods.buildSubPageItems(
      { kind: "theme-appearance" },
      { ...baseSource, hasShell: false },
      actions,
      { query: "" },
    );
    for (const id of [
      "appearance:darkFlavor:mocha",
      "appearance:darkFlavor:macchiato",
      "appearance:darkFlavor:frappe",
    ]) {
      expect(headlessResult.items.find((i) => i.id === id)?.disabled).toBe(true);
    }
  });

  test("applyTheme and syncMonacoTheme propagate mocha, macchiato, frappe, and latte via App, CodeWorkspace, and repairMain", async () => {
    const dom = installTestDom();
    activeDomCleanup = dom.cleanup;
    const docShim = dom.doc as unknown as {
      head?: unknown;
      getElementById?: (id: string) => unknown;
    };
    docShim.head ??= dom.doc.body;
    docShim.getElementById ??= (id: string) => dom.doc.querySelector(`[id="${id}"]`);
    const storage = makeStorage();
    (globalThis as { localStorage?: Storage }).localStorage = storage;

    // 1. Direct applyTheme + syncMonacoTheme checks across all 4 flavors.
    const fakeMonacoSetup = makeFakeMonaco();
    for (const [scheme, darkFlavor, expectedFlavor, expectedMonaco] of [
      ["dark", "mocha", "mocha", mods.monacoLoader.TAKTEN_DARK_THEME],
      ["dark", "macchiato", "macchiato", mods.monacoLoader.TAKTEN_CATPPUCCIN_THEMES.macchiato],
      ["dark", "frappe", "frappe", mods.monacoLoader.TAKTEN_CATPPUCCIN_THEMES.frappe],
      ["light", "frappe", "latte", mods.monacoLoader.TAKTEN_LIGHT_THEME],
    ] as const) {
      mods.theme.applyTheme(scheme, "compact", dom.doc as unknown as Document, darkFlavor);
      expect(dom.doc.documentElement.dataset.flavor).toBe(expectedFlavor);
      mods.monacoLoader.syncMonacoTheme(
        fakeMonacoSetup.monaco as unknown as MonacoLoaderModule.LoadedMonaco,
        scheme,
        darkFlavor,
      );
      expect(fakeMonacoSetup.setThemes.at(-1)).toBe(expectedMonaco);
    }

    // 2. Mounted CodeWorkspace passes darkFlavor to syncMonacoTheme on mount, prop updates, and system media changes.
    let prefersDark = true;
    const listeners = new Set<() => void>();
    const prevWindow = (globalThis as { window?: unknown }).window;
    const win = dom.doc.defaultView as Record<string, unknown>;
    win.matchMedia = () => ({
      get matches() {
        return prefersDark;
      },
      addEventListener: (_type: string, cb: () => void) => void listeners.add(cb),
      removeEventListener: (_type: string, cb: () => void) => void listeners.delete(cb),
    });

    const cwMonaco = makeFakeMonaco();
    (globalThis as { __testDarkFlavorMonaco?: unknown }).__testDarkFlavorMonaco = cwMonaco.monaco;

    const { editor, codeBridge } = makeEditorFixture();
    try {
      const host = dom.doc.createElement("div");
      dom.doc.body.appendChild(host);
      activeRoot = createRootFn(host as unknown as Element);

      const renderWorkspace = (scheme: ThemeModule.Scheme, darkFlavor: ThemeModule.DarkFlavor) => {
        act(() => {
          activeRoot!.render(
            createElement(
              mods.EditorProvider,
              { value: editor },
              createElement(
                mods.TooltipProvider,
                null,
                createElement(
                  mods.CodeBridgeProvider,
                  { value: codeBridge },
                  createElement(mods.CodeWorkspace, { scheme, darkFlavor }),
                ),
              ),
            ),
          );
        });
      };

      renderWorkspace("dark", "macchiato");
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(cwMonaco.setThemes.at(-1)).toBe(mods.monacoLoader.TAKTEN_CATPPUCCIN_THEMES.macchiato);

      renderWorkspace("dark", "frappe");
      expect(cwMonaco.setThemes.at(-1)).toBe(mods.monacoLoader.TAKTEN_CATPPUCCIN_THEMES.frappe);

      renderWorkspace("light", "frappe");
      expect(cwMonaco.setThemes.at(-1)).toBe(mods.monacoLoader.TAKTEN_LIGHT_THEME);

      renderWorkspace("system", "macchiato");
      expect(cwMonaco.setThemes.at(-1)).toBe(mods.monacoLoader.TAKTEN_CATPPUCCIN_THEMES.macchiato);

      prefersDark = false;
      act(() => {
        for (const cb of listeners) cb();
      });
      expect(cwMonaco.setThemes.at(-1)).toBe(mods.monacoLoader.TAKTEN_LIGHT_THEME);

      // 3. Mounted App propagates Shell darkFlavor to document.dataset.flavor, body.className, and AppearanceMenu.
      storage.setItem(
        LOOK_KEY,
        JSON.stringify({ scheme: "dark", density: "compact", darkFlavor: "mocha" }),
      );
      const shell = new mods.Shell();
      const commandDialog = mods.createCommandDialogStore();
      const naming = new Store({ open: false });

      act(() => {
        activeRoot!.render(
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
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(dom.doc.documentElement.dataset.flavor).toBe("mocha");
      expect(cwMonaco.setThemes.at(-1)).toBe(mods.monacoLoader.TAKTEN_DARK_THEME);
      const mochaClassName = dom.doc.body.className;

      act(() => {
        shell.set({ darkFlavor: "macchiato" });
      });
      expect(dom.doc.documentElement.dataset.flavor).toBe("macchiato");
      expect(dom.doc.body.className).not.toBe(mochaClassName);
      expect(cwMonaco.setThemes.at(-1)).toBe(mods.monacoLoader.TAKTEN_CATPPUCCIN_THEMES.macchiato);

      act(() => {
        shell.set({ darkFlavor: "frappe" });
      });
      expect(dom.doc.documentElement.dataset.flavor).toBe("frappe");
      expect(cwMonaco.setThemes.at(-1)).toBe(mods.monacoLoader.TAKTEN_CATPPUCCIN_THEMES.frappe);

      act(() => {
        shell.set({ scheme: "light" });
      });
      expect(dom.doc.documentElement.dataset.flavor).toBe("latte");
      expect(cwMonaco.setThemes.at(-1)).toBe(mods.monacoLoader.TAKTEN_LIGHT_THEME);

      // Verify CommandDialog hostAdapter live wiring on theme-appearance sub-page.
      act(() => {
        shell.set({ scheme: "dark", darkFlavor: "mocha" });
        commandDialog.openCommand();
        commandDialog.pushPage({ kind: "theme-appearance" });
      });
      const macchiatoOption = dom.doc
        .querySelectorAll('[role="option"]')
        .find((el) =>
          el.textContent.includes(COMMAND_DIALOG_MESSAGES.commands.darkFlavorMacchiato),
        );
      expect(macchiatoOption).toBeDefined();
      act(() => {
        macchiatoOption?.click();
      });
      expect(shell.state.darkFlavor).toBe("macchiato");
      expect(dom.doc.documentElement.dataset.flavor).toBe("macchiato");
      expect(cwMonaco.setThemes.at(-1)).toBe(mods.monacoLoader.TAKTEN_CATPPUCCIN_THEMES.macchiato);
      expect(readSavedLook(storage).darkFlavor).toBe("macchiato");

      // 4. Standalone repairMain reads persisted darkFlavor from LOOK_KEY and passes it to applyTheme.
      act(() => {
        activeRoot!.unmount();
      });
      activeRoot = null;

      storage.setItem(
        LOOK_KEY,
        JSON.stringify({ scheme: "dark", density: "roomy", darkFlavor: "frappe" }),
      );
      const repairMount = dom.doc.createElement("div");
      repairMount.setAttribute("id", "editor");
      dom.doc.body.appendChild(repairMount);

      const prevFetch = globalThis.fetch;
      const g = globalThis as Record<string, unknown>;
      const prevLocation = g.location;
      const prevHistory = g.history;
      const prevSessionStorage = g.sessionStorage;
      const prevEngineToken = g.engineToken;
      g.location = { hash: "", pathname: "/repair" };
      g.history = { replaceState: () => {} };
      g.sessionStorage = makeStorage();
      g.engineToken = { value: "repair-test-token" };
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ files: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as unknown as typeof fetch;
      try {
        await act(async () => {
          await mods.startRepairMode({ name: "repair-test" });
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(dom.doc.documentElement.dataset.flavor).toBe("frappe");
      } finally {
        repairMount.remove();
        globalThis.fetch = prevFetch;
        if (prevLocation === undefined) delete g.location;
        else g.location = prevLocation;
        if (prevHistory === undefined) delete g.history;
        else g.history = prevHistory;
        if (prevSessionStorage === undefined) delete g.sessionStorage;
        else g.sessionStorage = prevSessionStorage;
        if (prevEngineToken === undefined) delete g.engineToken;
        else g.engineToken = prevEngineToken;
      }
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = prevWindow;
      }
    }
  });
});
