import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { createWorld, type EntityId } from "@takten/ecs";
import { DEFAULT_LAYERS, headlessRender, Render, view2D } from "@takten/render";
import { ComponentRegistry, parseDocument, resolveDocument } from "@takten/scene";
import { serveSession } from "@takten/session";
import { Sprite, spritePlugin } from "@takten/sprite";
import { authoring as spriteAuthoring } from "@takten/sprite/authoring";
import { openWebView } from "@takten/tools-host";
import { GlobalTransform2D, transformPlugin } from "@takten/transform";
import { authoring as transformAuthoring } from "@takten/transform/authoring";
import { Effect } from "effect";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Container, Sprite as PixiSprite, Texture } from "pixi.js";

import { DrawList, Part } from "../../../../../backends/render-pixi/src/drawList";
import { mountCodeRoutes, type CodeTreeEntry } from "../../codeRoutes";
import { editorStyles } from "../../styles";
import { createEditorTestHost } from "../../testing";
import { compileEditorTestModule } from "../../ui/testBundle";
import { t } from "../messages";
import { panelsUxText } from "../messages/panelsUx";
import type {
  clearDocumentViewFlags as ClearDocumentViewFlagsType,
  isViewportVisible as IsViewportVisibleType,
  resetAllEntityViewFlags as ResetAllEntityViewFlagsType,
  soloEntityVisibility as SoloEntityVisibilityType,
  toggleEntityHidden as ToggleEntityHiddenType,
  toggleEntityLocked as ToggleEntityLockedType,
} from "../tree";
import type { EntityShapes as EntityShapesType } from "../viewport/entityShapes";
import type { selectGesture as SelectGestureType } from "../viewport/select";
import type { transformStarts as TransformStartsType } from "../viewport/transform";
import type {
  createAssetFolder as CreateAssetFolderType,
  executeBatchMove as ExecuteBatchMoveType,
  listAssetDirectories as ListAssetDirectoriesType,
} from "../../plugins/assets/service";
import type {
  planBatchMove as PlanBatchMoveType,
  planSafeDelete as PlanSafeDeleteType,
} from "../../plugins/assets/model";

setDefaultTimeout(30_000);

interface CompiledMods {
  readonly EntityShapes: typeof EntityShapesType;
  readonly selectGesture: typeof SelectGestureType;
  readonly transformStarts: typeof TransformStartsType;
  readonly isViewportVisible: typeof IsViewportVisibleType;
  readonly toggleEntityHidden: typeof ToggleEntityHiddenType;
  readonly toggleEntityLocked: typeof ToggleEntityLockedType;
  readonly soloEntityVisibility: typeof SoloEntityVisibilityType;
  readonly clearDocumentViewFlags: typeof ClearDocumentViewFlagsType;
  readonly resetAllEntityViewFlags: typeof ResetAllEntityViewFlagsType;
  readonly createAssetFolder: typeof CreateAssetFolderType;
  readonly executeBatchMove: typeof ExecuteBatchMoveType;
  readonly listAssetDirectories: typeof ListAssetDirectoriesType;
  readonly planBatchMove: typeof PlanBatchMoveType;
  readonly planSafeDelete: typeof PlanSafeDeleteType;
}

let tempDir = "";
let browserDir = "";
let mods: CompiledMods;

beforeAll(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "takten-panels-ux-test-"));
  browserDir = join(tempDir, "browser");
  const clientDir = join(import.meta.dir, "..");

  ({ mods } = await compileEditorTestModule<CompiledMods>({
    resolveFrom: clientDir,
    code: `
export { EntityShapes } from ${JSON.stringify(join(clientDir, "viewport", "entityShapes.ts"))};
export { selectGesture } from ${JSON.stringify(join(clientDir, "viewport", "select.ts"))};
export { transformStarts } from ${JSON.stringify(join(clientDir, "viewport", "transform.ts"))};
export {
  isViewportVisible,
  toggleEntityHidden,
  toggleEntityLocked,
  soloEntityVisibility,
  clearDocumentViewFlags,
  resetAllEntityViewFlags,
} from ${JSON.stringify(join(clientDir, "tree.ts"))};
export { createAssetFolder, executeBatchMove, listAssetDirectories } from ${JSON.stringify(join(clientDir, "..", "plugins", "assets", "service.ts"))};
export { planBatchMove, planSafeDelete } from ${JSON.stringify(join(clientDir, "..", "plugins", "assets", "model.ts"))};
`,
  }));

  // Build shared browser bundle once for WebView contract tests.
  const browserEntry = join(tempDir, "browser-ux-entry.tsx");
  await Bun.write(
    browserEntry,
    `
import React from "react";
import { createRoot } from "react-dom/client";
import { assetUses, codeUses, EditSession } from "@takten/commands";
import { defineComponent, eid, f32 } from "@takten/ecs";
import { ComponentRegistry, defineAuthoring, parseDocument } from "@takten/scene";
import { authoring as spriteAuthoring } from "@takten/sprite/authoring";
import { authoring as transformAuthoring } from "@takten/transform/authoring";
import { Effect, Scope } from "effect";
import { EntitiesPanel } from ${JSON.stringify(join(clientDir, "panels", "entities.tsx"))};
import { ComponentsPanel } from ${JSON.stringify(join(clientDir, "panels", "components.tsx"))};
import { FieldReviewDialog } from ${JSON.stringify(join(clientDir, "fieldReview.tsx"))};
import { AssetsPanel } from ${JSON.stringify(join(clientDir, "..", "plugins", "assets", "panel.tsx"))};
import { EditorService } from ${JSON.stringify(join(clientDir, "editor.ts"))};
import { entityActions } from ${JSON.stringify(join(clientDir, "entityActions.ts"))};
import { EditorProvider } from ${JSON.stringify(join(clientDir, "hooks.ts"))};
import { registerInternalCodeOpener } from ${JSON.stringify(join(clientDir, "codeIntel.ts"))};
import { resetAllEntityViewFlags } from ${JSON.stringify(join(clientDir, "tree.ts"))};
import { applyTheme, TooltipProvider } from ${JSON.stringify(join(clientDir, "..", "ui", "index.ts"))};

const LinkTarget = defineComponent("LinkTarget", {
  hp: f32(100),
  target: eid(),
});

const registry = new ComponentRegistry({ names: { layer: ["world"] } }).use(
  transformAuthoring,
  spriteAuthoring,
  defineAuthoring({
    components: [
      [
        LinkTarget,
        {
          title: { en: "Link Target" },
          fields: {
            hp: { title: { en: "HP" } },
            target: { title: { en: "Target Entity" } },
          },
        },
      ],
    ],
  }),
);

const FILE = "scenes/main.scene";
const SECOND_FILE = "scenes/second.scene";
const PREFAB_FILE = "prefabs/slime.prefab";

const makeDocs = () => new Map([
  [
    PREFAB_FILE,
    parseDocument(
      JSON.stringify({
        root: "body",
        entities: {
          body: { Transform2D: { x: 0, y: 0 }, LinkTarget: { hp: 50 } },
        },
      }),
      PREFAB_FILE,
      registry,
    ),
  ],
  [
    FILE,
    parseDocument(
      JSON.stringify({
        entities: {
          alpha: { Transform2D: { x: 10, y: 20 }, LinkTarget: { hp: 150 } },
          bravo: { Transform2D: { x: 30, y: 40 }, LinkTarget: { hp: 80 } },
          charlie: { parent: "bravo", Transform2D: { x: 5, y: 5 } },
          delta: { parent: "charlie", Transform2D: { x: 1, y: 1 } },
          echo: { Transform2D: { x: 80, y: 90 }, Sprite: { texture: "slime.png" } },
          "slime-1": { prefab: "prefabs/slime", overrides: { body: { LinkTarget: { hp: 99 } } } },
        },
      }),
      FILE,
      registry,
    ),
  ],
  [
    SECOND_FILE,
    parseDocument(JSON.stringify({ entities: { other: { Transform2D: { x: 0, y: 0 } } } }), SECOND_FILE, registry),
  ],
]);

let session = new EditSession({ documents: makeDocs(), registry, assetsDir: "public/assets" });
const listeners = new Set();
const notify = () => { for (const fn of listeners) fn(); };

let assetsList = ["slime.png", "props/crate.png", "unused.png"];
let treeDirs = ["public/assets/empty-dir", "public/assets/props"];
let treeErrorMsg = null;
let renameFailPath = null;
let taktenJsonText = [
  "{",
  "  // comment preserved",
  '  "name": "ux-test",',
  '  "startScene": "scenes/main.scene",',
  "}",
].join("\\n");
let unsavedFiles = [];
let codeTexts = [
  { file: "src/hero.ts", text: "line1\\n".repeat(11) + '  const art = "slime.png";\\n' },
];
const codeOpens = [];
const rmdirCalls = [];
const deleteCalls = [];
const createCalls = [];
const codeRenameCalls = [];
const savedTakten = [];
let assetUsesCalls = 0;
let codeTreeCalls = 0;
let assetRenameCalls = 0;
const emptyData = new Map();
const emptyCatalog = { commands: [], definitions: {}, components: {}, presets: [] };
const emptySource = {};
let cachedConnState = null;

const buildConnState = () => ({
  connection: "open",
  source: emptySource,
  startScene: FILE,
  assetsFolder: "public/assets/",
  assets: assetsList,
  catalog: emptyCatalog,
  documents: session.documents,
  data: emptyData,
  history: session.history,
  status: {
    canUndo: session.history.length > 0,
    canRedo: false,
    unsaved: unsavedFiles,
    conflicts: [],
    diskProblems: [],
    busy: null,
  },
});

const connection = {
  get state() {
    return (cachedConnState ??= buildConnState());
  },
  get isWaiting() { return false; },
  subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
  run: async (name, input) => {
    session.run(name, input, "user:test");
    if (name === "asset.delete") {
      const removed = input.file.replace("public/assets/", "");
      assetsList = assetsList.filter((a) => a !== removed);
    }
    if (name === "asset.rename") {
      assetRenameCalls += 1;
      const fromRel = input.from.replace("public/assets/", "");
      const toRel = input.to.replace("public/assets/", "");
      assetsList = assetsList.map((a) => (a === fromRel ? toRel : a));
    }
    cachedConnState = buildConnState();
    notify();
  },
  drag: (label) => {
    const tx = session.begin("user:test", label);
    const mark = tx.mark();
    return {
      update: (cmds) => {
        tx.bailTo(mark);
        for (const c of cmds) {
          if (c.name === "asset.rename") assetRenameCalls += 1;
          tx.run(c.name, c.input);
        }
      },
      commit: async () => { tx.commit(); cachedConnState = buildConnState(); notify(); },
      bail: async () => { tx.bail(); },
    };
  },
  request: async ({type,commands,label}) => {
    if (type === "impact") {
      const report = session.dryRunBatch(commands, "user:test");
      return { revision: String(session.history.length), affectedFiles: report.affectedFiles, ...report.impact };
    }
    if (type === "edit") {
      session.runBatch(commands, "user:test", {label});
      cachedConnState = buildConnState();
      notify();
    }
  },
  settled: async () => {},
  dispose: () => {},
};

registerInternalCodeOpener((loc) => {
  codeOpens.push(loc);
});

let memClipboard = "";
const clipboardMock = {
  readText: async () => memClipboard,
  writeText: async (text) => { memClipboard = text; },
};
Object.defineProperty(navigator, "clipboard", { value: clipboardMock, configurable: true });

const service = {
  get: async () => ({ tables: [], localeMessages: [] }),
  post: async (path, body) => {
    if (path === "/_editor/code/tree") {
      codeTreeCalls += 1;
      if (treeErrorMsg) throw new Error(treeErrorMsg);
      return {
        entries: treeDirs.map((d) => ({ path: d, name: d.split("/").at(-1), kind: "dir", readOnly: false, muted: false, managed: false })),
      };
    }
    if (path === "/_editor/code/create") {
      createCalls.push(body);
      if (body.kind === "dir" && !treeDirs.includes(body.path)) treeDirs.push(body.path);
      return { path: body.path, kind: body.kind };
    }
    if (path === "/_editor/code/rmdir") {
      rmdirCalls.push(body.path);
      treeDirs = treeDirs.filter((d) => d !== body.path);
      return { path: body.path, deleted: true };
    }
    if (path === "/_editor/code/delete") {
      deleteCalls.push(body.path);
      return { path: body.path, deleted: true };
    }
    if (path === "/_editor/code/rename") {
      if (renameFailPath && body.from === renameFailPath) throw new Error("Simulated directory rename failure");
      codeRenameCalls.push(body);
      treeDirs = treeDirs.map((d) => (d === body.from ? body.to : d));
      return { from: body.from, to: body.to };
    }
    if (path === "/_editor/code/read" && body.file === "takten.json") {
      return { text: taktenJsonText, baseHash: "h1" };
    }
    if (path === "/_editor/code/save" && body.file === "takten.json") {
      taktenJsonText = body.text;
      savedTakten.push(body);
      return { file: "takten.json", baseHash: "h2", saved: true };
    }
    if (path === "/_editor/code/rebuild") {
      return { ok: true, pendingSave: unsavedFiles.length > 0 };
    }
    if (path === "/_editor/owners") return {};
    if (path === "/_editor/assetSize") return 128;
    if (path === "/_editor/assetUses") {
      assetUsesCalls += 1;
      const places = assetUses(session, body.file);
      const lines = codeUses(codeTexts, body.file, { assetsDir: "public/assets", isFolder: Boolean(body.isFolder) });
      return { places, lines };
    }
    if (path === "/_editor/lsp/component") return { component: body.component, definition: null, fieldTypes: {} };
    return {};
  },
  subscribe: () => () => {},
};

const project = {
  name: "ux-test",
  root: "/tmp/ux-test",
  assetsFolder: "public/assets/",
  startScene: FILE,
  registry,
  commands: new Set([
    "entity.create",
    "entity.delete",
    "entity.rename",
    "entity.reparent",
    "component.set",
    "override.apply",
    "override.revert",
    "asset.delete",
    "asset.rename",
  ]),
  dataKinds: [],
  generatedFiles: [],
  game: {},
  codeHash: "hash",
  playedByCode: [],
  viewSize: { width: 800, height: 600 },
};

const editor = new EditorService({ connection, service, project, buildId: "test" });
const actionsScope = Effect.runSync(Scope.make());
Effect.runSync(entityActions(editor).pipe(Scope.provide(actionsScope)));
editor.extensions.set({
  fileKinds: [
    { files: ".scene", title: "Scene", icon: "scene" },
    { files: /\\.png$/i, asset: "texture", title: "Image", icon: "sprite", isPicture: true },
  ],
});
editor.open(FILE);

const noticesLog = [];
const origAddNotice = editor.notices.add.bind(editor.notices);
editor.notices.add = (notice) => {
  noticesLog.push(notice.title);
  return origAddNotice(notice);
};

window.__testApi = {
  reset: () => {
    resetAllEntityViewFlags();
    session = new EditSession({ documents: makeDocs(), registry, assetsDir: "public/assets" });
    assetsList = ["slime.png", "props/crate.png", "unused.png"];
    treeDirs = ["public/assets/empty-dir", "public/assets/props"];
    treeErrorMsg = null;
    renameFailPath = null;
    unsavedFiles = [];
    memClipboard = "";
    noticesLog.length = 0;
    codeOpens.length = 0;
    rmdirCalls.length = 0;
    deleteCalls.length = 0;
    createCalls.length = 0;
    codeRenameCalls.length = 0;
    savedTakten.length = 0;
    assetUsesCalls = 0;
    codeTreeCalls = 0;
    assetRenameCalls = 0;
    cachedConnState = buildConnState();
    notify();
    editor.open(FILE);
    editor.select([]);
  },
  getSelection: () => editor.ui.state.selection,
  select: (ids) => editor.select(ids),
  getEntity: (id) => editor.document.kind === "ok" ? editor.document.resolved.entities.get(id)?.components : undefined,
  getEntityParent: (id) => editor.document.kind === "ok" ? editor.document.resolved.entities.get(id)?.parent ?? null : null,
  getSourceEntity: (id) => session.documents.get(FILE)?.entities?.[id],
  getSourceRaw: () => session.documents.get(FILE),
  getPrefabHp: () => session.documents.get(PREFAB_FILE)?.entities?.body?.LinkTarget?.hp,
  runCommand: (name, input) => editor.run(name, input),
  setClipboardText: (text) => { memClipboard = text; },
  setUnsaved: (list) => { unsavedFiles = list; cachedConnState = buildConnState(); notify(); },
  getNotices: () => noticesLog,
  getCodeOpens: () => codeOpens,
  getRmdirCalls: () => rmdirCalls,
  getDeleteCalls: () => deleteCalls,
  getCreateCalls: () => createCalls,
  getCodeRenameCalls: () => codeRenameCalls,
  getAssetUsesCalls: () => assetUsesCalls,
  getCodeTreeCalls: () => codeTreeCalls,
  getAssetRenameCalls: () => assetRenameCalls,
  getSavedTakten: () => savedTakten,
  getAssets: () => assetsList,
  getStartScene: () => editor.project.startScene,
  openFile: (f) => editor.open(f),
  setTreeError: (msg) => { treeErrorMsg = msg; },
  setRenameFail: (fromPath) => { renameFailPath = fromPath; },
};

function UxRoot() {
  const [showEntities, setShowEntities] = React.useState(true);
  window.__testApi.setShowEntities = setShowEntities;
  return (
    <EditorProvider value={editor}>
      <TooltipProvider>
        <div style={{ display: "grid", gridTemplateColumns: "240px 280px 260px", height: "540px" }}>
          <div id="entities-wrap" style={{ minWidth: 0, height: "540px" }}>
            {showEntities ? <EntitiesPanel /> : null}
          </div>
          <div id="inspector-wrap" style={{ minWidth: 0, height: "540px" }}>
            <ComponentsPanel />
            <FieldReviewDialog />
          </div>
          <div id="assets-wrap" style={{ minWidth: 0, height: "540px" }}>
            <AssetsPanel />
          </div>
        </div>
      </TooltipProvider>
    </EditorProvider>
  );
}

applyTheme("dark", "compact");
createRoot(document.getElementById("root")).render(<UxRoot />);
`,
  );

  const browserResolve: import("bun").BunPlugin = {
    name: "resolve-browser-ux-workspace",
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
  const styles = editorStyles();
  const browserBuilt = await Bun.build({
    entrypoints: [browserEntry],
    outdir: browserDir,
    naming: "[name].[ext]",
    target: "browser",
    format: "esm",
    plugins: [browserResolve, styles.plugin],
  });
  if (!browserBuilt.success) throw new Error(browserBuilt.logs.map((l) => l.message).join("\n"));
  const jsName = browserBuilt.outputs
    .find((o) => o.kind === "entry-point")
    ?.path.split("/")
    .pop();
  const bundleCss = await styles.css();
  await Bun.write(join(browserDir, "bundle.css"), bundleCss);
  await Bun.write(
    join(browserDir, "index.html"),
    `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/bundle.css"></head><body><div id="root"></div><script type="module" src="/${jsName}"></script></body></html>`,
  );
});

afterAll(() => (tempDir ? rm(tempDir, { recursive: true, force: true }) : Promise.resolve()));

afterEach(() => {
  mods?.resetAllEntityViewFlags();
});

function startBrowserServer() {
  return Bun.serve({
    port: 0,
    fetch: (request) => {
      const urlPath = new URL(request.url).pathname;
      const target = join(browserDir, urlPath === "/" ? "index.html" : urlPath.slice(1));
      if (!existsSync(target)) return new Response("not found", { status: 404 });
      return new Response(Bun.file(target));
    },
  });
}

async function openUxView(url: string) {
  const view = await openWebView({ width: 820, height: 600 });
  await view.navigate(url);
  const waitFor = async (expr: string, label: string, timeoutMs = 15_000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (await view.evaluate(`Boolean(${expr})`)) return;
      await Bun.sleep(25);
    }
    const diag = await view.evaluate(
      `document.getElementById('root')?.textContent?.slice(0, 200) ?? '<none>'`,
    );
    throw new Error(`Timed out waiting for ${label}; root=${diag}`);
  };
  await waitFor(`Boolean(window.__testApi)`, "testApi ready");
  return { view, waitFor };
}

describe("Hierarchy, inspector, and content browser behavior", () => {
  test("EntityShapes & transformStarts enforce visibility and edit eligibility across pickAll, frontLayerAt, markerAt, frame, outlines, and mixed selection", () => {
    const file = "scenes/main.scene";
    const world = createWorld({ components: [GlobalTransform2D] });
    const eHero = world.spawn();
    const eLocked = world.spawn();
    const eHidden = world.spawn();
    const eMarkerUnlocked = world.spawn();
    const eMarkerBlocked = world.spawn();
    world.add(eHero, GlobalTransform2D, { a: 1, b: 0, c: 0, d: 1, tx: 100, ty: 100 });
    world.add(eLocked, GlobalTransform2D, { a: 1, b: 0, c: 0, d: 1, tx: 100, ty: 100 });
    world.add(eHidden, GlobalTransform2D, { a: 1, b: 0, c: 0, d: 1, tx: 100, ty: 100 });
    world.add(eMarkerUnlocked, GlobalTransform2D, { a: 1, b: 0, c: 0, d: 1, tx: 200, ty: 200 });
    world.add(eMarkerBlocked, GlobalTransform2D, { a: 1, b: 0, c: 0, d: 1, tx: 200, ty: 200 });

    const parts = [
      {
        entity: eHero,
        layer: 0,
        matrix: { a: 1, b: 0, c: 0, d: 1, tx: 100, ty: 100 },
        bounds: { x: -16, y: -16, width: 32, height: 32 },
      },
      {
        entity: eLocked,
        layer: 1,
        matrix: { a: 1, b: 0, c: 0, d: 1, tx: 100, ty: 100 },
        bounds: { x: -16, y: -16, width: 32, height: 32 },
      },
      {
        entity: eHidden,
        layer: 2,
        matrix: { a: 1, b: 0, c: 0, d: 1, tx: 100, ty: 100 },
        bounds: { x: -16, y: -16, width: 32, height: 32 },
      },
    ];
    const render = {
      size: { width: 800, height: 600, pixelRatio: 1 },
      views: [{ matrix: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 } }],
      layers: {
        defs: [
          { name: "w0", space: "world" },
          { name: "w1", space: "world" },
          { name: "w2", space: "world" },
        ],
      },
      drawnParts: () => parts,
      drawnPartsOf: (e: number) => parts.filter((p) => p.entity === e),
    };
    const app = { world, components: { get: () => undefined }, get: () => render };
    const instance = {
      entities: new Map([
        ["hero", eHero],
        ["lockedBox", eLocked],
        ["hiddenBox", eHidden],
        ["markerOpen", eMarkerUnlocked],
        ["markerClosed", eMarkerBlocked],
      ]),
    };
    const registry = new ComponentRegistry({ names: { layer: ["w0", "w1", "w2"] } }).use(
      transformAuthoring,
    );
    const source = parseDocument(
      JSON.stringify({
        entities: {
          hero: { Transform2D: { x: 100, y: 100 } },
          lockedBox: { Transform2D: { x: 100, y: 100 } },
          hiddenBox: { Transform2D: { x: 100, y: 100 } },
          markerOpen: { Transform2D: { x: 200, y: 200 } },
          markerClosed: { Transform2D: { x: 200, y: 200 } },
        },
      }),
      file,
      registry,
    );
    const resolved = resolveDocument(new Map([[file, source]]), registry, file);
    const viewport = {
      app,
      pixel: 1,
      selection: ["hero", "lockedBox", "hiddenBox", "markerOpen", "markerClosed"],
      matrix: (id: string) => shapes.matrix(id),
      editor: {
        document: { kind: "ok" as const, file, resolved, source, live: false },
        ui: { state: { file } },
        lockOf: () => null,
        iconOf: () => "entity",
      },
    };
    const shapes = new mods.EntityShapes(
      viewport as never,
      app as never,
      () => instance,
      () => resolved,
      () => ({ bounds: [], outlines: [], icons: [] }),
    );

    const beforeSnapshot = JSON.stringify(source);
    // Two empty markers at (200, 200) group into one shared marker before blocking.
    expect(shapes.markerAt(200, 200)?.ids).toEqual(["markerOpen", "markerClosed"]);
    expect(shapes.frontLayerAt(100, 100)).toBe(2);
    // A paused camera inset can share coordinates with sprites visible only in another view.
    const inset = view2D({
      x: 100,
      y: 100,
      zoom: 2,
      rotation: 0,
      clearColor: 0,
      viewport: { x: 600, y: 0, width: 200, height: 160 },
      layerMask: 1 << 1,
    });
    expect(shapes.forView(inset).pickAll(100, 100)).toEqual(["lockedBox"]);

    mods.toggleEntityLocked(file, "lockedBox");
    mods.toggleEntityHidden(file, "hiddenBox");
    mods.toggleEntityLocked(file, "markerClosed");

    expect(shapes.pickAll(100, 100)).toEqual(["hero"]);
    expect(shapes.within({ x: 50, y: 50, width: 100, height: 100 })).toEqual(["hero"]);
    // `frontLayerAt` skips hidden layer 2 and locked layer 1, reporting editable layer 0 (`hero`).
    expect(shapes.frontLayerAt(100, 100)).toBe(0);
    expect(shapes.frame("hiddenBox")).toBeNull();
    expect(shapes.outlines("hiddenBox")).toEqual([]);
    // Shared marker at (200, 200) filters out locked `markerClosed`, leaving `markerOpen`.
    expect(shapes.markerAt(200, 200)?.ids).toEqual(["markerOpen"]);
    // Mixed multi-selection excludes locked & hidden entities from `transformStarts` while allowing `hero` & `markerOpen`.
    expect(mods.transformStarts(viewport as never, ["x", "y"]).map((s) => s.id)).toEqual([
      "hero",
      "markerOpen",
    ]);
    expect(JSON.stringify(source)).toBe(beforeSnapshot);
  });

  test("DrawList visibility filter hides & restores entities without ECS mutations, and marquee drag ignores locked outlines", async () => {
    const file = "scenes/render-filter.scene";
    const app = buildTestApp(
      createApp({ maxEntities: 16 })
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(spritePlugin)
        .use(headlessRender()),
    );
    const { world } = app;
    const render = app.get(Render);
    const eHero = world.spawn();
    world.add(eHero, Sprite, { texture: 1, visible: true });

    const regSprite = new ComponentRegistry({ names: { layer: ["world"] } }).use(
      transformAuthoring,
      spriteAuthoring,
    );
    const docResolved = resolveDocument(
      new Map([
        [
          file,
          parseDocument(
            JSON.stringify({ entities: { hero: { Sprite: { texture: "slime.png" } } } }),
            file,
            regSprite,
          ),
        ],
      ]),
      regSprite,
      file,
    );

    const containers = DEFAULT_LAYERS.defs.map(() => new Container());
    const drawList = new DrawList(app, containers, DEFAULT_LAYERS.defs);
    const spriteNode = new PixiSprite(Texture.WHITE);
    render.setEntityVisibilityFilter?.((entity: EntityId) =>
      entity !== eHero ? true : mods.isViewportVisible(file, docResolved, "hero"),
    );

    const m = { a: 1, b: 0, c: 0, d: 1, tx: 10, ty: 10 };
    drawList.begin(1);
    expect(drawList.show(spriteNode, eHero, 0, 0, m, Part.Sprite, 32)).toBe(true);
    drawList.finish();
    expect(spriteNode.visible).toBe(true);
    expect(drawList.drawn).toBe(1);
    expect(drawList.drawnParts().length).toBe(1);
    expect(world.getField(eHero, Sprite, "visible")).toBe(true);

    // Hide via Hierarchy flag: DrawList skips submission & sets node.visible=false WITHOUT writing ECS `Sprite.visible`!
    mods.toggleEntityHidden(file, "hero");
    drawList.begin(1);
    expect(drawList.show(spriteNode, eHero, 0, 0, m, Part.Sprite, 32)).toBe(false);
    drawList.finish();
    expect(spriteNode.visible).toBe(false);
    expect(drawList.drawn).toBe(0);
    expect(drawList.drawnParts().length).toBe(0);
    expect(world.getField(eHero, Sprite, "visible")).toBe(true);

    // Unhide via Hierarchy flag: DrawList restores visibility cleanly without ECS writes.
    mods.toggleEntityHidden(file, "hero");
    drawList.begin(1);
    expect(drawList.show(spriteNode, eHero, 0, 0, m, Part.Sprite, 32)).toBe(true);
    drawList.finish();
    expect(spriteNode.visible).toBe(true);
    expect(drawList.drawn).toBe(1);
    expect(drawList.drawnParts().length).toBe(1);
    expect(world.getField(eHero, Sprite, "visible")).toBe(true);

    // Marquee/drag over a locked selected entity's outline MUST NOT treat the hit as a selection hold (`missed=false`).
    mods.toggleEntityLocked(file, "lockedEnt");
    const selected: string[][] = [];
    let currentSel: readonly string[] = ["lockedEnt"];
    const fakeView = {
      editor: {
        ui: {
          get state() {
            return { selection: currentSel };
          },
        },
        document: { kind: "empty" },
        select(next: readonly string[]) {
          currentSel = [...next];
          selected.push([...next]);
        },
      },
      shapes: {
        pickAll: () => [],
        markerAt: () => null,
        isOnOutline: () => true,
        isEligible: (id: string) => id !== "lockedEnt",
        within: () => [],
      },
      isBackground: () => false,
      overlay: null as unknown,
    };
    const gesture = mods.selectGesture(fakeView as never, {
      x: 100,
      y: 100,
      shift: false,
      mod: false,
      alt: false,
      clicks: 1,
    });
    gesture.move?.({ x: 140, y: 140, shift: false, mod: false, alt: false, clicks: 1 });
    gesture.end?.({ x: 140, y: 140, shift: false, mod: false, alt: false, clicks: 1 });
    expect(selected.at(-1)).toEqual([]);
  });

  test("Safe Delete topologically orders real EditSession commands (scenes before prefabs) and executeBatchMove rolls back on failure", async () => {
    const reg = new ComponentRegistry({ names: { layer: ["world"] } }).use(transformAuthoring);
    const docs = new Map([
      [
        "prefabs/enemy.prefab",
        parseDocument(
          JSON.stringify({ root: "body", entities: { body: { Transform2D: { x: 0, y: 0 } } } }),
          "prefabs/enemy.prefab",
          reg,
        ),
      ],
      [
        "scenes/arena.scene",
        parseDocument(
          JSON.stringify({ entities: { e1: { prefab: "prefabs/enemy" } } }),
          "scenes/arena.scene",
          reg,
        ),
      ],
    ]);
    const session = new (await import("@takten/commands")).EditSession({
      documents: docs,
      registry: reg,
      assetsDir: "public/assets",
    });

    // Reverse input selection: prefab BEFORE referencing scene.
    const usages = [
      {
        path: "prefabs/enemy.prefab",
        places: [{ file: "scenes/arena.scene" }],
        lines: [],
      },
      { path: "scenes/arena.scene", places: [], lines: [] },
    ];
    const plan = mods.planSafeDelete(
      usages,
      new Set(["prefabs/enemy.prefab", "scenes/arena.scene"]),
    );
    expect(plan.blocked).toEqual([]);
    expect(plan.eligible.map((e) => e.path)).toEqual([
      "scenes/arena.scene",
      "prefabs/enemy.prefab",
    ]);

    const tx = session.begin("user:test", "safe delete");
    for (const item of plan.eligible) {
      tx.run("document.write", { file: item.path, document: null });
    }
    tx.commit();
    expect(session.documents.has("scenes/arena.scene")).toBe(false);
    expect(session.documents.has("prefabs/enemy.prefab")).toBe(false);

    // (a) Mixed empty-folder + asset plan is rejected upfront with ZERO HTTP or command calls.
    const mixedPlan = mods.planBatchMove(
      ["public/assets/empty-dir", "public/assets/slime.png"],
      "public/assets/props",
      {
        allFiles: ["public/assets/slime.png", "public/assets/props/crate.png"],
        emptyFolders: new Set(["public/assets/empty-dir", "public/assets/props"]),
        visiblePaths: new Set(["public/assets/empty-dir", "public/assets/slime.png"]),
      },
    );
    expect(mixedPlan).not.toBeNull();
    const zeroCalls: string[] = [];
    const mixedEditor = {
      service: {
        post: async (path: string) => {
          zeroCalls.push(path);
          return {};
        },
      },
      runAll: async () => {
        zeroCalls.push("runAll");
        return true;
      },
    };
    await expect(mods.executeBatchMove(mixedEditor as never, mixedPlan!)).rejects.toThrow(
      "Cannot move empty folders and asset files together",
    );
    expect(zeroCalls).toEqual([]);

    // (b) Sequential 3 empty-folder move: #3 fails and rollback of #2 fails -> #1 STILL rolls back (no break),
    // onPartialCommit receives only #2, and error includes original error + #2 path + rollback error.
    const seqPlan = mods.planBatchMove(
      ["public/assets/a1", "public/assets/a2", "public/assets/a3"],
      "public/assets/props",
      {
        allFiles: ["public/assets/props/crate.png"],
        emptyFolders: new Set([
          "public/assets/a1",
          "public/assets/a2",
          "public/assets/a3",
          "public/assets/props",
        ]),
        visiblePaths: new Set(["public/assets/a1", "public/assets/a2", "public/assets/a3"]),
      },
    );
    expect(seqPlan?.emptyFolderMoves.length).toBe(3);
    const renameLog: { readonly from: string; readonly to: string }[] = [];
    const seqEditor = {
      service: {
        post: async (path: string, body: { readonly from: string; readonly to: string }) => {
          if (path === "/_editor/code/tree") {
            return {
              entries: [
                { path: "scenes/empty-lvl", kind: "dir", readOnly: false, muted: false },
                { path: ".takten", kind: "dir", readOnly: true, muted: true },
                { path: "src/helpers", kind: "dir", readOnly: false, muted: false },
              ],
            };
          }
          if (path === "/_editor/code/rename") {
            renameLog.push(body);
            if (body.from === "public/assets/a3") {
              throw new Error("disk-full-on-a3");
            }
            if (body.from === "public/assets/props/a2" && body.to === "public/assets/a2") {
              throw new Error("rollback-ebusy-on-a2");
            }
          }
          return {};
        },
      },
      runAll: async () => true,
    };
    const partialCommits: unknown[] = [];
    let caughtRollback: Error | null = null;
    try {
      await mods.executeBatchMove(seqEditor as never, seqPlan!, (committed) => {
        partialCommits.push(...committed);
      });
    } catch (err) {
      caughtRollback = err as Error;
    }
    expect(caughtRollback).not.toBeNull();
    expect(caughtRollback!.message).toContain("disk-full-on-a3");
    expect(caughtRollback!.message).toContain("public/assets/a2 -> public/assets/props/a2");
    expect(caughtRollback!.message).toContain("rollback-ebusy-on-a2");
    expect(partialCommits).toEqual([
      {
        from: "public/assets/a2",
        to: "public/assets/props/a2",
        isFolder: true,
        isEmptyFolder: true,
      },
    ]);
    // Both #2 rollback failure AND continuing to #1 rollback MUST have been attempted.
    expect(renameLog).toEqual([
      { from: "public/assets/a1", to: "public/assets/props/a1" },
      { from: "public/assets/a2", to: "public/assets/props/a2" },
      { from: "public/assets/a3", to: "public/assets/props/a3" },
      { from: "public/assets/props/a2", to: "public/assets/a2" },
      { from: "public/assets/props/a1", to: "public/assets/a1" },
    ]);

    // listAssetDirectories includes writable scene/asset directories while excluding read-only `.takten` and `src`.
    expect(await mods.listAssetDirectories(seqEditor as never)).toEqual(["scenes/empty-lvl"]);
    // createAssetFolder enforces the same directory scope before touching `/_editor/code/create`.
    const createAttemptCalls: string[] = [];
    const guardedEditor = {
      service: {
        post: async (p: string) => {
          createAttemptCalls.push(p);
          return {};
        },
      },
    };
    await expect(mods.createAssetFolder(guardedEditor as never, "src")).rejects.toThrow("src");
    await expect(mods.createAssetFolder(guardedEditor as never, "src/helpers")).rejects.toThrow(
      "src/helpers",
    );
    expect(createAttemptCalls).toEqual([]);
  });

  test("POST /_editor/code/rmdir refuses directories with hidden dotfiles, non-empty folders, and symlinks, while removing truly empty directories", async () => {
    const temp = await mkdtemp(join(tmpdir(), "takten-rmdir-test-"));
    const root = join(temp, "proj");
    await mkdir(join(root, "src"), { recursive: true });
    await mkdir(join(root, "assets/has-dotfile"), { recursive: true });
    await mkdir(join(root, "assets/empty-dir"), { recursive: true });
    await mkdir(join(temp, "outside"));
    await writeFile(join(root, "takten.json"), JSON.stringify({ name: "rmdir-test" }));
    await writeFile(join(root, "src/main.ts"), "export {};\n");
    await writeFile(join(root, "assets/has-dotfile/.DS_Store"), "meta");
    await symlink(join(temp, "outside"), join(root, "assets/sym"));

    const registry = new ComponentRegistry({ names: { layer: ["world"] } });
    const env = await createEditorTestHost(root);
    const session = await Effect.runPromise(
      serveSession(env.host, { port: 0, authoring: { registry } }),
    );
    try {
      await env.mount(mountCodeRoutes({ session }));
      const origin = new URL(session.url).origin;
      const post = (path: string, body: unknown) =>
        fetch(`${origin}${path}`, {
          method: "POST",
          body: JSON.stringify(body),
          headers: {
            Origin: origin,
            Authorization: `Bearer ${session.token}`,
            "Content-Type": "application/json",
          },
        });

      // Tree lists empty directory cleanly.
      const treeRes = await post("/_editor/code/tree", {});
      const { entries } = (await treeRes.json()) as { readonly entries: readonly CodeTreeEntry[] };
      expect(entries.some((e) => e.path === "assets/empty-dir" && e.kind === "dir")).toBe(true);

      // Directory containing hidden dotfile MUST fail 409 DIRECTORY_NOT_EMPTY and keep `.DS_Store` intact!
      const badDir = await post("/_editor/code/rmdir", { path: "assets/has-dotfile" });
      expect(badDir.status).toBe(409);
      expect(((await badDir.json()) as { code: string }).code).toBe("DIRECTORY_NOT_EMPTY");
      expect(await readFile(join(root, "assets/has-dotfile/.DS_Store"), "utf8")).toBe("meta");

      // Symlink & root assets folder refused.
      expect((await post("/_editor/code/rmdir", { path: "assets/sym" })).status).toBe(403);
      expect((await post("/_editor/code/rmdir", { path: "assets" })).status).toBe(403);

      // Move empty directory via `/_editor/code/rename`, then delete via strict `/_editor/code/rmdir`.
      const movedRes = await post("/_editor/code/rename", {
        from: "assets/empty-dir",
        to: "assets/moved-empty",
      });
      expect(movedRes.status).toBe(200);
      expect(existsSync(join(root, "assets/moved-empty"))).toBe(true);

      const okRes = await post("/_editor/code/rmdir", { path: "assets/moved-empty" });
      expect(okRes.status).toBe(200);
      expect(existsSync(join(root, "assets/moved-empty"))).toBe(false);
    } finally {
      await Effect.runPromise(session.stop());
      await env.dispose();
      await rm(temp, { recursive: true, force: true });
    }
  });

  test("Browser: Hierarchy syncs external selection before Shift+Arrow, commits real DnD reparent, and preserves prior hidden flags on solo", async () => {
    const server = startBrowserServer();
    const { view, waitFor } = await openUxView(String(server.url));
    try {
      await view.evaluate(`window.__testApi.reset()`);
      await waitFor(
        `Boolean(document.querySelector('#entities-wrap [data-entity-id="alpha"]'))`,
        "alpha row",
      );

      // 1. Click `alpha`, then simulate external viewport selection of `charlie`;
      // Shift+Up extends from `charlie` -> `bravo,charlie`, then Shift+Down contracts back to `charlie` cleanly.
      await view.evaluate(`(() => {
        document.querySelector('#entities-wrap [data-entity-id="alpha"]').click();
        window.__testApi.select(["charlie"]);
        const tree = document.querySelector('#entities-wrap [role="tree"]');
        tree.focus();
        tree.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", shiftKey: true, bubbles: true }));
      })()`);
      expect(await view.evaluate(`window.__testApi.getSelection()`)).toEqual(["bravo", "charlie"]);
      await view.evaluate(`(() => {
        const tree = document.querySelector('#entities-wrap [role="tree"]');
        tree.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", shiftKey: true, bubbles: true }));
      })()`);
      expect(await view.evaluate(`window.__testApi.getSelection()`)).toEqual(["charlie"]);

      // 2. Real drag & drop of `bravo` onto `alpha` verifies no fake before/after indicator and actually reparents `bravo` under `alpha`!
      const dnd = (await view.evaluate(`(() => {
        const bravo = document.querySelector('#entities-wrap [data-entity-id="bravo"]');
        const alpha = document.querySelector('#entities-wrap [data-entity-id="alpha"]');
        const dt = new DataTransfer();
        bravo.dispatchEvent(new DragEvent("dragstart", { dataTransfer: dt, bubbles: true }));
        alpha.dispatchEvent(new DragEvent("dragover", { dataTransfer: dt, bubbles: true, cancelable: true }));
        const hasFakeIndicator = Boolean(document.querySelector('[data-drop-indicator]'));
        alpha.dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }));
        bravo.dispatchEvent(new DragEvent("dragend", { dataTransfer: dt, bubbles: true }));
        return { hasFakeIndicator };
      })()`)) as { hasFakeIndicator: boolean };
      expect(dnd.hasFakeIndicator).toBe(false);
      await waitFor(
        `window.__testApi.getEntityParent("bravo") === "alpha"`,
        "bravo reparented to alpha",
      );

      // 2b. Non-hovered rows reclaim 100% width (hover-only buttons are display: none until hover/focus).
      const unhoveredLayout = (await view.evaluate(`(() => {
        const row = document.querySelector('#entities-wrap [data-entity-id="slime-1/body"]');
        const label = [...row.querySelectorAll('span')].find((s) => s.textContent === "slime-1");
        const openBtn = row.querySelector(${JSON.stringify(`button[aria-label="${t.action.openPrefab}"]`)});
        const eyeBtn = row.querySelector(${JSON.stringify(`button[aria-label^="${panelsUxText.hierarchy.hideEntity.slice(0, 4)}"]`)});
        const dot = row.querySelector('[data-prefab-override-dot]');
        return {
          openDisplay: getComputedStyle(openBtn).display,
          eyeDisplay: getComputedStyle(eyeBtn).display,
          rowRight: row.getBoundingClientRect().right,
          dotRight: dot?.getBoundingClientRect().right ?? null,
          labelWidth: label?.getBoundingClientRect().width ?? 0,
        };
      })()`)) as {
        openDisplay: string;
        eyeDisplay: string;
        rowRight: number;
        dotRight: number | null;
        labelWidth: number;
      };
      expect(unhoveredLayout.openDisplay).toBe("none");
      expect(unhoveredLayout.eyeDisplay).toBe("none");
      expect(unhoveredLayout.labelWidth).toBeGreaterThan(120);
      expect(unhoveredLayout.dotRight).not.toBeNull();
      expect(unhoveredLayout.rowRight - unhoveredLayout.dotRight!).toBeLessThanOrEqual(8);

      // 3. Hide `echo`, Alt+Click solo `alpha` twice -> sibling `slime-1/body` hides during solo and restores on unsolo, while `echo` stays hidden!
      await view.evaluate(`(() => {
        const echoEye = document.querySelector('#entities-wrap [data-entity-id="echo"] button[aria-label^="Hide Entity"]');
        echoEye.click();
        const alphaEye = document.querySelector('#entities-wrap [data-entity-id="alpha"] button[aria-label^="Hide Entity"]');
        alphaEye.dispatchEvent(new MouseEvent("click", { altKey: true, bubbles: true }));
      })()`);
      await waitFor(
        `document.querySelector('#entities-wrap [data-entity-id="slime-1/body"]')?.dataset.hidden === "true"`,
        "slime-1 hidden during solo",
      );
      await view.evaluate(`(() => {
        const alphaEye = document.querySelector('#entities-wrap [data-entity-id="alpha"] button[aria-label^="Hide Entity"]');
        alphaEye.dispatchEvent(new MouseEvent("click", { altKey: true, bubbles: true }));
      })()`);
      await waitFor(
        `!document.querySelector('#entities-wrap [data-entity-id="slime-1/body"]')?.dataset.hidden`,
        "slime-1 restored on unsolo",
      );
      expect(
        await view.evaluate(
          `document.querySelector('#entities-wrap [data-entity-id="echo"]')?.dataset.hidden`,
        ),
      ).toBe("true");

      // 4. Switching scenes while Hierarchy is completely unmounted still clears Scene A transient flags.
      await view.evaluate(`window.__testApi.setShowEntities(false)`);
      await waitFor(
        `!document.querySelector('#entities-wrap [role="tree"]')`,
        "entities unmounted",
      );
      await view.evaluate(`(() => {
        window.__testApi.openFile("scenes/second.scene");
        window.__testApi.openFile("scenes/main.scene");
        window.__testApi.setShowEntities(true);
      })()`);
      await waitFor(
        `Boolean(document.querySelector('#entities-wrap [data-entity-id="echo"]'))`,
        "entities remounted",
      );
      expect(
        await view.evaluate(
          `document.querySelector('#entities-wrap [data-entity-id="echo"]')?.dataset.hidden`,
        ),
      ).toBeUndefined();
    } finally {
      view.close();
      server.stop(true);
    }
  });

  test("Browser: Inspector validates OS clipboard, rejects foreign EntityField drops, resets inherited defaults without overrides, and reverts added children", async () => {
    const server = startBrowserServer();
    const { view, waitFor } = await openUxView(String(server.url));
    try {
      await view.evaluate(`window.__testApi.reset()`);

      // 1. OS clipboard: Copy `alpha`'s `LinkTarget`, replace OS clipboard with unrelated text -> Paste rejects & reports notice.
      await view.evaluate(`window.__testApi.select(["alpha"])`);
      await waitFor(
        `Boolean(document.querySelector('#inspector-wrap section[aria-label="Link Target"]'))`,
        "alpha LinkTarget section",
      );
      await view.evaluate(`(() => {
        document.querySelector('#inspector-wrap section[aria-label="Link Target"] button[aria-label="Component Actions"]').click();
      })()`);
      await waitFor(
        `Boolean([...document.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent.includes("Copy Component Values")))`,
        "copy component item",
      );
      await view.evaluate(`(() => {
        [...document.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent.includes("Copy Component Values")).click();
      })()`);

      await view.evaluate(`window.__testApi.select(["bravo"])`);
      await view.evaluate(`window.__testApi.setClipboardText("not-json-at-all")`);
      await view.evaluate(`(() => {
        document.querySelector('#inspector-wrap section[aria-label="Link Target"] button[aria-label="Component Actions"]').click();
      })()`);
      await waitFor(
        `Boolean([...document.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent.includes("Paste Component Values")))`,
        "paste component item",
      );
      await view.evaluate(`(() => {
        [...document.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent.includes("Paste Component Values")).click();
      })()`);
      await waitFor(
        `window.__testApi.getNotices().some((n) => n.includes("Clipboard"))`,
        "invalid clipboard notice",
      );
      expect(
        (await view.evaluate(`window.__testApi.getEntity("bravo").LinkTarget.hp`)) as number,
      ).toBe(80);

      // Paste valid external payload (another editor window).
      await view.evaluate(
        `window.__testApi.setClipboardText(JSON.stringify({ kind: "takten.component", component: "LinkTarget", fields: { hp: 150, target: null } }))`,
      );
      await view.evaluate(`(() => {
        document.querySelector('#inspector-wrap section[aria-label="Link Target"] button[aria-label="Component Actions"]').click();
      })()`);
      await waitFor(
        `Boolean([...document.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent.includes("Paste Component Values")))`,
        "paste valid item",
      );
      await view.evaluate(`(() => {
        [...document.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent.includes("Paste Component Values")).click();
      })()`);
      await waitFor(`window.__testApi.getEntity("bravo").LinkTarget.hp === 150`, "pasted hp=150");

      // 2. EntityField rejects foreign-scene drag payload and accepts real hierarchy drag via moveLink.
      await view.evaluate(`(() => {
        const field = document.querySelector('#inspector-wrap [data-entity-field]');
        const badDt = new DataTransfer();
        badDt.setData("application/x-engine-entities", JSON.stringify({
          kind: "takten.entities",
          editorId: "other-window",
          file: "scenes/second.scene",
          entityIds: ["alpha"],
        }));
        field.dispatchEvent(new DragEvent("drop", { dataTransfer: badDt, bubbles: true, cancelable: true }));
      })()`);
      expect(
        await view.evaluate(`window.__testApi.getEntity("bravo").LinkTarget.target`),
      ).toBeUndefined();

      await view.evaluate(`(() => {
        const alphaRow = document.querySelector('#entities-wrap [data-entity-id="alpha"]');
        const field = document.querySelector('#inspector-wrap [data-entity-field]');
        const dt = new DataTransfer();
        alphaRow.dispatchEvent(new DragEvent("dragstart", { dataTransfer: dt, bubbles: true }));
        field.dispatchEvent(new DragEvent("dragover", { dataTransfer: dt, bubbles: true, cancelable: true }));
        field.dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }));
        alphaRow.dispatchEvent(new DragEvent("dragend", { dataTransfer: dt, bubbles: true }));
      })()`);
      await waitFor(
        `window.__testApi.getEntity("bravo").LinkTarget.target === "alpha"`,
        "entity field linked",
      );

      // 3. Inherited prefab reset (prefab hp = 50, registry default = 100): setting hp to 100 and clicking Reset restores 50 with NO residual override.
      await view.evaluate(
        `window.__testApi.runCommand("component.set", { file: "scenes/main.scene", entity: "slime-1/body", component: "LinkTarget", fields: { hp: 100 } })`,
      );
      await view.evaluate(`window.__testApi.select(["slime-1/body"])`);
      await waitFor(
        `Boolean(document.querySelector('#inspector-wrap [data-field-row="LinkTarget.hp"] button[aria-label="Reset to Default"]'))`,
        "inherited reset button shown when overridden to registry default",
      );
      await view.evaluate(`(() => {
        document.querySelector('#inspector-wrap [data-field-row="LinkTarget.hp"] button[aria-label="Reset to Default"]').click();
      })()`);
      await waitFor(
        `window.__testApi.getEntity("slime-1/body").LinkTarget.hp === 50`,
        "reset to inherited 50",
      );
      expect(
        await view.evaluate(`window.__testApi.getSourceRaw().entities["slime-1"]?.overrides`),
      ).toBeUndefined();

      // 4. Added child under prefab instance counts toward summary + Revert All removes child & field override cleanly!
      await view.evaluate(
        `window.__testApi.runCommand("component.set", { file: "scenes/main.scene", entity: "slime-1/body", component: "LinkTarget", fields: { hp: 77 } })`,
      );
      await view.evaluate(
        `window.__testApi.runCommand("entity.create", { file: "scenes/main.scene", entity: "slime-1/kid", parent: "slime-1/body" })`,
      );
      await waitFor(
        `document.querySelector('#inspector-wrap [data-prefab-overrides-bar]')?.textContent?.includes("Overrides (2)")`,
        "summary bar includes added child + field override",
      );

      // Outer prefab header bar must NOT duplicate Revert All / Apply All buttons outside the Overrides popover.
      const outerBtnTexts = (await view.evaluate(
        `[...document.querySelectorAll('#inspector-wrap [data-prefab-overrides-bar] button')].map((b) => b.textContent?.trim())`,
      )) as string[];
      expect(outerBtnTexts).toEqual([panelsUxText.inspector.overridesCount(2)]);

      // Open Overrides popover -> verify it stays within viewport bounds, then apply field overrides -> applies hp=77 while structural child remains counted.
      await view.evaluate(`(() => {
        if (!document.querySelector('[data-prefab-overrides-popover]')) {
          document.querySelector('#inspector-wrap [data-prefab-overrides-bar] button').click();
        }
      })()`);
      await waitFor(
        `Boolean(document.querySelector('[data-prefab-overrides-popover]'))`,
        "overrides popover opened",
      );
      const popoverBounds = (await view.evaluate(`(() => {
        const r = document.querySelector('[data-prefab-overrides-popover]').getBoundingClientRect();
        return { left: r.left, right: r.right, vw: window.innerWidth };
      })()`)) as { left: number; right: number; vw: number };
      expect(popoverBounds.left).toBeGreaterThanOrEqual(0);
      expect(popoverBounds.right).toBeLessThanOrEqual(popoverBounds.vw);

      // A-16: Per-field Revert inside popover reverts only the overridden field while keeping added child, then re-overriding + per-field Apply pushes it to prefab.
      await view.evaluate(`(() => {
        const row = document.querySelector('[data-prefab-override-row="LinkTarget.hp"]');
        row.querySelector(${JSON.stringify(`button[aria-label=${JSON.stringify(t.components.revert)}]`)}).click();
      })()`);
      await waitFor(
        `document.querySelector('#inspector-wrap [data-prefab-overrides-bar]')?.textContent?.includes(${JSON.stringify(panelsUxText.inspector.overridesCount(1))})`,
        "per-field revert cleared LinkTarget.hp leaving added child",
      );
      await view.evaluate(
        `window.__testApi.runCommand("component.set", { file: "scenes/main.scene", entity: "slime-1/body", component: "LinkTarget", fields: { hp: 77 } })`,
      );
      await waitFor(
        `document.querySelector('#inspector-wrap [data-prefab-overrides-bar]')?.textContent?.includes(${JSON.stringify(panelsUxText.inspector.overridesCount(2))})`,
        "re-applied hp=77 override before per-field apply",
      );
      await view.evaluate(`(() => {
        if (!document.querySelector('[data-prefab-overrides-popover]')) {
          document.querySelector('#inspector-wrap [data-prefab-overrides-bar] button').click();
        }
      })()`);
      await waitFor(
        `Boolean(document.querySelector('[data-prefab-override-row="LinkTarget.hp"]'))`,
        "popover reopened for per-field apply",
      );
      await view.evaluate(`(() => {
        const row = document.querySelector('[data-prefab-override-row="LinkTarget.hp"]');
        const btns = [...row.querySelectorAll('button')];
        btns.at(-1).click();
      })()`);
      const confirmApply = `[...document.querySelectorAll('[role="dialog"] button')].find(button => button.textContent === "Apply to prefab")`;
      await waitFor(confirmApply, "per-field apply opens an impact preview");
      expect(await view.evaluate(`window.__testApi.getPrefabHp()`)).toBe(50);
      await view.evaluate(`${confirmApply}.click()`);
      await waitFor(`window.__testApi.getPrefabHp() === 77`, "per-field apply updated prefab hp");
      await waitFor(
        `document.querySelector('#inspector-wrap [data-prefab-overrides-bar]')?.textContent?.includes(${JSON.stringify(panelsUxText.inspector.overridesCount(1))})`,
        "added child still counted",
      );

      // Revert All inside popover removes the added child entity completely.
      await waitFor(
        `!document.querySelector('[data-prefab-overrides-popover]')`,
        "previous overrides popover finished closing after apply",
      );
      await view.evaluate(
        `document.querySelector('#inspector-wrap [data-prefab-overrides-bar] button').click()`,
      );
      await waitFor(
        `Boolean([...document.querySelectorAll('[data-prefab-overrides-popover] button')].find((b) => b.textContent === ${JSON.stringify(panelsUxText.inspector.revertAll)}))`,
        "revertAll button in popover",
      );
      await view.evaluate(`(() => {
        [...document.querySelectorAll('[data-prefab-overrides-popover] button')].find((b) => b.textContent === ${JSON.stringify(panelsUxText.inspector.revertAll)}).click();
      })()`);
      await waitFor(
        `!document.querySelector('#inspector-wrap [data-prefab-overrides-bar]')`,
        "added child reverted and summary cleared",
      );
      expect(
        await view.evaluate(`window.__testApi.getSourceRaw().entities["slime-1"]?.added`),
      ).toBeUndefined();
    } finally {
      view.close();
      server.stop(true);
    }
  });

  test("Browser: Assets uses exact column jump, separates blocked vs eligible Safe Delete, deletes empty dirs via rmdir, and edits JSONC takten.json cleanly", async () => {
    const server = startBrowserServer();
    const { view, waitFor } = await openUxView(String(server.url));
    try {
      await view.evaluate(`window.__testApi.reset()`);
      await waitFor(
        `Boolean(document.querySelector('#assets-wrap [role="treeitem"][title="public/assets/slime.png"]'))`,
        "assets rendered",
      );

      // 1. Code usage click passes exact non-column-1 offset (`column: 16`).
      await view.evaluate(`(() => {
        document.querySelector('#assets-wrap [role="treeitem"][title="public/assets/slime.png"]').click();
      })()`);
      await waitFor(
        `Boolean(document.querySelector('#assets-wrap button[aria-label^="src/hero.ts:12"]'))`,
        "code usage button",
      );
      await view.evaluate(`(() => {
        document.querySelector('#assets-wrap button[aria-label^="src/hero.ts:12"]').click();
      })()`);
      expect(await view.evaluate(`window.__testApi.getCodeOpens()`)).toEqual([
        { file: "src/hero.ts", line: 12, column: 16 },
      ]);

      // 2. Safe Delete with referenced `slime.png` + unreferenced `unused.png`:
      // Dialog groups hit under `slime.png` and offers deleting ONLY the 1 unreferenced item (`Delete Unreferenced (1)`).
      await view.evaluate(`(() => {
        document.querySelector('#assets-wrap [role="treeitem"][title="public/assets/unused.png"]')
          .dispatchEvent(new MouseEvent("click", { metaKey: true, ctrlKey: true, bubbles: true }));
      })()`);
      await waitFor(
        `document.querySelector('#assets-wrap [role="treeitem"][title="public/assets/unused.png"]')?.getAttribute("aria-selected") === "true"`,
        "unused.png selected alongside slime.png",
      );
      await view.evaluate(`(() => {
        document.querySelector('#assets-wrap [role="tree"]')?.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true }));
      })()`);
      await waitFor(`Boolean(document.querySelector('[role="dialog"]'))`, "safe delete dialog");
      const dlgText = (await view.evaluate(
        `document.querySelector('[role="dialog"]').textContent`,
      )) as string;
      expect(dlgText).toContain("public/assets/slime.png");
      expect(dlgText).toContain("src/hero.ts:12:16");
      expect(dlgText).toContain("Delete Unreferenced (1)");

      await view.evaluate(`(() => {
        [...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === "Delete Unreferenced (1)").click();
      })()`);
      await waitFor(
        `!window.__testApi.getAssets().includes("unused.png")`,
        "unused.png deleted via real asset.delete",
      );
      expect(await view.evaluate(`window.__testApi.getAssets()`)).toContain("slime.png");

      // 3. Empty folder loaded from `/_editor/code/tree` is deleted via `/_editor/code/rmdir` (NEVER `/_editor/code/delete`).
      await waitFor(
        `Boolean(document.querySelector('#assets-wrap [role="treeitem"][title="public/assets/empty-dir"]'))`,
        "empty-dir listed from code/tree",
      );
      await view.evaluate(`(() => {
        document.querySelector('#assets-wrap [role="treeitem"][title="public/assets/empty-dir"]').click();
      })()`);
      await waitFor(
        `document.querySelector('#assets-wrap [role="treeitem"][title="public/assets/empty-dir"]')?.getAttribute("aria-selected") === "true"`,
        "empty-dir selected",
      );
      await view.evaluate(`(() => {
        document.querySelector('#assets-wrap [role="tree"]')?.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true }));
      })()`);
      await waitFor(
        `window.__testApi.getRmdirCalls().includes("public/assets/empty-dir")`,
        "rmdir called for empty folder",
      );
      expect(await view.evaluate(`window.__testApi.getDeleteCalls()`)).toEqual([]);

      // 4. Right-clicking NON-last selected `slime.png` (selected FIRST before `props`) creates folder under `public/assets`, NOT `props`.
      await view.evaluate(`(() => {
        document.querySelector('#assets-wrap [role="treeitem"][title="public/assets/slime.png"]').click();
        const props = document.querySelector('#assets-wrap [role="treeitem"][title="public/assets/props"]');
        props.dispatchEvent(new MouseEvent("click", { metaKey: true, ctrlKey: true, bubbles: true }));
      })()`);
      await view.evaluate(`(() => {
        const slime = document.querySelector('#assets-wrap [role="treeitem"][title="public/assets/slime.png"]');
        slime.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 40, clientY: 40 }));
      })()`);
      await waitFor(
        `Boolean([...document.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent.includes("New Folder")))`,
        "assets context menu new folder item",
      );
      await view.evaluate(`(() => {
        [...document.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent.includes("New Folder")).click();
      })()`);
      await waitFor(
        `Boolean(document.querySelector('[role="dialog"] input'))`,
        "new folder dialog input",
      );
      await view.evaluate(`(() => {
        const input = document.querySelector('[role="dialog"] input');
        const proto = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
        proto.set.call(input, "sub");
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
      })()`);
      await waitFor(
        `Boolean([...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === "Create" && !b.disabled))`,
        "create folder button enabled",
      );
      await view.evaluate(`(() => {
        [...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === "Create").click();
      })()`);
      await waitFor(
        `window.__testApi.getCreateCalls().length === 1`,
        "code/create sent exact target path",
      );
      expect(await view.evaluate(`window.__testApi.getCreateCalls()`)).toEqual([
        { path: "public/assets/sub", kind: "dir" },
      ]);

      // 5. `Set as Entry Scene` preserves JSONC comments and notifies deferred activation without mutating `editor.project.startScene`.
      await view.evaluate(`window.__testApi.setUnsaved(["scenes/main.scene"])`);
      await view.evaluate(`(() => {
        const homeBtn = [...document.querySelectorAll('#assets-wrap button')].find((b) => b.textContent === "Project");
        homeBtn.click();
      })()`);
      await waitFor(
        `Boolean(document.querySelector('#assets-wrap [role="treeitem"][title="scenes"]'))`,
        "scenes folder shown under root",
      );
      await view.evaluate(`(() => {
        document.querySelector('#assets-wrap [role="treeitem"][title="scenes"] span').click();
      })()`);
      await waitFor(
        `Boolean(document.querySelector('#assets-wrap [role="treeitem"][title="scenes/second.scene"]'))`,
        "second.scene shown",
      );
      await view.evaluate(`(() => {
        const row = document.querySelector('#assets-wrap [role="treeitem"][title="scenes/second.scene"]');
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 50, clientY: 50 }));
      })()`);
      await waitFor(
        `Boolean([...document.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent.includes("Set as Entry Scene")))`,
        "set start scene menu item",
      );
      await view.evaluate(`(() => {
        [...document.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent.includes("Set as Entry Scene")).click();
      })()`);
      await waitFor(`window.__testApi.getSavedTakten().length === 1`, "takten.json saved");
      const saved = (await view.evaluate(`window.__testApi.getSavedTakten()[0]`)) as {
        text: string;
        baseHash: string;
      };
      expect(saved.baseHash).toBe("h1");
      expect(saved.text).toContain("// comment preserved");
      expect(saved.text).toContain('"startScene": "scenes/second.scene"');
      // Deferred because of unsaved edits: `editor.project.startScene` does NOT jump ahead of the server!
      expect(await view.evaluate(`window.__testApi.getStartScene()`)).toBe("scenes/main.scene");
      expect(
        ((await view.evaluate(`window.__testApi.getNotices()`)) as string[]).some((n) =>
          n.includes("save pending edits to apply"),
        ),
      ).toBe(true);

      // 6. Creating an empty folder under `scenes` stays indexed across refreshes (matching directory scope).
      await view.evaluate(`(() => {
        const row = document.querySelector('#assets-wrap [role="treeitem"][title="scenes"]');
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 50, clientY: 50 }));
      })()`);
      await waitFor(
        `Boolean([...document.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent.includes("New Folder")))`,
        "scenes context menu new folder",
      );
      await view.evaluate(`(() => {
        [...document.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent.includes("New Folder")).click();
      })()`);
      await waitFor(
        `Boolean(document.querySelector('[role="dialog"] input'))`,
        "scenes new folder dialog",
      );
      await view.evaluate(`(() => {
        const input = document.querySelector('[role="dialog"] input');
        const proto = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
        proto.set.call(input, "levels");
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
      })()`);
      await waitFor(
        `Boolean([...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === "Create" && !b.disabled))`,
        "scenes create button enabled",
      );
      await view.evaluate(`(() => {
        [...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === "Create").click();
      })()`);
      await waitFor(
        `Boolean(document.querySelector('#assets-wrap [role="treeitem"][title="scenes/levels"]'))`,
        "scenes/levels kept after refreshDirectories",
      );

      // 7. Creating `src` from project root is blocked inside NewFolderDialog before calling `/_editor/code/create`.
      const countBeforeInvalidCreate = (await view.evaluate(
        `window.__testApi.getCreateCalls().length`,
      )) as number;
      await view.evaluate(`(() => {
        const homeBtn = [...document.querySelectorAll('#assets-wrap button')].find((b) => b.textContent === "Project");
        homeBtn.click();
      })()`);
      await waitFor(
        `Boolean(document.querySelector('#assets-wrap [role="treeitem"][title="scenes"]'))`,
        "back at project root",
      );
      await view.evaluate(`(() => {
        const tree = document.querySelector('#assets-wrap [role="tree"]');
        tree.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 40, clientY: 40 }));
      })()`);
      await waitFor(
        `Boolean([...document.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent.includes("New Folder")))`,
        "root blank context menu new folder",
      );
      await view.evaluate(`(() => {
        [...document.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent.includes("New Folder")).click();
      })()`);
      await waitFor(
        `Boolean(document.querySelector('[role="dialog"] input'))`,
        "root new folder dialog",
      );
      await view.evaluate(`(() => {
        const input = document.querySelector('[role="dialog"] input');
        const proto = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
        proto.set.call(input, "src");
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
      })()`);
      await waitFor(
        `Boolean([...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === "Create" && !b.disabled))`,
        "root create button enabled",
      );
      await view.evaluate(`(() => {
        [...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === "Create").click();
      })()`);
      await waitFor(
        `Boolean(document.querySelector('[role="dialog"] [role="alert"]'))`,
        "scope error alert rendered for src",
      );
      expect(await view.evaluate(`window.__testApi.getCreateCalls().length`)).toBe(
        countBeforeInvalidCreate,
      );
      await view.evaluate(`(() => {
        [...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === "Cancel")?.click();
      })()`);

      // 8. Dropping mixed visible empty folder (`public/assets/sub`) + asset (`public/assets/slime.png`) onto `public/assets/props`
      // rejects upfront BEFORE `/_editor/assetUses`, `/_editor/code/rename`, `/_editor/code/tree` refresh, or `asset.rename`.
      await view.evaluate(`(() => {
        document.querySelector('#assets-wrap [role="treeitem"][title="public"]')
          ?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      })()`);
      await waitFor(
        `Boolean(document.querySelector('#assets-wrap [role="treeitem"][title="public/assets"]'))`,
        "public/assets folder shown under public",
      );
      await view.evaluate(`(() => {
        document.querySelector('#assets-wrap [role="treeitem"][title="public/assets"]')
          ?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      })()`);
      await waitFor(
        `Boolean(document.querySelector('#assets-wrap [role="treeitem"][title="public/assets/sub"]'))`,
        "visible empty folder sub inside assets root",
      );
      await view.evaluate(`(() => {
        document.querySelector('#assets-wrap [role="treeitem"][title="public/assets/sub"]').click();
        const slime = document.querySelector('#assets-wrap [role="treeitem"][title="public/assets/slime.png"]');
        slime.dispatchEvent(new MouseEvent("click", { metaKey: true, ctrlKey: true, bubbles: true }));
      })()`);
      await waitFor(
        `document.querySelector('#assets-wrap [role="treeitem"][title="public/assets/slime.png"]')?.getAttribute("aria-selected") === "true" && document.querySelector('#assets-wrap [role="treeitem"][title="public/assets/sub"]')?.getAttribute("aria-selected") === "true"`,
        "mixed empty folder and asset selected",
      );
      const beforeMixedDrop = (await view.evaluate(`({
        uses: window.__testApi.getAssetUsesCalls(),
        codeRename: window.__testApi.getCodeRenameCalls().length,
        codeTree: window.__testApi.getCodeTreeCalls(),
        assetRename: window.__testApi.getAssetRenameCalls(),
        notices: window.__testApi.getNotices().length,
      })`)) as {
        uses: number;
        codeRename: number;
        codeTree: number;
        assetRename: number;
        notices: number;
      };
      await view.evaluate(`(() => {
        const slime = document.querySelector('#assets-wrap [role="treeitem"][title="public/assets/slime.png"]');
        const props = document.querySelector('#assets-wrap [role="treeitem"][title="public/assets/props"]');
        const dt = new DataTransfer();
        slime.dispatchEvent(new DragEvent("dragstart", { dataTransfer: dt, bubbles: true }));
        props.dispatchEvent(new DragEvent("dragover", { dataTransfer: dt, bubbles: true, cancelable: true }));
        props.dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }));
        slime.dispatchEvent(new DragEvent("dragend", { dataTransfer: dt, bubbles: true }));
      })()`);
      await waitFor(
        `window.__testApi.getNotices().slice(${beforeMixedDrop.notices}).some((n) => n.includes("Cannot move empty folders and asset files together"))`,
        "mixed-move error notice surfaced",
      );
      const afterMixedDrop = (await view.evaluate(`({
        uses: window.__testApi.getAssetUsesCalls(),
        codeRename: window.__testApi.getCodeRenameCalls().length,
        codeTree: window.__testApi.getCodeTreeCalls(),
        assetRename: window.__testApi.getAssetRenameCalls(),
      })`)) as {
        uses: number;
        codeRename: number;
        codeTree: number;
        assetRename: number;
      };
      expect(afterMixedDrop).toEqual({
        uses: beforeMixedDrop.uses,
        codeRename: beforeMixedDrop.codeRename,
        codeTree: beforeMixedDrop.codeTree,
        assetRename: beforeMixedDrop.assetRename,
      });
    } finally {
      view.close();
      server.stop(true);
    }
  });
});
