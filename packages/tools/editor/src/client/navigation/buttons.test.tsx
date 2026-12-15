import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { dirname, join } from "node:path";
import { ComponentRegistry, parseDocument } from "@takten/scene";
import type { ClientState, SessionClient } from "@takten/session/client";
import { definePlugin, PluginHost } from "@takten/tools-host/plugins";
import { Context, Effect, Layer, Scope } from "effect";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { installPatchedGlobals, withPatchedGlobals } from "../../testing";
import { compileEditorTestModule, EDITOR_TEST_BUILD_TIMEOUT_MS } from "../../ui/testBundle";
import type { EditableProject } from "../../project";
import type { TooltipProvider as TooltipProviderType } from "../../ui";
import type { Shell as ShellType, TopBar as TopBarType } from "../app";
import type { CodeBridgeProvider as CodeBridgeProviderType } from "../code/context";
import type { CodeLspBridge as CodeLspBridgeType } from "../code/lspBridge";
import type { CodeWorkspaceStore as CodeWorkspaceStoreType } from "../code/store";
import type { EditorService } from "../editor";
import type { EditorProvider as EditorProviderType } from "../hooks";
import { t } from "../messages";
import type { ServiceClient } from "../service";
import type { ServicesController as ServicesControllerType } from "../servicesState";
import { runShortcut, shortcutLabel } from "../shortcuts";
import { Store } from "../store";
import type { NavigationButtons as NavigationButtonsType } from "./buttons";
import type { NavigationProvider as NavigationProviderType } from "./context";
import type { NavigationController as NavigationControllerType } from "./controller";
import { bindMouseNavigation } from "./mouseNav";
import type { createNavigationPlugin as CreateNavigationPluginType } from "./plugin";

interface CompiledNavBundle {
  readonly NavigationButtons: typeof NavigationButtonsType;
  readonly NavigationProvider: typeof NavigationProviderType;
  readonly NavigationController: typeof NavigationControllerType;
  readonly createNavigationPlugin: typeof CreateNavigationPluginType;
  readonly TopBar: typeof TopBarType;
  readonly Shell: typeof ShellType;
  readonly TooltipProvider: typeof TooltipProviderType;
  readonly EditorService: typeof EditorService;
  readonly EditorServiceKey: typeof import("../editor").EditorServiceKey;
  readonly EditorProvider: typeof EditorProviderType;
  readonly CodeBridgeProvider: typeof CodeBridgeProviderType;
  readonly CodeLspBridge: typeof CodeLspBridgeType;
  readonly CodeWorkspaceStore: typeof CodeWorkspaceStoreType;
  readonly ServicesController: typeof ServicesControllerType;
  readonly Store: typeof Store;
}

let compiledCss = "";
let compiled: CompiledNavBundle;

beforeAll(async () => {
  const navDir = import.meta.dir;
  const clientDir = dirname(navDir);
  ({ mods: compiled, css: compiledCss } = await compileEditorTestModule<CompiledNavBundle>({
    resolveFrom: clientDir,
    ssrStore: true,
    code: `
export { NavigationButtons } from ${JSON.stringify(join(navDir, "buttons.tsx"))};
export { NavigationProvider } from ${JSON.stringify(join(navDir, "context.ts"))};
export { NavigationController } from ${JSON.stringify(join(navDir, "controller.ts"))};
export { createNavigationPlugin } from ${JSON.stringify(join(navDir, "plugin.ts"))};
export { TopBar, Shell } from ${JSON.stringify(join(clientDir, "app.tsx"))};
export { TooltipProvider } from ${JSON.stringify(join(dirname(clientDir), "ui/index.ts"))};
export { EditorService, EditorServiceKey } from ${JSON.stringify(join(clientDir, "editor.ts"))};
export { EditorProvider } from ${JSON.stringify(join(clientDir, "hooks.ts"))};
export { CodeBridgeProvider } from ${JSON.stringify(join(clientDir, "code/context.ts"))};
export { CodeLspBridge } from ${JSON.stringify(join(clientDir, "code/lspBridge.ts"))};
export { CodeWorkspaceStore } from ${JSON.stringify(join(clientDir, "code/store.ts"))};
export { ServicesController } from ${JSON.stringify(join(clientDir, "servicesState.ts"))};
export { Store } from ${JSON.stringify(join(clientDir, "store.ts"))};
`,
  }));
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

function extractRuleBody(css: string, className: string): string {
  const escaped = className.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`\\.${escaped}(?::[^\\s{]+)?\\{([^}]+)\\}`).exec(css);
  return match?.[1] ?? "";
}

function withPlatform<T>(platform: string, run: () => T): T {
  const base = globalThis.navigator ?? {};
  return withPatchedGlobals({ navigator: { ...base, platform } }, run);
}

function makeUiHarness() {
  const registry = new ComponentRegistry();
  const sceneDoc = parseDocument(
    JSON.stringify({ entities: { root: {} } }),
    "scenes/main.scene",
    registry,
  );
  const documents = new Map([["scenes/main.scene", sceneDoc]]);
  const connectionStore = new Store<ClientState>({
    connection: "open",
    source: "user:test",
    documents,
    assets: [],
    data: new Map([["tables/units.csv", { goblin: { hp: 30 } }]]),
    startScene: "scenes/main.scene",
    assetsFolder: "assets/",
    catalog: { commands: [], definitions: {}, components: {}, presets: [] },
    status: { unsaved: [], conflicts: [], diskProblems: [], canUndo: false, canRedo: false },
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
    name: "nav-ui",
    assetsFolder: "assets/",
    dataKinds: [],
    registry,
    commands: new Map(),
  } as unknown as EditableProject;

  const service = {
    get: async () => ({ snapshot: { tables: {}, i18n: {} }, meta: { tables: [], i18n: [] } }),
    post: async (_path: string, body: { readonly file?: string }) => ({
      file: body.file ?? "src/player.ts",
      text: "// ok\n",
      baseHash: "h1",
      hasBom: false,
      readOnly: false,
      managed: false,
    }),
  } as unknown as ServiceClient;

  const editor = new compiled.EditorService({ connection, project, service });
  const codeStore = new compiled.CodeWorkspaceStore();
  const codeBridge = new compiled.CodeLspBridge("tok", editor, codeStore, {
    baseOrigin: "http://127.0.0.1:4317",
  });
  const nav = new compiled.NavigationController({ editor, codeBridge });
  editor.setNavigationRecorder(nav);
  codeBridge.setNavigationHooks(nav);
  return { editor, codeStore, codeBridge, nav };
}

describe("NavigationButtons, plugin, and input integrations", () => {
  let restoreGlobals: (() => void) | null = null;

  beforeEach(() => {
    restoreGlobals = installPatchedGlobals({
      localStorage: makeStorage(),
      sessionStorage: makeStorage(),
      document: { getElementById: () => null, querySelector: () => null },
      window: { addEventListener: () => {}, removeEventListener: () => {} },
    });
  });

  afterEach(() => {
    restoreGlobals?.();
    restoreGlobals = null;
  });

  test("renders null outside NavigationProvider and keeps TopBar safe without Provider", () => {
    const { editor, codeBridge } = makeUiHarness();
    const shell = new compiled.Shell();
    const services = new compiled.ServicesController({
      requestJson: async () => ({ ok: true, status: 200, data: {}, text: "" }),
      wsProtocols: (p) => [p],
      baseHref: () => "http://127.0.0.1:4317/",
      connectWebSocket: () => ({ close: () => {} }),
    });

    expect(renderToStaticMarkup(createElement(compiled.NavigationButtons))).toBe("");

    const topHtml = renderToStaticMarkup(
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
    expect(topHtml).not.toContain("data-window-no-drag");
  });

  test("renders data-window-no-drag, WebkitAppRegion: no-drag, live disabled states, and dynamic tooltips in TopBar", async () => {
    const { editor, codeBridge, nav } = makeUiHarness();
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
              compiled.NavigationProvider,
              { value: nav },
              createElement(
                compiled.TooltipProvider,
                null,
                createElement(compiled.TopBar, { shell, running: false, services }),
              ),
            ),
          ),
        ),
      );

    // 1. Empty stack: both buttons disabled with generic labels & placed before ViewModeSwitch.
    const emptyHtml = renderTopBar();
    const noDragMatch = /<div[^>]*data-window-no-drag=""[^>]*>/.exec(emptyHtml);
    expect(noDragMatch).not.toBeNull();
    const wrapperIdx = emptyHtml.indexOf("data-window-no-drag");
    const switchIdx = emptyHtml.indexOf('role="tablist"');
    expect(wrapperIdx).toBeGreaterThan(-1);
    expect(switchIdx).toBeGreaterThan(wrapperIdx);

    const classMatch = /class="([^"]+)"/.exec(noDragMatch![0]);
    const wrapperCss = (classMatch?.[1] ?? "")
      .split(/\s+/)
      .map((c) => extractRuleBody(compiledCss, c))
      .join(";");
    expect(wrapperCss).toContain("-webkit-app-region:no-drag");

    expect(emptyHtml).toContain(`aria-label="${t.navigate.back}"`);
    expect(emptyHtml).toContain(`aria-label="${t.navigate.forward}"`);
    expect(emptyHtml).toContain(`aria-disabled="true"`);

    // 2. Push [src/player.ts:42, tables/units.csv · goblin (hp)] and step back once ->
    //    back disabled? no (Wait: push 3 entries so both back AND forward are active!)
    nav.record(
      { mode: "code", kind: "file", file: "src/player.ts", line: 42, column: 1 },
      "file-switch",
    );
    nav.record(
      { mode: "visual", kind: "document", file: "scenes/main.scene", target: { kind: "none" } },
      "file-switch",
    );
    nav.record(
      {
        mode: "visual",
        kind: "document",
        file: "tables/units.csv",
        target: { kind: "cell", rowId: "goblin", column: "hp" },
      },
      "explicit-jump",
    );

    await nav.back();
    const midHtml = renderTopBar();
    expect(midHtml).toContain(`aria-label="${t.navigate.backTo("src/player.ts:42")}"`);
    expect(midHtml).toContain(
      `aria-label="${t.navigate.forwardTo("tables/units.csv · goblin (hp)")}"`,
    );
    expect(midHtml).not.toContain('aria-disabled="true"');

    // Step back to index 0 -> back disabled, forward enabled to scenes/main.scene.
    await nav.back();
    const startHtml = renderTopBar();
    expect(startHtml).toContain(`aria-label="${t.navigate.back}"`);
    expect(startHtml).toContain(`aria-label="${t.navigate.forwardTo("scenes/main.scene")}"`);
    expect(startHtml).toContain('aria-disabled="true"');
  });

  test("createNavigationPlugin registers navigate.back / navigate.forward across macOS & Win/Linux shortcuts and mouse nav", async () => {
    const scope = Effect.runSync(Scope.make());
    try {
      const { editor, nav } = makeUiHarness();
      const hostContext = await Effect.runPromise(
        Layer.build(PluginHost.layer).pipe(Scope.provide(scope)),
      );
      const host = Context.get(hostContext, PluginHost);

      await withPlatform("MacIntel", async () => {
        await Effect.runPromise(
          host
            .loadAll([
              {
                plugin: definePlugin({
                  name: "editor-service",
                  provides: [compiled.EditorServiceKey] as const,
                  layer: () => Layer.succeed(compiled.EditorServiceKey, editor),
                }),
              },
              { plugin: compiled.createNavigationPlugin(nav) },
            ])
            .pipe(Scope.provide(scope)),
        );
      });

      const backAct = editor.extensions.state.actions.find((a) => a.id === "navigate.back");
      const fwdAct = editor.extensions.state.actions.find((a) => a.id === "navigate.forward");
      expect(backAct?.shortcut).toBe("Ctrl+-");
      expect(fwdAct?.shortcut).toBe("Ctrl+Shift+-");
      expect(editor.blocked(backAct!)).toBe(t.blocked.navigateBack);
      expect(editor.blocked(fwdAct!)).toBe(t.blocked.navigateForward);

      nav.record(
        { mode: "code", kind: "file", file: "src/a.ts", line: 1, column: 1 },
        "file-switch",
      );
      nav.record(
        { mode: "code", kind: "file", file: "src/b.ts", line: 9, column: 1 },
        "file-switch",
      );
      expect(editor.blocked(backAct!)).toBeNull();
      expect(editor.blocked(fwdAct!)).toBe(t.blocked.navigateForward);

      // Simulate macOS Ctrl+- inside [data-code-editor] in code mode.
      const codeTarget = {
        closest: (selector: string) => (selector === "[data-code-editor]" ? {} : null),
      } as unknown as EventTarget;
      withPlatform("MacIntel", () => {
        expect(shortcutLabel("Ctrl+-")).toBe("⌃-");
        expect(shortcutLabel("Ctrl+Shift+-")).toBe("⌃⇧-");
        const matchedBack = runShortcut(
          {
            key: "-",
            code: "Minus",
            ctrlKey: true,
            metaKey: false,
            shiftKey: false,
            altKey: false,
            isComposing: false,
            keyCode: 0,
            defaultPrevented: false,
            target: codeTarget,
            preventDefault: () => {},
          } as unknown as KeyboardEvent,
          editor,
          "code",
        );
        expect(matchedBack?.id).toBe("navigate.back");
      });

      await backAct!.run();
      expect(nav.store.state.cursor).toBe(0);
      expect(editor.blocked(fwdAct!)).toBeNull();

      // Simulate mouse side button 4 (Forward) via bindMouseNavigation while checking modal guard.
      const listeners = new Map<string, ((ev: unknown) => void)[]>();
      let modalOpen = true;
      const page = {
        hidden: false,
        defaultView: null,
        addEventListener: (type: string, fn: (ev: unknown) => void) => {
          const list = listeners.get(type) ?? [];
          list.push(fn);
          listeners.set(type, list);
        },
        removeEventListener: (type: string, fn: (ev: unknown) => void) => {
          listeners.set(
            type,
            (listeners.get(type) ?? []).filter((f) => f !== fn),
          );
        },
      } as unknown as Document;

      let pendingForward: Promise<boolean> | undefined;
      const unbind = bindMouseNavigation(page, {
        back: () => void nav.back(),
        forward: () => {
          pendingForward = nav.forward();
        },
        isBlocked: () => modalOpen,
      });

      const emit = (type: "mousedown" | "mouseup", button: number) => {
        let prevented = false;
        const ev = {
          button,
          preventDefault: () => {
            prevented = true;
          },
          stopPropagation: () => {},
        };
        for (const fn of listeners.get(type) ?? []) fn(ev);
        return prevented;
      };

      expect(emit("mousedown", 4)).toBe(true);
      expect(emit("mouseup", 4)).toBe(true);
      // Blocked by modal -> still prevented browser nav, did not advance cursor.
      expect(nav.store.state.cursor).toBe(0);

      modalOpen = false;
      expect(emit("mousedown", 4)).toBe(true);
      expect(emit("mouseup", 4)).toBe(true);
      await pendingForward;
      expect(nav.store.state.cursor).toBe(1);

      unbind();
    } finally {
      await Effect.runPromise(Scope.close(scope, undefined as never));
    }

    // Also verify Win/Linux plugin registration branch, labels, and code-mode shortcut routing.
    const winScope = Effect.runSync(Scope.make());
    try {
      const { editor: winEditor, nav: winNav } = makeUiHarness();
      const winHostContext = await Effect.runPromise(
        Layer.build(PluginHost.layer).pipe(Scope.provide(winScope)),
      );
      const winHost = Context.get(winHostContext, PluginHost);

      await withPlatform("Win32", async () => {
        await Effect.runPromise(
          winHost
            .loadAll([
              {
                plugin: definePlugin({
                  name: "editor-service",
                  provides: [compiled.EditorServiceKey] as const,
                  layer: () => Layer.succeed(compiled.EditorServiceKey, winEditor),
                }),
              },
              { plugin: compiled.createNavigationPlugin(winNav) },
            ])
            .pipe(Scope.provide(winScope)),
        );
      });

      const winBack = winEditor.extensions.state.actions.find((a) => a.id === "navigate.back");
      const winFwd = winEditor.extensions.state.actions.find((a) => a.id === "navigate.forward");
      const winBackAlt = winEditor.extensions.state.actions.find(
        (a) => a.id === "navigate.back.alt",
      );
      const winFwdAlt = winEditor.extensions.state.actions.find(
        (a) => a.id === "navigate.forward.alt",
      );

      expect(winBack?.shortcut).toBe("Alt+ArrowLeft");
      expect(winFwd?.shortcut).toBe("Alt+ArrowRight");
      expect(winBackAlt).toMatchObject({ shortcut: "Ctrl+Alt+-", hidden: true });
      expect(winFwdAlt).toMatchObject({ shortcut: "Ctrl+Shift+-", hidden: true });
      expect(winEditor.blocked(winBack!)).toBe(t.blocked.navigateBack);
      expect(winEditor.blocked(winFwd!)).toBe(t.blocked.navigateForward);

      winNav.record(
        { mode: "code", kind: "file", file: "src/a.ts", line: 1, column: 1 },
        "file-switch",
      );
      winNav.record(
        { mode: "code", kind: "file", file: "src/b.ts", line: 9, column: 1 },
        "file-switch",
      );

      const codeTarget = {
        closest: (selector: string) => (selector === "[data-code-editor]" ? {} : null),
      } as unknown as EventTarget;

      await withPlatform("Win32", async () => {
        expect(shortcutLabel("Alt+ArrowLeft")).toBe("Alt+←");
        expect(shortcutLabel("Alt+ArrowRight")).toBe("Alt+→");

        const matchedAltLeft = runShortcut(
          {
            key: "ArrowLeft",
            code: "ArrowLeft",
            ctrlKey: false,
            metaKey: false,
            shiftKey: false,
            altKey: true,
            isComposing: false,
            keyCode: 0,
            defaultPrevented: false,
            target: codeTarget,
            preventDefault: () => {},
          } as unknown as KeyboardEvent,
          winEditor,
          "code",
        );
        expect(matchedAltLeft?.id).toBe("navigate.back");
        await matchedAltLeft!.run();
        expect(winNav.store.state.cursor).toBe(0);

        const matchedAltRight = runShortcut(
          {
            key: "ArrowRight",
            code: "ArrowRight",
            ctrlKey: false,
            metaKey: false,
            shiftKey: false,
            altKey: true,
            isComposing: false,
            keyCode: 0,
            defaultPrevented: false,
            target: codeTarget,
            preventDefault: () => {},
          } as unknown as KeyboardEvent,
          winEditor,
          "code",
        );
        expect(matchedAltRight?.id).toBe("navigate.forward");
        await matchedAltRight!.run();
        expect(winNav.store.state.cursor).toBe(1);

        const matchedCtrlAltMinus = runShortcut(
          {
            key: "-",
            code: "Minus",
            ctrlKey: true,
            metaKey: false,
            shiftKey: false,
            altKey: true,
            isComposing: false,
            keyCode: 0,
            defaultPrevented: false,
            target: codeTarget,
            preventDefault: () => {},
          } as unknown as KeyboardEvent,
          winEditor,
          "code",
        );
        expect(matchedCtrlAltMinus?.id).toBe("navigate.back.alt");
        await matchedCtrlAltMinus!.run();
        expect(winNav.store.state.cursor).toBe(0);

        const matchedCtrlShiftMinus = runShortcut(
          {
            key: "_",
            code: "Minus",
            ctrlKey: true,
            metaKey: false,
            shiftKey: true,
            altKey: false,
            isComposing: false,
            keyCode: 0,
            defaultPrevented: false,
            target: codeTarget,
            preventDefault: () => {},
          } as unknown as KeyboardEvent,
          winEditor,
          "code",
        );
        expect(matchedCtrlShiftMinus?.id).toBe("navigate.forward.alt");
        await matchedCtrlShiftMinus!.run();
        expect(winNav.store.state.cursor).toBe(1);
      });
    } finally {
      await Effect.runPromise(Scope.close(winScope, undefined as never));
    }
  });
});
