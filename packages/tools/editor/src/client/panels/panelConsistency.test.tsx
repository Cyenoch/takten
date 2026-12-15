import { beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { compileEditorTestModule, EDITOR_TEST_BUILD_TIMEOUT_MS } from "../../ui/testBundle";
import type {
  FieldLabel as FieldLabelType,
  Tabs as TabsType,
  shared as sharedType,
} from "../../ui";
import type { ConsoleLog as ConsoleLogType } from "../console/log";
import type { ConsoleEntryRow as ConsoleEntryRowType } from "../console/panel";
import type { EditorProvider as EditorProviderType } from "../hooks";
import type { ComponentsPanel as ComponentsPanelType } from "./components";
import { EditorService } from "../editor";
import { Store } from "../store";

interface CompiledUiMods {
  readonly ConsoleEntryRow: typeof ConsoleEntryRowType;
  readonly ConsoleLog: typeof ConsoleLogType;
  readonly ComponentsPanel: typeof ComponentsPanelType;
  readonly EditorProvider: typeof EditorProviderType;
  readonly FieldLabel: typeof FieldLabelType;
  readonly Tabs: typeof TabsType;
  readonly shared: typeof sharedType;
  readonly css: string;
}

let mods: CompiledUiMods;

beforeAll(async () => {
  const clientDir = join(import.meta.dir, "..");
  const uiDir = join(clientDir, "..", "ui");
  const { mods: imported, css } = await compileEditorTestModule<Omit<CompiledUiMods, "css">>({
    resolveFrom: clientDir,
    code: `
export { ConsoleEntryRow } from ${JSON.stringify(join(clientDir, "console", "panel.tsx"))};
export { ConsoleLog } from ${JSON.stringify(join(clientDir, "console", "log.ts"))};
export { ComponentsPanel } from ${JSON.stringify(join(clientDir, "panels", "components.tsx"))};
export { EditorProvider } from ${JSON.stringify(join(clientDir, "hooks.ts"))};
export { FieldLabel, Tabs, shared } from ${JSON.stringify(join(uiDir, "index.ts"))};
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

function makeMinimalEditor(): EditorService {
  const noopStore = new Store<Record<string, unknown>>({});
  return {
    connection: new Store({
      connection: "open",
      documents: new Map(),
      data: new Map(),
      assets: [],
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
    ui: new Store({ file: null, selection: [], propertySearch: "" }),
    running: new Store({ resolved: null, before: null }),
    extensions: new Store({ panels: [], fileKinds: [], icons: [], dataFiles: [], actions: [] }),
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
    viewport: new Store({ grid: true, snap: true, lighting: true, gridSize: 16, tool: "select" }),
    project: { assetsFolder: "public/assets/", generatedFiles: [] },
    registry: { list: () => [], get: () => undefined },
    document: { kind: "none" },
    allDataKinds: [],
    problemsOf: () => [],
    assetNames: () => new Set(),
    wantedPose: null,
    activePose: null,
    service: { post: async () => ({ frames: [], main: null }) },
  } as unknown as EditorService;
}

describe("Editor panel UI consistency and layout", () => {
  test("ConsoleEntryRow renders full-width rows without 1200px cap and keeps place badge (View) single-line", () => {
    const { ConsoleEntryRow, EditorProvider, css } = mods;
    const editor = makeMinimalEditor();

    const html = renderToStaticMarkup(
      createElement(
        EditorProvider,
        { value: editor },
        createElement(ConsoleEntryRow, {
          entry: {
            id: 1,
            place: "edit",
            stack: "",
            count: 2,
            past: false,
            rewound: false,
            record: {
              timestamp: Date.now(),
              level: "error",
              category: ["takten", "editor"],
              message: ["Error: [text] no string has the handle 636296682: long message text"],
              rawMessage: "Error: [text] no string has the handle 636296682: long message text",
              properties: {},
            },
          },
          run: null,
          range: null,
          open: false,
          onToggle: () => {},
        }),
      ),
    );

    // Message column must stretch and truncate cleanly without capping row at max-width: 1200px.
    expect(css).not.toContain("max-width:1200px");

    // Place label ("View") must have white-space: nowrap and flex-shrink: 0.
    const placeMatch = html.match(/<span class="([^"]+)">View<\/span>/);
    expect(placeMatch).not.toBeNull();
    const placeCss = cssRulesForClasses(css, placeMatch![1]!);
    expect(placeCss).toContain("white-space:nowrap");
    expect(placeCss).toContain("flex-shrink:0");

    // Category label ("editor") must not have a bloated fixed width: 96px.
    const catMatch = html.match(/<span class="([^"]+)" title="takten\.editor">/);
    expect(catMatch).not.toBeNull();
    const catCss = cssRulesForClasses(css, catMatch![1]!);
    expect(catCss).toContain("white-space:nowrap");
    expect(catCss).not.toContain("width:96px");

    // Message span must use flex: 1 1 0 and min-width: 0 so it uses all remaining space.
    const msgMatch = html.match(
      /<span class="([^"]+)">Error: \[text\] no string has the handle[^<]+<\/span>/,
    );
    expect(msgMatch).not.toBeNull();
    const msgCss = cssRulesForClasses(css, msgMatch![1]!);
    expect(msgCss).toContain("flex:1 1 0");
    expect(msgCss).toContain("min-width:0");
  });

  test("ComponentsPanel renders calm empty-selection state instead of blank null", () => {
    const { ComponentsPanel, EditorProvider } = mods;
    const editor = makeMinimalEditor();

    const noDocHtml = renderToStaticMarkup(
      createElement(EditorProvider, { value: editor }, createElement(ComponentsPanel)),
    );
    expect(noDocHtml).toContain("data-inspector-empty");
    expect(noDocHtml).toContain("No entity selected");

    const withDoc = {
      ...editor,
      document: {
        kind: "ok",
        file: "scenes/main.scene",
        source: { kind: "scene", entities: {} },
        resolved: { entities: new Map(), instances: new Map() },
        live: false,
      },
    } as unknown as EditorService;

    const emptySelHtml = renderToStaticMarkup(
      createElement(EditorProvider, { value: withDoc }, createElement(ComponentsPanel)),
    );
    expect(emptySelHtml).toContain("data-inspector-empty");
    expect(emptySelHtml).toContain("No entity selected");
    expect(emptySelHtml).toContain("Select an entity to view and edit properties");
  });

  test("FieldLabel attaches units with non-breaking space so units never wrap alone", () => {
    const { FieldLabel, css } = mods;
    const html = renderToStaticMarkup(
      createElement(FieldLabel, { unit: "px", children: "Display Width × Display Height" }),
    );
    expect(html).toContain("Display Width × Display Height\u00a0<span");
    const unitMatch = html.match(/<span class="([^"]+)">px<\/span>/);
    expect(unitMatch).not.toBeNull();
    const unitCss = cssRulesForClasses(css, unitMatch![1]!);
    expect(unitCss).toContain("white-space:nowrap");
  });

  test("Tabs head separates tab list from end actions and constrains tab overflow", () => {
    const { Tabs, css } = mods;
    const html = renderToStaticMarkup(
      createElement(Tabs, {
        label: "Left Panel",
        shown: "files",
        onShow: () => {},
        tabs: [
          { id: "entities", title: "Entities" },
          { id: "files", title: "Files" },
          { id: "assets", title: "Assets" },
          { id: "search", title: "Search" },
        ],
        end: createElement("button", { type: "button" }, "..."),
        children: createElement("div", null, "body"),
      }),
    );
    const headMatch = html.match(/<div data-tabs="" class="([^"]+)">/);
    expect(headMatch).not.toBeNull();
    const headCss = cssRulesForClasses(css, headMatch![1]!);
    expect(headCss).toMatch(/gap:\d+px/);

    const tabMatch = html.match(/data-tab="search"[^>]*class="([^"]+)"/);
    expect(tabMatch).not.toBeNull();
    const tabCss = cssRulesForClasses(css, tabMatch![1]!);
    expect(tabCss).toContain("overflow:hidden");
  });

  test("All dock panel toolbars share canonical shared.panelBar styling", async () => {
    const { shared, css } = mods;
    const styleProps = shared.panelBar as unknown as Record<string, string>;
    expect(styleProps).toBeDefined();
    expect(css).toContain("padding-inline:var(");
    expect(css).toContain("padding-block:6px");

    const clientDir = join(import.meta.dir, "..");
    const panelPaths = [
      join(clientDir, "code", "FilesPanel.tsx"),
      join(clientDir, "..", "plugins", "assets", "panel.tsx"),
      join(clientDir, "panels", "entities.tsx"),
      join(clientDir, "code", "SearchPanel.tsx"),
      join(clientDir, "code", "GitPanel.tsx"),
      join(clientDir, "panels", "problems.tsx"),
      join(clientDir, "console", "panel.tsx"),
      join(clientDir, "tasks", "panel.tsx"),
    ];
    for (const filePath of panelPaths) {
      const source = await Bun.file(filePath).text();
      expect(source).toContain("shared.panelBar");
    }
  });
});
