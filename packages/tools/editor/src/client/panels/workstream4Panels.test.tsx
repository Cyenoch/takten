import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { dirname, join } from "node:path";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import type { HistoryItem } from "@takten/session/client";

import type {
  AppearanceMenu as AppearanceMenuType,
  syncLeftSidebarForViewMode as SyncLeftType,
} from "../app";
import type { EditorService } from "../editor";
import type { EditorProvider as EditorProviderType } from "../hooks";
import type { Workspace as WorkspaceType } from "../layout/workspace";
import type { Region as RegionType } from "../layout/regions";
import type { Store as StoreType } from "../store";
import type {
  HistoryPanel as HistoryPanelType,
  supersededHistoryIds as SupersededFn,
} from "./history";
import type { orderCreateMenuItems as OrderCreateType } from "./entities";
import type { sourceLabel as SourceLabelType } from "../../plugins/tilemap/model";
import type { palette as PaletteFactory } from "../../plugins/tilemap/palette";
import type { createToolState as CreateToolStateFn } from "../../plugins/tilemap/state";
import type { panel as WfcPanelFactory } from "../../plugins/wfc/panel";
import type { TooltipProvider as TooltipProviderType } from "../../ui";
import { compileEditorTestModule, EDITOR_TEST_BUILD_TIMEOUT_MS } from "../../ui/testBundle";
import { installTestDom, loadTestCreateRoot } from "../../ui/testDomHarness";

interface CompiledMods {
  readonly HistoryPanel: typeof HistoryPanelType;
  readonly supersededHistoryIds: typeof SupersededFn;
  readonly orderCreateMenuItems: typeof OrderCreateType;
  readonly AppearanceMenu: typeof AppearanceMenuType;
  readonly syncLeftSidebarForViewMode: typeof SyncLeftType;
  readonly sourceLabel: typeof SourceLabelType;
  readonly tilePalette: typeof PaletteFactory;
  readonly createToolState: typeof CreateToolStateFn;
  readonly wfcPanel: typeof WfcPanelFactory;
  readonly EditorProvider: typeof EditorProviderType;
  readonly TooltipProvider: typeof TooltipProviderType;
  readonly Store: typeof StoreType;
  readonly Workspace: typeof WorkspaceType;
  readonly Region: typeof RegionType;
}

let mods: CompiledMods;
let createRoot: typeof import("react-dom/client").createRoot;

beforeAll(async () => {
  createRoot = await loadTestCreateRoot();
  const panelsDir = import.meta.dir;
  const clientDir = dirname(panelsDir);
  const editorSrc = dirname(clientDir);
  ({ mods } = await compileEditorTestModule<CompiledMods>({
    resolveFrom: panelsDir,
    code: `
export { HistoryPanel, supersededHistoryIds } from ${JSON.stringify(join(panelsDir, "history.tsx"))};
export { orderCreateMenuItems } from ${JSON.stringify(join(panelsDir, "entities.tsx"))};
export { AppearanceMenu, syncLeftSidebarForViewMode } from ${JSON.stringify(join(clientDir, "app.tsx"))};
export { sourceLabel } from ${JSON.stringify(join(editorSrc, "plugins/tilemap/model.ts"))};
export { palette as tilePalette } from ${JSON.stringify(join(editorSrc, "plugins/tilemap/palette.tsx"))};
export { createToolState } from ${JSON.stringify(join(editorSrc, "plugins/tilemap/state.ts"))};
export { panel as wfcPanel } from ${JSON.stringify(join(editorSrc, "plugins/wfc/panel.tsx"))};
export { EditorProvider } from ${JSON.stringify(join(clientDir, "hooks.ts"))};
export { TooltipProvider } from ${JSON.stringify(join(editorSrc, "ui/index.ts"))};
export { Store } from ${JSON.stringify(join(clientDir, "store.ts"))};
export { Workspace } from ${JSON.stringify(join(clientDir, "layout/workspace.ts"))};
export { Region } from ${JSON.stringify(join(clientDir, "layout/regions.tsx"))};
`,
  }));
}, EDITOR_TEST_BUILD_TIMEOUT_MS);

function setupDom() {
  return installTestDom({
    clientWidth: () => 420,
    clientHeight: () => 320,
    scrollWidth: () => 420,
    scrollHeight: () => 320,
    offsetHeight: () => 26,
    getBoundingClientRect: () => ({
      left: 0,
      top: 0,
      right: 420,
      bottom: 320,
      width: 420,
      height: 320,
    }),
  });
}

function makeMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, String(value));
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
    clear: () => {
      map.clear();
    },
  };
}

function makeStep(
  id: number,
  source: `user:${string}` | `agent:${string}` | `file:${string}`,
  label: string,
  applied: boolean,
  file: string,
  entity = "hero",
): HistoryItem {
  return {
    id,
    source,
    label,
    time: 1_700_000_000_000 + id * 60_000,
    commands: [],
    applied,
    moves: [],
    values: [{ file, path: ["entities", entity, "Transform2D", "x"], before: 0, after: id }],
    changes: 1,
  };
}

describe("Workstream 4 panel, menu, layout, and tilemap contracts", () => {
  let root: Root | null = null;
  let cleanupDom: (() => void) | null = null;
  let restoreStorage: (() => void) | null = null;

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    cleanupDom?.();
    cleanupDom = null;
    restoreStorage?.();
    restoreStorage = null;
  });

  test("A-06: HistoryPanel disables superseded Undone rows and shows document basename chips on multi-file history", async () => {
    const dom = setupDom();
    cleanupDom = dom.cleanup;
    const ME = "user:me";
    const step1 = makeStep(1, ME, "component.set", false, "scenes/lobby.scene", "box");
    const step2 = makeStep(2, ME, "component.set", false, "scenes/run.scene", "rig");
    const step3 = makeStep(3, ME, "Paint stone", true, "scenes/run.scene", "floor-rock");

    expect(mods.supersededHistoryIds([step1, step3], ME, false, []).has(1)).toBe(true);
    expect(mods.supersededHistoryIds([step1, step2], ME, true, [2, 1]).size).toBe(0);
    // Exact duplicate labels ("component.set") still distinguish superseded #1 from active redoable #2 via redoIds.
    const superseded = mods.supersededHistoryIds([step1, step2], ME, true, [2]);
    expect(superseded.has(1)).toBe(true);
    expect(superseded.has(2)).toBe(false);

    const requests: unknown[] = [];
    const { Store, EditorProvider, TooltipProvider, HistoryPanel } = mods;
    const connectionStore = new Store({
      source: ME,
      history: [step1, step2],
      status: {
        unsaved: [],
        conflicts: [],
        diskProblems: [],
        canUndo: false,
        canRedo: true,
        undoLabel: null,
        redoLabel: "component.set",
        redoIds: [2],
        depth: 0,
        revision: 4,
        busy: null,
      },
      documents: new Map(),
      data: new Map(),
    });
    const fakeEditor = {
      connection: Object.assign(connectionStore, {
        isWaiting: false,
        request: async (msg: unknown) => {
          requests.push(msg);
          return {};
        },
      }),
      ui: new Store({ selection: [], file: "scenes/run.scene" }),
      extensions: new Store({ dataFiles: [] }),
      running: new Store({ resolved: null }),
      marks: { set: () => {} },
      canOpen: () => true,
      goTo: () => {},
      attempt: (p: Promise<unknown>) => p,
      document: { kind: "none" },
      registry: { get: () => undefined },
      nameOf: (_file: string, entity: string) => entity,
    } as unknown as EditorService;

    const host = document.createElement("div");
    host.style.height = "320px";
    document.body.appendChild(host);

    await act(async () => {
      root = createRoot(host);
      root.render(
        createElement(
          EditorProvider,
          { value: fakeEditor },
          createElement(TooltipProvider, null, createElement(HistoryPanel)),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const text = host.textContent ?? "";
    expect(text).toContain("Superseded");
    expect(text).toContain("Undone");
    expect(text).toContain("lobby.scene");
    expect(text).toContain("run.scene");

    const buttons = [...host.querySelectorAll("button")];
    const supersededBtn = buttons.find((b) => b.textContent?.includes("Superseded"));
    const redoableBtn = buttons.find((b) => b.textContent?.includes("Undone"));
    expect(supersededBtn).toBeDefined();
    expect(supersededBtn!.getAttribute("aria-disabled")).toBe("true");
    expect(redoableBtn?.getAttribute("aria-disabled")).not.toBe("true");

    await act(async () => {
      supersededBtn!.click();
    });
    expect(requests).toEqual([]);
  });

  test("A-13: orderCreateMenuItems pins Basic (Empty, Sprite, Camera) ahead of Animation and Audio", () => {
    const ordered = mods.orderCreateMenuItems(
      [
        {
          category: "animation",
          item: { id: "anim/spine", title: "Animated", group: "Animation" },
        },
        { category: "audio", item: { id: "audio/src", title: "Audio Source", group: "Audio" } },
        { category: "cameras", item: { id: "cam/main", title: "Camera", group: "Cameras" } },
        { category: "sprites", item: { id: "spr/sprite", title: "Sprite", group: "Sprites" } },
        { category: "basic", item: { id: "basic/node", title: "Node", group: "Basic" } },
      ],
      [{ id: "prefabs/hero.prefab", title: "hero", group: "Prefabs" }],
      { id: "", title: "Empty", group: "Basic" },
    );

    expect(ordered.map((item) => item.title)).toEqual([
      "Empty",
      "Node",
      "Sprite",
      "Camera",
      "Animated",
      "Audio Source",
      "hero",
    ]);
  });

  test("A-14: AppearanceMenu disables Dark Flavor radio options when Color Scheme is Light", async () => {
    const dom = setupDom();
    cleanupDom = dom.cleanup;
    const { Store, TooltipProvider, AppearanceMenu } = mods;
    const shell = new Store({
      scheme: "light" as const,
      density: "compact" as const,
      darkFlavor: "mocha" as const,
    }) as unknown as Parameters<typeof AppearanceMenu>[0]["shell"];

    const host = document.createElement("div");
    document.body.appendChild(host);
    await act(async () => {
      root = createRoot(host);
      root.render(createElement(TooltipProvider, null, createElement(AppearanceMenu, { shell })));
      await Promise.resolve();
    });

    const trigger = host.querySelector('button[aria-label="Appearance"]')!;
    expect(trigger).toBeDefined();
    await act(async () => {
      trigger.dispatchEvent({ type: "pointerdown", bubbles: true, button: 0 } as unknown as Event);
      trigger.dispatchEvent({ type: "click", bubbles: true } as unknown as Event);
      await Promise.resolve();
    });

    const radios = [...document.body.querySelectorAll('[role="menuitemradio"]')];
    const mochaItem = radios.find((el) => el.textContent?.includes("Mocha"));
    const darkItem = radios.find((el) => el.textContent?.trim() === "Dark");
    expect(mochaItem?.getAttribute("aria-disabled")).toBe("true");
    expect(darkItem?.getAttribute("aria-disabled")).not.toBe("true");
  });

  test("A-07: syncLeftSidebarForViewMode checks active left tab against real Workspace without clobbering Assets/Search", () => {
    const dom = setupDom();
    cleanupDom = dom.cleanup;
    const prevLocal = (globalThis as Record<string, unknown>).localStorage;
    const prevSession = (globalThis as Record<string, unknown>).sessionStorage;
    Object.assign(globalThis, {
      localStorage: makeMemoryStorage(),
      sessionStorage: makeMemoryStorage(),
    });
    restoreStorage = () => {
      Object.assign(globalThis, {
        localStorage: prevLocal,
        sessionStorage: prevSession,
      });
    };

    const { Store, Workspace } = mods;
    const panels = [
      { id: "entities", title: "Entities", area: "left", render: () => createElement("div") },
      { id: "files", title: "Files", area: "left", render: () => createElement("div") },
      { id: "assets", title: "Assets", area: "left", render: () => createElement("div") },
      { id: "search", title: "Search", area: "left", render: () => createElement("div") },
    ];
    const fakeEditor = {
      extensions: new Store({ panels }),
      ui: new Store({ selection: [], file: "scenes/main.scene" }),
      connection: Object.assign(new Store({ source: "user:test" }), { isWaiting: false }),
      session: null,
      running: new Store({ resolved: null }),
      view: new Store({ current: null }),
    } as unknown as EditorService;

    Object.assign(globalThis.window as unknown as Record<string, unknown>, {
      innerWidth: 1440,
      innerHeight: 900,
    });
    const workspace = new Workspace(fakeEditor, "test.a07.real");
    const stopFollow = workspace.follow();
    try {
      const shownLeft = () => workspace.state.regions.left.groups[0]?.shown;
      const autoRef = { current: false };

      // 1. Entities -> Code mode switches to Files -> Visual mode restores Entities.
      expect(shownLeft()).toBe("entities");
      mods.syncLeftSidebarForViewMode(workspace, true, autoRef);
      expect(shownLeft()).toBe("files");
      expect(autoRef.current).toBe(true);
      mods.syncLeftSidebarForViewMode(workspace, false, autoRef);
      expect(shownLeft()).toBe("entities");
      expect(autoRef.current).toBe(false);

      // 2. Starting on Assets in Scene mode (even though `isOpen("entities")` is true) stays on Assets in Code mode.
      workspace.show("assets");
      expect(shownLeft()).toBe("assets");
      mods.syncLeftSidebarForViewMode(workspace, true, autoRef);
      expect(shownLeft()).toBe("assets");
      expect(autoRef.current).toBe(false);

      // 3. Auto-switched to Files, then user switches to Search -> returning to Scene mode keeps Search.
      workspace.show("entities");
      mods.syncLeftSidebarForViewMode(workspace, true, autoRef);
      expect(shownLeft()).toBe("files");
      workspace.show("search");
      mods.syncLeftSidebarForViewMode(workspace, false, autoRef);
      expect(shownLeft()).toBe("search");
      expect(autoRef.current).toBe(false);
    } finally {
      stopFollow();
    }
  });

  test("A-04 & A-08: Palette & WfcPanel sync only on focus transition, never fight Select/non-square TileLayer or oscillate in split panes", async () => {
    const dom = setupDom();
    cleanupDom = dom.cleanup;
    expect(mods.sourceLabel({ id: 1, name: "", texture: "env/ash-cavern-d4.webp" })).toBe(
      "1 · ash-cavern-d4.webp",
    );
    expect(mods.sourceLabel({ id: 2, name: "2", texture: "env/ash-cavern-walls.webp" })).toBe(
      "2 · ash-cavern-walls.webp",
    );
    expect(mods.sourceLabel({ id: 3, name: "Custom Walls", texture: "env/walls.webp" })).toBe(
      "Custom Walls",
    );
    expect(mods.sourceLabel({ id: 4, name: "", texture: "" })).toBe("4");

    const { Store, EditorProvider, TooltipProvider, wfcPanel, tilePalette, createToolState } = mods;
    const viewportSetCalls: Array<{ tool?: string }> = [];
    const workspaceStore = new Store<{ readonly choices: readonly string[] }>({
      choices: ["wfc"],
    });
    const uiStore = new Store({ selection: ["floor"], file: "scenes/run.scene" });
    const data = new Map<string, unknown>([
      [
        "assets/maps/cavern.tilemap.json",
        {
          layers: [
            { name: "layer-0", tileset: "maps/cavern.tileset.json", chunks: {} },
            { name: "hex-layer", tileset: "maps/hex.tileset.json", chunks: {} },
          ],
        },
      ],
      [
        "assets/maps/cavern.tileset.json",
        {
          grid: { shape: "square", width: 16, height: 16 },
          sources: { 1: { texture: "env/tiles.png", columns: 4, rows: 4 } },
        },
      ],
      [
        "assets/maps/hex.tileset.json",
        {
          grid: { shape: "hex", width: 16, height: 16 },
          sources: { 1: { texture: "env/tiles.png", columns: 4, rows: 4 } },
        },
      ],
    ]);
    const entities = new Map([
      [
        "floor",
        { id: "floor", components: { TileLayer: { map: "maps/cavern", layer: "layer-0" } } },
      ],
      [
        "floor-2",
        { id: "floor-2", components: { TileLayer: { map: "maps/cavern", layer: "layer-0" } } },
      ],
      [
        "hex-floor",
        { id: "hex-floor", components: { TileLayer: { map: "maps/cavern", layer: "hex-layer" } } },
      ],
    ]);
    const fakeEditor = {
      document: {
        kind: "ok",
        file: "scenes/run.scene",
        live: false,
        resolved: { entities },
      },
      get selected() {
        const id = uiStore.state.selection[0];
        const found = id ? entities.get(id) : undefined;
        return found ? [found] : [];
      },
      extensions: new Store({ dataFiles: [], panels: [] }),
      running: new Store({ resolved: null }),
      ui: uiStore,
      activeTool: { id: "select", when: "Scene" } as { id: string; when: string },
      viewport: Object.assign(new Store({ tool: "select" }), {
        set(patch: { tool?: string }) {
          viewportSetCalls.push(patch);
          if (patch.tool) {
            (fakeEditor as unknown as { activeTool: { id: string; when: string } }).activeTool = {
              id: patch.tool,
              when: patch.tool === "tiles" || patch.tool === "wfc" ? "TileLayer" : "Scene",
            };
          }
        },
      }),
      workspace: workspaceStore,
      connection: Object.assign(new Store({ documents: new Map(), data }), { isWaiting: false }),
      registry: { nameLists: {} },
      project: {
        packages: {},
        dataKinds: [{ suffix: ".wfc.json" }],
        commands: new Set(["document.write", "wfc.createRules", "tilemap.paint"]),
      },
      hasCommand: () => true,
      iconOf: () => "tileLayer",
      nameOf: (_file: string, id: string) => id,
      assetFileOf: (asset: string) => {
        if (asset === "maps/cavern") return "assets/maps/cavern.tilemap.json";
        if (asset === "maps/cavern.tileset.json") return "assets/maps/cavern.tileset.json";
        if (asset === "maps/hex.tileset.json") return "assets/maps/hex.tileset.json";
        return null;
      },
      assetPathOf: (file: string) => file.replace(/^assets\//, ""),
      assetUrl: (p: string) => p,
      perform: () => {},
      report: () => {},
    } as unknown as EditorService & { activeTool: { id: string; when: string } };

    const fakeGenerator = {
      path: null,
      region: null,
      keep: [],
      isPart: () => false,
      store: new Store({
        rules: null,
        mode: "region",
        sampleDraft: null,
        run: null,
        asked: null,
        chosen: null,
        region: null,
        rows: 8,
        columns: 8,
        seed: 1,
      }),
      setMode: () => {},
      setRules: () => {},
      setRows: () => {},
      setColumns: () => {},
      setSeed: () => {},
      start: () => {},
      choose: () => {},
    };
    const PaletteComponent = tilePalette(createToolState(), {
      map: { set: () => {}, value: null } as never,
      tileset: { set: () => {}, value: null } as never,
      layer: { set: () => {}, value: null } as never,
    });
    const WfcPanelComponent = wfcPanel(fakeGenerator as never, {
      generate: { id: "wfc.generate", title: "Generate", run: () => {} } as never,
      apply: null,
    });

    const host = document.createElement("div");
    document.body.appendChild(host);
    // 1. Mounting both split panels with choices[0]="wfc" sets tool="wfc" without Palette ping-pong.
    await act(async () => {
      root = createRoot(host);
      root.render(
        createElement(
          EditorProvider,
          { value: fakeEditor },
          createElement(
            TooltipProvider,
            null,
            createElement(PaletteComponent),
            createElement(WfcPanelComponent),
          ),
        ),
      );
      await Promise.resolve();
    });
    expect(viewportSetCalls).toEqual([{ tool: "wfc" }]);

    // 2. Switching manually to Select then selecting another entity does NOT yank tool back to "wfc".
    viewportSetCalls.length = 0;
    fakeEditor.viewport.set({ tool: "select" });
    viewportSetCalls.length = 0;
    await act(async () => {
      uiStore.set({ selection: ["floor-2"] });
      await Promise.resolve();
    });
    expect(viewportSetCalls).toEqual([]);
    expect(fakeEditor.activeTool.id).toBe("select");

    // 3. Focusing "tilemap" transitions tool cleanly to "tilemap" with zero ping-pong against mounted WfcPanel.
    await act(async () => {
      workspaceStore.set({ choices: ["tilemap", "wfc"] });
      await Promise.resolve();
    });
    expect(viewportSetCalls).toEqual([{ tool: "tiles" }]);

    // 4. Selecting a non-square hex TileLayer keeps "tiles" active (WfcPanel must not reset "tiles").
    viewportSetCalls.length = 0;
    await act(async () => {
      uiStore.set({ selection: ["hex-floor"] });
      await Promise.resolve();
    });
    expect(viewportSetCalls).toEqual([]);
    expect(fakeEditor.activeTool.id).toBe("tiles");
  });

  test("B-19: Re-clicking an already-active bottom tab collapses the bottom drawer", async () => {
    const dom = setupDom();
    cleanupDom = dom.cleanup;
    const prevLocal = (globalThis as Record<string, unknown>).localStorage;
    const prevSession = (globalThis as Record<string, unknown>).sessionStorage;
    Object.assign(globalThis, {
      localStorage: makeMemoryStorage(),
      sessionStorage: makeMemoryStorage(),
    });
    restoreStorage = () => {
      Object.assign(globalThis, {
        localStorage: prevLocal,
        sessionStorage: prevSession,
      });
    };

    const { Store, EditorProvider, TooltipProvider, Workspace, Region } = mods;
    const panels = [
      { id: "entities", title: "Entities", area: "left", render: () => createElement("div") },
      { id: "files", title: "Files", area: "left", render: () => createElement("div") },
      { id: "problems", title: "Problems", area: "bottom", render: () => createElement("div") },
      { id: "console", title: "Console", area: "bottom", render: () => createElement("div") },
    ];
    const fakeEditor = {
      extensions: new Store({ panels }),
      ui: new Store({ selection: [], file: "scenes/main.scene" }),
      connection: Object.assign(new Store({ source: "user:test" }), { isWaiting: false }),
      session: null,
      running: new Store({ resolved: null }),
      view: new Store({ current: null }),
      canOpen: () => true,
      report: () => {},
    } as unknown as EditorService;

    const workspace = new Workspace(fakeEditor, "test.bottom.reclick");
    const stopFollow = workspace.follow();
    try {
      workspace.show("problems");
      workspace.show("console");
      expect(workspace.state.regions.bottom.groups[0]?.shown).toBe("console");

      const host = document.createElement("div");
      document.body.appendChild(host);
      await act(async () => {
        root = createRoot(host);
        root.render(
          createElement(
            EditorProvider,
            { value: fakeEditor },
            createElement(
              TooltipProvider,
              null,
              createElement(Region, { workspace, side: "bottom" }),
            ),
          ),
        );
        await Promise.resolve();
      });

      const problemsTab = host.querySelector('[role="tab"][data-tab="problems"]')!;
      await act(async () => {
        problemsTab.dispatchEvent({
          type: "pointerdown",
          bubbles: true,
          clientX: 10,
          clientY: 10,
        } as unknown as Event);
        problemsTab.dispatchEvent({
          type: "click",
          bubbles: true,
          clientX: 10,
          clientY: 10,
        } as unknown as Event);
        await Promise.resolve();
      });
      expect(workspace.state.regions.bottom.groups[0]?.shown).toBe("problems");

      const activeTab = host.querySelector('[role="tab"][data-tab="problems"]')!;
      await act(async () => {
        activeTab.dispatchEvent({
          type: "pointerdown",
          bubbles: true,
          clientX: 10,
          clientY: 10,
        } as unknown as Event);
        activeTab.dispatchEvent({
          type: "click",
          bubbles: true,
          clientX: 10,
          clientY: 10,
        } as unknown as Event);
        await Promise.resolve();
      });
      expect(workspace.state.regions.bottom.groups).toHaveLength(0);
    } finally {
      stopFollow();
    }
  });
});
