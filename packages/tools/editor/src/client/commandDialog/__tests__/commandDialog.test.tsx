import type { Dialog as BaseDialogType } from "@base-ui/react/dialog";
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineComponent, f32 } from "@takten/ecs";
import { ComponentRegistry, defineAuthoring, parseDocument } from "@takten/scene";
import { authoring as spriteAuthoring } from "@takten/sprite/authoring";
import { authoring as transformAuthoring } from "@takten/transform/authoring";
import type { SessionClient } from "@takten/session/client";
import { act, cloneElement, createElement, type ReactElement, type ReactNode } from "react";
import type { Root } from "react-dom/client";

import type { EditableProject } from "../../../project";
import { editorStyles } from "../../../styles";
import { cssRulesForClasses, installTestDom, withBootTestDom } from "../../../ui/testDomHarness";
import type { CodeWorkspace as CodeWorkspaceType } from "../../code/CodeWorkspace";
import type { CodeBridgeProvider as CodeBridgeProviderType } from "../../code/context";
import type { CodeLspBridge } from "../../code/lspBridge";
import type { CodeWorkspaceStore as CodeWorkspaceStoreType } from "../../code/store";
import type { Action, EditorService as EditorServiceType } from "../../editor";
import type { EditorProvider as EditorProviderType } from "../../hooks";
import type { imports as ImportsStoreType } from "../../imports";
import type { focusPanel as FocusPanelType } from "../../layout/actions";
import { isMacPlatform } from "../../shortcuts";
import type {
  CommandDialog as CommandDialogType,
  CommandDialogDataSource,
  CommandDialogHostActions,
} from "../CommandDialog";
import { createFrecencyStore, createMemoryFrecencyStorage } from "../frecency";
import { COMMAND_DIALOG_MESSAGES } from "../messages";
import { createCommandDialogStore } from "../store";

interface CompiledDialogMods {
  readonly CommandDialog: typeof CommandDialogType;
  readonly EditorProvider: typeof EditorProviderType;
  readonly EditorService: typeof EditorServiceType;
  readonly CodeBridgeProvider: typeof CodeBridgeProviderType;
  readonly CodeWorkspace: typeof CodeWorkspaceType;
  readonly CodeWorkspaceStore: typeof CodeWorkspaceStoreType;
  readonly imports: typeof ImportsStoreType;
  readonly focusPanel: typeof FocusPanelType;
  readonly css: string;
}

let tempDir = "";
let mods: CompiledDialogMods;
let BaseDialog: typeof BaseDialogType;
let createRootFn: typeof import("react-dom/client").createRoot;

function modKey(): { readonly metaKey?: boolean; readonly ctrlKey?: boolean } {
  return isMacPlatform() ? { metaKey: true } : { ctrlKey: true };
}

beforeAll(async () => {
  // Ensure react-dom/client and @base-ui/utils detect `document` (`useIsoLayoutEffect`, `canUseDOM`, `oninput`).
  await withBootTestDom(async () => {
    ({ Dialog: BaseDialog } = await import("@base-ui/react/dialog"));
    ({ createRoot: createRootFn } = await import("react-dom/client"));
  });

  tempDir = await mkdtemp(join(tmpdir(), "takten-cd-ui-test-"));
  const cdDir = join(import.meta.dir, "..");
  const clientDir = join(cdDir, "..");
  const entry = join(tempDir, "entry.ts");
  await Bun.write(
    entry,
    `
export { CommandDialog } from ${JSON.stringify(join(cdDir, "CommandDialog.tsx"))};
export { EditorProvider } from ${JSON.stringify(join(clientDir, "hooks.ts"))};
export { EditorService } from ${JSON.stringify(join(clientDir, "editor.ts"))};
export { CodeBridgeProvider } from ${JSON.stringify(join(clientDir, "code", "context.ts"))};
export { CodeWorkspace } from ${JSON.stringify(join(clientDir, "code", "CodeWorkspace.tsx"))};
export { CodeWorkspaceStore } from ${JSON.stringify(join(clientDir, "code", "store.ts"))};
export { imports } from ${JSON.stringify(join(clientDir, "imports.ts"))};
export { focusPanel } from ${JSON.stringify(join(clientDir, "layout", "actions.ts"))};
`,
  );
  const styles = editorStyles();
  const resolveExternal: import("bun").BunPlugin = {
    name: "resolve-cd-ui-externals",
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
    outdir: tempDir,
    naming: "bundle.mjs",
    target: "bun",
    plugins: [resolveExternal, styles.plugin],
  });
  if (!built.success) throw new Error(built.logs.map((l) => l.message).join("\n"));
  const outFile = built.outputs.find((o) => o.kind === "entry-point")?.path;
  if (!outFile) throw new Error("missing compiled CommandDialog entry");
  const imported = (await withBootTestDom(() => import(outFile))) as Omit<
    CompiledDialogMods,
    "css"
  >;
  mods = { ...imported, css: await styles.css() };
});

afterAll(() => (tempDir ? rm(tempDir, { recursive: true, force: true }) : Promise.resolve()));

const Health = defineComponent("Health", { max: f32(100) });
const projectAuthoring = defineAuthoring({
  components: [[Health, { title: { en: "Health" } }]],
});

function createDialogFixture() {
  const registry = new ComponentRegistry({ names: { layer: ["ground"] } }).use(
    transformAuthoring,
    spriteAuthoring,
    projectAuthoring,
  );
  const mainDoc = parseDocument(
    JSON.stringify({
      entities: {
        player: {
          Transform2D: { x: 0, y: 0 },
          Sprite: { texture: "hero.png" },
        },
      },
    }),
    "scenes/main.scene",
    registry,
  );
  const bossPrefab = parseDocument(
    JSON.stringify({
      root: "boss",
      entities: { boss: { Transform2D: { x: 0, y: 0 }, Health: { max: 200 } } },
    }),
    "prefabs/boss.prefab",
    registry,
  );

  const calls: Array<{ readonly fn: string; readonly args: readonly unknown[] }> = [];
  const rec =
    (fn: string) =>
    (...args: unknown[]) => {
      calls.push({ fn, args });
    };

  const deleteAction: Action = {
    id: "delete",
    title: "Delete Entity",
    icon: "trash",
    shortcut: "Delete",
    menu: "entity",
    deletes: true,
    run: rec("delete"),
  };

  const saveAction: Action = {
    id: "save",
    title: "Save",
    icon: "save",
    shortcut: "Mod+S",
    run: rec("save"),
  };

  const source: CommandDialogDataSource = {
    editorMode: "visual",
    panels: [
      {
        id: "entities",
        title: "Entities",
        icon: "tree",
        area: "left",
        side: "left",
        isOpen: true,
        isFolded: false,
        isFloating: false,
        isAway: false,
        isTool: false,
        isPinned: false,
      },
      {
        id: "console",
        title: "Console",
        icon: "command",
        area: "bottom",
        side: "bottom",
        isOpen: false,
        isFolded: true,
        isFloating: false,
        isAway: false,
        isTool: false,
        isPinned: false,
      },
    ],
    activePanelId: "entities",
    hasServices: false,
    servicesOpen: false,
    codeTabs: [],
    activeCodeFile: "src/player.ts",
    activeDiff: null,
    visualTabs: [
      {
        file: "scenes/main.scene",
        title: "scenes/main",
        icon: "scene",
        dirty: false,
        active: true,
      },
    ],
    actions: [saveAction, deleteAction],
    activeToolId: "select",
    getActionBlocked: () => null,
    viewportSettings: {
      tool: "select",
      grid: true,
      snap: false,
      lighting: true,
      ui: true,
      gridSize: 16,
    },
    scheme: "dark",
    density: "compact",
    layouts: {
      keys: ["default", "level"],
      current: "default",
      titles: { default: "Default", level: "Level" },
    },
    documents: new Map([
      ["scenes/main.scene", mainDoc],
      ["prefabs/boss.prefab", bossPrefab],
    ]),
    startScene: "scenes/main.scene",
    unsavedFiles: new Set(),
    openDocument: {
      kind: "ok",
      file: "scenes/main.scene",
      source: mainDoc,
      resolved: {
        file: "scenes/main.scene",
        root: null,
        diagnostics: [],
        instances: new Map(),
        entities: new Map([
          [
            "player",
            {
              id: "player",
              parent: null,
              inherited: null,
              components: {
                Transform2D: { x: 0, y: 0 },
                Sprite: { texture: "hero.png" },
              },
            },
          ],
        ]),
      },
      live: false,
    },
    selection: ["player"],
    registry,
    getEntityIcon: () => "entity",
    getComponentIcon: () => "components",
    assets: [
      {
        path: "hero.png",
        file: "assets/hero.png",
        name: "hero.png",
        kindTitle: "Image",
        icon: "sprite",
        isPicture: true,
        assetKind: "texture",
        thumbnailUrl: "/assets/hero.png",
        canOpen: false,
        canPlace: true,
      },
    ],
    codeTree: [
      {
        path: "src/player.ts",
        name: "player.ts",
        kind: "file",
        readOnly: false,
        muted: false,
        managed: false,
      },
    ],
    codeTreeLoading: false,
    workspaceSymbols: [
      { name: "PlayerController", kind: "class", file: "src/player.ts", line: 10, column: 3 },
    ],
    documentSymbols: [
      {
        name: "update",
        kind: 6,
        range: { startLine: 15, startColumn: 3, endLine: 20, endColumn: 4 },
        selectionRange: { startLine: 15, startColumn: 3, endLine: 15, endColumn: 9 },
      },
    ],
    dataMap: new Map(),
    contentMeta: { tables: [], i18n: null },
    particleFiles: [],
    diagnostics: [],
    hasActiveRun: false,
    runEnvMode: null,
    isDesktop: false,
    platform: null,
    fileKinds: [],
    canInstantiatePrefab: true,
    canAssignSpriteTexture: true,
    hasActiveLocalDraft: false,
  };

  const actions: CommandDialogHostActions = {
    openAndFocusPanel: rec("openAndFocusPanel"),
    closePanel: rec("closePanel"),
    togglePinPanel: rec("togglePinPanel"),
    getPanelActions: (id) => [{ id: "to.right", title: "Move Right", run: rec(`to.right.${id}`) }],
    openServicesDrawer: rec("openServicesDrawer"),
    closeServicesDrawer: rec("closeServicesDrawer"),
    switchEditorMode: rec("switchEditorMode"),
    openCodeTab: rec("openCodeTab"),
    closeCodeTab: rec("closeCodeTab"),
    closeDiffTab: rec("closeDiffTab"),
    openDocument: rec("openDocument"),
    instantiatePrefab: rec("instantiatePrefab"),
    focusAsset: rec("focusAsset"),
    placeAsset: rec("placeAsset"),
    assignSpriteTexture: rec("assignSpriteTexture"),
    goToEntity: rec("goToEntity"),
    openCodeLocation: rec("openCodeLocation"),
    openComponentDefinition: rec("openComponentDefinition"),
    showComponentUsages: rec("showComponentUsages"),
    addComponent: rec("addComponent"),
    createFileFromKind: rec("createFileFromKind"),
    createPrefab: rec("createPrefab"),
    createCodeFile: rec("createCodeFile"),
    createEntityFromPreset: rec("createEntityFromPreset"),
    performAction: (action) => action.run(),
    saveAll: rec("saveAll"),
    reloadProject: rec("reloadProject"),
    restartPlay: rec("restartPlay"),
    toggleRunEnv: rec("toggleRunEnv"),
    resetZoom: rec("resetZoom"),
    useLayout: rec("useLayout"),
    restoreDefaultLayout: rec("restoreDefaultLayout"),
    setAppearance: rec("setAppearance"),
    revealPath: rec("revealPath"),
    openLauncher: rec("openLauncher"),
    openProject: rec("openProject"),
    closeActiveTab: rec("closeActiveTab"),
    closeWindow: rec("closeWindow"),
    focusCell: rec("focusCell"),
    openTargetUsages: rec("openTargetUsages"),
    goToProblem: rec("goToProblem"),
  };

  return { source, actions, calls };
}

function makeKeyEvent(
  key: string,
  opts: {
    readonly metaKey?: boolean;
    readonly ctrlKey?: boolean;
    readonly shiftKey?: boolean;
    readonly altKey?: boolean;
    readonly isComposing?: boolean;
    readonly keyCode?: number;
  } = {},
) {
  let prevented = false;
  let stopped = false;
  return {
    type: "keydown",
    key,
    metaKey: opts.metaKey ?? false,
    ctrlKey: opts.ctrlKey ?? false,
    shiftKey: opts.shiftKey ?? false,
    altKey: opts.altKey ?? false,
    isComposing: opts.isComposing ?? false,
    keyCode: opts.keyCode ?? 0,
    bubbles: true,
    cancelable: true,
    get defaultPrevented() {
      return prevented;
    },
    preventDefault() {
      prevented = true;
    },
    stopPropagation() {
      stopped = true;
    },
    get propagationStopped() {
      return stopped;
    },
  };
}

describe("CommandDialog Carbon Craft UI & interactions", () => {
  let root: Root | null = null;
  let cleanupDom: (() => void) | null = null;
  const spies: Array<ReturnType<typeof spyOn>> = [];

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    for (const spy of spies) spy.mockRestore();
    spies.length = 0;
    cleanupDom?.();
    cleanupDom = null;
  });

  function setupDom() {
    const dom = installTestDom({
      clientWidth: () => 640,
      clientHeight: () => 360,
      scrollWidth: () => 640,
      scrollHeight: () => 600,
      offsetHeight: () => 34,
      clampScrollTop: true,
    });
    const winObj = (dom.doc.defaultView ?? globalThis.window) as {
      getSelection?: () => unknown;
      KeyboardEvent?: unknown;
      FocusEvent?: unknown;
      PointerEvent?: unknown;
      MouseEvent?: unknown;
    };
    winObj.KeyboardEvent ??= class {};
    winObj.FocusEvent ??= class {};
    winObj.PointerEvent ??= class {};
    winObj.MouseEvent ??= class {};
    winObj.getSelection ??= () => ({
      anchorNode: null,
      anchorOffset: 0,
      focusNode: null,
      focusOffset: 0,
      isCollapsed: true,
      rangeCount: 0,
    });
    cleanupDom = dom.cleanup;

    // Keep DialogPortalContext intact while rendering portal children inline in MiniDom.
    const portalObj = BaseDialog.Portal as unknown as {
      render: (
        props: { readonly children?: ReactNode; readonly keepMounted?: boolean },
        ref: unknown,
      ) => ReactElement | null;
    };
    const originalRender = portalObj.render;
    spies.push(
      spyOn(portalObj, "render").mockImplementation((props, ref) => {
        const tree = originalRender({ ...props, keepMounted: true }, ref);
        return tree ? cloneElement(tree, undefined, props.children) : null;
      }),
    );

    const docShim = dom.doc as unknown as {
      head?: unknown;
      getElementById?: (id: string) => unknown;
    };
    docShim.head ??= dom.doc.body;
    docShim.getElementById ??= (id: string) => dom.doc.querySelector(`[id="${id}"]`);

    const host = dom.doc.createElement("div");
    dom.doc.body.appendChild(host);
    root = createRootFn(host as unknown as Element);
    return { dom, host };
  }

  function mountCommandDialog(opts: {
    readonly store: ReturnType<typeof createCommandDialogStore>;
    readonly source: CommandDialogDataSource;
    readonly actions: CommandDialogHostActions;
    readonly frecency?: ReturnType<typeof createFrecencyStore>;
  }) {
    const { dom, host } = setupDom();

    const { CommandDialog } = mods;
    act(() => {
      root!.render(
        createElement(CommandDialog, {
          store: opts.store,
          dataSource: opts.source,
          hostActions: opts.actions,
          ...(opts.frecency ? { frecency: opts.frecency } : {}),
        }),
      );
    });

    return { dom, host };
  }

  test("renders Carbon Craft modal, opaque sticky headers, lazy 20x20 checker thumbnails, and ARIA combobox/listbox wiring", () => {
    const store = createCommandDialogStore();
    store.openCommand();
    const { source, actions } = createDialogFixture();
    const { host } = mountCommandDialog({ store, source, actions });
    const { css } = mods;

    const card = host.querySelector("[data-command-dialog]")!;
    expect(card).not.toBeNull();
    const cardCss = cssRulesForClasses(css, card.className);
    expect(cardCss).toContain("max-width:640px");
    expect(cardCss).toContain("border-radius:12px");
    expect(cardCss).toContain("user-select:none");

    const input = host.querySelector('input[role="combobox"]')!;
    expect(input).not.toBeNull();
    expect(input.getAttribute("aria-expanded")).toBe("true");
    expect(input.getAttribute("aria-controls")).toBe("takten-command-dialog-listbox");
    const inputCss = cssRulesForClasses(css, input.className);
    expect(inputCss).toContain("user-select:text");

    const stickyHeaders = host.querySelectorAll("[data-command-sticky-header]");
    expect(stickyHeaders.length).toBeGreaterThan(0);
    const headerCss = cssRulesForClasses(css, stickyHeaders[0]!.className);
    expect(headerCss).toContain("position:sticky");
    expect(headerCss).toContain("top:0");
    expect(headerCss).not.toContain("position:absolute");
    expect(headerCss).not.toContain("background-color:transparent");

    const rows = host.querySelectorAll('[role="option"]');
    expect(rows.length).toBeGreaterThan(0);
    const rowCss = cssRulesForClasses(css, rows[0]!.className);
    expect(rowCss).toContain("scroll-margin-top:30px");
    expect(rowCss).not.toContain("position:absolute");
    expect(input.getAttribute("aria-activedescendant")).toBe(rows[0]!.id);

    // Switch to Assets scope to verify 20x20 lazy checkerboard thumbnail rendering.
    act(() => {
      store.setScope("assets");
    });
    const img = host.querySelector("img")!;
    expect(img).not.toBeNull();
    expect(img.getAttribute("loading")).toBe("lazy");
    expect(img.getAttribute("decoding")).toBe("async");
    const imgCss = cssRulesForClasses(css, img.className);
    expect(imgCss).toContain("width:20px");
    expect(imgCss).toContain("height:20px");
  });

  test("navigates with ArrowDown/ArrowUp/Home/End/Tab, updates footer hints, and executes primary (Enter) & secondary (Mod+Enter)", async () => {
    const store = createCommandDialogStore();
    store.openCommand();
    const frecency = createFrecencyStore({
      storage: createMemoryFrecencyStorage(),
      now: () => 10_000,
    });
    const { source, actions, calls } = createDialogFixture();
    const { host } = mountCommandDialog({ store, source, actions, frecency });

    const input = host.querySelector('input[role="combobox"]')!;
    const getOptions = () => host.querySelectorAll('[role="option"]');
    const getActiveIndex = () => {
      const id = input.getAttribute("aria-activedescendant");
      return getOptions().findIndex((el) => el.id === id);
    };

    expect(getActiveIndex()).toBe(0);
    expect(host.querySelector("[data-footer-primary]")?.textContent).toContain("↵");

    // ArrowDown moves highlight and updates aria-activedescendant.
    act(() => {
      input.dispatchEvent(makeKeyEvent("ArrowDown"));
    });
    expect(getActiveIndex()).toBe(1);

    // ArrowUp wraps back to 0 then to last item.
    act(() => {
      input.dispatchEvent(makeKeyEvent("ArrowUp"));
      input.dispatchEvent(makeKeyEvent("ArrowUp"));
    });
    expect(getActiveIndex()).toBe(getOptions().length - 1);

    // End jumps to last, Home jumps to first.
    act(() => {
      input.dispatchEvent(makeKeyEvent("End"));
    });
    expect(getActiveIndex()).toBe(getOptions().length - 1);
    act(() => {
      input.dispatchEvent(makeKeyEvent("Home"));
    });
    expect(getActiveIndex()).toBe(0);

    // Tab cycles scopes forward (`all` -> `commands` -> `scenes`), updating `aria-selected`.
    act(() => {
      input.dispatchEvent(makeKeyEvent("Tab"));
    });
    expect(store.state.status === "open" && store.state.scope).toBe("commands");
    act(() => {
      input.dispatchEvent(makeKeyEvent("Tab"));
    });
    expect(store.state.status === "open" && store.state.scope).toBe("scenes");

    // In `scenes` scope, navigate to prefab and verify extra-modifier Mod+Enter is ignored while exact Mod+Enter runs secondary.
    const prefabIdx = getOptions().findIndex(
      (el) => el.getAttribute("data-command-row") === "doc:prefabs/boss.prefab",
    );
    expect(prefabIdx).toBeGreaterThan(-1);
    act(() => {
      for (let i = 0; i < prefabIdx; i++) input.dispatchEvent(makeKeyEvent("ArrowDown"));
    });
    expect(host.querySelector("[data-footer-secondary]")?.textContent).toContain(
      COMMAND_DIALOG_MESSAGES.actions.instantiatePrefab,
    );

    act(() => {
      input.dispatchEvent(makeKeyEvent("Enter", { metaKey: true, ctrlKey: true, shiftKey: true }));
    });
    expect(store.state.status).toBe("open");
    expect(calls.some((c) => c.fn === "instantiatePrefab")).toBe(false);

    act(() => {
      input.dispatchEvent(makeKeyEvent("Enter", modKey()));
    });
    expect(store.state.status).toBe("closed");
    await new Promise((r) => setTimeout(r, 10));
    expect(
      calls.some((c) => c.fn === "instantiatePrefab" && c.args[0] === "prefabs/boss.prefab"),
    ).toBe(true);

    // Reopen and verify Enter executes primary action (`save`) and records frecency.
    act(() => {
      store.openCommand("commands");
      store.setQuery("Save");
    });
    const saveInput = host.querySelector('input[role="combobox"]')!;
    act(() => {
      saveInput.dispatchEvent(makeKeyEvent("Enter"));
    });
    expect(store.state.status).toBe("closed");
    await new Promise((r) => setTimeout(r, 10));
    expect(calls.some((c) => c.fn === "save")).toBe(true);
    expect(frecency.topIds(1)).toEqual(["save"]);
  });

  test("pushes sub-pages via Enter/ArrowRight/Mod+Enter, isolates parent scope, focuses input, and restores query via Back/Backspace/Escape", () => {
    const store = createCommandDialogStore();
    store.openCommand("commands");
    const { source, actions } = createDialogFixture();
    const { dom, host } = mountCommandDialog({ store, source, actions });

    // 1) Sub-page opened from non-`all` (`commands`) MUST still render cross-domain sub-page items (`create-code-file`, `open-tables`, `entity-code`).
    act(() => {
      store.setQuery("New");
    });
    const createNewInput = host.querySelector('input[role="combobox"]')! as unknown as {
      dispatchEvent(ev: unknown): boolean;
      selectionStart?: number;
      selectionEnd?: number;
      value?: string;
    };
    createNewInput.selectionStart = 3;
    createNewInput.selectionEnd = 3;
    act(() => {
      // Actual ArrowRight dispatch at end of input pushes `create-new`.
      createNewInput.dispatchEvent(makeKeyEvent("ArrowRight"));
    });
    expect(store.currentPage().kind).toBe("create-new");

    const newInput = host.querySelector('input[role="combobox"]')!;
    expect(dom.doc.activeElement).toBe(newInput as unknown as typeof dom.doc.activeElement);
    // `Tab` on non-tab sub-page is NOT trapped by scope cycler (`defaultPrevented === false`).
    const nonTabEv = makeKeyEvent("Tab");
    act(() => {
      newInput.dispatchEvent(nonTabEv);
    });
    expect(nonTabEv.defaultPrevented).toBe(false);

    // Enter `create-code-file` from `create-new` while root scope is still `"commands"`.
    act(() => {
      newInput.dispatchEvent(makeKeyEvent("Enter"));
    });
    expect(store.currentPage().kind).toBe("create-code-file");
    act(() => {
      store.setQuery("enemy.ts");
    });
    expect(host.querySelector('[role="option"]')?.getAttribute("data-command-row")).toBe(
      "create-code-file:confirm:src/enemy.ts",
    );
    // Non-empty sub-page query hides Backspace back hint in footer.
    expect(host.querySelector("[data-footer-backspace]")).toBeNull();

    // Non-empty Escape pops `create-code-file` back to `create-new` and restores `create-new`'s parent query!
    act(() => {
      host.querySelector('input[role="combobox"]')!.dispatchEvent(makeKeyEvent("Escape"));
    });
    expect(store.currentPage().kind).toBe("create-new");
    // Empty query Backspace hint is visible again and Back button click returns to root restoring `"New"`.
    expect(host.querySelector("[data-footer-backspace]")).not.toBeNull();
    act(() => {
      (host.querySelector('button[aria-label="Back"]')! as unknown as { click(): void }).click();
    });
    expect(store.currentPage().kind).toBe("root");
    expect(store.currentQuery()).toBe("New");

    // 2) `add-component` source tab cycling and empty Backspace pop.
    act(() => {
      store.setScope("all");
      store.setQuery("Add Component");
    });
    const input = host.querySelector('input[role="combobox"]')!;
    expect(host.querySelector('[role="option"]')?.getAttribute("data-command-row")).toBe(
      "entity.addComponent",
    );

    act(() => {
      input.dispatchEvent(makeKeyEvent("Enter"));
    });
    expect(store.state.status).toBe("open");
    expect(store.currentPage().kind).toBe("add-component");
    expect(host.querySelector("[data-command-breadcrumb]")?.textContent).toContain("Add Component");
    expect(host.querySelector("[data-scope-tab]")).toBeNull();
    expect(host.querySelector('[data-source-tab="all"]')?.getAttribute("aria-selected")).toBe(
      "true",
    );

    const subInput = host.querySelector('input[role="combobox"]')!;
    act(() => {
      subInput.dispatchEvent(makeKeyEvent("Tab"));
    });
    expect(host.querySelector('[data-source-tab="project"]')?.getAttribute("aria-selected")).toBe(
      "true",
    );
    expect(
      host.querySelectorAll('[role="option"]').map((el) => el.getAttribute("data-command-row")),
    ).toEqual(["addcomp:Health"]);

    act(() => {
      subInput.dispatchEvent(makeKeyEvent("Backspace"));
    });
    expect(store.currentPage().kind).toBe("root");
    expect(store.currentQuery()).toBe("Add Component");

    // 3) Push `panel-actions` sub-page via Mod+Enter on `panel.entities`, then Escape pops -> Escape closes.
    act(() => {
      store.setQuery("Entities");
      store.setScope("commands");
    });
    const panelInput = host.querySelector('input[role="combobox"]')!;
    const entitiesRowIdx = host
      .querySelectorAll('[role="option"]')
      .findIndex((el) => el.getAttribute("data-command-row") === "panel.entities");
    expect(entitiesRowIdx).toBeGreaterThan(-1);
    act(() => {
      for (let i = 0; i < entitiesRowIdx; i++) {
        panelInput.dispatchEvent(makeKeyEvent("ArrowDown"));
      }
      panelInput.dispatchEvent(makeKeyEvent("Enter", modKey()));
    });
    expect(store.currentPage()).toEqual({ kind: "panel-actions", panelId: "entities" });

    act(() => {
      host.querySelector('input[role="combobox"]')!.dispatchEvent(makeKeyEvent("Escape"));
    });
    expect(store.state.status).toBe("open");
    expect(store.currentPage().kind).toBe("root");

    act(() => {
      host.querySelector('input[role="combobox"]')!.dispatchEvent(makeKeyEvent("Escape"));
    });
    expect(store.state.status).toBe("closed");
  });

  test("protects destructive items against hover & auto-highlight, handles both IME variants, and enforces :line:col priority", async () => {
    const store = createCommandDialogStore();
    store.openCommand("commands");
    const { source, actions, calls } = createDialogFixture();
    const { host } = mountCommandDialog({
      store,
      source: {
        ...source,
        panels: [],
        codeTabs: [],
        activeDiff: null,
        visualTabs: [],
        selection: [],
        actions: [{ ...source.actions[1]!, title: "Delete Object" }], // only `delete`
      },
      actions,
    });

    act(() => {
      store.setQuery("Object");
    });
    const input = host.querySelector('input[role="combobox"]')!;
    // Footer does NOT advertise Enter (`↵`) while risky row is guarded.
    expect(host.querySelector("[data-footer-primary]")).toBeNull();
    expect(host.querySelector("[data-footer-risky]")).not.toBeNull();

    // Hover (`pointermove`) over risky row highlights visually WITHOUT granting keyboard Enter authorization.
    const riskyRow = host.querySelector('[role="option"]')!;
    act(() => {
      riskyRow.dispatchEvent({
        type: "pointermove",
        clientX: 10,
        clientY: 10,
        bubbles: true,
        preventDefault() {},
        stopPropagation() {},
      });
    });
    act(() => {
      input.dispatchEvent(makeKeyEvent("Enter"));
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(calls.some((c) => c.fn === "delete")).toBe(false);
    expect(store.state.status).toBe("open");

    // Both IME composition variants (`isComposing: true` and `keyCode: 229`) block Escape/Enter/Arrow handling.
    const imeEsc1 = makeKeyEvent("Escape", { isComposing: true });
    const imeEsc2 = makeKeyEvent("Escape", { keyCode: 229 });
    act(() => {
      input.dispatchEvent(imeEsc1);
      input.dispatchEvent(imeEsc2);
    });
    expect(imeEsc1.propagationStopped).toBe(true);
    expect(imeEsc2.propagationStopped).toBe(true);
    expect(store.state.status).toBe("open");

    // Explicitly navigating via ArrowDown authorizes Enter and enables footer `↵`.
    act(() => {
      input.dispatchEvent(makeKeyEvent("ArrowDown"));
    });
    expect(host.querySelector("[data-footer-primary]")?.textContent).toContain("↵");
    act(() => {
      input.dispatchEvent(makeKeyEvent("Enter"));
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(calls.some((c) => c.fn === "delete")).toBe(true);

    // Mod+P Quick Open: `@` doc symbols, `:line:col` active-file sole jump & `player:12:5` priority, `>` promotion.
    act(() => {
      store.openQuickOpen("@update");
    });
    const dialogEl = host.querySelector('[role="dialog"]')!;
    expect(dialogEl.getAttribute("aria-label")).toBe("Quick Open");
    expect(
      host.querySelectorAll('[role="option"]').map((el) => el.getAttribute("data-command-row")),
    ).toEqual(["docsym:src/player.ts:15:3:0"]);

    // Full fixture with open code tabs + workspace symbols for `:line:col` priority checks.
    act(() => {
      root!.render(
        createElement(mods.CommandDialog, {
          store,
          dataSource: source,
          hostActions: actions,
        }),
      );
      store.openQuickOpen(":42:7");
    });
    expect(
      host.querySelectorAll('[role="option"]').map((el) => el.getAttribute("data-command-row")),
    ).toEqual(["jump-active:src/player.ts:42:7"]);
    act(() => {
      host.querySelector('input[role="combobox"]')!.dispatchEvent(makeKeyEvent("Enter"));
    });
    expect(
      calls.some((c) => {
        const arg = c.args[0] as {
          readonly file?: string;
          readonly line?: number;
          readonly column?: number;
        };
        return (
          c.fn === "openCodeLocation" &&
          arg?.file === "src/player.ts" &&
          arg?.line === 42 &&
          arg?.column === 7
        );
      }),
    ).toBe(true);

    act(() => {
      store.openQuickOpen("player:12:5");
    });
    const namedJumpRows = host
      .querySelectorAll('[role="option"]')
      .map((el) => el.getAttribute("data-command-row"));
    expect(namedJumpRows[0]).toBe("codefile:src/player.ts");
    expect(namedJumpRows.some((id) => id?.startsWith("tab:") || id?.startsWith("wsym:"))).toBe(
      false,
    );

    act(() => {
      store.openQuickOpen();
      store.applyInput(">");
    });
    expect(store.state.status === "open" && store.state.mode).toBe("command");
    expect(store.state.status === "open" && store.state.scope).toBe("commands");
    expect(host.querySelector("[data-command-prefix-chip]")).not.toBeNull();

    act(() => {
      host.querySelector('input[role="combobox"]')!.dispatchEvent(makeKeyEvent("Backspace"));
    });
    expect(store.state.status === "open" && store.state.scope).toBe("all");
    expect(host.querySelector("[data-command-prefix-chip]")).toBeNull();
  });

  test("preserves selection identity on async update, withholds frecency on failure, and surfaces create-code-file rejections inline", async () => {
    const frecency = createFrecencyStore({ storage: createMemoryFrecencyStorage() });
    const store = createCommandDialogStore();
    store.openCommand("commands");
    const { source, actions } = createDialogFixture();
    let shouldFailSave = true;
    const controlledActions: CommandDialogHostActions = {
      ...actions,
      performAction(action) {
        if (action.id === "save" && shouldFailSave) return Promise.resolve(false);
        return Promise.resolve(true);
      },
      async createCodeFile(path) {
        throw new Error(`disk conflict on ${path}`);
      },
    };
    const { host } = mountCommandDialog({
      store,
      source: {
        ...source,
        panels: [],
        codeTabs: [],
        activeDiff: null,
        visualTabs: [],
        selection: [],
      },
      actions: controlledActions,
      frecency,
    });

    // Failed async execution returns `false`, does NOT record frecency, and stays open.
    act(() => {
      store.setQuery("Save");
    });
    await act(async () => {
      host.querySelector('input[role="combobox"]')!.dispatchEvent(makeKeyEvent("Enter"));
      await Promise.resolve();
    });
    expect(frecency.topIds(5)).toEqual([]);
    expect(store.state.status).toBe("open");

    // Successful execution closes dialog and records frecency.
    shouldFailSave = false;
    await act(async () => {
      host.querySelector('input[role="combobox"]')!.dispatchEvent(makeKeyEvent("Enter"));
      await Promise.resolve();
    });
    expect(store.state.status).toBe("closed");
    expect(frecency.topIds(5)).toEqual(["save"]);

    // Rejected `createCodeFile` keeps `create-code-file` page open and surfaces error on the row.
    act(() => {
      store.openCommand();
      store.pushPage({ kind: "create-code-file", initialDir: "src" });
      store.setQuery("ai.ts");
    });
    await act(async () => {
      host.querySelector('input[role="combobox"]')!.dispatchEvent(makeKeyEvent("Enter"));
      await Promise.resolve();
    });
    expect(store.state.status).toBe("open");
    expect(store.currentPage().kind).toBe("create-code-file");
    expect(host.querySelector('[role="option"]')?.textContent).toContain(
      "disk conflict on src/ai.ts",
    );

    // Identity-bound selection: navigate to `cmd:b`, reorder / remove it, confirm manual intent never leaks to `cmd:risky`.
    const reorderA: Action = { id: "cmd:a", title: "ZzBeta 1", run: () => {} };
    const reorderB: Action = { id: "cmd:b", title: "ZzBeta 2", run: () => {} };
    const riskyC: Action = {
      id: "cmd:risky",
      title: "Delete ZzBeta",
      deletes: true,
      run: () => {},
    };
    const list1: CommandDialogDataSource = {
      ...source,
      panels: [],
      codeTabs: [],
      activeDiff: null,
      visualTabs: [],
      selection: [],
      actions: [reorderA, reorderB, riskyC],
    };
    act(() => {
      store.openCommand("commands");
      store.setQuery("ZzBeta");
      root!.render(
        createElement(mods.CommandDialog, {
          store,
          dataSource: list1,
          hostActions: actions,
        }),
      );
    });
    // Navigate via ArrowDown to `cmd:b`.
    const navInput = host.querySelector('input[role="combobox"]')!;
    act(() => {
      navInput.dispatchEvent(makeKeyEvent("ArrowDown"));
    });
    expect(
      host.querySelector('[role="option"][aria-selected="true"]')?.getAttribute("data-command-row"),
    ).toBe("cmd:b");

    // Update dataSource so `cmd:b` shifts to index 0 — selection identity stays on `cmd:b`.
    act(() => {
      root!.render(
        createElement(mods.CommandDialog, {
          store,
          dataSource: { ...list1, actions: [reorderB, reorderA, riskyC] },
          hostActions: actions,
        }),
      );
    });
    expect(
      host.querySelector('[role="option"][aria-selected="true"]')?.getAttribute("data-command-row"),
    ).toBe("cmd:b");

    // Now drop `cmd:b` and `cmd:a` leaving only `cmd:risky` -> manual intent cleared (`[data-footer-primary]` hidden!).
    act(() => {
      root!.render(
        createElement(mods.CommandDialog, {
          store,
          dataSource: { ...list1, actions: [riskyC] },
          hostActions: actions,
        }),
      );
    });
    expect(host.querySelector("[data-footer-primary]")).toBeNull();
  });

  test("integrated EditorCommandDialogOpenBridge handles tree failure once, stale symbols, rooted prefab creation, dirty tab close, and refused visual switch", async () => {
    const {
      CommandDialog,
      EditorProvider,
      EditorService,
      CodeBridgeProvider,
      CodeWorkspace,
      CodeWorkspaceStore,
      imports,
    } = mods;
    const { host } = setupDom();

    const prevStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    const storageMap = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      writable: true,
      value: {
        getItem: (k: string) => storageMap.get(k) ?? null,
        setItem: (k: string, v: string) => storageMap.set(k, v),
        removeItem: (k: string) => storageMap.delete(k),
      },
    });

    const registry = new ComponentRegistry({ names: { layer: ["ground"] } }).use(
      transformAuthoring,
      spriteAuthoring,
      projectAuthoring,
    );
    const mainDoc = parseDocument(
      JSON.stringify({ entities: { hero: { Transform2D: { x: 0, y: 0 } } } }),
      "scenes/main.scene",
      registry,
    );
    const docs = new Map([["scenes/main.scene", mainDoc]]);
    const writes: Array<{ readonly file: string; readonly document: unknown }> = [];
    const postCalls: Array<{
      readonly path: string;
      readonly body: unknown;
      readonly aborted: () => boolean;
      readonly resolve: (val: unknown) => void;
    }> = [];
    let refreshTreeCount = 0;
    const docSymbolCalls: string[] = [];
    const closedTabs: string[] = [];

    const codeStore = new CodeWorkspaceStore();
    codeStore.set({
      mode: "code",
      wsStatus: "open",
      sessionId: "s1",
      activeFile: "src/a.ts",
      tabs: [
        {
          file: "src/a.ts",
          languageId: "typescript",
          text: "export const a = 1;",
          savedText: "export const a = 1;",
          baseHash: "h1",
          version: 1,
          savedVersion: 1,
          dirty: false,
          readOnly: false,
          access: "rw",
          ownerSessionId: "s1",
          managed: false,
          migration: { status: "none" },
        },
      ],
    });

    const fakeBridge = {
      store: codeStore,
      async refreshTree() {
        refreshTreeCount += 1;
        // Simulate failure leaving `treeLoaded: false`, `treeLoading: false`!
        codeStore.set({ treeLoading: false, treeLoaded: false });
      },
      async requestDocumentSymbols(file: string) {
        docSymbolCalls.push(
          `${file}@v${codeStore.tabOf(file)?.version ?? 1}@g${codeStore.state.lspGeneration}@${codeStore.state.sessionId}`,
        );
        return [
          {
            name: `${file}:sym:g${codeStore.state.lspGeneration}`,
            kind: 12,
            range: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 5 },
            selectionRange: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 5 },
          },
        ];
      },
      async openFile() {},
      onModelTextReplaced() {
        return () => {};
      },
      disposeUnmountedModels() {},
      closeGitDiff() {
        codeStore.setActiveDiff(null);
      },
      enterCodeMode() {
        codeStore.setMode("code");
      },
      async handoffCleanManagedTabs() {},
      async closeTab(file: string, _opts?: { readonly force?: boolean }) {
        closedTabs.push(file);
        codeStore.removeTab(file);
        return true;
      },
      async saveFile() {
        return true;
      },
    } as unknown as CodeLspBridge;

    const fakeConnection = {
      subscribe: () => () => {},
      state: {
        connection: "open",
        documents: docs,
        startScene: "scenes/main.scene",
        data: new Map(),
        assets: [],
        history: [],
        status: { conflicts: [], diskProblems: [], unsaved: [], canUndo: false, canRedo: false },
        source: null,
      },
      async run(name: string, input: { readonly file: string; readonly document: unknown }) {
        if (name === "document.write") {
          writes.push(input);
          const parsed = parseDocument(JSON.stringify(input.document), input.file, registry);
          docs.set(input.file, parsed);
        }
      },
    } as unknown as SessionClient;

    const prevRefused = imports.state.refused;
    try {
      const editor = new EditorService({
        connection: fakeConnection,
        project: {
          name: "test",
          startScene: "scenes/main.scene",
          codeHash: "h",
          assetsFolder: "assets/",
          playedByCode: [],
          generatedFiles: [],
          viewSize: { width: 800, height: 600 },
          registry,
          dataKinds: [],
          commands: new Set(),
          animationEvents: [],
          game: {} as EditableProject["game"],
        },
        service: {
          get: async () => ({}),
          post: (path: string, body: unknown, signal?: AbortSignal) =>
            new Promise((resolve, reject) => {
              if (signal?.aborted) {
                reject(new DOMException("Aborted", "AbortError"));
                return;
              }
              signal?.addEventListener(
                "abort",
                () => reject(new DOMException("Aborted", "AbortError")),
                { once: true },
              );
              postCalls.push({
                path,
                body,
                aborted: () => Boolean(signal?.aborted),
                resolve,
              });
            }),
        } as unknown as EditorServiceType["service"],
      });

      const store = createCommandDialogStore();
      act(() => {
        store.openQuickOpen();
      });
      await act(async () => {
        root!.render(
          createElement(
            EditorProvider,
            { value: editor },
            createElement(
              CodeBridgeProvider,
              { value: fakeBridge },
              createElement(CodeWorkspace, { scheme: "dark" }),
              createElement(CommandDialog, { store }),
            ),
          ),
        );
        await new Promise((r) => setTimeout(r, 15));
      });

      // #9: `refreshTree` failure attempts ONCE per open and shows explicit retry row.
      expect(refreshTreeCount).toBe(1);
      expect(host.querySelector('[data-command-row="code:retry-tree"]')).not.toBeNull();

      // #3 & S1: `@` doc symbols fetch keyed on `(file, version, lspGeneration, wsStatus, sessionId)` refetches on edit, LSP generation, AND reconnect!
      await act(async () => {
        store.openQuickOpen("@");
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(docSymbolCalls).toEqual(["src/a.ts@v1@g0@s1"]);
      await act(async () => {
        codeStore.patchTab("src/a.ts", { version: 2 });
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(docSymbolCalls).toEqual(["src/a.ts@v1@g0@s1", "src/a.ts@v2@g0@s1"]);
      await act(async () => {
        codeStore.set({ lspGeneration: 1 });
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(docSymbolCalls).toEqual([
        "src/a.ts@v1@g0@s1",
        "src/a.ts@v2@g0@s1",
        "src/a.ts@v2@g1@s1",
      ]);

      // S1: Disconnecting clears symbols & shows unavailable; reconnecting to same lspGeneration=1 with new sessionId refetches!
      await act(async () => {
        codeStore.set({ wsStatus: "offline" });
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(host.querySelectorAll('[role="option"]')).toEqual([]);
      expect(host.textContent).toContain(COMMAND_DIALOG_MESSAGES.commands.lspUnavailable);
      await act(async () => {
        codeStore.set({ wsStatus: "open", sessionId: "s2" });
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(docSymbolCalls).toEqual([
        "src/a.ts@v1@g0@s1",
        "src/a.ts@v2@g0@s1",
        "src/a.ts@v2@g1@s1",
        "src/a.ts@v2@g1@s2",
      ]);

      // #3: Workspace symbol debounce aborts superseded `/_editor/lsp/symbols` call via `AbortSignal` and hides loading/error properly.
      act(() => {
        store.openQuickOpen("#ab");
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 140));
      });
      expect(postCalls.length).toBe(1);
      expect(postCalls[0]!.aborted()).toBe(false);
      // Typing newer needle aborts previous in-flight request!
      act(() => {
        store.openQuickOpen("#abc");
      });
      expect(postCalls[0]!.aborted()).toBe(true);
      await act(async () => {
        await new Promise((r) => setTimeout(r, 140));
      });
      expect(postCalls.length).toBe(2);
      await act(async () => {
        postCalls[1]!.resolve({
          symbols: [{ name: "AbcSymbol", kind: "class", file: "src/a.ts", line: 1, column: 1 }],
        });
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(host.querySelector('[role="option"]')?.getAttribute("data-command-row")).toContain(
        "wsym:src/a.ts",
      );

      // #5: `create-new` -> `New Prefab` creates a valid rooted prefab and opens it in `editor.ui`.
      await act(async () => {
        store.openCommand();
        store.pushPage({ kind: "create-new" });
        store.setQuery("New Prefab");
        await new Promise((r) => setTimeout(r, 0));
      });
      await act(async () => {
        host.querySelector('input[role="combobox"]')!.dispatchEvent(makeKeyEvent("Enter"));
        await new Promise((r) => setTimeout(r, 15));
      });
      expect(writes.length).toBe(1);
      expect(writes[0]!.document).toEqual({ root: "root", entities: { root: {} } });
      expect(() =>
        parseDocument(JSON.stringify(writes[0]!.document), writes[0]!.file, registry),
      ).not.toThrow();
      expect(editor.ui.state.file).toBe("prefabs/prefab.prefab");
      expect(codeStore.state.mode).toBe("visual");

      // #10: Refused visual-doc import jumped from `code` mode switches back to `visual`.
      await act(async () => {
        codeStore.setMode("code");
        imports.set({
          refused: [
            {
              file: "scenes/main.scene",
              path: "",
              severity: "error",
              code: "refused",
              message: "refused change",
            },
          ],
        });
        store.openCommand("data");
        store.setQuery("refused change");
        await new Promise((r) => setTimeout(r, 0));
      });
      await act(async () => {
        host.querySelector('input[role="combobox"]')!.dispatchEvent(makeKeyEvent("Enter"));
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(codeStore.state.mode).toBe("visual");
      expect(editor.ui.state.file).toBe("scenes/main.scene");

      // #6: Dirty tab close in visual mode refuses silent background discard; clean tab closes honestly.
      await act(async () => {
        codeStore.patchTab("src/a.ts", { dirty: true });
        store.openCommand("commands");
        store.setQuery("a.ts");
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(host.querySelector('[data-command-row="tab:code:src/a.ts"]')).not.toBeNull();
      // Secondary `closeTab` is omitted on background dirty tab in visual mode (`Mod+Enter` won't close it).
      act(() => {
        host
          .querySelector('input[role="combobox"]')!
          .dispatchEvent(makeKeyEvent("Enter", modKey()));
      });
      expect(closedTabs).toEqual([]);

      // S5 / Should-Fix #2: Real mounted CodeWorkspace foreground dirty-tab confirm prompt (Cancel keeps tab, Confirm closes it).
      await act(async () => {
        codeStore.setMode("code");
        store.openCommand("commands");
        store.setQuery("a.ts");
        await new Promise((r) => setTimeout(r, 0));
      });
      await act(async () => {
        host
          .querySelector('input[role="combobox"]')!
          .dispatchEvent(makeKeyEvent("Enter", modKey()));
        await new Promise((r) => setTimeout(r, 0));
      });
      // Confirm dialog is now open over `src/a.ts`; Cancel keeps `src/a.ts` dirty & open.
      expect(host.textContent).toContain("Discard and close");
      expect(closedTabs).toEqual([]);
      const cancelBtn = host
        .querySelectorAll("button")
        .find((b) => b.textContent?.trim() === "Cancel")!;
      expect(cancelBtn).toBeDefined();
      await act(async () => {
        cancelBtn.dispatchEvent({ type: "click", bubbles: true, cancelable: true });
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(codeStore.tabOf("src/a.ts")?.dirty).toBe(true);
      expect(closedTabs).toEqual([]);

      // Trigger foreground dirty-tab close again and confirm -> discards & closes `src/a.ts`.
      await act(async () => {
        store.openCommand("commands");
        store.setQuery("a.ts");
        await new Promise((r) => setTimeout(r, 0));
      });
      await act(async () => {
        host
          .querySelector('input[role="combobox"]')!
          .dispatchEvent(makeKeyEvent("Enter", modKey()));
        await new Promise((r) => setTimeout(r, 0));
      });
      const confirmBtn = host
        .querySelectorAll("button")
        .find((b) => b.textContent?.trim() === "Discard and close")!;
      expect(confirmBtn).toBeDefined();
      await act(async () => {
        confirmBtn.dispatchEvent({ type: "click", bubbles: true, cancelable: true });
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(closedTabs).toEqual(["src/a.ts"]);
      expect(codeStore.tabOf("src/a.ts")).toBeUndefined();
    } finally {
      imports.set({ refused: prevRefused });
      if (prevStorage) Object.defineProperty(globalThis, "localStorage", prevStorage);
      else Reflect.deleteProperty(globalThis, "localStorage");
    }
  });

  test("handles Recent duplicates, PageUp/Down, Shift selection, roving tabs, and cross-tab Add Component", () => {
    const frecency = createFrecencyStore({ storage: createMemoryFrecencyStorage() });
    const store = createCommandDialogStore();
    const { source, actions } = createDialogFixture();
    frecency.recordUse("tab:visual:scenes/main.scene");

    const manyActions: Action[] = Array.from({ length: 14 }, (_, i) => ({
      id: `cmd:item:${String(i).padStart(2, "0")}`,
      title: `Batch Op ${String(i).padStart(2, "0")}`,
      run: () => {},
    }));
    const expandedSource: CommandDialogDataSource = {
      ...source,
      actions: [...source.actions, ...manyActions],
    };

    const { host } = setupDom();
    act(() => {
      store.openCommand("all");
      root!.render(
        createElement(mods.CommandDialog, {
          store,
          dataSource: expandedSource,
          hostActions: actions,
          frecency,
        }),
      );
    });

    // Recent item & Open item share ID yet keep distinct selection positions.
    const combobox = host.querySelector('input[role="combobox"]')!;
    expect(combobox.getAttribute("aria-activedescendant")).toBe("takten-command-row-0");
    act(() => {
      combobox.dispatchEvent(makeKeyEvent("ArrowDown"));
    });
    expect(combobox.getAttribute("aria-activedescendant")).toBe("takten-command-row-1");
    expect(host.querySelectorAll('[role="option"]')[1]?.getAttribute("data-command-row")).toBe(
      "tab:visual:scenes/main.scene",
    );

    // PageDown/PageUp, Shift+selection passthrough, and same-index scrollIntoView on query change.
    act(() => {
      store.setScope("commands");
      store.setQuery("Batch Op");
    });
    const batchCombo = host.querySelector('input[role="combobox"]')!;
    const shiftEndEv = makeKeyEvent("End", { shiftKey: true });
    const shiftLeftEv = makeKeyEvent("ArrowLeft", { shiftKey: true });
    act(() => {
      batchCombo.dispatchEvent(shiftEndEv);
      batchCombo.dispatchEvent(shiftLeftEv);
    });
    expect(shiftEndEv.defaultPrevented).toBe(false);
    expect(shiftLeftEv.defaultPrevented).toBe(false);

    const scrolledRowIds: string[] = [];
    for (const opt of host.querySelectorAll('[role="option"]')) {
      const targetId = opt.getAttribute("data-command-row") ?? "";
      (opt as unknown as { scrollIntoView: () => void }).scrollIntoView = () => {
        scrolledRowIds.push(targetId);
      };
    }
    act(() => {
      store.setQuery("Batch Op 09");
    });
    expect(scrolledRowIds).toContain("cmd:item:09");
    act(() => {
      store.setQuery("Batch Op");
    });
    act(() => {
      batchCombo.dispatchEvent(makeKeyEvent("PageDown"));
    });
    expect(
      Number(batchCombo.getAttribute("aria-activedescendant")!.replace("takten-command-row-", "")),
    ).toBeGreaterThanOrEqual(5);
    act(() => {
      batchCombo.dispatchEvent(makeKeyEvent("PageUp"));
    });
    expect(batchCombo.getAttribute("aria-activedescendant")).toBe("takten-command-row-0");

    // Roving tabindex & ArrowRight on scope tablist.
    const shiftTabEv = makeKeyEvent("Tab", { shiftKey: true });
    act(() => {
      batchCombo.dispatchEvent(shiftTabEv);
    });
    expect(shiftTabEv.defaultPrevented).toBe(false);
    expect(host.querySelector('[data-scope-tab="commands"]')?.getAttribute("tabindex")).toBe("0");
    expect(host.querySelector('[data-scope-tab="all"]')?.getAttribute("tabindex")).toBe("-1");
    act(() => {
      host.querySelector('[role="tablist"]')!.dispatchEvent(makeKeyEvent("ArrowRight"));
    });
    expect(store.state.status === "open" && store.state.scope).toBe("scenes");

    // Cross-tab Add Component search from `project` tab finds Built-in `Transform2D`.
    const multiDoc = parseDocument(
      JSON.stringify({ entities: { player: { Sprite: { texture: "hero.png" } } } }),
      "scenes/main.scene",
      expandedSource.registry,
    );
    act(() => {
      root!.render(
        createElement(mods.CommandDialog, {
          store,
          dataSource: {
            ...expandedSource,
            openDocument: {
              kind: "ok",
              file: "scenes/main.scene",
              source: multiDoc,
              resolved: {
                file: "scenes/main.scene",
                root: null,
                diagnostics: [],
                instances: new Map(),
                entities: new Map([
                  [
                    "player",
                    {
                      id: "player",
                      parent: null,
                      inherited: null,
                      components: { Sprite: { texture: "hero.png" } },
                    },
                  ],
                ]),
              },
              live: false,
            },
          },
          hostActions: actions,
          frecency,
        }),
      );
      store.openCommand("all");
      store.pushPage({
        kind: "add-component",
        file: "scenes/main.scene",
        entityIds: ["player"],
        sourceTab: "project",
      });
      store.setQuery("Transform2D");
    });
    expect(host.querySelector("[data-cross-tab-search]")).not.toBeNull();
    expect(host.querySelector('[data-command-row="addcomp:Transform2D"]')).not.toBeNull();
  });

  test("aborts in-flight async actions via AbortSignal on Escape/close/reopen and withholds frecency on failure", async () => {
    const frecency = createFrecencyStore({ storage: createMemoryFrecencyStorage() });
    const store = createCommandDialogStore();
    const { source, actions } = createDialogFixture();
    let resolveSave!: (ok: boolean) => void;
    let rejectCreate!: (err: Error) => void;
    let resolveDelayed!: (ok: boolean) => void;
    let delayedAborted = false;

    const customActions: CommandDialogHostActions = {
      ...actions,
      performAction(action) {
        if (action.id === "save") {
          return new Promise<boolean>((resolve) => {
            resolveSave = resolve;
          });
        }
        return true;
      },
      createCodeFile() {
        return new Promise<boolean>((_resolve, reject) => {
          rejectCreate = reject;
        });
      },
      openCodeLocation(_loc, options) {
        return new Promise<boolean>((resolve) => {
          options?.signal?.addEventListener("abort", () => {
            delayedAborted = true;
          });
          resolveDelayed = resolve;
        });
      },
    };

    const { dom, host } = setupDom();
    const launcher = dom.doc.createElement("button");
    launcher.tabIndex = 0;
    dom.doc.body.appendChild(launcher);
    launcher.focus();

    // 1) Async save dismissed on Escape + reopened as Quick Open never closes fresh dialog or records frecency.
    act(() => {
      store.openCommand("commands");
      store.setQuery("save");
      root!.render(
        createElement(mods.CommandDialog, {
          store,
          dataSource: {
            ...source,
            codeTreeLoading: false,
            codeTree: [
              {
                path: "src/delayed.ts",
                name: "delayed.ts",
                kind: "file",
                readOnly: false,
                muted: false,
                managed: false,
              },
            ],
          },
          hostActions: customActions,
          frecency,
        }),
      );
    });
    act(() => {
      host.querySelector('input[role="combobox"]')!.dispatchEvent(makeKeyEvent("Enter"));
    });
    act(() => {
      host.querySelector('input[role="combobox"]')!.dispatchEvent(makeKeyEvent("Escape"));
    });
    expect(store.state.status).toBe("closed");
    act(() => {
      store.openQuickOpen();
    });
    await act(async () => {
      resolveSave(true);
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(store.state.status === "open" && store.state.mode).toBe("quickOpen");
    expect(frecency.topIds(10)).toEqual([]);

    // 2) Delayed Quick Open aborted on Escape triggers AbortSignal and late resolve leaves reopened dialog untouched.
    act(() => {
      store.setQuery("delayed.ts:22:1");
    });
    act(() => {
      host.querySelector('input[role="combobox"]')!.dispatchEvent(makeKeyEvent("Enter"));
    });
    await act(async () => {
      host.querySelector('input[role="combobox"]')!.dispatchEvent(makeKeyEvent("Escape"));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(delayedAborted).toBe(true);
    expect(store.state.status).toBe("closed");
    await act(async () => {
      store.openCommand();
      await new Promise((r) => setTimeout(r, 0));
    });
    const reopenedInput = host.querySelector('input[role="combobox"]')!;
    await act(async () => {
      resolveDelayed(true);
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(store.state.status).toBe("open");
    expect(dom.doc.activeElement).toBe(reopenedInput as unknown as typeof dom.doc.activeElement);

    // 3) Rejected createCodeFile after close + revisit with same query never leaks stale error.
    act(() => {
      store.openCommand();
      store.pushPage({ kind: "create-code-file", initialDir: "src" });
      store.setQuery("late.ts");
    });
    act(() => {
      host.querySelector('input[role="combobox"]')!.dispatchEvent(makeKeyEvent("Enter"));
    });
    act(() => {
      store.close();
      store.openCommand();
      store.pushPage({ kind: "create-code-file", initialDir: "src" });
      store.setQuery("late.ts");
    });
    await act(async () => {
      rejectCreate(new Error("old visit disk failure"));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(host.textContent).not.toContain("old visit disk failure");
  });

  test("restores initiating focus on dismiss and hands off focus on panel/external actions without snap-back", async () => {
    const { CommandDialog, EditorProvider, EditorService } = mods;
    const { dom, host } = setupDom();
    const prevStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    const storageMap = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      writable: true,
      value: {
        getItem: (k: string) => storageMap.get(k) ?? null,
        setItem: (k: string, v: string) => storageMap.set(k, v),
        removeItem: (k: string) => storageMap.delete(k),
      },
    });

    try {
      const registry = new ComponentRegistry({ names: { layer: ["ground"] } }).use(
        transformAuthoring,
        spriteAuthoring,
        projectAuthoring,
      );
      const fakeConn = {
        subscribe: () => () => {},
        state: {
          connection: "open",
          documents: new Map(),
          startScene: "scenes/main.scene",
          data: new Map(),
          assets: [],
          history: [],
          status: { conflicts: [], diskProblems: [], unsaved: [], canUndo: false, canRedo: false },
          source: null,
        },
        async run() {},
      } as unknown as SessionClient;
      const editor = new EditorService({
        connection: fakeConn,
        project: {
          name: "test",
          startScene: "scenes/main.scene",
          codeHash: "h",
          assetsFolder: "assets/",
          playedByCode: [],
          generatedFiles: [],
          viewSize: { width: 800, height: 600 },
          registry,
          dataKinds: [],
          commands: new Set(),
          animationEvents: [],
          game: {} as EditableProject["game"],
        },
        service: {
          get: async () => ({}),
          post: async () => ({}),
        } as unknown as EditorServiceType["service"],
      });

      const { source, actions } = createDialogFixture();
      const launcher = dom.doc.createElement("button");
      launcher.tabIndex = 0;
      dom.doc.body.appendChild(launcher);

      const searchPanelEl = dom.doc.createElement("div");
      searchPanelEl.setAttribute("data-panel", "search");
      const searchInputEl = dom.doc.createElement("input");
      searchInputEl.id = "code-search-input";
      searchInputEl.tabIndex = 0;
      searchPanelEl.appendChild(searchInputEl);
      dom.doc.body.appendChild(searchPanelEl);

      const externalTarget = dom.doc.createElement("input");
      externalTarget.tabIndex = 0;
      dom.doc.body.appendChild(externalTarget);

      // 1) Escape and Mod+K dismissal restore focus to launcher.
      const store = createCommandDialogStore();
      launcher.focus();
      await act(async () => {
        store.openCommand("commands");
        root!.render(
          createElement(
            EditorProvider,
            { value: editor },
            createElement(CommandDialog, { store, dataSource: source, hostActions: actions }),
          ),
        );
        await new Promise((r) => setTimeout(r, 0));
      });
      await act(async () => {
        host.querySelector('input[role="combobox"]')!.dispatchEvent(makeKeyEvent("Escape"));
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(store.state.status).toBe("closed");
      expect(dom.doc.activeElement).toBe(launcher as unknown as typeof dom.doc.activeElement);

      launcher.focus();
      await act(async () => {
        store.openCommand("commands");
        await new Promise((r) => setTimeout(r, 0));
      });
      await act(async () => {
        host.querySelector('input[role="combobox"]')!.dispatchEvent(makeKeyEvent("k", modKey()));
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(dom.doc.activeElement).toBe(launcher as unknown as typeof dom.doc.activeElement);

      // 2) Backdrop outside press restores focus to launcher.
      launcher.focus();
      await act(async () => {
        store.openCommand("commands");
        await new Promise((r) => setTimeout(r, 0));
      });
      const backdropEl =
        host.querySelector('[data-open]:not([role="dialog"])') ??
        host.querySelector('[role="presentation"]');
      expect(backdropEl).not.toBeNull();
      await act(async () => {
        const dispatch = backdropEl as unknown as { dispatchEvent(ev: unknown): boolean };
        dispatch.dispatchEvent({
          type: "pointerdown",
          pointerType: "mouse",
          button: 0,
          bubbles: true,
          cancelable: true,
          composedPath: () => [backdropEl, host, dom.doc.body, dom.doc.documentElement, dom.doc],
          preventDefault() {},
          stopPropagation() {},
        });
        dispatch.dispatchEvent({
          type: "click",
          button: 0,
          detail: 0,
          bubbles: true,
          cancelable: true,
          composedPath: () => [backdropEl, host, dom.doc.body, dom.doc.documentElement, dom.doc],
          preventDefault() {},
          stopPropagation() {},
        });
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(dom.doc.activeElement).toBe(launcher as unknown as typeof dom.doc.activeElement);

      // 3) Detached launcher on close degrades cleanly to body without throwing.
      const detached = dom.doc.createElement("button");
      detached.tabIndex = 0;
      dom.doc.body.appendChild(detached);
      detached.focus();
      await act(async () => {
        store.openCommand("commands");
        await new Promise((r) => setTimeout(r, 0));
      });
      detached.remove();
      await act(async () => {
        host.querySelector('input[role="combobox"]')!.dispatchEvent(makeKeyEvent("Escape"));
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(dom.doc.activeElement).toBe(dom.doc.body as unknown as typeof dom.doc.activeElement);

      // 4) Action focusing external target keeps focus on external target; non-focus action restores launcher.
      launcher.focus();
      await act(async () => {
        store.openCommand("commands");
        store.setQuery("Focus External");
        root!.render(
          createElement(CommandDialog, {
            store,
            dataSource: {
              ...source,
              actions: [
                {
                  id: "focus.external",
                  title: "Focus External",
                  run: () => (externalTarget as unknown as { focus(): void }).focus(),
                },
                { id: "save", title: "Save Scene", run: () => {} },
              ],
            },
            hostActions: { ...actions, performAction: (action) => action.run() },
          }),
        );
        await new Promise((r) => setTimeout(r, 0));
      });
      await act(async () => {
        host.querySelector('input[role="combobox"]')!.dispatchEvent(makeKeyEvent("Enter"));
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(dom.doc.activeElement).toBe(externalTarget as unknown as typeof dom.doc.activeElement);

      launcher.focus();
      await act(async () => {
        store.openCommand("commands");
        store.setQuery("Save Scene");
        await new Promise((r) => setTimeout(r, 0));
      });
      await act(async () => {
        host.querySelector('input[role="combobox"]')!.dispatchEvent(makeKeyEvent("Enter"));
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(dom.doc.activeElement).toBe(launcher as unknown as typeof dom.doc.activeElement);

      // 5) Panel focus handoff (`openAndFocusPanel("search")`) lands on `#code-search-input` without snap-back.
      launcher.focus();
      await act(async () => {
        store.openCommand("commands");
        store.setQuery("Search");
        root!.render(
          createElement(CommandDialog, {
            store,
            dataSource: {
              ...source,
              panels: [
                {
                  id: "search",
                  title: "Search",
                  icon: "search",
                  area: "left",
                  side: "left",
                  isOpen: false,
                  isFolded: false,
                  isFloating: false,
                  isAway: false,
                  isTool: false,
                  isPinned: false,
                },
              ],
              actions: [],
              codeTabs: [],
              visualTabs: [],
            },
            hostActions: {
              ...actions,
              openAndFocusPanel(panelId) {
                mods.focusPanel(
                  editor.workspace,
                  panelId,
                  panelId === "search" ? { selector: "#code-search-input" } : undefined,
                );
                return true;
              },
            },
          }),
        );
        await new Promise((r) => setTimeout(r, 0));
      });
      await act(async () => {
        host.querySelector('input[role="combobox"]')!.dispatchEvent(makeKeyEvent("Enter"));
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(store.state.status).toBe("closed");
      expect(dom.doc.activeElement).toBe(searchInputEl as unknown as typeof dom.doc.activeElement);
    } finally {
      if (prevStorage) Object.defineProperty(globalThis, "localStorage", prevStorage);
      else Reflect.deleteProperty(globalThis, "localStorage");
    }
  });

  test("QuickOpen deduplicates visual tabs, supports Alt+Enter source open, Mod+K/P mode toggle, and multi-tab Open section", async () => {
    const { CommandDialog, EditorProvider, EditorService, CodeBridgeProvider, CodeWorkspaceStore } =
      mods;
    const { host } = setupDom();
    const prevStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    const storageMap = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      writable: true,
      value: {
        getItem: (k: string) => storageMap.get(k) ?? null,
        setItem: (k: string, v: string) => storageMap.set(k, v),
        removeItem: (k: string) => storageMap.delete(k),
      },
    });

    try {
      const registry = new ComponentRegistry({ names: { layer: ["ground"] } }).use(
        transformAuthoring,
        spriteAuthoring,
        projectAuthoring,
      );
      const docs = new Map([
        [
          "scenes/main.scene",
          parseDocument(
            JSON.stringify({ entities: { hero: { Transform2D: { x: 0, y: 0 } } } }),
            "scenes/main.scene",
            registry,
          ),
        ],
        [
          "prefabs/boss.prefab",
          parseDocument(
            JSON.stringify({ root: "boss", entities: { boss: { Transform2D: { x: 0, y: 0 } } } }),
            "prefabs/boss.prefab",
            registry,
          ),
        ],
      ]);
      const codeStore = new CodeWorkspaceStore();
      codeStore.set({
        mode: "visual",
        wsStatus: "open",
        sessionId: "s-qo",
        treeLoaded: true,
        tree: [
          {
            path: "scenes/main.scene",
            name: "main.scene",
            kind: "file",
            readOnly: false,
            muted: false,
            managed: true,
          },
          {
            path: "prefabs/boss.prefab",
            name: "boss.prefab",
            kind: "file",
            readOnly: false,
            muted: false,
            managed: true,
          },
          {
            path: "src/good.ts",
            name: "good.ts",
            kind: "file",
            readOnly: false,
            muted: false,
            managed: false,
          },
        ],
      });
      codeStore.upsertTab({
        file: "scenes/main.scene",
        languageId: "json",
        text: "{}",
        savedText: "{}",
        baseHash: "hs",
        version: 1,
        savedVersion: 1,
        dirty: false,
        readOnly: false,
        access: "rw",
        ownerSessionId: "s-qo",
        managed: true,
        migration: { status: "none" },
      });

      const openFileCalls: Array<{ readonly file: string; readonly opts: unknown }> = [];
      const bridge = {
        store: codeStore,
        refreshTree: async () => {},
        requestDocumentSymbols: async () => [],
        async openFile(file: string, opts?: unknown) {
          openFileCalls.push({ file, opts });
          codeStore.set({ mode: "code", activeFile: file });
        },
        closeGitDiff() {},
        enterCodeMode() {
          codeStore.setMode("code");
        },
        async handoffCleanManagedTabs() {},
        async closeTab() {
          return true;
        },
        async saveFile() {
          return true;
        },
      } as unknown as CodeLspBridge;

      const fakeConn = {
        subscribe: () => () => {},
        state: {
          connection: "open",
          documents: docs,
          startScene: "scenes/main.scene",
          data: new Map(),
          assets: [],
          history: [],
          status: { conflicts: [], diskProblems: [], unsaved: [], canUndo: false, canRedo: false },
          source: null,
        },
        async run() {},
      } as unknown as SessionClient;

      const editor = new EditorService({
        connection: fakeConn,
        project: {
          name: "test",
          startScene: "scenes/main.scene",
          codeHash: "h",
          assetsFolder: "assets/",
          playedByCode: [],
          generatedFiles: [],
          viewSize: { width: 800, height: 600 },
          registry,
          dataKinds: [],
          commands: new Set(),
          animationEvents: [],
          game: {} as EditableProject["game"],
        },
        service: {
          get: async () => ({}),
          post: async () => ({}),
        } as unknown as EditorServiceType["service"],
      });

      const store = createCommandDialogStore();
      const frecency = createFrecencyStore({ storage: createMemoryFrecencyStorage() });
      editor.open("scenes/main.scene");
      editor.open("prefabs/boss.prefab");

      await act(async () => {
        store.openQuickOpen();
        root!.render(
          createElement(
            EditorProvider,
            { value: editor },
            createElement(
              CodeBridgeProvider,
              { value: bridge },
              createElement(CommandDialog, { store, frecency }),
            ),
          ),
        );
        await new Promise((r) => setTimeout(r, 0));
      });

      // Mod+K <-> Mod+P mode toggling works from input or scope tab button.
      act(() => {
        host.querySelector('input[role="combobox"]')!.dispatchEvent(makeKeyEvent("k", modKey()));
      });
      expect(store.state.status === "open" && store.state.mode).toBe("command");
      const commandsTab = host.querySelector('[data-scope-tab="commands"]')!;
      (commandsTab as unknown as { focus(): void }).focus();
      act(() => {
        commandsTab.dispatchEvent(makeKeyEvent("p", modKey()));
      });
      expect(store.state.status === "open" && store.state.mode).toBe("quickOpen");

      // Both visual tabs appear in Open section; filtering main.scene deduplicates with source action button.
      const quickOpenRows = Array.from(
        host.querySelectorAll(
          `[data-command-section="${COMMAND_DIALOG_MESSAGES.sections.openTabs}"] [role="option"]`,
        ),
      ).map((el) => el.getAttribute("data-command-row"));
      expect(quickOpenRows).toContain("codefile:scenes/main.scene");
      expect(quickOpenRows).toContain("codefile:prefabs/boss.prefab");

      act(() => {
        store.setQuery("main.scene");
      });
      expect(host.querySelectorAll('[role="option"]')).toHaveLength(1);
      expect(host.querySelector('[data-quickopen-open-source="scenes/main.scene"]')).not.toBeNull();

      // Alt+Enter opens scenes/main.scene in code mode.
      await act(async () => {
        host
          .querySelector('input[role="combobox"]')!
          .dispatchEvent(makeKeyEvent("Enter", { altKey: true }));
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(openFileCalls.at(-1)?.file).toBe("scenes/main.scene");
      expect(codeStore.state.mode).toBe("code");

      // Primary Enter on src/good.ts records frecency.
      await act(async () => {
        store.openQuickOpen();
        store.setQuery("good.ts");
        await new Promise((r) => setTimeout(r, 0));
      });
      await act(async () => {
        host.querySelector('input[role="combobox"]')!.dispatchEvent(makeKeyEvent("Enter"));
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(frecency.topIds(5)).toEqual(["codefile:src/good.ts"]);
    } finally {
      if (prevStorage) Object.defineProperty(globalThis, "localStorage", prevStorage);
      else Reflect.deleteProperty(globalThis, "localStorage");
    }
  });
});
