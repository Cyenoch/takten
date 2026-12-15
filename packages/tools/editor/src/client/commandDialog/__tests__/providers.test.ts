import { beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { DataRoot } from "@takten/commands";
import { defineComponent, f32 } from "@takten/ecs";
import {
  ComponentRegistry,
  defineAuthoring,
  definePreset,
  parseDocument,
  type ResolvedEntity,
} from "@takten/scene";
import { authoring as spriteAuthoring } from "@takten/sprite/authoring";
import { Transform2D } from "@takten/transform";
import { authoring as transformAuthoring } from "@takten/transform/authoring";
import type { SessionClient } from "@takten/session/client";

import type { EditableProject } from "../../../project";
import { compileEditorTestModule, EDITOR_TEST_BUILD_TIMEOUT_MS } from "../../../ui/testBundle";
import type { CodeTab } from "../../code/store";
import type { Action, EditorService as EditorServiceType, OpenDocument } from "../../editor";
import type { problemsIn as ProblemsInType } from "../../panels/problems";
import type {
  CommandAssetSnapshot,
  CommandDialogDataSource,
  CommandDialogHostActions,
} from "../types";
import { COMMAND_DIALOG_MESSAGES } from "../messages";
import type { buildAssetsItems as BuildAssetsItemsType } from "../providers/assets";
import type { buildCodeItems as BuildCodeItemsType } from "../providers/code";
import type { buildCommandsItems as BuildCommandsItemsType } from "../providers/commands";
import type {
  buildDataAndProblemsItems as BuildDataAndProblemsItemsType,
  collectEditorDiagnostics as CollectEditorDiagnosticsType,
  goToEditorProblem as GoToEditorProblemType,
} from "../providers/dataAndProblems";
import type { buildDocumentsItems as BuildDocumentsItemsType } from "../providers/documents";
import type { buildEntitiesItems as BuildEntitiesItemsType } from "../providers/entities";
import type { buildPanelsAndTabsItems as BuildPanelsAndTabsItemsType } from "../providers/panelsAndTabs";
import type {
  buildSubPageItems as BuildSubPageItemsType,
  isSubPageAction as IsSubPageActionType,
  validateCreateCodeFilePath as ValidateCreateCodeFilePathType,
} from "../providers/subPages";
import { parseCommandQuery } from "../query";
import { rankCommandItems } from "../rank";
import type { SubCommandPage } from "../types";

interface CompiledProviderMods {
  readonly EditorService: typeof EditorServiceType;
  readonly problemsIn: typeof ProblemsInType;
  readonly buildAssetsItems: typeof BuildAssetsItemsType;
  readonly buildCodeItems: typeof BuildCodeItemsType;
  readonly buildCommandsItems: typeof BuildCommandsItemsType;
  readonly buildDataAndProblemsItems: typeof BuildDataAndProblemsItemsType;
  readonly collectEditorDiagnostics: typeof CollectEditorDiagnosticsType;
  readonly goToEditorProblem: typeof GoToEditorProblemType;
  readonly buildDocumentsItems: typeof BuildDocumentsItemsType;
  readonly buildEntitiesItems: typeof BuildEntitiesItemsType;
  readonly buildPanelsAndTabsItems: typeof BuildPanelsAndTabsItemsType;
  readonly buildSubPageItems: typeof BuildSubPageItemsType;
  readonly isSubPageAction: typeof IsSubPageActionType;
  readonly validateCreateCodeFilePath: typeof ValidateCreateCodeFilePathType;
}

let mods: CompiledProviderMods;

beforeAll(async () => {
  const cdDir = join(import.meta.dir, "..");
  const clientDir = join(cdDir, "..");
  ({ mods } = await compileEditorTestModule<CompiledProviderMods>({
    resolveFrom: clientDir,
    code: `
export { EditorService } from ${JSON.stringify(join(clientDir, "editor.ts"))};
export { problemsIn } from ${JSON.stringify(join(clientDir, "panels/problems.tsx"))};
export { buildAssetsItems } from ${JSON.stringify(join(cdDir, "providers/assets.ts"))};
export { buildCodeItems } from ${JSON.stringify(join(cdDir, "providers/code.ts"))};
export { buildCommandsItems } from ${JSON.stringify(join(cdDir, "providers/commands.ts"))};
export {
  buildDataAndProblemsItems,
  collectEditorDiagnostics,
  goToEditorProblem,
} from ${JSON.stringify(join(cdDir, "providers/dataAndProblems.ts"))};
export { buildDocumentsItems } from ${JSON.stringify(join(cdDir, "providers/documents.ts"))};
export { buildEntitiesItems } from ${JSON.stringify(join(cdDir, "providers/entities.ts"))};
export { buildPanelsAndTabsItems } from ${JSON.stringify(join(cdDir, "providers/panelsAndTabs.ts"))};
export {
  buildSubPageItems,
  isSubPageAction,
  validateCreateCodeFilePath,
} from ${JSON.stringify(join(cdDir, "providers/subPages.ts"))};
`,
  }));
}, EDITOR_TEST_BUILD_TIMEOUT_MS);

const Health = defineComponent("Health", { max: f32(100) });

const projectAuthoring = defineAuthoring({
  components: [[Health, { title: { en: "Health" }, fields: { max: { title: { en: "Max" } } } }]],
  presets: [
    definePreset({
      id: "hero",
      title: { en: "Hero" },
      category: "actors",
      components: [
        [Transform2D, {}],
        [Health, { max: 100 }],
      ],
    }),
  ],
});

function makeRegistry(): ComponentRegistry {
  return new ComponentRegistry({ names: { layer: ["ground"] } }).use(
    transformAuthoring,
    spriteAuthoring,
    projectAuthoring,
  );
}

function makeFixture(): {
  readonly source: CommandDialogDataSource;
  readonly actions: CommandDialogHostActions;
  readonly calls: Array<{ readonly fn: string; readonly args: readonly unknown[] }>;
} {
  const registry = makeRegistry();
  const mainDoc = parseDocument(
    JSON.stringify({
      entities: {
        player: {
          Transform2D: { x: 10, y: 20 },
          Sprite: { texture: "hero.png" },
          Health: { max: 100 },
        },
        enemy: {
          parent: "player",
          Transform2D: { x: 40, y: 0 },
        },
      },
    }),
    "scenes/main.scene",
    registry,
  );
  const bossPrefab = parseDocument(
    JSON.stringify({
      root: "boss",
      entities: {
        boss: { Transform2D: { x: 0, y: 0 }, Health: { max: 500 } },
      },
    }),
    "prefabs/boss.prefab",
    registry,
  );

  const documents = new Map([
    ["scenes/main.scene", mainDoc],
    ["scenes/boss.scene", mainDoc],
    ["prefabs/boss.prefab", bossPrefab],
  ]);

  const fakeOpenDoc: OpenDocument = {
    kind: "ok",
    file: "scenes/main.scene",
    source: mainDoc,
    resolved: {
      file: "scenes/main.scene",
      root: null,
      diagnostics: [],
      instances: new Map<string, string>(),
      entities: new Map<string, ResolvedEntity>([
        [
          "player",
          {
            id: "player",
            parent: null,
            inherited: null,
            components: {
              Transform2D: { x: 10, y: 20 },
              Sprite: { texture: "hero.png" },
              Health: { max: 100 },
            },
          },
        ],
        [
          "enemy",
          {
            id: "enemy",
            parent: "player",
            inherited: { Transform2D: { x: 0, y: 0 } },
            components: {
              Transform2D: { x: 40, y: 0 },
            },
          },
        ],
      ]),
    },
    live: false,
  };

  const calls: Array<{ readonly fn: string; readonly args: readonly unknown[] }> = [];
  const record =
    (fn: string) =>
    (...args: unknown[]) => {
      calls.push({ fn, args });
    };

  const codeTabs: readonly CodeTab[] = [
    {
      file: "src/player.ts",
      languageId: "typescript",
      text: "export class Player {}",
      savedText: "",
      baseHash: "h1",
      version: 2,
      savedVersion: 1,
      dirty: true,
      readOnly: false,
      access: "rw",
      ownerSessionId: "s1",
      managed: false,
      migration: { status: "none" },
    },
  ];

  const assets: readonly CommandAssetSnapshot[] = [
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
    {
      path: "sfx/hit.wav",
      file: "assets/sfx/hit.wav",
      name: "hit.wav",
      kindTitle: "Sound",
      icon: "audioSource",
      isPicture: false,
      assetKind: "sound",
      canOpen: false,
      canPlace: true,
    },
  ];

  const deleteAction: Action = {
    id: "delete",
    title: "Delete Entity",
    icon: "trash",
    shortcut: "Delete",
    menu: "entity",
    deletes: true,
    run: record("action.delete"),
  };

  const gridAction: Action = {
    id: "viewport.grid",
    title: "Show Grid",
    icon: "grid",
    shortcut: "G",
    run: record("action.grid"),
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
      {
        id: "tilemap",
        title: "Tilemap",
        icon: "tileLayer",
        area: "bottom",
        side: "bottom",
        isOpen: true,
        isFolded: false,
        isFloating: false,
        isAway: false,
        isTool: true,
        isPinned: false,
      },
    ],
    activePanelId: "entities",
    hasServices: false,
    servicesOpen: false,
    codeTabs,
    activeCodeFile: "src/player.ts",
    activeDiff: {
      file: "src/enemy.ts",
      mode: "working-vs-head",
      languageId: "typescript",
      originalLabel: "HEAD",
      modifiedLabel: "Working Tree",
      originalText: "",
      modifiedText: "",
      originalBinary: false,
      modifiedBinary: false,
      truncated: false,
    },
    visualTabs: [
      {
        file: "scenes/main.scene",
        title: "scenes/main",
        icon: "scene",
        dirty: true,
        active: true,
      },
    ],
    actions: [deleteAction, gridAction],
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
      keys: ["default", "level", "own:custom"],
      current: "default",
      titles: { default: "Default", level: "Level", "own:custom": "custom" },
    },
    documents,
    startScene: "scenes/main.scene",
    unsavedFiles: new Set(["scenes/main.scene"]),
    openDocument: fakeOpenDoc,
    selection: ["player"],
    registry,
    getEntityIcon: () => "entity",
    getComponentIcon: () => "components",
    assets,
    codeTree: [
      {
        path: "src/player.ts",
        name: "player.ts",
        kind: "file",
        readOnly: false,
        muted: false,
        managed: false,
      },
      {
        path: "../outside.ts",
        name: "outside.ts",
        kind: "file",
        readOnly: false,
        muted: false,
        managed: false,
      },
      {
        path: ".git/config",
        name: "config",
        kind: "file",
        readOnly: true,
        muted: true,
        managed: false,
      },
      {
        path: "node_modules/pkg/index.ts",
        name: "index.ts",
        kind: "file",
        readOnly: true,
        muted: true,
        managed: false,
      },
      {
        path: ".takten/tables.ts",
        name: "tables.ts",
        kind: "file",
        readOnly: true,
        muted: true,
        managed: false,
      },
      {
        path: ".takten/tables.data.ts",
        name: "tables.data.ts",
        kind: "file",
        readOnly: true,
        muted: true,
        managed: false,
      },
    ],
    codeTreeLoading: false,
    workspaceSymbols: [
      { name: "PlayerController", kind: "class", file: "src/player.ts", line: 12, column: 7 },
    ],
    documentSymbols: [
      {
        name: "update",
        kind: 6,
        range: { startLine: 18, startColumn: 3, endLine: 25, endColumn: 4 },
        selectionRange: { startLine: 18, startColumn: 3, endLine: 18, endColumn: 9 },
        children: [
          {
            name: "step",
            kind: 12,
            range: { startLine: 20, startColumn: 5, endLine: 22, endColumn: 6 },
            selectionRange: { startLine: 20, startColumn: 5, endLine: 20, endColumn: 9 },
          },
        ],
      },
    ],
    dataMap: new Map<string, DataRoot>([
      [
        "tables/weapons.csv",
        {
          iron_sword: { id: "iron_sword", damage: 25 },
          wooden_bow: { id: "wooden_bow", damage: 12 },
        },
      ],
      [
        "locales/zh-CN.messages",
        {
          "menu.start": "开始游戏",
          "menu.quit": "退出",
        },
      ],
      ["fx/embers.particle.json", {}],
    ]),
    contentMeta: {
      tables: [
        {
          name: "weapons",
          file: "tables/weapons.csv",
          subpackage: null,
          boundToNameList: false,
          columns: [
            { name: "id", kind: "string", optional: false },
            { name: "damage", kind: "number", optional: false },
          ],
        },
      ],
      i18n: {
        dir: "locales",
        source: "zh-CN",
        sourceFile: "locales/zh-CN.messages",
        locales: ["zh-CN", "en"],
        files: { "zh-CN": "locales/zh-CN.messages", en: "locales/en.messages" },
        targetOverlays: {},
      },
    },
    particleFiles: ["fx/embers.particle.json"],
    diagnostics: [
      {
        kind: "ts",
        id: "diag:ts:1",
        file: "src/player.ts",
        line: 8,
        column: 14,
        message: "Cannot find name 'foo'",
        code: 2304,
        severity: "error",
      },
    ],
    hasActiveRun: false,
    runEnvMode: null,
    isDesktop: false,
    platform: null,
    fileKinds: [
      {
        files: ".scene",
        title: "Scene",
        icon: "scene",
        create: {
          path: "scenes/scene",
          templates: [{ title: "Empty", document: { entities: {} } }],
        },
      },
    ],
    canInstantiatePrefab: true,
    canAssignSpriteTexture: true,
    hasActiveLocalDraft: false,
  };

  const actions: CommandDialogHostActions = {
    openAndFocusPanel: record("openAndFocusPanel"),
    closePanel: record("closePanel"),
    togglePinPanel: record("togglePinPanel"),
    getPanelActions: (id) => [
      {
        id: "to.right",
        title: "Move Right",
        icon: "dockRight",
        run: record(`panelAct.${id}.right`),
      },
    ],
    openServicesDrawer: record("openServicesDrawer"),
    closeServicesDrawer: record("closeServicesDrawer"),
    switchEditorMode: record("switchEditorMode"),
    openCodeTab: record("openCodeTab"),
    closeCodeTab: record("closeCodeTab"),
    closeDiffTab: record("closeDiffTab"),
    openDocument: record("openDocument"),
    instantiatePrefab: record("instantiatePrefab"),
    focusAsset: record("focusAsset"),
    placeAsset: record("placeAsset"),
    assignSpriteTexture: record("assignSpriteTexture"),
    goToEntity: record("goToEntity"),
    openCodeLocation: record("openCodeLocation"),
    openComponentDefinition: record("openComponentDefinition"),
    showComponentUsages: record("showComponentUsages"),
    addComponent: record("addComponent"),
    createFileFromKind: record("createFileFromKind"),
    createPrefab: record("createPrefab"),
    createCodeFile: record("createCodeFile"),
    createEntityFromPreset: record("createEntityFromPreset"),
    performAction: record("performAction"),
    saveAll: record("saveAll"),
    reloadProject: record("reloadProject"),
    restartPlay: record("restartPlay"),
    toggleRunEnv: record("toggleRunEnv"),
    resetZoom: record("resetZoom"),
    useLayout: record("useLayout"),
    restoreDefaultLayout: record("restoreDefaultLayout"),
    setAppearance: record("setAppearance"),
    revealPath: record("revealPath"),
    openLauncher: record("openLauncher"),
    openProject: record("openProject"),
    closeActiveTab: record("closeActiveTab"),
    closeWindow: record("closeWindow"),
    focusCell: record("focusCell"),
    openTargetUsages: record("openTargetUsages"),
    goToProblem: record("goToProblem"),
  };

  return { source, actions, calls };
}

describe("commandDialog domain providers & sub-pages", () => {
  test("panelsAndTabs emits open tabs, dock panels, panel-actions entry, and gates Services drawer", () => {
    const { buildPanelsAndTabsItems, isSubPageAction } = mods;
    const { source, actions, calls } = makeFixture();
    const pushed: SubCommandPage[] = [];
    const items = buildPanelsAndTabsItems(source, actions, {
      pushPage: (p) => pushed.push(p),
    });

    expect(items.some((i) => i.id === "panel.services")).toBe(false);
    const entitiesPanel = items.find((i) => i.id === "panel.entities")!;
    expect(entitiesPanel.subtitle).toContain("Left");
    expect(entitiesPanel.subtitle).toContain("Open");
    expect(isSubPageAction(entitiesPanel.secondaryAction)).toBe(true);
    entitiesPanel.secondaryAction?.run?.();
    expect(pushed).toEqual([{ kind: "panel-actions", panelId: "entities" }]);

    const diffTab = items.find((i) => i.id === "tab:diff:src/enemy.ts")!;
    diffTab.secondaryAction?.run?.();
    expect(calls.some((c) => c.fn === "closeDiffTab")).toBe(true);

    const codeTab = items.find((i) => i.id === "tab:code:src/player.ts")!;
    expect(codeTab.dirty).toBe(true);
    codeTab.primaryAction?.run?.();
    expect(calls.some((c) => c.fn === "openCodeTab" && c.args[0] === "src/player.ts")).toBe(true);

    const withServices = buildPanelsAndTabsItems({ ...source, hasServices: true }, actions);
    expect(withServices.some((i) => i.id === "panel.services")).toBe(true);

    // Dirty code tab omits direct `closeTab` secondary when backgrounded in visual mode, and exposes it in code mode.
    expect(codeTab.secondaryAction).toBeUndefined();
    const codeModeItems = buildPanelsAndTabsItems({ ...source, editorMode: "code" }, actions, {
      pushPage: (p) => pushed.push(p),
    });
    const activeDirtyTab = codeModeItems.find((i) => i.id === "tab:code:src/player.ts")!;
    expect(activeDirtyTab.secondaryAction?.label).toBe(COMMAND_DIALOG_MESSAGES.actions.closeTab);
    expect(activeDirtyTab.secondaryAction?.frecencyEligible).toBe(false);
  });

  test("commands gates desktop actions on isDesktop, respects onlyFound & capabilities, anchors file, and guards deletes", () => {
    const { buildCommandsItems } = mods;
    const { source, actions, calls } = makeFixture();
    const onlyFoundAction: Action = {
      id: "code.search.hiddenBrowse",
      title: "Search-only action",
      onlyFound: true,
      run: () => {},
    };
    const webItems = buildCommandsItems(
      { ...source, actions: [...source.actions, onlyFoundAction] },
      actions,
    );
    expect(webItems.some((i) => i.id.startsWith("desktop.") || i.id.startsWith("window."))).toBe(
      false,
    );

    const gridItem = webItems.find((i) => i.id === "viewport.grid")!;
    expect(gridItem.title).toBe(COMMAND_DIALOG_MESSAGES.commands.gridHide);

    const deleteItem = webItems.find((i) => i.id === "delete")!;
    expect(deleteItem.contextual).toBe(true);
    expect(deleteItem.needs).toBeDefined();

    // Action.onlyFound is hidden in empty browse and surfaced when searched.
    expect(
      rankCommandItems(webItems, { query: "", mode: "command", scope: "all" }).flatItems.some(
        (r) => r.item.id === "code.search.hiddenBrowse",
      ),
    ).toBe(false);
    expect(
      rankCommandItems(webItems, {
        query: "Search-only",
        mode: "command",
        scope: "all",
      }).flatItems.some((r) => r.item.id === "code.search.hiddenBrowse"),
    ).toBe(true);

    const addCompItem = webItems.find((i) => i.id === "entity.addComponent")!;
    expect(addCompItem.subPage).toEqual({
      kind: "add-component",
      file: "scenes/main.scene",
      entityIds: ["player"],
      sourceTab: "all",
    });

    // Optional capabilities disable shell/code actions cleanly when absent.
    const headlessItems = buildCommandsItems(
      { ...source, hasShell: false, hasCodeWorkspace: false },
      actions,
    );
    expect(headlessItems.find((i) => i.id === "appearance.toggleTheme")?.disabled).toBe(true);
    expect(headlessItems.find((i) => i.id === "view.toCode")?.disabled).toBe(true);

    // Desktop `window.closeTab` is disabled in visual mode and enabled only in code mode.
    const desktopVisual = buildCommandsItems(
      { ...source, editorMode: "visual", isDesktop: true, platform: "darwin" },
      actions,
    );
    expect(desktopVisual.find((i) => i.id === "window.closeTab")?.disabled).toBe(true);

    const desktopItems = buildCommandsItems(
      { ...source, editorMode: "code", isDesktop: true, platform: "darwin" },
      actions,
    );
    expect(desktopItems.find((i) => i.id === "window.closeTab")?.disabled).toBeUndefined();
    const revealProject = desktopItems.find((i) => i.id === "desktop.revealProject")!;
    revealProject.primaryAction?.run?.();
    expect(calls.some((c) => c.fn === "revealPath" && c.args[0] === "takten.json")).toBe(true);
  });

  test("documents marks entry scene, unsaved dirty dot, prefab instantiation secondary, and scene reveal secondary", () => {
    const { buildDocumentsItems } = mods;
    const { source, actions, calls } = makeFixture();
    const items = buildDocumentsItems(source, actions);
    const mainScene = items.find((i) => i.id === "doc:scenes/main.scene")!;
    expect(mainScene.badge).toBe(COMMAND_DIALOG_MESSAGES.badges.entry);
    expect(mainScene.dirty).toBe(true);
    mainScene.secondaryAction?.run?.();
    expect(calls.some((c) => c.fn === "focusAsset" && c.args[0] === "scenes/main.scene")).toBe(
      true,
    );

    const bossPrefab = items.find((i) => i.id === "doc:prefabs/boss.prefab")!;
    expect(bossPrefab.domain).toBe("prefab");
    bossPrefab.secondaryAction?.run?.();
    expect(
      calls.some((c) => c.fn === "instantiatePrefab" && c.args[0] === "prefabs/boss.prefab"),
    ).toBe(true);
  });

  test("entities lists parent-first hierarchy order even when child sorts before parent and reads prefab provenance", () => {
    const { buildEntitiesItems } = mods;
    const { source, actions, calls } = makeFixture();

    const registry = makeRegistry();
    const hierDoc = parseDocument(
      JSON.stringify({
        entities: {
          aaa_child: { parent: "zzz_parent", Transform2D: { x: 1, y: 2 } },
          zzz_parent: { Transform2D: { x: 0, y: 0 }, Health: { max: 50 } },
          slime_inst: { prefab: "prefabs/boss" },
        },
      }),
      "scenes/hier.scene",
      registry,
    );
    const hierOpen: OpenDocument = {
      kind: "ok",
      file: "scenes/hier.scene",
      source: hierDoc,
      resolved: {
        file: "scenes/hier.scene",
        root: null,
        diagnostics: [],
        instances: new Map([["slime_inst", "slime_inst/boss"]]),
        entities: new Map<string, ResolvedEntity>([
          [
            "aaa_child",
            {
              id: "aaa_child",
              parent: "zzz_parent",
              inherited: null,
              components: { Transform2D: { x: 1, y: 2 } },
            },
          ],
          [
            "zzz_parent",
            {
              id: "zzz_parent",
              parent: null,
              inherited: null,
              components: { Transform2D: { x: 0, y: 0 }, Health: { max: 50 } },
            },
          ],
          [
            "slime_inst/boss",
            {
              id: "slime_inst/boss",
              parent: null,
              inherited: { Transform2D: { x: 0, y: 0 } },
              components: { Transform2D: { x: 0, y: 0 }, Health: { max: 500 } },
            },
          ],
        ]),
      },
      live: false,
    };
    const hierItems = buildEntitiesItems({ ...source, openDocument: hierOpen }, actions);
    expect(hierItems.map((i) => i.title)).toEqual(["slime_inst", "zzz_parent", "aaa_child"]);
    expect(hierItems[0]!.badge).toBe(COMMAND_DIALOG_MESSAGES.badges.prefab);
    expect(hierItems[0]!.keywords).toContain("prefabs/boss");

    const items = buildEntitiesItems(source, actions);
    expect(items.map((i) => i.title)).toEqual(["player", "enemy"]);
    expect(items[0]!.subtitle).toBe("Transform 2D · Sprite · Health");
    expect(items[0]!.frecencyEligible).toBe(false);
    expect(items[1]!.badge).toBe(COMMAND_DIALOG_MESSAGES.badges.prefab);

    items[0]!.primaryAction?.run?.();
    items[0]!.secondaryAction?.run?.();
    expect(
      calls.some(
        (c) =>
          c.fn === "goToEntity" &&
          c.args[0] === "scenes/main.scene" &&
          (c.args[2] as { readonly frame?: boolean })?.frame === true,
      ),
    ).toBe(true);
    expect(
      calls.some(
        (c) =>
          c.fn === "goToEntity" &&
          c.args[0] === "scenes/main.scene" &&
          (c.args[2] as { readonly focusInspector?: boolean })?.focusInspector === true,
      ),
    ).toBe(true);
  });

  test("assets assigns texture to selected Sprite on secondary action and sets thumbnailUrl for pictures", () => {
    const { buildAssetsItems } = mods;
    const { source, actions, calls } = makeFixture();
    const items = buildAssetsItems(source, actions);
    const heroImg = items.find((i) => i.id === "asset:hero.png")!;
    expect(heroImg.thumbnailUrl).toBe("/assets/hero.png");
    expect(heroImg.secondaryAction?.label).toBe(COMMAND_DIALOG_MESSAGES.actions.assignTexture);
    heroImg.secondaryAction?.run?.();
    expect(calls.some((c) => c.fn === "assignSpriteTexture" && c.args[0] === "hero.png")).toBe(
      true,
    );

    const soundItem = items.find((i) => i.id === "asset:sfx/hit.wav")!;
    expect(soundItem.thumbnailUrl).toBeUndefined();
    expect(soundItem.secondaryAction?.label).toBe(COMMAND_DIALOG_MESSAGES.actions.placeInScene);
  });

  test("code filters unsafe paths, enforces :line:col priority, and isolates @ doc symbols vs # workspace symbols", () => {
    const { buildCodeItems } = mods;
    const { source, actions, calls } = makeFixture();

    // Active-file `:line:col` query returns ONLY the single direct jump item.
    const activeJump = buildCodeItems(
      source,
      actions,
      parseCommandQuery(":42:7", "quickOpen", "code"),
    );
    expect(activeJump.map((i) => i.id)).toEqual(["jump-active:src/player.ts:42:7"]);
    activeJump[0]!.primaryAction?.run?.();
    expect(
      calls.some(
        (c) =>
          c.fn === "openCodeLocation" &&
          (c.args[0] as { readonly file: string; readonly line: number; readonly column: number })
            .file === "src/player.ts" &&
          (c.args[0] as { readonly line: number }).line === 42 &&
          (c.args[0] as { readonly column: number }).column === 7,
      ),
    ).toBe(true);

    // Named path with position returns safe file items with coordinates and excludes symbols.
    const parsedJump = parseCommandQuery("player.ts:42:7", "quickOpen", "code");
    const items = buildCodeItems(source, actions, parsedJump);
    const paths = items.filter((i) => i.domain === "codeFile").map((i) => i.path);
    expect(paths).toEqual(["src/player.ts", ".takten/tables.ts"]);
    expect(items.some((i) => i.domain === "codeSymbol")).toBe(false);

    const playerFile = items.find((i) => i.id === "codefile:src/player.ts")!;
    playerFile.primaryAction?.run?.();
    expect(
      calls.some(
        (c) =>
          c.fn === "openCodeLocation" &&
          (c.args[0] as { readonly line?: number }).line === 42 &&
          (c.args[0] as { readonly column?: number }).column === 7,
      ),
    ).toBe(true);

    const docItems = buildCodeItems(
      source,
      actions,
      parseCommandQuery("@step", "quickOpen", "code"),
    );
    const rankedDoc = rankCommandItems(docItems, {
      query: "@step",
      mode: "quickOpen",
      scope: "code",
    });
    expect(rankedDoc.flatItems.map((r) => r.item.title)).toEqual(["step"]);

    const wsItems = buildCodeItems(
      source,
      actions,
      parseCommandQuery("#Player", "quickOpen", "code"),
    );
    const rankedWs = rankCommandItems(wsItems, {
      query: "#Player",
      mode: "quickOpen",
      scope: "code",
    });
    expect(wsItems.map((i) => i.title)).toContain("PlayerController");
    expect(rankedWs.flatItems.map((r) => r.item.title)).toEqual(["PlayerController"]);

    // S4: `code:retry-tree` uses `keepOpenOnSuccess` rather than abusing `markSubPageAction`.
    const retryItems = buildCodeItems(
      { ...source, codeTree: [], codeTabs: [], codeTreeError: true },
      actions,
      parseCommandQuery("", "quickOpen", "code"),
    );
    const retryRow = retryItems.find((i) => i.id === "code:retry-tree")!;
    expect(retryRow.primaryAction?.keepOpenOnSuccess).toBe(true);
    expect(mods.isSubPageAction(retryRow.primaryAction)).toBe(false);

    // Visual vs Source routing for .scene, .prefab, and managed .csv in code file items.
    const mixedSource: CommandDialogDataSource = {
      ...source,
      canOpenVisual: (path) =>
        path.endsWith(".scene") || path.endsWith(".prefab") || path === "tables/weapons.csv",
      codeTree: [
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
          path: "tables/weapons.csv",
          name: "weapons.csv",
          kind: "file",
          readOnly: false,
          muted: false,
          managed: true,
        },
      ],
    };
    const visualDefaultItems = buildCodeItems(
      mixedSource,
      actions,
      parseCommandQuery("", "quickOpen", "code"),
    );
    for (const file of ["scenes/main.scene", "prefabs/boss.prefab", "tables/weapons.csv"]) {
      const row = visualDefaultItems.find((i) => i.id === `codefile:${file}`)!;
      expect(row.quickOpenSourcePath).toBe(file);
      row.primaryAction?.run?.();
      row.secondaryAction?.run?.();
      expect(calls.some((c) => c.fn === "openDocument" && c.args[0] === file)).toBe(true);
      expect(
        calls.some(
          (c) =>
            c.fn === "openCodeLocation" && (c.args[0] as { readonly file?: string })?.file === file,
        ),
      ).toBe(true);
      expect(
        calls.some(
          (c) =>
            c.fn === "openCodeLocation" && (c.args[0] as { readonly file?: string })?.file === file,
        ),
      ).toBe(true);
    }

    // Code scope excludes binary media / art / screenshots and marks open tabs cleanly.
    const pollutedSource: CommandDialogDataSource = {
      ...source,
      visualTabs: [
        {
          file: "scenes/lobby.scene",
          title: "lobby.scene",
          icon: "scene",
          dirty: false,
          active: true,
        },
      ],
      codeTree: [
        {
          path: "public/assets/hero.webp",
          name: "hero.webp",
          kind: "file",
          readOnly: false,
          muted: false,
          managed: false,
        },
        {
          path: "docs/screenshots/shot.png",
          name: "shot.png",
          kind: "file",
          readOnly: false,
          muted: false,
          managed: false,
        },
        {
          path: "scenes/lobby.scene",
          name: "lobby.scene",
          kind: "file",
          readOnly: false,
          muted: false,
          managed: true,
        },
        {
          path: "shots/lobby.ts",
          name: "lobby.ts",
          kind: "file",
          readOnly: false,
          muted: false,
          managed: false,
        },
      ],
    };
    const codeItems = buildCodeItems(
      pollutedSource,
      actions,
      parseCommandQuery("lobby", "quickOpen", "code"),
    );
    expect(codeItems.map((i) => i.path)).toEqual(["scenes/lobby.scene", "shots/lobby.ts"]);
    expect(codeItems.find((i) => i.path === "scenes/lobby.scene")?.openTab).toBe(true);
    expect(codeItems.find((i) => i.path === "shots/lobby.ts")?.openTab).toBeUndefined();

    // `:line:col` forces source jump even on visual-capable documents.
    const sceneLineItems = buildCodeItems(
      mixedSource,
      actions,
      parseCommandQuery("main.scene:4:2", "quickOpen", "code"),
    );
    const sceneLineRow = sceneLineItems.find((i) => i.id === "codefile:scenes/main.scene")!;
    expect(sceneLineRow.quickOpenSourcePath).toBeUndefined();
    sceneLineRow.primaryAction?.run?.();
    expect(
      calls.some(
        (c) =>
          c.fn === "openCodeLocation" &&
          (
            c.args[0] as {
              readonly file?: string;
              readonly line?: number;
              readonly column?: number;
            }
          )?.file === "scenes/main.scene" &&
          (c.args[0] as { readonly line?: number })?.line === 4 &&
          (c.args[0] as { readonly column?: number })?.column === 2,
      ),
    ).toBe(true);
  });

  test("dataAndProblems enforces consistent gating and real EditorService goToProblem routes table, non-tabular data, entity, and code line/col", () => {
    const {
      EditorService,
      problemsIn,
      buildDataAndProblemsItems,
      collectEditorDiagnostics,
      goToEditorProblem,
    } = mods;
    const { source, actions, calls } = makeFixture();

    const defaultItems = buildDataAndProblemsItems(source, actions);
    expect(defaultItems.some((i) => i.tabularKind === "entry")).toBe(false);

    const shortAll = buildDataAndProblemsItems(source, actions, { scope: "all", fuzzyQuery: "i" });
    expect(shortAll.some((i) => i.tabularKind === "entry")).toBe(false);

    const twoCharAll = buildDataAndProblemsItems(source, actions, {
      scope: "all",
      fuzzyQuery: "ir",
    });
    expect(twoCharAll.some((i) => i.id === "table:row:weapons:iron_sword")).toBe(true);

    const dataScoped = buildDataAndProblemsItems(source, actions, {
      scope: "data",
      fuzzyQuery: "iron",
    });
    const dataRank = rankCommandItems(dataScoped, {
      query: "iron",
      mode: "command",
      scope: "data",
    });
    const swordRow = dataRank.flatItems.find((r) => r.item.id === "table:row:weapons:iron_sword")!;
    swordRow.item.primaryAction?.run?.();
    swordRow.item.secondaryAction?.run?.();
    expect(
      calls.some(
        (c) =>
          c.fn === "focusCell" && c.args[0] === "tables/weapons.csv" && c.args[1] === "iron_sword",
      ),
    ).toBe(true);
    expect(calls.some((c) => c.fn === "openTargetUsages")).toBe(true);

    const registry = makeRegistry();
    const brokenScene = parseDocument(
      JSON.stringify({
        entities: {
          hero: { Sprite: { texture: "missing.png" } },
        },
      }),
      "scenes/main.scene",
      registry,
    );
    const fakeConnection = {
      state: {
        connection: "open",
        documents: new Map([["scenes/main.scene", brokenScene]]),
        data: new Map<string, unknown>([
          ["tables/weapons.csv", { sword: { dmg: 10 } }],
          ["fx/spark.particle.json", { emitter: { rate: 10 } }],
        ]),
        assets: [],
        history: [],
        status: { conflicts: [], diskProblems: [], unsaved: [], canUndo: false, canRedo: false },
        source: null,
      },
    } as unknown as SessionClient;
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
    const codeLocs: unknown[] = [];
    let codeOpenShouldSucceed = true;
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
          post: async () => ({}),
        } as unknown as EditorServiceType["service"],
      });
      const diags = collectEditorDiagnostics(
        editor,
        problemsIn(editor, "scenes/main.scene", brokenScene, new Set()),
      );
      expect(
        diags.some((d) => d.kind === "problem" && d.problem.file === "scenes/main.scene"),
      ).toBe(true);

      let switchedToVisual = 0;
      goToEditorProblem(
        editor,
        { file: "tables/weapons.csv", path: "/sword/dmg", message: "bad value" },
        {
          onEnsureVisualMode: () => {
            switchedToVisual++;
          },
          openCodeLocation: (loc) => {
            codeLocs.push(loc);
            return codeOpenShouldSucceed;
          },
        },
      );
      expect(switchedToVisual).toBe(1);
      expect(editor.focusedCell.state.current).toEqual({
        file: "tables/weapons.csv",
        rowId: "sword",
        column: "dmg",
        seq: 1,
      });

      // S4: Non-tabular data plugin JSON does NOT hijack through focusCell.
      goToEditorProblem(
        editor,
        {
          file: "fx/spark.particle.json",
          path: "/emitter/rate",
          message: "invalid rate",
        },
        {
          onEnsureVisualMode: () => {
            switchedToVisual++;
          },
          openCodeLocation: (loc) => {
            codeLocs.push(loc);
            return codeOpenShouldSucceed;
          },
        },
      );
      expect(editor.focusedCell.state.current?.seq).toBe(1);
      expect(codeLocs).toEqual([{ file: "fx/spark.particle.json" }]);

      goToEditorProblem(
        editor,
        {
          file: "scenes/main.scene",
          path: "/entities/hero/Sprite/texture",
          message: "missing texture",
        },
        {
          onEnsureVisualMode: () => {
            switchedToVisual++;
          },
          openCodeLocation: (loc) => {
            codeLocs.push(loc);
            return codeOpenShouldSucceed;
          },
        },
      );
      expect(switchedToVisual).toBe(2);
      expect(editor.ui.state.file).toBe("scenes/main.scene");
      expect(editor.ui.state.selection).toEqual(["hero"]);
      expect(editor.ui.state.focus).toEqual({ component: "Sprite", field: "texture" });

      codeOpenShouldSucceed = false;
      const failedCodeJump = goToEditorProblem(
        editor,
        {
          file: "src/ui.ts",
          path: "L14:9",
          message: 'missing message key "ui.x"',
        },
        {
          onEnsureVisualMode: () => {
            switchedToVisual++;
          },
          openCodeLocation: (loc) => {
            codeLocs.push(loc);
            return codeOpenShouldSucceed;
          },
        },
      );
      expect(failedCodeJump).toBe(false);
      expect(switchedToVisual).toBe(2);
      expect(codeLocs).toEqual([
        { file: "fx/spark.particle.json" },
        { file: "src/ui.ts", line: 14, column: 9 },
      ]);
    } finally {
      if (prevStorage) Object.defineProperty(globalThis, "localStorage", prevStorage);
      else Reflect.deleteProperty(globalThis, "localStorage");
    }
  });

  test("subPages handles add-component source partition, cross-tab search merge, and create-code-file path safety", () => {
    const { buildSubPageItems, validateCreateCodeFilePath } = mods;
    const { source, actions, calls } = makeFixture();
    // `enemy` only has Transform2D, so missing components are Sprite (builtin) and Health (project).
    const addProjectOnly = buildSubPageItems(
      { kind: "add-component", entityIds: ["enemy"], sourceTab: "project" },
      source,
      actions,
      { query: "" },
    );
    expect(addProjectOnly.items.map((i) => i.id)).toEqual(["addcomp:Health"]);
    const expectedBuiltin = [...source.registry.list()].filter(
      (c) => c.source === "builtin" && c.name !== "Transform2D",
    ).length;
    expect(addProjectOnly.addComponentTabs?.map((t) => `${t.id}:${t.count}`)).toEqual([
      `all:${1 + expectedBuiltin}`,
      "project:1",
      `builtin:${expectedBuiltin}`,
    ]);

    // Typing a query merges across all tabs even while sourceTab is `project`.
    const addCrossTab = buildSubPageItems(
      { kind: "add-component", entityIds: ["enemy"], sourceTab: "project" },
      source,
      actions,
      { query: "Sprite" },
    );
    expect(addCrossTab.items.some((i) => i.id === "addcomp:Sprite")).toBe(true);
    expect(addCrossTab.items.some((i) => i.id === "addcomp:Health")).toBe(true);
    const rankedCrossTab = rankCommandItems(addCrossTab.items, {
      query: "Sprite",
      mode: "command",
      scope: "all",
      pageKind: "sub",
    });
    expect(rankedCrossTab.flatItems[0]!.item.id).toBe("addcomp:Sprite");
    rankedCrossTab.flatItems[0]!.item.primaryAction?.run?.();
    expect(calls.some((c) => c.fn === "addComponent" && c.args[1] === "Sprite")).toBe(true);

    // Path traversal, reserved segments, length > 1024, and canonical/file-dir collisions rejected on create-code-file.
    expect(validateCreateCodeFilePath("../escape.ts", source.codeTree).ok).toBe(false);
    expect(validateCreateCodeFilePath("/abs/path.ts", source.codeTree).ok).toBe(false);
    expect(validateCreateCodeFilePath("src\\win.ts", source.codeTree).ok).toBe(false);
    expect(validateCreateCodeFilePath(".git/hooks/pre-commit", source.codeTree).ok).toBe(false);
    expect(validateCreateCodeFilePath(".takten/secret.ts", source.codeTree).ok).toBe(false);
    expect(validateCreateCodeFilePath("a".repeat(1025), source.codeTree).ok).toBe(false);
    expect(validateCreateCodeFilePath("src/player.ts", source.codeTree).ok).toBe(false);
    // S5: Host pathPolicy arbitrates volume case sensitivity; differently cased siblings are not pre-rejected on client.
    expect(validateCreateCodeFilePath("SRC/Player.TS", source.codeTree)).toEqual({
      ok: true,
      path: "SRC/Player.TS",
    });
    expect(validateCreateCodeFilePath("src/player.ts/nested.ts", source.codeTree).ok).toBe(false);
    expect(validateCreateCodeFilePath("src", source.codeTree).ok).toBe(false);
    expect(validateCreateCodeFilePath("src/systems/ai.ts", source.codeTree)).toEqual({
      ok: true,
      path: "src/systems/ai.ts",
    });

    // `initialDir` applies cleanly for bare names while preserving invalid dot rejection.
    const createBare = buildSubPageItems(
      { kind: "create-code-file", initialDir: "src" },
      source,
      actions,
      { query: "enemy.ts" },
    );
    expect(createBare.items[0]!.id).toBe("create-code-file:confirm:src/enemy.ts");
    const createDotDot = buildSubPageItems(
      { kind: "create-code-file", initialDir: "src" },
      source,
      actions,
      { query: ".." },
    );
    expect(createDotDot.items[0]!.disabled).toBe(true);

    const createValid = buildSubPageItems(
      { kind: "create-code-file", initialDir: "src" },
      source,
      actions,
      { query: "src/systems/ai.ts" },
    );
    expect(createValid.items[0]!.disabled).toBeUndefined();
    createValid.items[0]!.primaryAction?.run?.();
    expect(calls.some((c) => c.fn === "createCodeFile" && c.args[0] === "src/systems/ai.ts")).toBe(
      true,
    );

    // `add-component` and `entity-code` respect originating document `file` anchor.
    const wrongDocAdd = buildSubPageItems(
      {
        kind: "add-component",
        file: "scenes/other.scene",
        entityIds: ["enemy"],
        sourceTab: "all",
      },
      source,
      actions,
      { query: "" },
    );
    expect(wrongDocAdd.items).toEqual([]);
    expect(wrongDocAdd.emptyMessage).toContain("scenes/other.scene");

    // `panel-actions` honors `MenuEntry.disabled`.
    const disabledPanelActions = buildSubPageItems(
      { kind: "panel-actions", panelId: "entities" },
      source,
      {
        ...actions,
        getPanelActions: () => [{ id: "split", title: "Split", disabled: true, run: () => {} }],
      },
      { query: "" },
    );
    expect(
      disabledPanelActions.items.find((i) => i.id === "panelact:entities:split")?.disabled,
    ).toBe(true);

    // Rooted prefab document creation parses cleanly under `@takten/scene`.
    expect(() =>
      parseDocument(
        JSON.stringify({ root: "root", entities: { root: {} } }),
        "prefabs/prefab.prefab",
        source.registry,
      ),
    ).not.toThrow();

    // All remaining sub-pages produce valid items even when ranked under non-`all` parent scopes.
    for (const subPage of [
      { kind: "switch-layout" } as const,
      { kind: "create-new" } as const,
      { kind: "panel-actions", panelId: "entities" } as const,
      { kind: "entity-code", file: "scenes/main.scene", entityId: "player" } as const,
      { kind: "open-tables" } as const,
      { kind: "open-i18n" } as const,
      { kind: "open-particles" } as const,
      { kind: "theme-appearance" } as const,
    ]) {
      const res = buildSubPageItems(subPage, source, actions, { query: "" });
      const ranked = rankCommandItems(res.items, {
        query: "",
        mode: "command",
        scope: "commands",
        pageKind: "sub",
      });
      expect(ranked.flatItems.length).toBeGreaterThan(0);
    }

    // M4: Compound visual/document providers propagate `false` cleanly when switchEditorMode or openDocument fails.
    const failingActions: CommandDialogHostActions = {
      ...actions,
      switchEditorMode: () => false,
      openDocument: () => false,
      goToEntity: () => false,
    };
    const docFail = mods
      .buildDocumentsItems(source, failingActions)
      .find((i) => i.id === "doc:scenes/main.scene")!;
    expect(docFail.primaryAction?.run?.()).toBe(false);
    const assetFail = mods
      .buildAssetsItems(
        {
          ...source,
          assets: [
            {
              ...source.assets[0]!,
              path: "levels/intro.json",
              file: "levels/intro.json",
              canOpen: true,
            },
          ],
        },
        failingActions,
      )
      .find((i) => i.id === "asset:levels/intro.json")!;
    expect(assetFail.primaryAction?.run?.()).toBe(false);
    const entityFail = mods
      .buildEntitiesItems(source, failingActions)
      .find((i) => i.id === "entity:scenes/main.scene:player")!;
    expect(entityFail.primaryAction?.run?.()).toBe(false);
    const tabFail = mods
      .buildPanelsAndTabsItems(source, failingActions)
      .find((i) => i.id === "tab:visual:scenes/main.scene")!;
    expect(tabFail.primaryAction?.run?.()).toBe(false);
    const tableSubFail = buildSubPageItems({ kind: "open-tables" }, source, failingActions, {
      query: "",
    }).items[0]!;
    expect(tableSubFail.primaryAction?.run?.()).toBe(false);
  });
});
