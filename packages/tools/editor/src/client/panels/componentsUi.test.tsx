import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { defineComponent, f32 } from "@takten/ecs";
import { authoring as animationAuthoring } from "@takten/animation/authoring";
import { authoring as renderAuthoring } from "@takten/render/authoring";
import { ComponentRegistry, defineAuthoring, definePreset } from "@takten/scene";
import { authoring as spriteAuthoring } from "@takten/sprite/authoring";
import { authoring as textAuthoring } from "@takten/text/authoring";
import { authoring as transformAuthoring } from "@takten/transform/authoring";
import { Transform2D } from "@takten/transform";
import { openWebView } from "@takten/tools-host";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { editorStyles } from "../../styles";
import { compileEditorTestModule, EDITOR_TEST_BUILD_TIMEOUT_MS } from "../../ui/testBundle";
import type { AssetsPanel as AssetsPanelType } from "../../plugins/assets/panel";
import type { groupedComponents as GroupedComponentsType } from "../componentGroups";
import type { EditorService } from "../editor";
import type { fieldLines as FieldLinesType } from "../fieldLines";
import type { EditorProvider as EditorProviderType } from "../hooks";
import { t } from "../messages";
import { panelsUxText } from "../messages/panelsUx";
import { Store } from "../store";
import type { ComponentsPanel as ComponentsPanelType } from "./components";

setDefaultTimeout(60_000);

interface CompiledMods {
  readonly ComponentsPanel: typeof ComponentsPanelType;
  readonly AssetsPanel: typeof AssetsPanelType;
  readonly EditorProvider: typeof EditorProviderType;
  readonly groupedComponents: typeof GroupedComponentsType;
  readonly fieldLines: typeof FieldLinesType;
  readonly css: string;
}

let mods: CompiledMods;

const HeroTag = defineComponent("HeroTag", {
  hp: f32(100),
  secret: f32(0, { authoring: { hidden: true } }),
  hits: f32(0, { authoring: { role: "state" } }),
  total: f32(0, { authoring: { role: "derived" } }),
});
const SizeDemo = defineComponent("SizeDemo", {
  displayWidth: f32(64),
  displayHeight: f32(32),
  halfWidth: f32(16),
  halfHeight: f32(16),
});

const projectAuthoring = defineAuthoring({
  components: [
    [HeroTag, { title: { en: "Hero" } }],
    [
      SizeDemo,
      {
        title: { en: "Size Demo" },
        fields: {
          displayWidth: { title: { en: "Display width" }, unit: "px" },
          displayHeight: { title: { en: "Display height" }, unit: "px" },
          halfWidth: { title: { en: "Half width" }, unit: "px" },
          halfHeight: { title: { en: "Half height" }, unit: "px" },
        },
      },
    ],
  ],
  presets: [
    definePreset({
      id: "game/hero",
      title: { en: "Hero Preset" },
      category: "game",
      components: [
        [Transform2D, {}],
        [HeroTag, { hp: 100 }],
      ],
    }),
  ],
});

const testRegistry = new ComponentRegistry({ names: { layer: ["ground"] } }).use(
  transformAuthoring,
  spriteAuthoring,
  textAuthoring,
  animationAuthoring,
  projectAuthoring,
);

beforeAll(async () => {
  const clientDir = join(import.meta.dir, "..");
  const { mods: imported, css } = await compileEditorTestModule<Omit<CompiledMods, "css">>({
    resolveFrom: clientDir,
    code: `
export { ComponentsPanel } from ${JSON.stringify(join(clientDir, "panels", "components.tsx"))};
export { AssetsPanel } from ${JSON.stringify(join(clientDir, "..", "plugins", "assets", "panel.tsx"))};
export { EditorProvider } from ${JSON.stringify(join(clientDir, "hooks.ts"))};
export { groupedComponents } from ${JSON.stringify(join(clientDir, "componentGroups.ts"))};
export { fieldLines } from ${JSON.stringify(join(clientDir, "fieldLines.ts"))};
`,
  });
  mods = { ...imported, css };
}, EDITOR_TEST_BUILD_TIMEOUT_MS);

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

function makeEditorWithEntity(extra?: {
  readonly components?: Record<string, Record<string, unknown>>;
}): EditorService {
  const noopStore = new Store<Record<string, unknown>>({});
  const components = extra?.components ?? {
    Sprite: { texture: "rooms/f9-gullet-rim.webp" },
    HeroTag: { hp: 120 },
  };
  const docSource = {
    kind: "scene" as const,
    entities: {
      "boss-spawn": {
        components,
      },
    },
  };
  const docResolved = {
    entities: new Map([
      [
        "boss-spawn",
        {
          id: "boss-spawn",
          name: "boss-spawn",
          parent: null,
          components: docSource.entities["boss-spawn"].components,
        },
      ],
    ]),
    instances: new Map(),
  };
  return {
    connection: new Store({
      connection: "open",
      documents: new Map([["scenes/main.scene", docSource]]),
      data: new Map(),
      assets: ["rooms/f9-gullet-rim.webp"],
      history: [],
      status: {
        conflicts: [],
        diskProblems: [],
        unsaved: [],
        canUndo: false,
        canRedo: false,
      },
      source: {},
      generatedFiles: [],
    }),
    ui: new Store({
      file: "scenes/main.scene",
      selection: ["boss-spawn"],
      propertySearch: "",
      folds: {},
      focus: null,
    }),
    running: new Store({ resolved: null, before: null }),
    extensions: new Store({
      panels: [],
      cards: new Map(),
      fileKinds: [
        {
          files: /\.(?:png|webp)$/i,
          asset: "texture",
          title: "Image",
          icon: "sprite",
          isPicture: true,
        },
        { files: ".scene", title: "Scene", icon: "scene" },
      ],
      icons: [],
      dataFiles: [],
      actions: [],
      fieldControls: [],
    }),
    contentMeta: new Store({ tables: {}, i18n: {} }),
    contentSnapshot: new Store({
      mainTables: {},
      runtimeTables: {},
      subpackages: {},
      subpackageTables: {},
      localePayloads: {},
    }),
    codeRefSnapshot: new Store({ current: null }),
    tasks: new Store({
      tasks: [],
      runningCount: 0,
      failedCount: 0,
      staleCount: 0,
      completedJobCount: 0,
    }),
    pose: new Store({ shown: null, values: {} }),
    view: new Store({ current: null }),
    marks: noopStore,
    focusedAsset: new Store({ current: null }),
    viewport: new Store({ grid: true, snap: true, lighting: true, gridSize: 16, tool: "select" }),
    project: { assetsFolder: "public/assets/", generatedFiles: [] },
    registry: testRegistry,
    document: {
      kind: "ok",
      file: "scenes/main.scene",
      source: docSource,
      resolved: docResolved,
      live: false,
    },
    allDataKinds: [],
    problemsOf: () => [],
    assetNames: () => new Set(["rooms/f9-gullet-rim.webp"]),
    assetFileOf: (path: string) => `public/assets/${path}`,
    assetPathOf: (file: string) =>
      file.startsWith("public/assets/") ? file.slice("public/assets/".length) : null,
    assetUrl: (path: string) => `/_assets/${path}`,
    kindOf: (file: string) => {
      if (file.endsWith(".scene")) return { files: ".scene", title: "Scene", icon: "scene" };
      if (file.endsWith(".webp"))
        return {
          files: /\.(?:png|webp)$/i,
          asset: "texture",
          title: "Image",
          icon: "sprite",
          isPicture: true,
        };
      return undefined;
    },
    canOpen: (file: string) => file.endsWith(".scene"),
    iconOf: () => "entity",
    iconOfComponent: () => "components",
    lockOf: () => null,
    itemNames: () => null,
    wantedPose: null,
    activePose: null,
    service: { post: async () => ({ component: "", definition: null, fieldTypes: {} }) },
  } as unknown as EditorService;
}

describe("Track C Inspector & Assets UI", () => {
  test("groupedComponents distinguishes project-defined components from engine built-ins even when used in a custom game/hero preset", () => {
    const { groupedComponents } = mods;
    const grouped = groupedComponents(testRegistry, testRegistry.list());
    const hero = grouped.find((c) => c.type.name === "HeroTag");
    const sizeDemo = grouped.find((c) => c.type.name === "SizeDemo");
    const sprite = grouped.find((c) => c.type.name === "Sprite");
    const transform = grouped.find((c) => c.type.name === "Transform2D");
    const text = grouped.find((c) => c.type.name === "Text2D");

    expect(hero?.source).toBe("project");
    expect(sizeDemo?.source).toBe("project");
    expect(sizeDemo?.group).toBe("Project");
    expect(sprite?.source).toBe("builtin");
    expect(sprite?.group).toBe("Sprites");
    expect(transform?.source).toBe("builtin");
    expect(transform?.group).toBe("Basic");
    expect(text?.source).toBe("builtin");
    expect(text?.group).toBe("Text");

    // Authoritative provenance: engine authoring packages without presets still classify as builtin.
    const bareEngineRegistry = new ComponentRegistry({ names: { layer: ["ground"] } }).use(
      renderAuthoring,
    );
    const bare = groupedComponents(bareEngineRegistry, bareEngineRegistry.list());
    expect(bare.every((entry) => entry.source === "builtin")).toBe(true);
    expect(bare.find((entry) => entry.type.name === "Material")?.group).toBe("Basic");

    // A custom project-defined component named `Sprite` (with its own `hp` field, without importing engine Sprite)
    // MUST classify as `project`, never inferred as `builtin` from its name string.
    const CustomSprite = defineComponent("Sprite", { hp: f32(50) });
    const customSpriteRegistry = new ComponentRegistry().register(CustomSprite, {
      title: { en: "Custom Sprite" },
    });
    const customGrouped = groupedComponents(customSpriteRegistry, customSpriteRegistry.list());
    expect(customGrouped).toHaveLength(1);
    expect(customGrouped[0]?.source).toBe("project");
    expect(customGrouped[0]?.group).toBe("Project");

    const authoredCustomSpriteRegistry = new ComponentRegistry().use(
      defineAuthoring({ components: [[CustomSprite, { title: { en: "Custom Sprite" } }]] }),
    );
    const authoredGrouped = groupedComponents(
      authoredCustomSpriteRegistry,
      authoredCustomSpriteRegistry.list(),
    );
    expect(authoredGrouped[0]?.source).toBe("project");
    expect(authoredGrouped[0]?.group).toBe("Project");
  });

  test("the ordinary Inspector omits hidden and owned fields that remain inspectable in play", () => {
    const { ComponentsPanel, EditorProvider } = mods;
    const editor = makeEditorWithEntity({ components: { HeroTag: { hp: 12 } } });
    const render = () =>
      renderToStaticMarkup(
        createElement(EditorProvider, { value: editor }, createElement(ComponentsPanel)),
      );
    const source = render();
    expect(source).toContain('data-field-row="HeroTag.hp"');
    for (const key of ["secret", "hits", "total"])
      expect(source).not.toContain(`data-field-row="HeroTag.${key}"`);
    Object.assign(editor.document, { live: true });
    const live = render();
    for (const key of ["secret", "hits", "total"])
      expect(live).toContain(`data-field-row="HeroTag.${key}"`);
    expect(live).toContain("system-owned state");
    expect(live).toContain("derived value");
  });

  test("fieldLines collapses size-pair labels into compact names like Display size", () => {
    const { fieldLines } = mods;
    const lines = fieldLines(testRegistry.get("SizeDemo")!);
    expect(lines.map((l) => l.label)).toEqual(["Display size", "Half size"]);
  });

  test("ComponentsPanel separates entity bar from toolbar, exposes header buttons directly, guards Reveal by file kind/existence, reserves definition slot, and drops scrollbarGutter asymmetry", () => {
    const { ComponentsPanel, EditorProvider, css } = mods;
    const editor = makeEditorWithEntity({
      components: {
        Sprite: { texture: "rooms/f9-gullet-rim.webp" },
        Text2D: { text: "Hello World" },
        AnimationPart: { id: "arm" },
        HeroTag: { hp: 120 },
      },
    });
    const html = renderToStaticMarkup(
      createElement(EditorProvider, { value: editor }, createElement(ComponentsPanel)),
    );

    // 34px entity identity bar + 36px PanelToolbar
    expect(html).toContain("<h3");
    expect(html).toContain("boss-spawn");
    expect(html).toContain('placeholder="Search properties…"');

    // Frequent actions exposed directly on component headers (not hidden behind `...` menu)
    expect(html).toContain('aria-label="Find Code Usages"');
    expect(html).toContain('aria-label="Remove Component"');
    expect(html).toContain("data-definition-placeholder");
    expect(html).not.toContain("More Actions");

    // Reveal action only appears for real file-backed existing assets, NEVER for Text2D.text (`string`) or AnimationPart.id (`part`).
    expect(html).toContain('aria-label="Locate rooms/f9-gullet-rim.webp in Assets"');
    expect(html).not.toContain('aria-label="Locate Hello World in Assets"');
    expect(html).not.toContain('aria-label="Open Hello World"');
    expect(html).not.toContain('aria-label="Locate arm in Assets"');

    // Missing texture file also does NOT get a broken Reveal action.
    const missingEditor = makeEditorWithEntity({
      components: { Sprite: { texture: "deleted/missing.png" } },
    });
    const missingHtml = renderToStaticMarkup(
      createElement(EditorProvider, { value: missingEditor }, createElement(ComponentsPanel)),
    );
    expect(missingHtml).not.toContain('aria-label="Locate deleted/missing.png in Assets"');

    // Generous 48x48 texture preview rendered on closed AssetField trigger card with full filename and metadata
    expect(html).toContain("data-picture-preview");
    expect(html).toContain('src="/_assets/rooms/f9-gullet-rim.webp"');
    expect(html).toContain(">f9-gullet-rim.webp<");
    expect(html).toContain(">rooms<");
    expect(html).toContain('aria-label="Clear Asset"');

    // Empty texture state still renders a clean picture preview card without clear button
    const emptyTexEditor = makeEditorWithEntity({
      components: { Sprite: { texture: "" } },
    });
    const emptyTexHtml = renderToStaticMarkup(
      createElement(EditorProvider, { value: emptyTexEditor }, createElement(ComponentsPanel)),
    );
    expect(emptyTexHtml).toContain("data-picture-preview");
    expect(emptyTexHtml).toContain(panelsUxText.inspector.pickOrDropImage);
    expect(emptyTexHtml).not.toContain(`aria-label=${JSON.stringify(t.components.clearAsset)}`);

    // Read-only empty texture suppresses interactive pick/drop hint
    const readOnlyEmptyEditor = {
      ...emptyTexEditor,
      document: { ...emptyTexEditor.document, live: true },
    } as unknown as EditorService;
    const readOnlyEmptyHtml = renderToStaticMarkup(
      createElement(EditorProvider, { value: readOnlyEmptyEditor }, createElement(ComponentsPanel)),
    );
    expect(readOnlyEmptyHtml).toContain("data-picture-preview");
    expect(readOnlyEmptyHtml).not.toContain(panelsUxText.inspector.pickOrDropImage);

    // Body scroll container omits ScrollFade top mask and does not reserve asymmetric scrollbar-gutter: stable
    const bodyMatch = html.match(/data-inspector-body="" class="([^"]+)"/);
    expect(bodyMatch).not.toBeNull();
    const bodyCss = cssRulesForClasses(css, bodyMatch![1]!);
    expect(bodyCss).not.toContain("scrollbar-gutter:stable");
    expect(html).not.toContain('data-scroll-fade=""');
  });

  test("AssetsPanel renders ARIA tree semantics in tree mode and avoids top scroll-fade masking", () => {
    const { AssetsPanel, EditorProvider } = mods;
    const editor = makeEditorWithEntity();
    const html = renderToStaticMarkup(
      createElement(EditorProvider, { value: editor }, createElement(AssetsPanel)),
    );

    expect(html).toContain('placeholder="Search assets…"');
    expect(html).toContain('aria-label="Tree View"');
    expect(html).toContain('aria-label="Grid View"');
    expect(html).toContain("All Types");
    expect(html).toContain('role="tree"');
    expect(html).toContain('role="treeitem"');
    expect(html).toContain('aria-level="1"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain("data-scroll-fade");
  });

  test("Browser interaction: Inspector reserves definition button space without title shift, and AssetsPanel filters kinds from root and renders divider + breadcrumbs on selection", async () => {
    const clientDir = join(import.meta.dir, "..");
    const browserRoot = await mkdtemp(join(tmpdir(), "takten-components-ui-browser-"));
    const browserDir = join(browserRoot, "browser");
    const entry = join(browserRoot, "browser-entry.tsx");
    await Bun.write(
      entry,
      `
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { defineComponent, f32 } from "@takten/ecs";
import { ComponentRegistry, defineAuthoring } from "@takten/scene";
import { authoring as spriteAuthoring } from "@takten/sprite/authoring";
import { authoring as transformAuthoring } from "@takten/transform/authoring";
import { ComponentsPanel } from ${JSON.stringify(join(clientDir, "panels", "components.tsx"))};
import { AssetsPanel } from ${JSON.stringify(join(clientDir, "..", "plugins", "assets", "panel.tsx"))};
import { ClipFields } from ${JSON.stringify(join(clientDir, "..", "plugins", "animation", "keyFields.tsx"))};
import { FileRow } from ${JSON.stringify(join(clientDir, "..", "plugins", "particles", "fields.tsx"))};
import { EditorProvider } from ${JSON.stringify(join(clientDir, "hooks.ts"))};
import { applyTheme, FieldList, IconButton, TooltipProvider } from ${JSON.stringify(join(clientDir, "..", "ui", "index.ts"))};
import { Store } from ${JSON.stringify(join(clientDir, "store.ts"))};

const HeroTag = defineComponent("HeroTag", {
  hp: f32(100),
  secret: f32(0, { authoring: { hidden: true } }),
  hits: f32(0, { authoring: { role: "state" } }),
  total: f32(0, { authoring: { role: "derived" } }),
});
const registry = new ComponentRegistry({ names: { layer: ["ground"] } }).use(
  transformAuthoring,
  spriteAuthoring,
  defineAuthoring({ components: [[HeroTag, { title: { en: "Hero tag component with a very long title" } }]] }),
);
const docSource = {
  kind: "scene",
  entities: {
    hero: { components: { HeroTag: { hp: 120 }, Sprite: { texture: "levels/chapter-03/underground/caverns/f9-gullet-rim.webp" } } },
  },
};
const docResolved = {
  entities: new Map([["hero", { id: "hero", name: "hero", parent: null, components: docSource.entities.hero.components }]]),
  instances: new Map(),
};
let resolveDef;
const defPromise = new Promise((r) => { resolveDef = r; });
const editor = {
  connection: new Store({
    connection: "open",
    documents: new Map([["scenes/main.scene", docSource]]),
    data: new Map(),
    assets: ["rooms/a.webp", "rooms/b.webp", "rooms/c.webp", "rooms/f9-gullet-rim.webp"],
    history: [],
    status: { conflicts: [], diskProblems: [], unsaved: [], canUndo: false, canRedo: false },
    source: {},
    generatedFiles: [],
  }),
  ui: new Store({ file: "scenes/main.scene", selection: ["hero"], propertySearch: "", folds: {}, focus: null }),
  running: new Store({ resolved: null, before: null }),
  extensions: new Store({
    panels: [],
    cards: new Map(),
    fileKinds: [
      { files: /\\.(?:png|webp)$/i, asset: "texture", title: "Image", icon: "sprite", isPicture: true },
      { files: ".scene", title: "Scene", icon: "scene" },
    ],
    icons: [],
    dataFiles: [],
    actions: [],
    fieldControls: [],
  }),
  contentMeta: new Store({ tables: {}, i18n: {} }),
  contentSnapshot: new Store({ mainTables: {}, runtimeTables: {}, subpackages: {}, subpackageTables: {}, localePayloads: {} }),
  codeRefSnapshot: new Store({ current: null }),
  tasks: new Store({ tasks: [], runningCount: 0, failedCount: 0, staleCount: 0, completedJobCount: 0 }),
  pose: new Store({ shown: null, values: {} }),
  view: new Store({ current: null }),
  marks: new Store({}),
  focusedAsset: new Store({ current: null }),
  viewport: new Store({ grid: true, snap: true, lighting: true, gridSize: 16, tool: "select" }),
  project: { assetsFolder: "public/assets/", generatedFiles: [] },
  registry,
  document: { kind: "ok", file: "scenes/main.scene", source: docSource, resolved: docResolved, live: false },
  allDataKinds: [],
  problemsOf: () => [],
  assetNames: () => new Set(["rooms/f9-gullet-rim.webp"]),
  assetFileOf: (p) => "public/assets/" + p,
  assetPathOf: (f) => (f.startsWith("public/assets/") ? f.slice("public/assets/".length) : null),
  assetUrl: (p) => "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  kindOf: (f) => {
    if (f.endsWith(".scene")) return { files: ".scene", title: "Scene", icon: "scene" };
    if (f.endsWith(".webp")) return { files: /\\.(?:png|webp)$/i, asset: "texture", title: "Image", icon: "sprite", isPicture: true };
    return undefined;
  },
  canOpen: (f) => f.endsWith(".scene"),
  iconOf: () => "entity",
  iconOfComponent: () => "components",
  lockOf: () => null,
  itemNames: () => null,
  wantedPose: null,
  activePose: null,
  service: {
    post: async (path, body) => {
      if (path === "/_editor/lsp/component" && body.component === "HeroTag") {
        return await defPromise;
      }
      if (path === "/_editor/asset-uses") return { places: [], lines: [] };
      if (path === "/_editor/asset-bytes") return { bytes: 64 };
      return { component: body?.component ?? "", definition: null, fieldTypes: {} };
    },
    get: async () => ({}),
  },
  attempt: (p) => p,
  report: () => {},
  open: () => {},
  showPanel: () => {},
  goTo: () => {},
};
window.__resolveHeroDef = () => resolveDef({
  component: "HeroTag",
  definition: { file: "src/hero.ts", line: 3, column: 1 },
  fieldTypes: {},
});
let activeExtListeners = 0;
const origExtSubscribe = editor.extensions.subscribe.bind(editor.extensions);
editor.extensions.subscribe = (fn) => {
  activeExtListeners += 1;
  const unsub = origExtSubscribe(fn);
  return () => {
    activeExtListeners -= 1;
    unsub();
  };
};
const clipDoc = {
  length: 0.4,
  tracks: { "Sprite.texture": { keys: { 0: "rooms/f9-gullet-rim.webp" } } },
  sounds: { hit: { keys: { 0: "hit.wav" } } },
};
const clipEditing = {
  editor,
  state: new Store({ keys: [{ section: "tracks", id: "Sprite.texture", time: 0 }] }),
  length: 0.4,
  stepDt: 1 / 60,
  dragKeys: () => null,
  dragLength: () => ({ update() {}, commit() {}, bail() {} }),
  typeOf: (at) => editor.registry.get(at.component)?.fields.get(at.field),
  set: () => {},
  drag: () => ({ update() {}, commit() {}, bail() {} }),
};
window.__setClipKeys = (keys) => clipEditing.state.set({ keys });
window.__getExtListenerCount = () => activeExtListeners;
window.__applyDensity = (density) => applyTheme("dark", density);
applyTheme("dark", "compact");
const rootEl = document.getElementById("root");
createRoot(rootEl).render(
  <EditorProvider value={editor}>
    <TooltipProvider>
      <div style={{ display: "grid", gridTemplateColumns: "220px 266px", height: "520px" }}>
        <div id="inspector-wrap" style={{ minWidth: 0, height: "520px", border: "1px solid #333" }}>
          <ComponentsPanel />
        </div>
        <div id="assets-wrap" style={{ minWidth: 0, height: "520px" }}>
          <AssetsPanel />
        </div>
      </div>
      <div id="particles-file-wrap" style={{ width: "260px", padding: "8px" }}>
        <FieldList>
          <FileRow
            asset="texture"
            label="Particle Sprite Texture"
            value="rooms/f9-gullet-rim.webp"
            actions={<IconButton small icon="reset" label="Reset particle texture" onClick={() => {}} />}
            onChange={() => {}}
          />
        </FieldList>
      </div>
      <div id="clip-fields-wrap" style={{ width: "260px", padding: "8px" }}>
        <ClipFields editing={clipEditing} doc={clipDoc} row={undefined} />
      </div>
    </TooltipProvider>
  </EditorProvider>
);
`,
    );
    const styles = editorStyles();
    const resolveWorkspace: import("bun").BunPlugin = {
      name: "resolve-browser-workspace",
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
      entrypoints: [entry],
      outdir: browserDir,
      naming: "bundle.js",
      target: "browser",
      plugins: [resolveWorkspace, styles.plugin],
    });
    if (!built.success) throw new Error(built.logs.map((l) => l.message).join("\n"));
    const bundleText = await Bun.file(join(browserDir, "bundle.js")).text();
    const resetCss = await Bun.file(join(clientDir, "..", "ui", "reset.css")).text();
    const bundleCss = await styles.css();
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/bundle.js") {
          return new Response(bundleText, { headers: { "content-type": "text/javascript" } });
        }
        return new Response(
          `<!doctype html><html><head><meta charset="utf-8"><style>${resetCss}\n${bundleCss}</style></head><body><div id="root"></div><script type="module" src="/bundle.js"></script></body></html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      },
    });
    const view = await openWebView({ width: 640, height: 600 });
    try {
      await view.navigate(`http://127.0.0.1:${server.port}/`);
      await view.evaluate(`new Promise((r) => {
        const tick = () => document.querySelector('#inspector-wrap [data-definition-placeholder]') ? r() : setTimeout(tick, 20);
        tick();
      })`);

      // Measure HeroTag title rect before LSP definition resolves
      const before = (await view.evaluate(`(() => {
        const sec = document.querySelector('#inspector-wrap section[aria-label="Hero tag component with a very long title"]');
        const titleSpan = sec.querySelector('button span[title*="HeroTag"]');
        const rect = titleSpan.getBoundingClientRect();
        return { width: rect.width, left: rect.left, right: rect.right, hasPlaceholder: !!sec.querySelector('[data-definition-placeholder]') };
      })()`)) as { width: number; left: number; right: number; hasPlaceholder: boolean };
      expect(before.hasPlaceholder).toBe(true);

      // Resolve LSP definition asynchronously -> button appears WITHOUT shifting the title
      await view.evaluate(`window.__resolveHeroDef()`);
      await view.evaluate(`new Promise((r) => {
        const tick = () => document.querySelector('#inspector-wrap button[aria-label="Go to Definition"]') ? r() : setTimeout(tick, 20);
        tick();
      })`);
      const after = (await view.evaluate(`(() => {
        const sec = document.querySelector('#inspector-wrap section[aria-label="Hero tag component with a very long title"]');
        const titleSpan = sec.querySelector('button span[title*="HeroTag"]');
        const rect = titleSpan.getBoundingClientRect();
        return { width: rect.width, left: rect.left, right: rect.right, hasBtn: !!sec.querySelector('button[aria-label="Go to Definition"]') };
      })()`)) as { width: number; left: number; right: number; hasBtn: boolean };
      expect(after.hasBtn).toBe(true);
      expect(after.width).toBe(before.width);
      expect(after.left).toBe(before.left);
      expect(after.right).toBe(before.right);

      // Verify Sprite.texture renders a generous 48x48 preview thumbnail, full leaf filename, and dimensions before deep folder path
      await view.evaluate(`new Promise((r) => {
        const tick = () => document.querySelector('#inspector-wrap [data-field-row="Sprite.texture"] [data-picture-preview]')?.textContent?.includes("1 × 1") ? r() : setTimeout(tick, 20);
        tick();
      })`);
      const texMetrics = (await view.evaluate(`(() => {
        const card = document.querySelector('#inspector-wrap [data-field-row="Sprite.texture"] [data-picture-preview]');
        const img = card?.querySelector('img');
        const imgRect = img?.getBoundingClientRect();
        const particlesWrap = document.querySelector('#particles-file-wrap');
        const pLabel = [...particlesWrap.querySelectorAll('span')].find((s) => s.textContent === "Particle Sprite Texture");
        const pCard = particlesWrap.querySelector('[data-picture-preview]');
        const pReset = particlesWrap.querySelector('button[aria-label="Reset particle texture"]');
        const lr = pLabel.getBoundingClientRect();
        const cr = pCard.getBoundingClientRect();
        const rr = pReset.getBoundingClientRect();
        return {
          hasCard: Boolean(card),
          imgWidth: imgRect?.width ?? 0,
          imgHeight: imgRect?.height ?? 0,
          text: card?.textContent ?? "",
          gapLabelToCard: cr.top - lr.bottom,
          resetOverlapsCard: rr.bottom > cr.top + 0.5,
          pLabelWidth: lr.width,
        };
      })()`)) as {
        hasCard: boolean;
        imgWidth: number;
        imgHeight: number;
        text: string;
        gapLabelToCard: number;
        resetOverlapsCard: boolean;
        pLabelWidth: number;
      };
      expect(texMetrics.hasCard).toBe(true);
      expect(texMetrics.imgWidth).toBe(48);
      expect(texMetrics.imgHeight).toBe(48);
      expect(texMetrics.text).toContain("f9-gullet-rim.webp");
      expect(texMetrics.text).toContain("1 × 1 · levels/chapter-03/");
      expect(texMetrics.gapLabelToCard).toBeGreaterThanOrEqual(2);
      expect(texMetrics.resetOverlapsCard).toBe(false);
      expect(texMetrics.pLabelWidth).toBeGreaterThan(100);

      // Verify ClipFields/PropertyFields switches tracks -> sounds -> tracks without conditional hook errors or leaking editor.extensions listeners
      const extBefore = (await view.evaluate(`window.__getExtListenerCount()`)) as number;
      await view.evaluate(`window.__setClipKeys([{ section: "sounds", id: "hit", time: 0 }])`);
      await view.evaluate(`new Promise((r) => {
        const tick = () => !document.querySelector('#clip-fields-wrap [data-picture-preview]') ? r() : setTimeout(tick, 20);
        tick();
      })`);
      const extOnSounds = (await view.evaluate(`window.__getExtListenerCount()`)) as number;
      await view.evaluate(
        `window.__setClipKeys([{ section: "tracks", id: "Sprite.texture", time: 0 }])`,
      );
      await view.evaluate(`new Promise((r) => {
        const tick = () => document.querySelector('#clip-fields-wrap [data-picture-preview]') ? r() : setTimeout(tick, 20);
        tick();
      })`);
      const extBackOnTracks = (await view.evaluate(`window.__getExtListenerCount()`)) as number;
      await view.evaluate(`window.__setClipKeys([{ section: "sounds", id: "hit", time: 0 }])`);
      await view.evaluate(`new Promise((r) => {
        const tick = () => !document.querySelector('#clip-fields-wrap [data-picture-preview]') ? r() : setTimeout(tick, 20);
        tick();
      })`);
      const extOnSecondSounds = (await view.evaluate(`window.__getExtListenerCount()`)) as number;
      await view.evaluate(
        `window.__setClipKeys([{ section: "tracks", id: "Sprite.texture", time: 0 }])`,
      );
      await view.evaluate(`new Promise((r) => {
        const tick = () => document.querySelector('#clip-fields-wrap [data-picture-preview]') ? r() : setTimeout(tick, 20);
        tick();
      })`);
      const extAfterRepeat = (await view.evaluate(`window.__getExtListenerCount()`)) as number;
      expect(extOnSecondSounds).toBe(extOnSounds);
      expect(extBackOnTracks).toBe(extBefore);
      expect(extAfterRepeat).toBe(extBefore);

      // AssetsPanel: initially at `public/assets`, manually expand `rooms`, then choose `Scene` kind filter -> surfaces `scenes/main.scene` from project root!
      await view.evaluate(`(() => {
        const roomsRow = document.querySelector('#assets-wrap [role="treeitem"][title="public/assets/rooms"]');
        roomsRow.querySelector('span').click();
      })()`);
      await view.evaluate(`new Promise((r) => {
        const tick = () => document.querySelector('#assets-wrap [role="treeitem"][title="public/assets/rooms/f9-gullet-rim.webp"]') ? r() : setTimeout(tick, 20);
        tick();
      })`);

      // Open kind Select and pick `Scene`
      await view.evaluate(`(() => {
        document.querySelector('#assets-wrap button[aria-label="Type"]').click();
      })()`);
      await view.evaluate(`new Promise((r) => {
        const tick = () => [...document.querySelectorAll('[role="option"]')].find((el) => el.textContent === "Scene") ? r() : setTimeout(tick, 20);
        tick();
      })`);
      await view.evaluate(`(() => {
        const opt = [...document.querySelectorAll('[role="option"]')].find((el) => el.textContent === "Scene");
        opt.click();
      })()`);
      await view.evaluate(`new Promise((r) => {
        const tick = () => document.querySelector('#assets-wrap [role="treeitem"][title="scenes/main.scene"]') ? r() : setTimeout(tick, 20);
        tick();
      })`);

      // Click scenes/main.scene -> Details + 1px divider + breadcrumb separators render
      await view.evaluate(`(() => {
        document.querySelector('#assets-wrap [role="treeitem"][title="scenes/main.scene"]').click();
      })()`);
      await view.evaluate(`new Promise((r) => {
        const tick = () => document.querySelector('#assets-wrap [data-assets-divider]') ? r() : setTimeout(tick, 20);
        tick();
      })`);

      const assetsFiltered = (await view.evaluate(`(() => {
        const divider = document.querySelector('#assets-wrap [data-assets-divider]');
        const nav = document.querySelector('#assets-wrap nav[aria-label="Folders"]');
        const seps = [...nav.querySelectorAll('span')].filter((el) => el.textContent === "/");
        const details = document.querySelector('#assets-wrap section[aria-label="main.scene"]');
        return {
          dividerHeight: divider.getBoundingClientRect().height,
          sepCount: seps.length,
          hasDetails: !!details,
          hasMainScene: !!document.querySelector('#assets-wrap [role="treeitem"][title="scenes/main.scene"]'),
        };
      })()`)) as {
        dividerHeight: number;
        sepCount: number;
        hasDetails: boolean;
        hasMainScene: boolean;
      };
      expect(assetsFiltered.dividerHeight).toBe(1);
      expect(assetsFiltered.sepCount).toBe(2);
      expect(assetsFiltered.hasDetails).toBe(true);
      expect(assetsFiltered.hasMainScene).toBe(true);

      // Clear kind filter back to `All Types` -> restores `public/assets` AND manual `rooms` expansion!
      await view.evaluate(`(() => {
        document.querySelector('#assets-wrap button[aria-label="Type"]').click();
      })()`);
      await view.evaluate(`new Promise((r) => {
        const tick = () => [...document.querySelectorAll('[role="option"]')].find((el) => el.textContent === "All Types") ? r() : setTimeout(tick, 20);
        tick();
      })`);
      await view.evaluate(`(() => {
        const opt = [...document.querySelectorAll('[role="option"]')].find((el) => el.textContent === "All Types");
        opt.click();
      })()`);
      await view.evaluate(`new Promise((r) => {
        const tick = () => document.querySelector('#assets-wrap [role="treeitem"][title="public/assets/rooms/f9-gullet-rim.webp"]') ? r() : setTimeout(tick, 20);
        tick();
      })`);

      // Switch AssetsPanel to grid mode -> role="listbox" and role="option"
      await view.evaluate(`(() => {
        document.querySelector('#assets-wrap button[aria-label="Grid View"]').click();
      })()`);
      await view.evaluate(`new Promise((r) => {
        const tick = () => document.querySelector('#assets-wrap [role="listbox"] [role="option"]') ? r() : setTimeout(tick, 20);
        tick();
      })`);
      const isGrid = await view.evaluate(
        `!!document.querySelector('#assets-wrap [role="listbox"] [role="option"]')`,
      );
      expect(isGrid).toBe(true);

      // Enter `rooms` folder in grid mode (4 files: a, b, c, f9-gullet-rim at 266px width & 80px zoom)
      await view.evaluate(`(() => {
        const rooms = document.querySelector('#assets-wrap [role="option"][title="public/assets/rooms"]');
        rooms.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      })()`);
      await view.evaluate(`new Promise((r) => {
        const tick = () => document.querySelectorAll('#assets-wrap [role="option"]').length === 4 ? r() : setTimeout(tick, 20);
        tick();
      })`);

      // Compact density (inset 8px -> 250px content -> 3 columns): Down from 0 selects index 3 (f9-gullet-rim.webp)
      await view.evaluate(`(() => {
        document.querySelector('#assets-wrap [role="option"][title="public/assets/rooms/a.webp"]').click();
      })()`);
      await view.evaluate(`new Promise((r) => {
        const tick = () =>
          document.querySelector('#assets-wrap [role="option"][title="public/assets/rooms/a.webp"][aria-selected="true"]')
            ? r()
            : setTimeout(tick, 20);
        tick();
      })`);
      await view.evaluate(`(() => {
        const list = document.querySelector('#assets-wrap [role="listbox"]');
        list.focus();
        list.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      })()`);
      await view.evaluate(`new Promise((r) => {
        const tick = () =>
          document.querySelector('#assets-wrap [role="option"][aria-selected="true"]')?.getAttribute("title") !== "public/assets/rooms/a.webp"
            ? r()
            : setTimeout(tick, 20);
        tick();
      })`);
      const compactSelected = await view.evaluate(
        `document.querySelector('#assets-wrap [role="option"][aria-selected="true"]')?.getAttribute("title") ?? ""`,
      );
      expect(compactSelected).toBe("public/assets/rooms/f9-gullet-rim.webp");

      // Switch to roomy density (inset 10px -> 246px content -> 2 columns): Down from 0 selects index 2 (c.webp), Up returns to 0 (a.webp)
      await view.evaluate(`window.__applyDensity("roomy")`);
      await view.evaluate(`new Promise((r) => {
        const tick = () => {
          const grid = document.querySelector('#assets-wrap [role="listbox"] [style*="grid-template-columns"]');
          return grid && getComputedStyle(grid).gridTemplateColumns.split(" ").length === 2 ? r() : setTimeout(tick, 20);
        };
        tick();
      })`);
      await view.evaluate(`(() => {
        document.querySelector('#assets-wrap [role="option"][title="public/assets/rooms/a.webp"]').click();
      })()`);
      await view.evaluate(`new Promise((r) => {
        const tick = () =>
          document.querySelector('#assets-wrap [role="option"][title="public/assets/rooms/a.webp"][aria-selected="true"]')
            ? r()
            : setTimeout(tick, 20);
        tick();
      })`);
      await view.evaluate(`(() => {
        const list = document.querySelector('#assets-wrap [role="listbox"]');
        list.focus();
        list.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      })()`);
      await view.evaluate(`new Promise((r) => {
        const tick = () =>
          document.querySelector('#assets-wrap [role="option"][aria-selected="true"]')?.getAttribute("title") !== "public/assets/rooms/a.webp"
            ? r()
            : setTimeout(tick, 20);
        tick();
      })`);
      const roomyDownSelected = await view.evaluate(
        `document.querySelector('#assets-wrap [role="option"][aria-selected="true"]')?.getAttribute("title") ?? ""`,
      );
      expect(roomyDownSelected).toBe("public/assets/rooms/c.webp");
      await view.evaluate(`(() => {
        const list = document.querySelector('#assets-wrap [role="listbox"]');
        list.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
      })()`);
      await view.evaluate(`new Promise((r) => {
        const tick = () =>
          document.querySelector('#assets-wrap [role="option"][aria-selected="true"]')?.getAttribute("title") === "public/assets/rooms/a.webp"
            ? r()
            : setTimeout(tick, 20);
        tick();
      })`);
      const roomyUpSelected = await view.evaluate(
        `document.querySelector('#assets-wrap [role="option"][aria-selected="true"]')?.getAttribute("title") ?? ""`,
      );
      expect(roomyUpSelected).toBe("public/assets/rooms/a.webp");
    } finally {
      view.close();
      server.stop(true);
      await rm(browserRoot, { recursive: true, force: true });
    }
  });
});
