import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { hashCode, loadAuthoring } from "@takten/build";
import { defineComponent, i32 } from "@takten/ecs";
import { ComponentRegistry } from "@takten/scene";
import type { ClientState, SessionClient } from "@takten/session/client";
import { loadProject, type Project } from "@takten/tools-host";
import { definePlugin, PluginHost, type AnyToolPlugin } from "@takten/tools-host/plugins";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";

import type { TooltipProvider as TooltipProviderType } from "../ui";
import type { Details as DetailsType } from "../plugins/assets/details";
import type { EditableProject } from "../project";
import { buildEditorPageBundle, findProjectEditorEntry } from "../page";
import { editorStyles } from "../styles";
import { compileEditorTestModule, EDITOR_TEST_BUILD_TIMEOUT_MS } from "../ui/testBundle";
import { installTestDom } from "../ui/testDomHarness";
import type { SubtopPanels as SubtopPanelsType } from "./app";
import type {
  EditorRegistrationError as EditorRegistrationErrorType,
  EditorService,
  EditorServiceKey as EditorServiceKeyType,
} from "./editor";
import type { PluginErrorBoundary as PluginErrorBoundaryType } from "./errorBoundary";
import type { EditorProvider as EditorProviderType } from "./hooks";
import type { Region as RegionType } from "./layout/regions";
import type { allProblems as AllProblemsType } from "./panels/problems";
import type {
  loadProjectEditorPlugins as LoadProjectEditorPluginsType,
  validateProjectEditorPlugins as ValidateProjectEditorPluginsType,
} from "./projectPlugins";
import type { ServiceClient } from "./service";
import { Store } from "./store";

interface CompiledMods {
  readonly EditorService: typeof EditorService;
  readonly EditorServiceKey: typeof EditorServiceKeyType;
  readonly EditorRegistrationError: typeof EditorRegistrationErrorType;
  readonly EditorProvider: typeof EditorProviderType;
  readonly PluginErrorBoundary: typeof PluginErrorBoundaryType;
  readonly SubtopPanels: typeof SubtopPanelsType;
  readonly Region: typeof RegionType;
  readonly TooltipProvider: typeof TooltipProviderType;
  readonly Details: typeof DetailsType;
  readonly allProblems: typeof AllProblemsType;
  readonly validateProjectEditorPlugins: typeof ValidateProjectEditorPluginsType;
  readonly loadProjectEditorPlugins: typeof LoadProjectEditorPluginsType;
}

let mods: CompiledMods;

beforeAll(async () => {
  const clientDir = import.meta.dir;
  const srcDir = dirname(clientDir);
  ({ mods } = await compileEditorTestModule<CompiledMods>({
    resolveFrom: clientDir,
    code: `
export { EditorService, EditorServiceKey, EditorRegistrationError } from ${JSON.stringify(join(clientDir, "editor.ts"))};
export { EditorProvider } from ${JSON.stringify(join(clientDir, "hooks.ts"))};
export { PluginErrorBoundary } from ${JSON.stringify(join(clientDir, "errorBoundary.tsx"))};
export { SubtopPanels } from ${JSON.stringify(join(clientDir, "app.tsx"))};
export { Region } from ${JSON.stringify(join(clientDir, "layout/regions.tsx"))};
export { TooltipProvider } from ${JSON.stringify(join(srcDir, "ui/index.ts"))};
export { Details } from ${JSON.stringify(join(srcDir, "plugins/assets/details.tsx"))};
export { allProblems } from ${JSON.stringify(join(clientDir, "panels/problems.tsx"))};
export { validateProjectEditorPlugins, loadProjectEditorPlugins } from ${JSON.stringify(join(clientDir, "projectPlugins.ts"))};
`,
  }));
}, EDITOR_TEST_BUILD_TIMEOUT_MS);

function makeEditor(registry = new ComponentRegistry()): EditorService {
  const connection = new Store<ClientState>({
    connection: "open",
    source: "user:test",
    documents: new Map(),
    assets: [],
    data: new Map([["tables/items.csv", {}]]),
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
  }) as unknown as SessionClient;

  const project: EditableProject = {
    name: "test-project",
    assetsFolder: "assets/",
    startScene: "scenes/main.scene",
    codeHash: "hash",
    viewSize: { width: 640, height: 360 },
    playedByCode: [],
    registry,
    dataKinds: [],
    commands: new Set(),
    animationEvents: [],
    generatedFiles: [],
    game: {
      inputs: [],
      configure: () => Effect.die("unused"),
    },
  };

  const service = {
    get: () => Promise.resolve({}),
    post: () => Promise.resolve({}),
  } as unknown as ServiceClient;

  return new mods.EditorService({ connection, project, service });
}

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

describe("Project-level editor plugins & custom inspectors (#27)", () => {
  let cleanupDom: (() => void) | undefined;
  let root: Root | null = null;
  const tempDirs: string[] = [];
  let prevLocalStorage: unknown;
  let prevSessionStorage: unknown;

  beforeEach(() => {
    prevLocalStorage = (globalThis as Record<string, unknown>).localStorage;
    prevSessionStorage = (globalThis as Record<string, unknown>).sessionStorage;
    Object.assign(globalThis, {
      localStorage: makeStorage(),
      sessionStorage: makeStorage(),
    });
  });

  afterEach(async () => {
    if (prevLocalStorage === undefined) Reflect.deleteProperty(globalThis, "localStorage");
    else Object.assign(globalThis, { localStorage: prevLocalStorage });
    if (prevSessionStorage === undefined) Reflect.deleteProperty(globalThis, "sessionStorage");
    else Object.assign(globalThis, { sessionStorage: prevSessionStorage });
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    cleanupDom?.();
    cleanupDom = undefined;
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("validates plugin exports and isolates failing or duplicate project plugins with explicit diagnostics", async () => {
    const editor = makeEditor();

    const invalidResult = mods.validateProjectEditorPlugins(
      {
        editorPlugins: [
          { name: "", layer: () => Layer.empty },
          { name: "missing-layer" },
          definePlugin({ name: "dup-name", layer: () => Layer.empty }),
          definePlugin({ name: "dup-name", layer: () => Layer.empty }),
        ],
      },
      "plugins/editor.tsx",
    );
    expect(invalidResult.plugins.map((p) => p.name)).toEqual(["dup-name"]);
    expect(invalidResult.diagnostics).toHaveLength(3);
    expect(invalidResult.diagnostics[0]?.file).toBe("plugins/editor.tsx");

    const builtInPlugin = definePlugin({
      name: "builtin-base",
      requires: [mods.EditorServiceKey],
      layer: () =>
        Layer.effectDiscard(
          Effect.gen(function* () {
            const ed = yield* mods.EditorServiceKey;
            yield* ed.panel(
              {
                id: "builtin.panel",
                title: "Built-in",
                icon: "tree",
                area: "left",
                render: () => null,
              },
              "builtin-base",
            );
          }),
        ),
    });

    const brokenPanelPlugin = definePlugin({
      name: "project-broken-collision",
      requires: [mods.EditorServiceKey],
      layer: () =>
        Layer.effectDiscard(
          Effect.gen(function* () {
            const ed = yield* mods.EditorServiceKey;
            // Register a card first, then collide with built-in panel ID -> must roll back the card too!
            yield* ed.componentCard(
              { component: "ShouldRollback", render: () => null },
              "project-broken-collision",
            );
            yield* ed.panel(
              {
                id: "builtin.panel",
                title: "Collision",
                icon: "tree",
                area: "left",
                render: () => null,
              },
              "project-broken-collision",
            );
          }),
        ),
    });

    const invalidRegistrationPlugin = definePlugin({
      name: "project-invalid-inspector",
      requires: [mods.EditorServiceKey],
      layer: () =>
        Layer.effectDiscard(
          Effect.gen(function* () {
            const ed = yield* mods.EditorServiceKey;
            yield* ed.documentInspector(
              {
                id: "bad-inspector",
                target: "invalid-target" as never,
                matches: () => true,
                render: () => null,
              },
              "project-invalid-inspector",
            );
          }),
        ),
    });

    const validProjectPlugin: AnyToolPlugin = definePlugin({
      name: "project-valid",
      requires: [mods.EditorServiceKey],
      layer: () =>
        Layer.effectDiscard(
          Effect.gen(function* () {
            const ed = yield* mods.EditorServiceKey;
            yield* ed.panel(
              {
                id: "project.notes",
                title: "Project Notes",
                icon: "info",
                area: "right",
                render: () => createElement("div", null, "Notes body"),
              },
              "project-valid",
            );
            yield* ed.componentCard(
              {
                component: "Vital",
                render: ({ entities, file, live }) =>
                  createElement("div", null, `${entities.join(",")}@${file}:${String(live)}`),
              },
              "project-valid",
            );
            yield* ed.documentInspector(
              {
                id: "project.csv-inspector",
                title: "Balance Summary",
                target: "both",
                order: 10,
                matches: (file) => file.endsWith(".csv"),
                render: ({ file, mode }) =>
                  createElement("div", { "data-custom-csv": mode }, `Custom CSV: ${file}`),
              },
              "project-valid",
            );
          }),
        ),
    });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const scope = yield* Scope.make();
          const hostCtx = yield* Layer.build(PluginHost.layer).pipe(Scope.provide(scope));
          const host = Context.get(hostCtx, PluginHost);

          yield* host.loadAll([
            {
              plugin: definePlugin({
                name: "editor-service",
                provides: [mods.EditorServiceKey],
                layer: () => Layer.succeed(mods.EditorServiceKey, editor),
              }),
            },
            { plugin: builtInPlugin },
          ]);

          const emittedNotices: unknown[] = [];
          const origAdd = editor.notices.add.bind(editor.notices);
          editor.notices.add = ((notice: unknown) => {
            emittedNotices.push(notice);
            return origAdd(notice as never);
          }) as typeof editor.notices.add;

          const diagnostics = yield* mods.loadProjectEditorPlugins(
            host,
            editor,
            {
              editorPlugins: [
                brokenPanelPlugin,
                invalidRegistrationPlugin,
                validProjectPlugin,
                { name: 123 } as unknown as AnyToolPlugin,
              ],
            },
            { sourcePath: "plugins/editor.tsx", preflightError: "Compile warning check" },
          );

          // Built-in and valid project plugins stay active; broken plugins rolled back cleanly.
          expect(editor.extensions.state.panels.map((p) => p.id)).toEqual([
            "builtin.panel",
            "project.notes",
          ]);
          expect(editor.extensions.state.cards.has("Vital")).toBe(true);
          expect(editor.extensions.state.cards.has("ShouldRollback")).toBe(false);
          expect(editor.extensions.state.documentInspectors.map((d) => d.id)).toEqual([
            "project.csv-inspector",
          ]);
          expect(editor.canOpen("tables/items.csv")).toBe(true);
          expect(editor.viewInspectorFor("tables/items.csv")?.id).toBe("project.csv-inspector");

          // Explicit diagnostics are stored on EditorService, emitted as notices, and surfaced in allProblems.
          expect(diagnostics).toHaveLength(4);
          expect(editor.pluginDiagnostics.state.list).toEqual(diagnostics);
          expect(emittedNotices.length).toBeGreaterThanOrEqual(4);
          const problemMessages = mods.allProblems(editor).map((p) => p.message);
          expect(problemMessages.some((m) => m.includes("Compile warning check"))).toBe(true);
          expect(problemMessages.some((m) => m.includes("project-broken-collision"))).toBe(true);
          expect(problemMessages.some((m) => m.includes("project-invalid-inspector"))).toBe(true);

          yield* Scope.close(scope, Exit.void);
        }),
      ),
    );
  });

  test("renders custom DocumentInspector inside Assets Details and isolates throwing renderers via PluginErrorBoundary", async () => {
    const dom = installTestDom();
    cleanupDom = dom.cleanup;

    const Vital = defineComponent("Vital", { hp: i32(10) });
    const registry = new ComponentRegistry().register(Vital);
    const editor = makeEditor(registry);

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* editor.documentInspector(
            {
              id: "asset-csv-inspector",
              title: "CSV Schema Summary",
              target: "asset",
              matches: (file) => file.endsWith(".csv"),
              render: ({ file, mode }) =>
                createElement("div", { "data-inspector-ok": mode }, `Summary for ${file}`),
            },
            "project-test",
          );
          yield* editor.documentInspector(
            {
              id: "asset-throwing-inspector",
              title: "Broken Inspector",
              target: "asset",
              order: 5,
              matches: (file) => file.endsWith(".csv"),
              render: () => {
                throw new Error("boom inside custom inspector");
              },
            },
            "project-test",
          );

          const container = document.createElement("div");
          document.body.appendChild(container);
          root = createRoot(container as unknown as Element);

          yield* Effect.promise(() =>
            act(async () => {
              root!.render(
                createElement(
                  mods.EditorProvider,
                  { value: editor },
                  createElement(mods.Details, {
                    file: "tables/items.csv",
                    isFolder: false,
                    owner: undefined,
                    renamed: undefined,
                    onRename: () => {},
                    onDelete: () => {},
                  }),
                ),
              );
            }),
          );

          const okSection = container.querySelector('[data-inspector-ok="asset"]');
          expect(okSection?.textContent).toBe("Summary for tables/items.csv");

          // Throwing sibling inspector renders an isolated error alert instead of crashing Details.
          const errAlert = container.querySelector('[data-plugin-error="Broken Inspector"]');
          expect(errAlert).not.toBeNull();
          expect(errAlert?.textContent).toContain("boom inside custom inspector");
        }),
      ),
    );
  });

  test("findProjectEditorEntry discovers plugins/editor.tsx inside project root and rejects symlink escapes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "takten-editor-entry-"));
    tempDirs.push(dir);
    await mkdir(join(dir, "plugins"), { recursive: true });
    await writeFile(join(dir, "plugins", "editor.tsx"), "export const editorPlugins = [];\n");

    const project = { root: dir } as unknown as Project;
    const found = findProjectEditorEntry(project);
    expect(found?.relPath).toBe("plugins/editor.tsx");

    // Symlink pointing outside project root must be ignored.
    const outsideDir = await mkdtemp(join(tmpdir(), "takten-outside-"));
    tempDirs.push(outsideDir);
    const outsideFile = join(outsideDir, "evil.ts");
    await writeFile(outsideFile, "export const editorPlugins = [];\n");

    const escapedDir = await mkdtemp(join(tmpdir(), "takten-escaped-"));
    tempDirs.push(escapedDir);
    await mkdir(join(escapedDir, "plugins"), { recursive: true });
    await symlink(outsideFile, join(escapedDir, "plugins", "editor.ts"));
    expect(findProjectEditorEntry({ root: escapedDir } as unknown as Project)).toBeNull();
  });

  test("buildEditorPageBundle compiles valid plugins/editor.tsx with @takten/editor/api + React JSX and isolates syntax failures", async () => {
    const dir = await mkdtemp(join(tmpdir(), "takten-editor-bundle-"));
    tempDirs.push(dir);
    await mkdir(join(dir, "src"), { recursive: true });
    await mkdir(join(dir, "plugins"), { recursive: true });
    await writeFile(join(dir, "takten.json"), JSON.stringify({ name: "bundle-probe" }));
    await writeFile(
      join(dir, "src", "authoring.ts"),
      `import { ComponentRegistry } from "@takten/scene";\nexport const registry = new ComponentRegistry();\n`,
    );
    await writeFile(
      join(dir, "src", "main.ts"),
      `export const inputs = [];\nexport function configure() {}\n`,
    );
    await writeFile(
      join(dir, "plugins", "editor.tsx"),
      `import { Effect, Layer } from "effect";
import { definePlugin, EditorServiceKey } from "@takten/editor/api";
import { Button } from "@takten/editor/ui";

export const editorPlugins = [
  definePlugin({
    name: "probe-project-editor",
    requires: [EditorServiceKey],
    layer: () =>
      Layer.effectDiscard(
        Effect.gen(function* () {
          const editor = yield* EditorServiceKey;
          yield* editor.panel(
            {
              id: "probe.panel",
              title: "Probe Panel",
              icon: "info",
              area: "right",
              render: () => <Button>Probe Action</Button>,
            },
            "probe-project-editor",
          );
        }),
      ),
  }),
];
`,
    );

    const project = await loadProject(dir);
    const authoring = await loadAuthoring(project);
    const game = await hashCode(project, authoring.files);
    const styles = editorStyles();

    const okBundle = await buildEditorPageBundle(project, authoring, game, styles.plugin);
    const okTexts = await Promise.all(okBundle.files.map((file) => file.text()));
    const combinedOkText = okTexts.join("\n");
    expect(combinedOkText).toContain("probe.panel");
    expect(combinedOkText).toContain("Probe Action");
    expect(combinedOkText).not.toContain('editorPluginError: "');

    // Break plugins/editor.tsx with a syntax error -> fallback bundle builds cleanly and passes editorPluginError.
    await writeFile(join(dir, "plugins", "editor.tsx"), "export const editorPlugins = [;;;\n");
    const fallbackBundle = await buildEditorPageBundle(project, authoring, game, styles.plugin);
    const fallbackTexts = await Promise.all(fallbackBundle.files.map((file) => file.text()));
    const combinedFallbackText = fallbackTexts.join("\n");
    expect(combinedFallbackText).toContain('editorPluginError: "');
    expect(combinedFallbackText).toContain("plugins/editor.tsx");
  });

  test("buildEditorPageBundle isolates runtime throws during plugins/editor module evaluation via dynamic import", async () => {
    const dir = await mkdtemp(join(tmpdir(), "takten-editor-eval-throw-"));
    tempDirs.push(dir);
    await mkdir(join(dir, "src"), { recursive: true });
    await mkdir(join(dir, "plugins"), { recursive: true });
    await writeFile(join(dir, "takten.json"), JSON.stringify({ name: "eval-throw-probe" }));
    await writeFile(
      join(dir, "src", "authoring.ts"),
      `import { ComponentRegistry } from "@takten/scene";\nexport const registry = new ComponentRegistry();\n`,
    );
    await writeFile(
      join(dir, "src", "main.ts"),
      `export const inputs = [];\nexport function configure() {}\n`,
    );
    await writeFile(
      join(dir, "plugins", "editor.tsx"),
      `const marker = "boom during plugin module eval";\nthrow new Error(marker);\nexport const editorPlugins = [];\n`,
    );

    const project = await loadProject(dir);
    const authoring = await loadAuthoring(project);
    const game = await hashCode(project, authoring.files);
    const styles = editorStyles();

    const bundle = await buildEditorPageBundle(project, authoring, game, styles.plugin);
    const entryText = await bundle.entry.text();
    // Module evaluation must sit behind a lazy __esm + dynamic Promise.resolve inside try/catch before startEditor.
    const tryIndex = entryText.indexOf("projectEditorPluginError");
    const startCallIndex = entryText.lastIndexOf("startEditor(");
    expect(tryIndex).toBeGreaterThan(-1);
    expect(startCallIndex).toBeGreaterThan(tryIndex);
    const bootstrapSlice = entryText.slice(entryText.lastIndexOf("(async () =>"));
    expect(bootstrapSlice).toContain("try {");
    expect(bootstrapSlice).toContain("Promise.resolve().then");
    expect(bootstrapSlice).toContain("editorPluginError: projectEditorPluginError");
    // The plugin code is wrapped lazily (`__esm(() => {`) rather than executed eagerly before `try`.
    expect(entryText.slice(0, tryIndex)).toContain("__esm(() => {");
  });

  test("SubtopPanels and Region panel badges isolate render throws behind PluginErrorBoundary", async () => {
    const dom = installTestDom({ clientWidth: () => 1280, clientHeight: () => 800 });
    cleanupDom = dom.cleanup;

    const editor = makeEditor();
    const container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container as unknown as Element);

    const ThrowingSubtop = () => {
      throw new Error("subtop crash");
    };
    const HealthySubtop = () =>
      createElement("div", { "data-subtop-healthy": "yes" }, "Healthy Subtop");
    const ThrowingBadge = () => {
      throw new Error("badge crash");
    };

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* editor.panel(
            {
              id: "subtop.broken",
              title: "Broken Subtop",
              icon: "info",
              area: "subtop",
              order: 1,
              render: ThrowingSubtop,
            },
            "proj-a",
          );
          yield* editor.panel(
            {
              id: "subtop.ok",
              title: "Healthy Subtop",
              icon: "info",
              area: "subtop",
              order: 2,
              render: HealthySubtop,
            },
            "proj-b",
          );
          yield* editor.panel(
            {
              id: "left.badBadge",
              title: "Bad Badge Panel",
              icon: "info",
              area: "left",
              order: 1,
              badge: ThrowingBadge,
              render: () => createElement("div", { "data-left-content": "ok" }, "Panel Content"),
            },
            "proj-c",
          );
          yield* editor.panel(
            {
              id: "left.healthy",
              title: "Healthy Left",
              icon: "info",
              area: "left",
              order: 2,
              render: () => createElement("div", null, "Healthy Left Content"),
            },
            "proj-d",
          );
          Object.assign(window, { innerWidth: 1280, innerHeight: 800 });
          yield* Effect.acquireRelease(
            Effect.sync(() => editor.workspace.follow()),
            (stop) => Effect.sync(stop),
          );
          yield* Effect.addFinalizer(() =>
            Effect.promise(() =>
              act(async () => {
                root?.unmount();
                root = null;
              }),
            ),
          );
          editor.workspace.expand("left");
          editor.workspace.show("left.badBadge");

          // Render SubtopPanels: broken subtop isolates into alert while healthy sibling mounts.
          yield* Effect.promise(() =>
            act(async () => {
              root!.render(
                createElement(
                  mods.EditorProvider,
                  { value: editor },
                  createElement(mods.SubtopPanels),
                ),
              );
            }),
          );
          expect(container.querySelector('[data-plugin-error="Broken Subtop"]')).not.toBeNull();
          expect(container.querySelector('[data-subtop-healthy="yes"]')?.textContent).toBe(
            "Healthy Subtop",
          );

          // Render docked Region: throwing badge renders compact alert without crashing tab panel content.
          yield* Effect.promise(() =>
            act(async () => {
              root!.render(
                createElement(
                  mods.EditorProvider,
                  { value: editor },
                  createElement(
                    mods.TooltipProvider,
                    null,
                    createElement(mods.Region, { workspace: editor.workspace, side: "left" }),
                  ),
                ),
              );
            }),
          );
          const dockedBadgeErr = container.querySelector(
            '[data-plugin-error="Bad Badge Panel badge"]',
          );
          expect(dockedBadgeErr).not.toBeNull();
          expect(container.querySelector('[data-left-content="ok"]')?.textContent).toBe(
            "Panel Content",
          );

          // Fold Region to Strip mode: throwing badge renders compact alert without crashing the strip.
          yield* Effect.promise(() =>
            act(async () => {
              editor.workspace.toggle("left");
            }),
          );
          const stripBadgeErr = container.querySelector(
            '[data-plugin-error="Bad Badge Panel badge"]',
          );
          expect(stripBadgeErr).not.toBeNull();
          expect(container.querySelector('[data-strip="left"]')).not.toBeNull();
        }),
      ),
    );
  });
});
