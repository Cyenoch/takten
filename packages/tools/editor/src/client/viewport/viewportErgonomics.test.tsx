import { afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { dirname, join } from "node:path";
import { EditSession, copyEntities } from "@takten/commands";
import { screenToWorld } from "@takten/render";
import {
  ComponentRegistry,
  defineAuthoring,
  definePreset,
  parseDocument,
  resolveDocument,
  type DocumentSet,
} from "@takten/scene";
import type { ClientState, SessionClient } from "@takten/session/client";
import { Transform2D } from "@takten/transform";
import { authoring as transformAuthoring } from "@takten/transform/authoring";
import { definePlugin, PluginHost } from "@takten/tools-host/plugins";
import { Context, Effect, Layer } from "effect";
import { renderToStaticMarkup } from "react-dom/server";

import { installPatchedGlobals } from "../../testing";
import type { EditableProject } from "../../project";
import { compileEditorTestModule, EDITOR_TEST_BUILD_TIMEOUT_MS } from "../../ui/testBundle";
import { installTestDom } from "../../ui/testDomHarness";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import type { ConsoleLog } from "../console/log";
import type {
  buildCanvasMenuEntries as BuildCanvasMenuEntriesType,
  buildCreateEntityEntries as BuildCreateEntityEntriesType,
  ViewportContextMenu as ViewportContextMenuType,
} from "../contextMenu";
import type { EditorService, EditorServiceKey as EditorServiceKeyType } from "../editor";
import type { EditorProvider as EditorProviderType } from "../hooks";
import type {
  createPlayServicePlugin as CreatePlayServicePluginType,
  PlayServiceKey as PlayServiceKeyType,
} from "../play/plugin";
import { playbackActions } from "../play/playback";
import type { ServiceClient } from "../service";
import type { runShortcut as RunShortcutType } from "../shortcuts";
import type { Store as StoreType } from "../store";
import type { EditCamera as EditCameraType } from "./camera";
import type { EditView as EditViewType } from "./editView";
import type { createViewportPlugin as CreateViewportPluginType } from "./plugin";

interface CompiledMods {
  readonly EditorService: typeof EditorService;
  readonly EditorServiceKey: typeof EditorServiceKeyType;
  readonly EditorProvider: typeof EditorProviderType;
  readonly ConsoleLog: typeof ConsoleLog;
  readonly createPlayServicePlugin: typeof CreatePlayServicePluginType;
  readonly PlayServiceKey: typeof PlayServiceKeyType;
  readonly createViewportPlugin: typeof CreateViewportPluginType;
  readonly EditCamera: typeof EditCameraType;
  readonly EditView: typeof EditViewType;
  readonly Store: typeof StoreType;
  readonly TooltipProvider: (props: { readonly children: React.ReactNode }) => React.ReactNode;
  readonly buildCanvasMenuEntries: typeof BuildCanvasMenuEntriesType;
  readonly buildCreateEntityEntries: typeof BuildCreateEntityEntriesType;
  readonly ViewportContextMenu: typeof ViewportContextMenuType;
  readonly runShortcut: typeof RunShortcutType;
}

let mods: CompiledMods;
let restoreGlobals: (() => void) | null = null;

beforeAll(async () => {
  const viewportDir = import.meta.dir;
  const clientDir = dirname(viewportDir);
  ({ mods } = await compileEditorTestModule<CompiledMods>({
    resolveFrom: viewportDir,
    tsx: true,
    code: `
export { EditorService, EditorServiceKey } from ${JSON.stringify(join(clientDir, "editor.ts"))};
export { EditorProvider } from ${JSON.stringify(join(clientDir, "hooks.ts"))};
export { ConsoleLog } from ${JSON.stringify(join(clientDir, "console/log.ts"))};
export { createPlayServicePlugin, PlayServiceKey } from ${JSON.stringify(join(clientDir, "play/plugin.tsx"))};
export { createViewportPlugin } from ${JSON.stringify(join(viewportDir, "plugin.tsx"))};
export { EditCamera } from ${JSON.stringify(join(viewportDir, "camera.ts"))};
export { EditView } from ${JSON.stringify(join(viewportDir, "editView.ts"))};
export { Store } from ${JSON.stringify(join(clientDir, "store.ts"))};
export { TooltipProvider } from ${JSON.stringify(join(dirname(clientDir), "ui/tooltip.tsx"))};
export {
  buildCanvasMenuEntries,
  buildCreateEntityEntries,
  ViewportContextMenu,
} from ${JSON.stringify(join(clientDir, "contextMenu.tsx"))};
export { runShortcut } from ${JSON.stringify(join(clientDir, "shortcuts.ts"))};
`,
  }));
}, EDITOR_TEST_BUILD_TIMEOUT_MS);

beforeEach(() => {
  const makeStorage = () => {
    const map = new Map<string, string>();
    return {
      get length() {
        return map.size;
      },
      clear: () => map.clear(),
      getItem: (key: string) => map.get(key) ?? null,
      key: (index: number) => [...map.keys()][index] ?? null,
      removeItem: (key: string) => {
        map.delete(key);
      },
      setItem: (key: string, value: string) => {
        map.set(key, value);
      },
    } satisfies Storage;
  };
  restoreGlobals = installPatchedGlobals({
    sessionStorage: makeStorage(),
    localStorage: makeStorage(),
    window: {
      addEventListener: () => {},
      removeEventListener: () => {},
    },
  });
});

afterEach(() => {
  restoreGlobals?.();
  restoreGlobals = null;
});

const FILE = "scenes/main.scene";
const ME = "user:test";

function makeTestRegistry() {
  const markerAuthoring = defineAuthoring({
    components: [],
    presets: [
      definePreset({
        id: "test/marker",
        title: { en: "Marker" },
        category: "basic",
        components: [[Transform2D, {}]],
      }),
    ],
  });
  return new ComponentRegistry({ names: { layer: ["world"] } }).use(
    transformAuthoring,
    markerAuthoring,
  );
}

function makeTestEditor(registry: ComponentRegistry, docs: DocumentSet) {
  const session = new EditSession({ documents: docs, registry });
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  const connectionState = (): ClientState => ({
    connection: "open",
    source: null,
    startScene: FILE,
    assetsFolder: "assets/",
    assets: [],
    catalog: {
      commands: [],
      definitions: {},
      components: {},
      presets: [],
    },
    documents: session.documents,
    data: new Map(),
    history: [],
    status: {
      canUndo: session.history.length > 0,
      canRedo: false,
      undoLabel: session.history.at(-1)?.label ?? null,
      redoLabel: null,
      depth: session.history.length,
      revision: session.history.length,
      unsaved: [],
      conflicts: [],
      diskProblems: [],
      busy: null,
    },
  });
  const connection = {
    get state() {
      return connectionState();
    },
    get isWaiting() {
      return false;
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    run: async (name: string, input: unknown) => {
      session.run(name, input as never, ME);
      notify();
    },
    drag: (label: string) => {
      const tx = session.begin(ME, label);
      const startMark = tx.mark();
      return {
        update(commands: readonly { name: string; input: unknown }[]) {
          tx.bailTo(startMark);
          for (const cmd of commands) tx.run(cmd.name, cmd.input);
        },
        async commit() {
          tx.commit();
          notify();
        },
        async bail() {
          tx.bail();
        },
      };
    },
    request: async () => {},
    settled: async () => {},
    dispose: () => {},
  } as unknown as SessionClient;

  const service = {
    get: async () => ({ tables: [], localeMessages: [] }),
    post: async () => ({}),
    subscribe: () => () => {},
  } as unknown as ServiceClient;

  const project = {
    name: "ergonomics-test",
    root: "/tmp/ergonomics-test",
    assetsFolder: "assets/",
    startScene: FILE,
    registry,
    commands: new Map(),
    dataKinds: [],
    generatedFiles: new Set(),
    game: {},
  } as unknown as EditableProject;

  const editor = new mods.EditorService({
    connection,
    service,
    project,
    buildId: "test",
  });
  editor.open(FILE);
  return { editor, session };
}

describe("viewport camera shortcuts & canvas right-click menu", () => {
  test("registers Shift+F, Mod+0, Mod+=, Mod+- actions and controls camera zoom & framing", async () => {
    const registry = makeTestRegistry();
    const docs: DocumentSet = new Map([
      [
        FILE,
        parseDocument(
          JSON.stringify({ entities: { hero: { Transform2D: { x: 100, y: 50 } } } }),
          FILE,
          registry,
        ),
      ],
    ]);
    const { editor } = makeTestEditor(registry, docs);
    const consoleLog = new mods.ConsoleLog();

    let frameAllCalls = 0;
    let frameSelectionCalls = 0;
    editor.view.set({
      current: {
        frameAll: () => {
          frameAllCalls++;
        },
        frameSelection: () => {
          frameSelectionCalls++;
        },
      } as never,
    });

    const zoomSpy = spyOn(mods.EditCamera.prototype, "zoomAt");
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const hostCtx = yield* Layer.build(PluginHost.layer);
            const host = Context.get(hostCtx, PluginHost);
            yield* host.loadAll([
              {
                plugin: definePlugin({
                  name: "editor-service",
                  provides: [mods.EditorServiceKey],
                  layer: () => Layer.succeed(mods.EditorServiceKey, editor),
                }),
              },
              { plugin: mods.createPlayServicePlugin(consoleLog) },
              { plugin: mods.createViewportPlugin(consoleLog) },
            ]);

            const actions = editor.extensions.state.actions;
            const byId = (id: string) => actions.find((a) => a.id === id);

            expect(byId("viewport.frame")?.shortcut).toBe("F");
            expect(byId("viewport.frameAll")?.shortcut).toBe("Shift+F");
            expect(byId("viewport.resetZoom")?.shortcut).toBe("Mod+0");
            expect(byId("viewport.zoomIn")?.shortcut).toBe("Mod+=");
            expect(byId("viewport.zoomOut")?.shortcut).toBe("Mod+-");

            // Even when an entity is selected, Shift+F explicitly triggers frameAll.
            editor.select(["hero"]);
            yield* Effect.promise(() => Promise.resolve(byId("viewport.frameAll")!.run()));
            expect(frameAllCalls).toBe(1);
            expect(frameSelectionCalls).toBe(0);

            yield* Effect.promise(() => Promise.resolve(byId("viewport.frame")!.run()));
            expect(frameSelectionCalls).toBe(1);

            yield* Effect.promise(() => Promise.resolve(byId("viewport.zoomIn")!.run()));
            const cam = zoomSpy.mock.contexts[0] as EditCameraType;
            expect(cam.state.zoom).toBeCloseTo(1.25, 8);

            yield* Effect.promise(() => Promise.resolve(byId("viewport.zoomIn")!.run()));
            expect(cam.state.zoom).toBeCloseTo(1.5625, 8);

            yield* Effect.promise(() => Promise.resolve(byId("viewport.zoomOut")!.run()));
            expect(cam.state.zoom).toBeCloseTo(1.25, 8);

            yield* Effect.promise(() => Promise.resolve(byId("viewport.resetZoom")!.run()));
            expect(cam.state.zoom).toBeCloseTo(1, 8);
          }),
        ),
      );
    } finally {
      zoomSpy.mockRestore();
    }
  });

  test("EditView.menuTargetAt returns empty under=[] + snapped world coordinate on empty canvas even when another entity is selected", () => {
    const registry = makeTestRegistry();
    const docs: DocumentSet = new Map([
      [
        FILE,
        parseDocument(
          JSON.stringify({ entities: { hero: { Transform2D: { x: 40, y: 60 } } } }),
          FILE,
          registry,
        ),
      ],
    ]);
    const { editor } = makeTestEditor(registry, docs);
    editor.viewport.set({ snap: true, gridSize: 16 });
    editor.select(["hero"]);

    const fakeView = {
      editor,
      last: null,
      snapping: true,
      get selection() {
        return editor.ui.state.selection;
      },
      values: { set: () => {} },
      shapes: {
        pickAll: (x: number) => (x === 40 ? ["hero"] : []),
        isBackground: () => false,
      },
      worldAt: (at: { clientX: number; clientY: number }) => ({ x: at.clientX, y: at.clientY }),
      snap: mods.EditView.prototype.snap,
      selectForMenu: mods.EditView.prototype.selectForMenu,
      menuTargetAt: mods.EditView.prototype.menuTargetAt,
    };

    // Empty canvas right-click at (318, 243) snaps to (320, 240) and returns under: [] even though hero is selected.
    expect(fakeView.menuTargetAt({ clientX: 318, clientY: 243 })).toEqual({
      under: [],
      world: { x: 320, y: 240 },
    });

    // Right-clicking directly on hero at (40, 60) returns under: ["hero"].
    expect(fakeView.menuTargetAt({ clientX: 40, clientY: 60 })).toEqual({
      under: ["hero"],
      world: { x: 48, y: 64 },
    });
  });

  test("CanvasMenu places new entities and pasted clipboard entities at snapped world coordinates even while a distant entity is selected", async () => {
    const registry = makeTestRegistry();
    const docs: DocumentSet = new Map([
      [
        FILE,
        parseDocument(
          JSON.stringify({ entities: { hero: { Transform2D: { x: 40, y: 60 } } } }),
          FILE,
          registry,
        ),
      ],
    ]);
    const { editor, session } = makeTestEditor(registry, docs);
    const consoleLog = new mods.ConsoleLog();

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const hostCtx = yield* Layer.build(PluginHost.layer);
          const host = Context.get(hostCtx, PluginHost);
          yield* host.loadAll([
            {
              plugin: definePlugin({
                name: "editor-service",
                provides: [mods.EditorServiceKey],
                layer: () => Layer.succeed(mods.EditorServiceKey, editor),
              }),
            },
            { plugin: mods.createPlayServicePlugin(consoleLog) },
            { plugin: mods.createViewportPlugin(consoleLog) },
          ]);

          let frameAllCount = 0;
          editor.view.set({
            current: {
              frameAll: () => {
                frameAllCount++;
              },
              layerAbove: () => null,
              matrix: () => null,
              center: { x: 0, y: 0 },
            } as never,
          });

          // Distant entity is selected while user right-clicks empty canvas at (320, 240).
          editor.select(["hero"]);
          const snappedWorld = { x: 320, y: 240 };
          let openedCreate = 0;
          const clipboardJson = JSON.stringify(
            copyEntities(session.documents, registry, FILE, ["hero"]),
          );
          const menu = mods.buildCanvasMenuEntries(editor, snappedWorld, {
            onOpenCreate: () => {
              openedCreate++;
            },
            readClipboard: async () => clipboardJson,
          });

          expect(menu.createAndPaste.map((m) => m.id)).toEqual(["canvas.create", "canvas.paste"]);
          expect(menu.viewActions.map((m) => m.id)).toEqual([
            "viewport.frameAll",
            "viewport.resetZoom",
          ]);
          expect(menu.toggles.map((m) => m.id)).toEqual(["canvas.grid", "canvas.snap"]);

          // Clicking "Create entity here ▸" opens the creation list targeting snappedWorld.
          menu.createAndPaste[0]!.run();
          expect(openedCreate).toBe(1);
          const createEntries = mods.buildCreateEntityEntries(editor, { at: snappedWorld });
          expect(createEntries.blank.id).toBe("create.blank");
          expect(createEntries.presets.some((p) => p.id === "create.preset.test/marker")).toBe(
            true,
          );
          createEntries.presets.find((p) => p.id === "create.preset.test/marker")!.run();
          yield* Effect.promise(() => new Promise((r) => setTimeout(r, 10)));

          const afterCreate = resolveDocument(session.documents, registry, FILE);
          expect(afterCreate.entities.get("marker")?.components["Transform2D"]).toEqual({
            x: 320,
            y: 240,
          });

          // Clicking "Paste here" pastes clipboard entity centered at snappedWorld (400, 160).
          const pasteMenu = mods.buildCanvasMenuEntries(
            editor,
            { x: 400, y: 160 },
            {
              onOpenCreate: () => {},
              readClipboard: async () => clipboardJson,
            },
          );
          pasteMenu.createAndPaste[1]!.run();
          yield* Effect.promise(() => new Promise((r) => setTimeout(r, 10)));
          const afterPaste = resolveDocument(session.documents, registry, FILE);
          expect(afterPaste.entities.get("hero-2")?.components["Transform2D"]).toEqual({
            x: 400,
            y: 160,
          });

          // View actions & toggles on CanvasMenu work directly.
          menu.viewActions.find((a) => a.id === "viewport.frameAll")!.run();
          yield* Effect.promise(() => Promise.resolve());
          expect(frameAllCount).toBe(1);
          expect(editor.viewport.state.grid).toBe(true);
          menu.toggles.find((t) => t.id === "canvas.grid")!.run();
          expect(editor.viewport.state.grid).toBe(false);
          expect(editor.viewport.state.snap).toBe(false);
          menu.toggles.find((t) => t.id === "canvas.snap")!.run();
          expect(editor.viewport.state.snap).toBe(true);
        }),
      ),
    );
  });

  test("ViewportContextMenu renders cleanly without throwing", () => {
    const registry = makeTestRegistry();
    const docs: DocumentSet = new Map([
      [
        FILE,
        parseDocument(
          JSON.stringify({ entities: { hero: { Transform2D: { x: 40, y: 60 } } } }),
          FILE,
          registry,
        ),
      ],
    ]);
    const { editor } = makeTestEditor(registry, docs);
    const html = renderToStaticMarkup(
      <mods.EditorProvider value={editor}>
        <mods.ViewportContextMenu
          target={{ kind: "canvas", world: { x: 64, y: 128 }, screen: { x: 100, y: 100 } }}
          trigger={<div data-viewport />}
        />
      </mods.EditorProvider>,
    );
    expect(html).toContain("data-viewport");
  });

  test("runShortcut isolates Shift+F, Mod+0, Mod+=, Mod+- inside input, code editor, and open modal", async () => {
    const registry = makeTestRegistry();
    const docs: DocumentSet = new Map([
      [
        FILE,
        parseDocument(
          JSON.stringify({ entities: { hero: { Transform2D: { x: 100, y: 50 } } } }),
          FILE,
          registry,
        ),
      ],
    ]);
    const { editor } = makeTestEditor(registry, docs);
    const consoleLog = new mods.ConsoleLog();
    editor.view.set({ current: { frameAll: () => {}, frameSelection: () => {} } as never });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const hostCtx = yield* Layer.build(PluginHost.layer);
          const host = Context.get(hostCtx, PluginHost);
          yield* host.loadAll([
            {
              plugin: definePlugin({
                name: "editor-service",
                provides: [mods.EditorServiceKey],
                layer: () => Layer.succeed(mods.EditorServiceKey, editor),
              }),
            },
            { plugin: mods.createPlayServicePlugin(consoleLog) },
            { plugin: mods.createViewportPlugin(consoleLog) },
          ]);

          const isMac = /Mac|iP(?:hone|ad|od)/.test(globalThis.navigator?.platform ?? "");
          const makeTarget = (inside: "canvas" | "input" | "code") =>
            ({
              closest: (selector: string) => {
                if (inside === "input" && selector.includes("input")) return {};
                if (inside === "code" && selector === "[data-code-editor]") return {};
                return null;
              },
            }) as unknown as EventTarget;
          const makeEvent = (shortcut: string, target: EventTarget) => {
            const parts = shortcut.split("+");
            const key = parts.pop()!;
            const wantsMod = parts.includes("Mod");
            return {
              key,
              metaKey: isMac ? wantsMod : false,
              ctrlKey: !isMac && wantsMod,
              shiftKey: parts.includes("Shift"),
              altKey: false,
              isComposing: false,
              keyCode: 0,
              defaultPrevented: false,
              target,
              preventDefault: () => {},
            } as unknown as KeyboardEvent;
          };

          const prevDoc = (globalThis as { document?: unknown }).document;
          try {
            (globalThis as { document?: unknown }).document = { querySelector: () => null };
            // Canvas focus matches all 4 camera shortcuts.
            expect(mods.runShortcut(makeEvent("Shift+F", makeTarget("canvas")), editor)?.id).toBe(
              "viewport.frameAll",
            );
            expect(mods.runShortcut(makeEvent("Mod+0", makeTarget("canvas")), editor)?.id).toBe(
              "viewport.resetZoom",
            );
            expect(mods.runShortcut(makeEvent("Mod+=", makeTarget("canvas")), editor)?.id).toBe(
              "viewport.zoomIn",
            );
            expect(mods.runShortcut(makeEvent("Mod+-", makeTarget("canvas")), editor)?.id).toBe(
              "viewport.zoomOut",
            );

            // Single/Shift+key shortcut blocked inside <input>, while code editor & open modal block all 4.
            expect(mods.runShortcut(makeEvent("Shift+F", makeTarget("input")), editor)).toBeNull();
            for (const sc of ["Shift+F", "Mod+0", "Mod+=", "Mod+-"]) {
              expect(mods.runShortcut(makeEvent(sc, makeTarget("code")), editor)).toBeNull();
            }

            (globalThis as { document?: unknown }).document = { querySelector: () => ({}) };
            for (const sc of ["Shift+F", "Mod+0", "Mod+=", "Mod+-"]) {
              expect(mods.runShortcut(makeEvent(sc, makeTarget("canvas")), editor)).toBeNull();
            }

            // Layered Escape via central selectNone works even when focus is on a toolbar <button>.
            (globalThis as { document?: unknown }).document = { querySelector: () => null };
            let toolCleared = 0;
            const viewLike = Object.create(mods.EditView.prototype) as EditViewType;
            Object.assign(viewLike, {
              editor,
              cancelGesture: () => false,
              values: { set: () => {} },
            });
            editor.view.set({ current: viewLike });
            editor.select(["hero"]);
            editor.viewport.set({ tool: "move" });

            const buttonTarget = {
              closest: (selector: string) => (selector.includes("button") ? {} : null),
            } as unknown as EventTarget;
            const escEvent = () =>
              ({
                key: "Escape",
                metaKey: false,
                ctrlKey: false,
                shiftKey: false,
                altKey: false,
                isComposing: false,
                keyCode: 0,
                defaultPrevented: false,
                target: buttonTarget,
                preventDefault: () => {},
              }) as unknown as KeyboardEvent;

            yield* editor.action(
              {
                id: "selectNone",
                title: "Deselect",
                shortcut: "Escape",
                run() {
                  if (editor.view.state.current?.handleEscape()) return;
                  toolCleared++;
                  editor.select([]);
                },
              },
              "test-escape",
            );
            yield* editor.viewportTool(
              {
                id: "move",
                title: "Move",
                icon: "move",
                create: () => ({}),
              },
              "test-escape",
            );

            // First Escape from toolbar button drops move -> select without clearing selection.
            const firstEsc = mods.runShortcut(escEvent(), editor);
            expect(firstEsc?.id).toBe("selectNone");
            firstEsc!.run();
            expect(editor.viewport.state.tool).toBe("select");
            expect(editor.ui.state.selection).toEqual(["hero"]);
            expect(toolCleared).toBe(0);

            // Second Escape when already on select clears selection.
            const secondEsc = mods.runShortcut(escEvent(), editor);
            expect(secondEsc?.id).toBe("selectNone");
            secondEsc!.run();
            expect(editor.ui.state.selection).toEqual([]);
            expect(toolCleared).toBe(1);
          } finally {
            (globalThis as { document?: unknown }).document = prevDoc;
          }
        }),
      ),
    );
  });

  test("menuTargetAt snaps accurately under non-1x zoom and panned camera, and live mode disables create/paste", () => {
    const registry = makeTestRegistry();
    const docs: DocumentSet = new Map([
      [
        FILE,
        parseDocument(
          JSON.stringify({ entities: { hero: { Transform2D: { x: 40, y: 60 } } } }),
          FILE,
          registry,
        ),
      ],
    ]);
    const { editor } = makeTestEditor(registry, docs);
    editor.viewport.set({ snap: true, gridSize: 16 });
    editor.select(["hero"]);

    const camera = new mods.EditCamera(localStorage);
    camera.set({ x: 200, y: 100, zoom: 2 });
    const view2d = camera.view({ width: 800, height: 600, pixelRatio: 1 }, 0);
    const fakeView = {
      editor,
      last: null,
      snapping: true,
      get selection() {
        return editor.ui.state.selection;
      },
      container: { getBoundingClientRect: () => ({ left: 100, top: 50, width: 800, height: 600 }) },
      render: { screenToWorld: (x: number, y: number) => screenToWorld(view2d, x, y) },
      values: { set: () => {} },
      shapes: { pickAll: () => [], isBackground: () => false },
      worldAt: mods.EditView.prototype.worldAt,
      snap: mods.EditView.prototype.snap,
      selectForMenu: mods.EditView.prototype.selectForMenu,
      menuTargetAt: mods.EditView.prototype.menuTargetAt,
    };

    // Container origin is (100, 50), viewport center is screen (400, 300) -> page (500, 350).
    // At zoom=2 centered at (200, 100), page (530, 384) -> canvas (430, 334) -> world (215, 117) -> snapped (208, 112).
    const target = fakeView.menuTargetAt({ clientX: 530, clientY: 384 });
    expect(target.under).toEqual([]);
    expect(target.world).toEqual({ x: 208, y: 112 });

    // Live / running document disables canvas.create and canvas.paste.
    const liveEditor = Object.create(editor) as EditorService;
    Object.defineProperty(liveEditor, "document", {
      get: () => ({ ...(editor.document as object), live: true }),
    });
    const liveMenu = mods.buildCanvasMenuEntries(liveEditor, target.world, {
      onOpenCreate: () => {},
    });
    expect(liveMenu.createAndPaste.find((m) => m.id === "canvas.create")?.disabled).toBe(true);
    expect(liveMenu.createAndPaste.find((m) => m.id === "canvas.paste")?.disabled).toBe(true);
  });

  test("ViewportPanel never renders a persistent overlay for non-fatal problems and provides dismissible/retryable fatal card only on EditView boot failure", async () => {
    const registry = makeTestRegistry();
    const docs: DocumentSet = new Map([
      [
        FILE,
        parseDocument(
          JSON.stringify({ entities: { hero: { Transform2D: { x: 0, y: 0 } } } }),
          FILE,
          registry,
        ),
      ],
    ]);
    const { editor } = makeTestEditor(registry, docs);
    // Simulate ready session + contentState so ViewportPanel triggers EditView.open.
    const readyConnState = { ...editor.connection.state, source: "ready" as const };
    Object.defineProperty(editor.connection, "state", {
      configurable: true,
      get: () => readyConnState,
    });
    (editor as unknown as { contentState: InstanceType<typeof mods.Store> }).contentState =
      new mods.Store({ status: "ready" });
    const shownPanels: string[] = [];
    (editor as unknown as { showPanel: (id: string) => void }).showPanel = (id: string) => {
      shownPanels.push(id);
    };

    const consoleLog = new mods.ConsoleLog();
    let openAttempt = 0;
    const fakeView = {
      editor,
      problem: new mods.Store<{ readonly document: string | null; readonly frame: string | null }>({
        document: null,
        frame: "[assets] non-fatal warning",
      }),
      cursor: new mods.Store({ world: { x: 10, y: 20 }, screen: null }),
      choice: new mods.Store({ at: null, ids: [] }),
      values: new mods.Store({ shown: null, dragging: false }),
      frameAgain: () => false,
      dispose: () => {},
      focus: () => {},
    };
    const openSpy = spyOn(mods.EditView, "open").mockImplementation(async () => {
      openAttempt++;
      if (openAttempt === 1) throw new Error("Fatal boot error");
      return fakeView as never;
    });

    const dom = installTestDom();
    const prevResizeObserver = (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
      observe() {}
      disconnect() {}
    };
    const prevFocus = dom.doc.body.focus;
    const host = dom.doc.createElement("div");
    dom.doc.body.appendChild(host);
    const root = createRoot(host as unknown as Element);

    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const hostCtx = yield* Layer.build(PluginHost.layer);
            const hostSvc = Context.get(hostCtx, PluginHost);
            let playSvc!: { readonly state: { set: (patch: { readonly run: unknown }) => void } };
            yield* hostSvc.loadAll([
              {
                plugin: definePlugin({
                  name: "editor-service",
                  provides: [mods.EditorServiceKey],
                  layer: () => Layer.succeed(mods.EditorServiceKey, editor),
                }),
              },
              { plugin: mods.createPlayServicePlugin(consoleLog) },
              { plugin: mods.createViewportPlugin(consoleLog) },
              {
                plugin: definePlugin({
                  name: "capture-play",
                  requires: [mods.PlayServiceKey],
                  layer: () =>
                    Layer.effectDiscard(
                      Effect.gen(function* () {
                        playSvc = (yield* mods.PlayServiceKey) as unknown as typeof playSvc;
                      }),
                    ),
                }),
              },
            ]);
            const viewportPanel = editor.extensions.state.panels.find((p) => p.id === "viewport")!;
            yield* Effect.promise(async () => {
              await act(async () => {
                root.render(
                  createElement(
                    mods.TooltipProvider,
                    null,
                    createElement(
                      mods.EditorProvider,
                      { value: editor },
                      createElement(viewportPanel.render),
                    ),
                  ),
                );
              });
              await act(async () => {
                await Promise.resolve();
              });

              // 1. Fatal boot failure shows dismissible/retryable fatal card with Console jump.
              const fatalCard = host.querySelector("[data-viewport-fatal-error]");
              expect(fatalCard).not.toBeNull();
              expect(fatalCard?.textContent).toContain("Fatal boot error");

              const buttons = [...host.querySelectorAll("button")];
              const consoleBtn = buttons.find((b) => b.textContent?.trim() === "Console");
              expect(consoleBtn).toBeDefined();
              const fakeRun = {
                state: new mods.Store({
                  mode: "running",
                  step: 17,
                  first: 0,
                  end: 17,
                  fault: null,
                  divergedAt: null,
                  overrideSteps: [],
                  playback: playbackActions({
                    lifecycle: { kind: "running" },
                    source: "original",
                    service: "ready",
                    authority: "local",
                    history: false,
                    hasLiveTail: false,
                    restriction: null,
                    diverged: false,
                    step: 17,
                    first: 0,
                    end: 17,
                  }),
                }),
                stepRate: 60,
                speedState: new mods.Store({ speed: 1 }),
                uiPick: new mods.Store({ active: false, hoveredId: null }),
                app: { tryGet: () => null },
              };
              const click = (node: unknown) => (node as { click(): void }).click();
              await act(async () => {
                click(consoleBtn);
              });
              expect(shownPanels).toContain("console");

              // Fatal card and dismissed chip never overlay an active Play run.
              await act(async () => {
                playSvc.state.set({ run: fakeRun });
              });
              expect(host.querySelector("[data-viewport-fatal-error]")).toBeNull();
              expect(host.querySelector("[data-viewport-fatal-chip]")).toBeNull();
              expect(host.querySelector("[data-play-steps]")?.textContent).toBe("17 / 17");
              await act(async () => {
                playSvc.state.set({ run: null });
              });
              expect(host.querySelector("[data-viewport-fatal-error]")).not.toBeNull();

              const dismissBtn = [
                ...host.querySelectorAll("[data-viewport-fatal-error] button"),
              ].find((b) => b.textContent?.trim() === "Dismiss");
              expect(dismissBtn).toBeDefined();
              await act(async () => {
                click(dismissBtn);
              });
              expect(host.querySelector("[data-viewport-fatal-error]")).toBeNull();
              expect(host.querySelector("[data-viewport-fatal-chip]")).not.toBeNull();

              await act(async () => {
                playSvc.state.set({ run: fakeRun });
              });
              expect(host.querySelector("[data-viewport-fatal-chip]")).toBeNull();
              await act(async () => {
                playSvc.state.set({ run: null });
              });
              expect(host.querySelector("[data-viewport-fatal-chip]")).not.toBeNull();

              // 2. Retry succeeds -> live EditView renders with NO error banner covering the canvas,
              // and non-fatal view.problem routes to the clickable ViewportStatusHud error badge.
              const chipRetryBtn = host.querySelector("[data-viewport-fatal-chip] button");
              await act(async () => {
                click(chipRetryBtn);
              });
              const retryBtn = [
                ...host.querySelectorAll("[data-viewport-fatal-error] button"),
              ].find((b) => b.textContent?.trim() === "Retry");
              await act(async () => {
                click(retryBtn);
                await Promise.resolve();
              });

              expect(host.querySelector("[data-viewport-fatal-error]")).toBeNull();
              expect(host.textContent).not.toContain("[assets] non-fatal warning");
              const hudBadge = host.querySelector("[data-viewport-error-badge]");
              expect(hudBadge).not.toBeNull();
              await act(async () => {
                click(hudBadge);
              });
              expect(shownPanels.length).toBeGreaterThanOrEqual(2);
            });
          }),
        ),
      );
    } finally {
      await act(async () => {
        root.unmount();
      });
      dom.doc.body.focus = prevFocus;
      (globalThis as { ResizeObserver?: unknown }).ResizeObserver = prevResizeObserver;
      openSpy.mockRestore();
      dom.cleanup();
    }
  });
});
