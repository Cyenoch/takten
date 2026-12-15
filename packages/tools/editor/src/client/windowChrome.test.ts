import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { dirname, join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { compileEditorTestModule, EDITOR_TEST_BUILD_TIMEOUT_MS } from "../ui/testBundle";
import type { TooltipProvider as TooltipProviderType } from "../ui";
import type { Shell as ShellType, TopBar as TopBarType } from "./app";
import type {
  buildFilesEntryMenuItems as BuildFilesEntryMenuItemsType,
  revealActionLabel as RevealActionLabelType,
} from "./code/FilesPanel";
import type { CodeBridgeProvider as CodeBridgeProviderType } from "./code/context";
import type { CodeLspBridge as CodeLspBridgeType } from "./code/lspBridge";
import type { CodeWorkspaceStore as CodeWorkspaceStoreType } from "./code/store";
import { createDesktopBridge } from "./desktopBridge";
import type { EditorService } from "./editor";
import type { EditorProvider as EditorProviderType } from "./hooks";
import type {
  createEditorCloseTabOrDiffHandler as CreateEditorCloseTabOrDiffHandlerType,
  topBarHeightForDensity as TopBarHeightForDensityType,
} from "./main";
import type { matchDesktopCloseShortcut as MatchDesktopCloseShortcutType } from "./shortcuts";
import type { ServicesController as ServicesControllerType } from "./servicesState";
import type { WindowCaptionButtons as WindowCaptionButtonsType } from "./windowCaptionButtons";
import {
  readWindowChrome,
  subscribeWindowChrome,
  triggerWindowControl,
  WINDOW_CHROME_EVENT,
  type WindowChromeState,
  type WindowControlAction,
} from "./windowChrome";

interface CompiledBundle {
  readonly WindowCaptionButtons: typeof WindowCaptionButtonsType;
  readonly TopBar: typeof TopBarType;
  readonly Shell: typeof ShellType;
  readonly TooltipProvider: typeof TooltipProviderType;
  readonly EditorService: typeof EditorService;
  readonly EditorProvider: typeof EditorProviderType;
  readonly CodeBridgeProvider: typeof CodeBridgeProviderType;
  readonly CodeLspBridge: typeof CodeLspBridgeType;
  readonly CodeWorkspaceStore: typeof CodeWorkspaceStoreType;
  readonly ServicesController: typeof ServicesControllerType;
  readonly buildFilesEntryMenuItems: typeof BuildFilesEntryMenuItemsType;
  readonly revealActionLabel: typeof RevealActionLabelType;
  readonly createEditorCloseTabOrDiffHandler: typeof CreateEditorCloseTabOrDiffHandlerType;
  readonly matchDesktopCloseShortcut: typeof MatchDesktopCloseShortcutType;
  readonly topBarHeightForDensity: typeof TopBarHeightForDensityType;
}

let compiledCss = "";
let compiled: CompiledBundle;

beforeAll(async () => {
  const clientDir = import.meta.dir;
  ({ mods: compiled, css: compiledCss } = await compileEditorTestModule<CompiledBundle>({
    resolveFrom: clientDir,
    ssrStore: true,
    code: `export { WindowCaptionButtons } from ${JSON.stringify(join(clientDir, "windowCaptionButtons.tsx"))};
export { TopBar, Shell } from ${JSON.stringify(join(clientDir, "app.tsx"))};
export { TooltipProvider } from ${JSON.stringify(join(dirname(clientDir), "ui/index.ts"))};
export { EditorService } from ${JSON.stringify(join(clientDir, "editor.ts"))};
export { EditorProvider } from ${JSON.stringify(join(clientDir, "hooks.ts"))};
export { CodeBridgeProvider } from ${JSON.stringify(join(clientDir, "code/context.ts"))};
export { CodeLspBridge } from ${JSON.stringify(join(clientDir, "code/lspBridge.ts"))};
export { CodeWorkspaceStore } from ${JSON.stringify(join(clientDir, "code/store.ts"))};
export { ServicesController } from ${JSON.stringify(join(clientDir, "servicesState.ts"))};
export { buildFilesEntryMenuItems, revealActionLabel } from ${JSON.stringify(join(clientDir, "code/FilesPanel.tsx"))};
export { createEditorCloseTabOrDiffHandler, topBarHeightForDensity } from ${JSON.stringify(join(clientDir, "main.tsx"))};
export { matchDesktopCloseShortcut } from ${JSON.stringify(join(clientDir, "shortcuts.ts"))};
`,
  }));
}, EDITOR_TEST_BUILD_TIMEOUT_MS);

const chromeGlobals = globalThis as {
  __taktenWindowChrome?: WindowChromeState;
  __taktenWindowControl?: (action: WindowControlAction) => void;
  window?: EventTarget;
};

let prevWindowDesc: PropertyDescriptor | undefined;
let prevChrome: WindowChromeState | undefined;
let prevControl: ((action: WindowControlAction) => void) | undefined;

beforeEach(() => {
  prevWindowDesc = Object.getOwnPropertyDescriptor(globalThis, "window");
  prevChrome = chromeGlobals.__taktenWindowChrome;
  prevControl = chromeGlobals.__taktenWindowControl;
});

afterEach(() => {
  if (prevChrome === undefined) delete chromeGlobals.__taktenWindowChrome;
  else chromeGlobals.__taktenWindowChrome = prevChrome;
  if (prevControl === undefined) delete chromeGlobals.__taktenWindowControl;
  else chromeGlobals.__taktenWindowControl = prevControl;
  if (prevWindowDesc) Object.defineProperty(globalThis, "window", prevWindowDesc);
  else Reflect.deleteProperty(globalThis, "window");
});

describe("windowChrome & WindowCaptionButtons", () => {
  test("returns Web-mode defaults and ignores triggerWindowControl outside desktop shell", () => {
    expect(readWindowChrome()).toEqual({
      desktop: false,
      platform: null,
      titleBarStyle: "default",
      windowControls: "native-titlebar",
      focused: true,
      fullScreen: false,
      maximized: false,
      trafficLightInsetLeft: 0,
    });
    expect(triggerWindowControl("close")).toBe(false);

    const { WindowCaptionButtons } = compiled;
    expect(renderToStaticMarkup(createElement(WindowCaptionButtons))).toBe("");
  });

  test("tracks macOS native-left inset (86 -> 0 fullscreen) and takten:window-chrome updates", () => {
    const winTarget = new EventTarget();
    chromeGlobals.window = winTarget;
    let notifications = 0;
    const unsubscribe = subscribeWindowChrome(() => {
      notifications += 1;
    });

    try {
      chromeGlobals.__taktenWindowChrome = {
        desktop: true,
        platform: "darwin",
        titleBarStyle: "hiddenInset",
        windowControls: "native-left",
        focused: true,
        fullScreen: false,
        maximized: false,
        trafficLightInsetLeft: 86,
      };
      winTarget.dispatchEvent(new Event(WINDOW_CHROME_EVENT));

      const first = readWindowChrome();
      expect(first).toEqual({
        desktop: true,
        platform: "darwin",
        titleBarStyle: "hiddenInset",
        windowControls: "native-left",
        focused: true,
        fullScreen: false,
        maximized: false,
        trafficLightInsetLeft: 86,
      });
      // Referential stability for useSyncExternalStore when state has not changed.
      expect(readWindowChrome()).toBe(first);
      expect(notifications).toBe(1);

      // Entering macOS fullscreen zeroes trafficLightInsetLeft.
      chromeGlobals.__taktenWindowChrome = {
        desktop: true,
        platform: "darwin",
        titleBarStyle: "hiddenInset",
        windowControls: "native-left",
        focused: false,
        fullScreen: true,
        maximized: false,
        trafficLightInsetLeft: 86,
      };
      winTarget.dispatchEvent(new Event(WINDOW_CHROME_EVENT));

      expect(readWindowChrome()).toEqual({
        desktop: true,
        platform: "darwin",
        titleBarStyle: "hiddenInset",
        windowControls: "native-left",
        focused: false,
        fullScreen: true,
        maximized: false,
        trafficLightInsetLeft: 0,
      });
      expect(notifications).toBe(2);

      const { WindowCaptionButtons } = compiled;
      expect(renderToStaticMarkup(createElement(WindowCaptionButtons))).toBe("");
    } finally {
      unsubscribe();
    }
  });

  test("renders Windows custom-right caption buttons with maximized toggle, no-drag attributes, and close hover styling", () => {
    const { WindowCaptionButtons } = compiled;

    chromeGlobals.__taktenWindowChrome = {
      desktop: true,
      platform: "win32",
      titleBarStyle: "hiddenInset",
      windowControls: "custom-right",
      focused: true,
      fullScreen: false,
      maximized: false,
      trafficLightInsetLeft: 0,
    };

    const unmaximizedHtml = renderToStaticMarkup(createElement(WindowCaptionButtons));
    expect(unmaximizedHtml).toContain('aria-label="Minimize"');
    expect(unmaximizedHtml).toContain('aria-label="Maximize"');
    expect(unmaximizedHtml).not.toContain('aria-label="Restore"');
    expect(unmaximizedHtml).toContain('aria-label="Close"');
    expect(unmaximizedHtml).toContain('data-window-no-drag=""');
    expect(unmaximizedHtml).toContain("-webkit-app-region:no-drag");
    expect(unmaximizedHtml).toContain('<rect x="1.5" y="1.5" width="7" height="7"');
    expect(compiledCss).toContain("#c42b1c");

    // Toggling maximized updates aria-label and switches to overlapping restore icon.
    chromeGlobals.__taktenWindowChrome = {
      ...chromeGlobals.__taktenWindowChrome,
      maximized: true,
    };
    const maximizedHtml = renderToStaticMarkup(createElement(WindowCaptionButtons));
    expect(maximizedHtml).toContain('aria-label="Restore"');
    expect(maximizedHtml).not.toContain('aria-label="Maximize"');
    expect(maximizedHtml).toContain("M1.5 3.5h5v5h-5zM3.5 3.5v-2h5v5h-2");

    // Fullscreen switches back to native-titlebar and hides custom caption buttons.
    chromeGlobals.__taktenWindowChrome = {
      ...chromeGlobals.__taktenWindowChrome,
      fullScreen: true,
      windowControls: "native-titlebar",
    };
    expect(renderToStaticMarkup(createElement(WindowCaptionButtons))).toBe("");

    // triggerWindowControl forwards minimize / toggleMaximize / close to shell hook.
    const calls: WindowControlAction[] = [];
    chromeGlobals.__taktenWindowControl = (action) => calls.push(action);
    expect(triggerWindowControl("minimize")).toBe(true);
    expect(triggerWindowControl("toggleMaximize")).toBe(true);
    expect(triggerWindowControl("close")).toBe(true);
    expect(calls).toEqual(["minimize", "toggleMaximize", "close"]);
  });

  test("falls back safely when __taktenWindowChrome contains malformed, invalid-platform, or negative/NaN values", () => {
    const rawGlobals = globalThis as { __taktenWindowChrome?: unknown };
    const webDefault = {
      desktop: false,
      platform: null,
      titleBarStyle: "default",
      windowControls: "native-titlebar",
      focused: true,
      fullScreen: false,
      maximized: false,
      trafficLightInsetLeft: 0,
    } as const;

    for (const badValue of [null, "not-an-object", 42, { desktop: false, platform: "darwin" }]) {
      rawGlobals.__taktenWindowChrome = badValue;
      expect(readWindowChrome()).toEqual(webDefault);
    }

    rawGlobals.__taktenWindowChrome = {
      desktop: true,
      platform: "freebsd",
      titleBarStyle: "hiddenInset",
      windowControls: "native-left",
      focused: true,
      fullScreen: false,
      maximized: false,
      trafficLightInsetLeft: 86,
    };
    expect(readWindowChrome()).toEqual(webDefault);

    for (const badInset of [-12, Number.NaN, Number.POSITIVE_INFINITY, "86"]) {
      rawGlobals.__taktenWindowChrome = {
        desktop: true,
        platform: "darwin",
        titleBarStyle: "hiddenInset",
        windowControls: "native-left",
        focused: true,
        fullScreen: false,
        maximized: false,
        trafficLightInsetLeft: badInset,
      };
      expect(readWindowChrome()).toEqual({
        desktop: true,
        platform: "darwin",
        titleBarStyle: "hiddenInset",
        windowControls: "native-left",
        focused: true,
        fullScreen: false,
        maximized: false,
        trafficLightInsetLeft: 0,
      });
    }
  });

  test("TopBar integrates macOS traffic-light clearance, Windows flush-right caption buttons, drag attributes, and unfocused dimming", () => {
    const prevStorage = (globalThis as { localStorage?: Storage }).localStorage;
    const storeMap = new Map<string, string>();
    (globalThis as { localStorage?: Storage }).localStorage = {
      get length() {
        return storeMap.size;
      },
      clear: () => storeMap.clear(),
      getItem: (k) => storeMap.get(k) ?? null,
      key: (i) => [...storeMap.keys()][i] ?? null,
      removeItem: (k) => void storeMap.delete(k),
      setItem: (k, v) => void storeMap.set(k, v),
    };

    try {
      const connection = {
        state: {
          connection: "open" as const,
          documents: new Map(),
          data: new Map(),
          history: [],
          status: { unsaved: [], conflicts: [], diskProblems: [], canUndo: false, canRedo: false },
          source: null,
          assets: [],
        },
        subscribe: () => () => {},
        isWaiting: false,
      };
      const editor = new compiled.EditorService({
        connection: connection as never,
        project: { name: "Test", components: [], presets: [], tables: [], documents: [] } as never,
        service: { post: async () => ({}), get: async () => ({}) } as never,
        buildId: "b1",
      });
      const codeStore = new compiled.CodeWorkspaceStore();
      const codeBridge = new compiled.CodeLspBridge("tok", editor, codeStore);
      const shell = new compiled.Shell();
      const services = new compiled.ServicesController({
        requestJson: async () => ({ ok: true, status: 200, data: {}, text: "" }),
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
              { value: codeBridge },
              createElement(
                compiled.TooltipProvider,
                null,
                createElement(compiled.TopBar, { shell, running: false, services }),
              ),
            ),
          ),
        );

      // 1. macOS native-left: drag region + no-drag controls + 86px padding-left.
      chromeGlobals.__taktenWindowChrome = {
        desktop: true,
        platform: "darwin",
        titleBarStyle: "hiddenInset",
        windowControls: "native-left",
        focused: true,
        fullScreen: false,
        maximized: false,
        trafficLightInsetLeft: 86,
      };
      const macHtml = renderTopBar();
      expect(macHtml).toContain('data-window-drag=""');
      expect(macHtml).toContain('data-window-no-drag=""');
      expect(macHtml).toContain("padding-left:86px");
      expect(macHtml).not.toContain('aria-label="Minimize"');

      // 2. macOS fullscreen auto-zeroes trafficLightInsetLeft & removes drag.
      chromeGlobals.__taktenWindowChrome = {
        ...chromeGlobals.__taktenWindowChrome,
        fullScreen: true,
      };
      const macFsHtml = renderTopBar();
      expect(macFsHtml).not.toContain("padding-left:86px");
      expect(macFsHtml).not.toContain("padding-left:");
      expect(macFsHtml).not.toContain('data-window-drag=""');

      // 3. Windows custom-right unfocused: flush-right (padding-right:0), caption buttons, and 0.68 dimming.
      chromeGlobals.__taktenWindowChrome = {
        desktop: true,
        platform: "win32",
        titleBarStyle: "hiddenInset",
        windowControls: "custom-right",
        focused: false,
        fullScreen: false,
        maximized: false,
        trafficLightInsetLeft: 0,
      };
      const winBlurredHtml = renderTopBar();
      expect(winBlurredHtml).toContain("padding-right:0");
      expect(winBlurredHtml).toContain('aria-label="Minimize"');
      expect(winBlurredHtml).toContain('aria-label="Maximize"');
      expect(winBlurredHtml).toContain('aria-label="Close"');
      expect(compiledCss).toContain("opacity:.68");
      expect(compiled.topBarHeightForDensity("compact")).toBe(36);
      expect(compiled.topBarHeightForDensity("roomy")).toBe(40);
    } finally {
      if (prevStorage === undefined) delete (globalThis as { localStorage?: Storage }).localStorage;
      else (globalThis as { localStorage?: Storage }).localStorage = prevStorage;
    }
  });

  test("FilesPanel desktop reveal action is gated on desktop mode, uses OS labels, and invokes reveal(relativePath)", () => {
    expect(compiled.revealActionLabel("darwin")).toBe("Reveal in Finder");
    expect(compiled.revealActionLabel("win32")).toBe("Reveal in Explorer");
    expect(compiled.revealActionLabel("linux")).toBe("Reveal in File Manager");

    const entry = {
      path: "src/player.ts",
      name: "player.ts",
      kind: "file" as const,
      managed: false,
      readOnly: false,
      muted: false,
    };

    const webItems = compiled.buildFilesEntryMenuItems({
      entry,
      isDesktop: false,
      platform: null,
      canOpenVisual: false,
      onOpenSource: () => {},
      onOpenVisual: () => {},
      onOpenExternal: () => {},
      onReveal: () => {},
      onNewFile: () => {},
      onNewDir: () => {},
      onRename: () => {},
      onDelete: () => {},
    });
    expect(webItems.some((item) => item.id === "reveal-in-os")).toBe(false);

    const revealed: string[] = [];
    const desktopItems = compiled.buildFilesEntryMenuItems({
      entry,
      isDesktop: true,
      platform: "darwin",
      canOpenVisual: false,
      onOpenSource: () => {},
      onOpenVisual: () => {},
      onOpenExternal: () => {},
      onReveal: () => revealed.push(entry.path),
      onNewFile: () => {},
      onNewDir: () => {},
      onRename: () => {},
      onDelete: () => {},
    });
    const revealItem = desktopItems.find((item) => item.id === "reveal-in-os");
    expect(revealItem).toBeDefined();
    expect(revealItem?.title).toBe("Reveal in Finder");
    revealItem?.run();
    expect(revealed).toEqual(["src/player.ts"]);
  });

  test("Editor Cmd/Ctrl+W handler closes diff/clean tabs, guards dirty tabs, keeps Scene view and empty Code view open, and matches shortcuts cleanly", async () => {
    const codeStore = new compiled.CodeWorkspaceStore();
    const closedTabs: string[] = [];
    const controls: WindowControlAction[] = [];
    const fakeBridge = {
      store: codeStore,
      closeTab: async (file: string) => {
        closedTabs.push(file);
        codeStore.removeTab(file);
        return true;
      },
    } as unknown as CodeLspBridgeType;
    const closeTabOrDiff = compiled.createEditorCloseTabOrDiffHandler(codeStore, fakeBridge);
    const bridge = createDesktopBridge({
      isDesktop: true,
      perform: () => {},
      closeActiveTabOrDiff: closeTabOrDiff,
      windowControl: (action) => controls.push(action),
    });

    // 1. Visual/Scene mode with 0 tabs AND with background code tabs stays open (returns true, 0 window closes).
    expect(codeStore.state.mode).toBe("visual");
    bridge.handleMenuCommand("window.closeTabOrWindow");
    expect(controls).toEqual([]);
    codeStore.upsertTab({
      file: "src/bg.ts",
      languageId: "typescript",
      version: 1,
      savedVersion: 1,
      baseHash: "h1",
      dirty: false,
      readOnly: false,
      access: "rw",
      ownerSessionId: "s1",
      managed: false,
      binary: false,
      text: "export const bg = 1;\n",
      savedText: "export const bg = 1;\n",
    });
    bridge.handleMenuCommand("window.closeTabOrWindow");
    expect(controls).toEqual([]);
    expect(codeStore.state.tabs).toHaveLength(1);

    // 2. Code mode with activeDiff closes only activeDiff and keeps code tabs open.
    codeStore.setMode("code");
    codeStore.setActiveFile("src/bg.ts");
    codeStore.setActiveDiff({
      file: "src/bg.ts",
      mode: "working-vs-head",
      originalLabel: "HEAD",
      modifiedLabel: "Working",
      originalText: "a",
      modifiedText: "b",
      languageId: "typescript",
      originalBinary: false,
      modifiedBinary: false,
      truncated: false,
    });
    bridge.handleMenuCommand("window.closeTabOrWindow");
    expect(controls).toEqual([]);
    expect(codeStore.state.activeDiff).toBeNull();
    expect(codeStore.state.tabs).toHaveLength(1);

    // 3. Code mode with dirty active tab refuses silent discard and keeps window & tab open.
    codeStore.upsertTab({
      file: "src/dirty.ts",
      languageId: "typescript",
      version: 2,
      savedVersion: 1,
      baseHash: "h2",
      dirty: true,
      readOnly: false,
      access: "rw",
      ownerSessionId: "s1",
      managed: false,
      binary: false,
      text: "unsaved",
      savedText: "saved",
    });
    codeStore.setActiveFile("src/dirty.ts");
    bridge.handleMenuCommand("window.closeTabOrWindow");
    expect(controls).toEqual([]);
    expect(codeStore.tabOf("src/dirty.ts")?.dirty).toBe(true);
    expect(closedTabs).toEqual([]);

    // 4. Code mode with clean active tab closes only that tab; when 0 tabs remain, Cmd/Ctrl+W is STILL a safe no-op!
    codeStore.setActiveFile("src/bg.ts");
    bridge.handleMenuCommand("window.closeTabOrWindow");
    await Bun.sleep(0);
    expect(closedTabs).toEqual(["src/bg.ts"]);
    expect(controls).toEqual([]);
    codeStore.removeTab("src/dirty.ts");
    expect(codeStore.state.tabs).toHaveLength(0);
    expect(closeTabOrDiff()).toBe(false);
    bridge.handleMenuCommand("window.closeTabOrWindow");
    expect(controls).toEqual([]);

    // 5. Only Cmd/Ctrl+Shift+W (window.closeWindow) closes the Editor project window.
    bridge.handleMenuCommand("window.closeWindow");
    expect(controls).toEqual(["close"]);
    bridge.dispose();

    // 6. matchDesktopCloseShortcut maps Mod+W -> closeTabOrWindow and Mod+Shift+W -> closeWindow.
    expect(
      compiled.matchDesktopCloseShortcut({
        key: "w",
        metaKey: true,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
      } as KeyboardEvent),
    ).toBe(/Mac/.test(globalThis.navigator?.platform ?? "") ? "window.closeTabOrWindow" : null);
  });
});
