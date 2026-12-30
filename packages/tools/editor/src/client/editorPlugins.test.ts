import { emptyStats } from "@takten/render";
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { dirname, join } from "node:path";
import { VisualEffects, visualEffectsPlugin } from "@takten/animation/vfx";
import { Assets, assetsPlugin } from "@takten/assets";
import { cameraPlugin } from "@takten/camera";
import { createApp, buildApp } from "@takten/core";
import { graphics3D, terrainSource } from "@takten/graphics3d";
import { terrainKind } from "@takten/graphics3d/authoring";
import { particleLook, Particles, particlesPlugin } from "@takten/particles";
import { headlessForTests } from "@takten/platform/testing";
import { headlessRender } from "@takten/render";
import { spritePlugin } from "@takten/sprite";
import { transformPlugin } from "@takten/transform";
import { ComponentRegistry } from "@takten/scene";
import type { ClientState, SessionClient } from "@takten/session/client";
import {
  definePlugin,
  DuplicateRegistrationError,
  PluginHost,
  PluginLoadError,
  type AnyToolPlugin,
} from "@takten/tools-host/plugins";
import { Context, Effect, Exit, Layer, Scope } from "effect";

import type { display, Transport } from "../plugins/particles/vfxPreview";
import type { EditableProject } from "../project";
import { compileEditorTestModule, EDITOR_TEST_BUILD_TIMEOUT_MS } from "../ui/testBundle";
import type { ConsoleLog } from "./console/log";
import type {
  EditorRegistrationError as EditorRegistrationErrorType,
  EditorService,
  EditorServiceKey as EditorServiceKeyType,
} from "./editor";
import type { bindPageLifecycle as BindPageLifecycleType } from "./main";
import type {
  createPlayServicePlugin as CreatePlayServicePluginType,
  playPlugin as PlayPluginType,
} from "./play/plugin";
import type {
  closeEditorScope as CloseEditorScopeType,
  openScopedEditor as OpenScopedEditorType,
} from "./runtime";
import { withEditorDataFiles } from "./platform";
import type { createPlaySubpackageDataFiles } from "./play/run";
import type { ServiceClient } from "./service";
import { Store } from "./store";
import type { createConsolePlugin as CreateConsolePluginType } from "./console/plugin";
import type { EditCamera } from "./viewport/camera";
import { AppDataFiles } from "./viewport/dataFiles";
import type { createViewportPlugin as CreateViewportPluginType } from "./viewport/plugin";

interface CompiledEditorModules {
  readonly startEditor: (...args: readonly unknown[]) => void;
  readonly bindPageLifecycle: typeof BindPageLifecycleType;
  readonly openScopedEditor: typeof OpenScopedEditorType;
  readonly closeEditorScope: typeof CloseEditorScopeType;
  readonly EditorService: typeof EditorService;
  readonly EditorServiceKey: typeof EditorServiceKeyType;
  readonly EditorRegistrationError: typeof EditorRegistrationErrorType;
  readonly EditCamera: typeof EditCamera;
  readonly ConsoleLog: typeof ConsoleLog;
  readonly createPlayServicePlugin: typeof CreatePlayServicePluginType;
  readonly playPlugin: typeof PlayPluginType;
  readonly createConsolePlugin: typeof CreateConsolePluginType;
  readonly createViewportPlugin: typeof CreateViewportPluginType;
  readonly display: typeof display;
  readonly Transport: typeof Transport;
  readonly createPlaySubpackageDataFiles: typeof createPlaySubpackageDataFiles;
  readonly plugins: readonly AnyToolPlugin[];
}

let mods: CompiledEditorModules;

beforeAll(async () => {
  const clientDir = import.meta.dir;
  const srcDir = dirname(clientDir);
  ({ mods } = await compileEditorTestModule<CompiledEditorModules>({
    resolveFrom: clientDir,
    code: `
export { startEditor, bindPageLifecycle } from ${JSON.stringify(join(clientDir, "main.tsx"))};
export { openScopedEditor, closeEditorScope } from ${JSON.stringify(join(clientDir, "runtime.ts"))};
export { EditorService, EditorServiceKey, EditorRegistrationError } from ${JSON.stringify(join(clientDir, "editor.ts"))};
export { EditCamera } from ${JSON.stringify(join(clientDir, "viewport/camera.ts"))};
export { ConsoleLog } from ${JSON.stringify(join(clientDir, "console/log.ts"))};
export { createPlayServicePlugin, playPlugin } from ${JSON.stringify(join(clientDir, "play/plugin.tsx"))};
export { createConsolePlugin } from ${JSON.stringify(join(clientDir, "console/plugin.tsx"))};
export { createViewportPlugin } from ${JSON.stringify(join(clientDir, "viewport/plugin.tsx"))};
export { display, Transport } from ${JSON.stringify(join(srcDir, "plugins/particles/vfxPreview.ts"))};
export { createPlaySubpackageDataFiles } from ${JSON.stringify(join(clientDir, "play/run.ts"))};
export { plugins } from ${JSON.stringify(join(srcDir, "plugins/index.ts"))};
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

function makeEditor(overrides?: Partial<EditableProject>): EditorService {
  const connection = new Store<ClientState>({
    connection: "open",
    source: "user:test",
    documents: new Map(),
    assets: [],
    data: new Map(),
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
    registry: new ComponentRegistry(),
    dataKinds: [],
    commands: new Set(["tilemap.paint", "tilemap.createTileset"]),
    animationEvents: [],
    generatedFiles: [],
    game: {
      inputs: [],
      configure: () => Effect.die("unused"),
    },
    ...overrides,
  };

  const service = {
    get: () => Promise.resolve({}),
    post: () => Promise.resolve({}),
  } as unknown as ServiceClient;

  return new mods.EditorService({ connection, project, service });
}

let prevLocalStorage: unknown;
let prevSessionStorage: unknown;
let prevWindow: unknown;
let prevRaf: unknown;
let prevCancelRaf: unknown;

beforeEach(() => {
  prevLocalStorage = (globalThis as Record<string, unknown>).localStorage;
  prevSessionStorage = (globalThis as Record<string, unknown>).sessionStorage;
  prevWindow = (globalThis as Record<string, unknown>).window;
  prevRaf = (globalThis as Record<string, unknown>).requestAnimationFrame;
  prevCancelRaf = (globalThis as Record<string, unknown>).cancelAnimationFrame;
  const listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
  const stubWindow = {
    innerWidth: 1280,
    innerHeight: 720,
    addEventListener: (type: string, fn: EventListenerOrEventListenerObject) => {
      let set = listeners.get(type);
      if (!set) listeners.set(type, (set = new Set()));
      set.add(fn);
    },
    removeEventListener: (type: string, fn: EventListenerOrEventListenerObject) => {
      listeners.get(type)?.delete(fn);
    },
  };
  Object.assign(globalThis, {
    localStorage: makeStorage(),
    sessionStorage: makeStorage(),
    window: stubWindow,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
  });
});

afterEach(() => {
  const restore = (key: string, value: unknown) => {
    if (value === undefined) Reflect.deleteProperty(globalThis, key);
    else Object.assign(globalThis, { [key]: value });
  };
  restore("localStorage", prevLocalStorage);
  restore("sessionStorage", prevSessionStorage);
  restore("window", prevWindow);
  restore("requestAnimationFrame", prevRaf);
  restore("cancelAnimationFrame", prevCancelRaf);
});

describe("browser editor Effect PluginHost & ScopedRegistry", () => {
  test("the project's spatial display policy has one owner and ends with its plugin scope", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const editor = makeEditor();
        const preview = () => {};
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* editor.viewportOffsets3D(preview, "ground");
            expect(editor.extensions.state.offsets3D?.apply).toBe(preview);
            const second = yield* Effect.exit(editor.viewportOffsets3D(preview, "other"));
            expect(Exit.isFailure(second)).toBe(true);
          }),
        );
        expect(editor.extensions.state.offsets3D).toBeUndefined();
      }),
    ));

  test("the viewport publishes terrain files by asset name and Play uses its own captured revision", () =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const editor = makeEditor({
            dataKinds: [terrainKind],
            commands: new Set(["terrain.stroke"]),
          });
          const host = Context.get(yield* Layer.build(PluginHost.layer), PluginHost);
          const log = new mods.ConsoleLog();
          yield* host.loadAll([
            {
              plugin: definePlugin({
                name: "editor-service",
                provides: [mods.EditorServiceKey],
                layer: () => Layer.succeed(mods.EditorServiceKey, editor),
              }),
            },
            { plugin: mods.createPlayServicePlugin(log) },
            { plugin: mods.createViewportPlugin(log) },
          ]);
          const source = "terrain/ridge.terrain.json";
          const file = editor.assetFileOf(source);
          const grid = { rows: 1, columns: 1, width: 2, depth: 2, heights: [1, 0, 0, 0] };
          const painted = { ...grid, colors: [0xff0000, 0xffffff, 0xffffff, 0xffffff] };
          const { status } = editor.connection.state;
          const saved = { status, data: new Map([[file, grid]]) };
          const draft = {
            status: { ...status, unsaved: [file] },
            data: new Map([[file, painted]]),
          };
          const platform = headlessForTests({}, yield* Effect.scope);
          const game = () =>
            createApp({ maxEntities: 8, presentationEntities: 8 })
              .use(transformPlugin)
              .use(assetsPlugin)
              .use(spritePlugin)
              .use(cameraPlugin)
              .use(graphics3D())
              .use(headlessRender({ platform }));
          const edit = yield* buildApp(game().includePresentationComponentsInPreview());
          const files = new AppDataFiles(editor, edit, true);
          files.sync(saved);
          expect(terrainSource(edit, source)).toEqual(grid);
          files.sync(draft);
          expect(terrainSource(edit, source)).toEqual(painted);
          const { plugin } = mods.createPlaySubpackageDataFiles(editor, platform, {}, draft);
          const play = yield* buildApp(game().use(plugin));
          files.sync(saved);
          expect(terrainSource(edit, source)).toEqual(grid);
          files.sync({ status, data: new Map() });
          expect(() => terrainSource(edit, source)).toThrow(source);
          expect(terrainSource(play, source)).toEqual(painted);
        }),
      ),
    ));

  test("bundles startEditor and all built-in plugins with unique names", () => {
    expect(typeof mods.startEditor).toBe("function");
    const names = mods.plugins.map((plugin) => plugin.name);
    expect(names.length).toBeGreaterThan(0);
    expect(new Set(names).size).toBe(names.length);
  });

  test("a superseded effect seek publishes only the game frame and closing releases the burst", async () => {
    let pending: FrameRequestCallback | undefined;
    Object.assign(globalThis, {
      requestAnimationFrame(callback: FrameRequestCallback) {
        pending = callback;
        return 1;
      },
      cancelAnimationFrame() {
        pending = undefined;
      },
    });
    const tick = () => {
      const draw = pending!;
      pending = undefined;
      draw(performance.now());
    };
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const platform = headlessForTests({}, yield* Effect.scope);
          const app = yield* buildApp(
            createApp({ maxEntities: 8 })
              .use(transformPlugin)
              .use(assetsPlugin)
              .use(
                particlesPlugin({
                  effects: {
                    sparkle: {
                      max: 4,
                      lifetime: 2,
                      loop: false,
                      speed: 80,
                      bursts: [{ at: 0, count: 4 }],
                    },
                  },
                }),
              )
              .use(
                visualEffectsPlugin({
                  sources: {
                    line: {
                      kind: "path",
                      sample: () => ({ revision: "A", value: () => ({ x: 1, y: 0, z: 0 }) }),
                    },
                  },
                }),
              ),
          );
          const doc = {
            formatVersion: 2,
            space: "planar",
            definitions: {
              jet: {
                kind: "emitter",
                capacity: 1,
                lifetime: 1,
                bursts: [{ at: 0, count: 1 }],
                shape: { kind: "spline", source: "line" },
              },
            },
            layers: [
              { id: "star", source: { recipe: "sparkle" }, start: 0, duration: 10 },
              { id: "jet", source: { program: { id: "jet" } }, start: 0, duration: 10 },
            ],
          } as const;
          const effects = app.get(VisualEffects);
          const handle = yield* effects.prepare(doc, "star.vfx.json");
          const particles = app.get(Particles);
          const positions = () =>
            particles.views.flatMap((view) =>
              Array.from({ length: view.count }, (_, i) =>
                particleLook(
                  { x: 0, y: 0, scaleX: 0, scaleY: 0, rotation: 0, color: 0, frame: 0 },
                  view,
                  i,
                ),
              ),
            );
          const cancel = effects.play(handle, { seed: 7 });
          app.frame(0);
          app.frame(1 / 60);
          const game = positions();
          expect(game).toHaveLength(4);
          cancel();
          app.frame(0);
          const clock = new mods.Transport();
          const controller = new AbortController();
          const frames: (typeof game)[] = [];
          const preview = effects.trace(handle, { seed: 7 }, {});
          const canvas = new EventTarget();
          let drawable = false;
          mods.display(
            {
              draw(play, time, mask) {
                play.sample(time, mask);
                app.frame(0);
              },
              evidence: () => ({
                cpuMs: 0,
                stats: emptyStats(),
                backend: "none",
                quality: preview.current.quality,
                deviceGeneration: 0,
                gpuMs: null,
                overdraw: null,
              }),
              platform,
              canvas,
              orbit: undefined,
              subject: undefined,
              present: () => {
                if (!drawable) return false;
                frames.push(positions());
                return true;
              },
            },
            preview,
            doc,
            clock,
            controller.signal,
          );
          tick();
          expect(clock.state.displayed).toBeNull();
          expect(pending).toBeUndefined();
          clock.seek(1 / 120, 10);
          tick();
          expect(pending).toBeUndefined();
          drawable = true;
          canvas.dispatchEvent(new Event("webglcontextrestored"));
          tick();
          expect(clock.state.displayed).toBe(1 / 120);
          expect(clock.recordedTrace().sourceRevisions).toEqual([
            { layer: "jet", copy: 0, origin: 0, names: ["line"], ticks: [["A"]] },
          ]);
          clock.seek(9, 10);
          tick();
          expect(clock.state.displayed).toBe(1 / 120);
          expect(frames).toHaveLength(1);
          clock.seek(1 / 60, 10);
          for (let i = 0; i < 2 && pending; i++) tick();
          expect(clock.state.displayed).toBe(1 / 60);
          expect(frames).toHaveLength(2);
          expect(frames[1]).toEqual(game);
          clock.toggle(10);
          canvas.dispatchEvent(new Event("webglcontextlost"));
          expect(clock.state.status.kind).toBe("error");
          expect(pending).toBeUndefined();
          clock.seek(0.05, 10);
          expect(pending).toBeUndefined();
          canvas.dispatchEvent(new Event("webglcontextrestored"));
          tick();
          expect(clock.state.displayed).toBe(0.05);
          clock.seek(8, 10);
          tick();
          controller.abort();
          expect(clock.recordedTrace().sourceRevisions).toBeUndefined();
          canvas.dispatchEvent(new Event("webglcontextrestored"));
          expect(pending).toBeUndefined();
          app.frame(0);
          expect(positions()).toHaveLength(0);
        }),
      ),
    );
  });

  test("Play keeps unsaved particles behind their texture gate and uses the captured curve", async () => {
    const editor = makeEditor();
    const file = "assets/late.particle.json";
    const curve = "assets/size.curve.json";
    const def = {
      max: 1,
      lifetime: 1,
      loop: false,
      bursts: [{ at: 0, count: 1 }],
      textures: ["optional/star.png"],
      scale: { min: 1, curve: "size.curve.json" },
    };
    const captured = [{ t: 0, v: 2 }];
    const data = new Map<string, typeof def | typeof captured>([
      [file, def],
      [curve, captured],
    ]);
    const status = { ...editor.connection.state.status, unsaved: [file, curve] };
    const live = new Map(data).set(curve, [{ t: 0, v: 9 }]);
    (editor.connection as unknown as Store<ClientState>).set({ data: live, status });
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const host = Context.get(yield* Layer.build(PluginHost.layer), PluginHost);
          yield* host.loadAll([
            {
              plugin: definePlugin({
                name: "editor-service",
                provides: [mods.EditorServiceKey],
                layer: () => Layer.succeed(mods.EditorServiceKey, editor),
              }),
            },
            { plugin: mods.plugins.find((plugin) => plugin.name === "editor-particles")! },
          ]);
          const subpackages = { "optional/star.png": "optional" };
          const png = new Uint8Array(33);
          png.set([137, 80, 78, 71, 13, 10, 26, 10]);
          new DataView(png.buffer).setUint32(16, 8);
          new DataView(png.buffer).setUint32(20, 8);
          const base = headlessForTests({ readFile: async () => png }, yield* Effect.scope);
          const files = withEditorDataFiles(base, Object.keys(subpackages), [], {
            subpackages,
            dataFiles: {
              "late.vfx.json": JSON.stringify({
                formatVersion: 2,
                space: "planar",
                layers: [
                  { id: "star", source: { particle: "late.particle.json" }, start: 0, duration: 1 },
                ],
              }),
              "late.particle.json": JSON.stringify(def),
              "size.curve.json": JSON.stringify(captured),
            },
          });
          const { platform, plugin } = mods.createPlaySubpackageDataFiles(
            editor,
            files,
            subpackages,
            { data, status },
          );
          const app = yield* buildApp(
            createApp({ maxEntities: 8 })
              .use(transformPlugin)
              .use(assetsPlugin)
              .use(particlesPlugin({ platform }))
              .use(headlessRender({ platform }))
              .use(visualEffectsPlugin({ platform }))
              .use(plugin),
          );
          const assets = app.get(Assets);
          yield* assets.whenLoaded();
          expect(assets.failures()).toEqual([]);
          yield* platform.loadSubpackage("optional");
          const handle = assets.byPath("vfx", "late.vfx.json");
          yield* assets.whenLoaded([handle]);
          app.get(VisualEffects).play(handle, { seed: 1 });
          app.frame(0);
          const view = app.get(Particles).views[0]!;
          expect(view.count).toBe(1);
          const look = { x: 0, y: 0, rotation: 0, scaleX: 0, scaleY: 0, color: 0, frame: 0 };
          particleLook(look, view, 0);
          expect(look.scaleX).toBe(2);
        }),
      ),
    );
  });

  test("loads all built-in editor plugins, cascades unload from PlayService, and empties all extensions on Scope close", async () => {
    const editor = makeEditor();
    const consoleLog = new mods.ConsoleLog();
    let customCleanedUp = false;

    const customPlugin = definePlugin({
      name: "editor-custom-probe",
      requires: [mods.EditorServiceKey],
      layer: () =>
        Layer.effectDiscard(
          Effect.gen(function* () {
            const ed = yield* mods.EditorServiceKey;
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                customCleanedUp = true;
              }),
            );
            yield* ed.componentCard(
              { component: "ProbeComponent", render: () => null },
              "editor-custom-probe",
            );
          }),
        ),
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const hostScope = yield* Scope.make();
        const hostCtx = yield* Layer.build(PluginHost.layer).pipe(Scope.provide(hostScope));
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
          { plugin: mods.createConsolePlugin(consoleLog) },
          { plugin: mods.createViewportPlugin(consoleLog) },
          { plugin: mods.playPlugin },
          ...mods.plugins.map((plugin) => ({ plugin })),
          { plugin: customPlugin },
        ]);

        // Verify key contributions from multiple plugins are active.
        expect(editor.extensions.state.panels.map((p) => p.id)).toContain("viewport");
        expect(editor.extensions.state.panels.map((p) => p.id)).toContain("play");
        expect(editor.extensions.state.panels.map((p) => p.id)).toContain("console");
        expect(editor.extensions.state.panels.map((p) => p.id)).toContain("performance");
        expect(editor.extensions.state.panels.map((p) => p.id)).toContain("assets");
        expect(editor.extensions.state.tools.map((tool) => tool.id)).toContain("move");
        expect(editor.extensions.state.actions.map((a) => a.id)).toContain("tool.move");
        expect(editor.extensions.state.cards.has("ProbeComponent")).toBe(true);
        expect(editor.extensions.state.fileKinds.length).toBeGreaterThan(0);
        expect(editor.extensions.state.fileKinds.find((k) => k.files === ".csv")?.title).toBe(
          "Tables",
        );
        expect(editor.extensions.state.fileKinds.find((k) => k.files === ".messages")?.title).toBe(
          "I18n Catalogs",
        );
        expect(editor.kindOf("assets/head.voxel")?.create?.form).toBeDefined();
        const conflict = yield* Effect.result(
          Effect.scoped(
            editor.fileKind(
              { files: ".voxel", title: "Other model", icon: "mesh" },
              "other-models",
            ),
          ),
        );
        expect(conflict).toMatchObject({
          failure: {
            what: "file kind",
            key: ".voxel",
            owner: "other-models",
            existingOwner: "editor-voxel",
          },
        });

        // Unloading a single plugin removes only its scoped contributions.
        yield* host.unload("editor-transform");
        expect(editor.extensions.state.tools.map((tool) => tool.id)).not.toContain("move");
        expect(editor.extensions.state.actions.map((a) => a.id)).not.toContain("tool.move");
        expect(editor.extensions.state.tools.map((tool) => tool.id)).toContain("select");

        // Unloading PlayService cascades to play, performance, console, and viewport plugins.
        yield* host.unload("editor-play-service");
        const remainingPanels = editor.extensions.state.panels.map((p) => p.id);
        expect(remainingPanels).not.toContain("play");
        expect(remainingPanels).not.toContain("performance");
        expect(remainingPanels).not.toContain("console");
        expect(remainingPanels).not.toContain("viewport");
        expect(remainingPanels).toContain("assets");
        expect(editor.extensions.state.actions.map((a) => a.id)).not.toContain("play.toggle");

        // Closing the host scope releases every remaining plugin and runs finalizers.
        yield* Scope.close(hostScope, Exit.void);
        expect(customCleanedUp).toBe(true);
        expect(editor.extensions.state.panels).toEqual([]);
        expect(editor.extensions.state.actions).toEqual([]);
        expect(editor.extensions.state.cards.size).toBe(0);
        expect(editor.extensions.state.documentInspectors).toEqual([]);
        expect(editor.extensions.state.fileKinds).toEqual([]);
        expect(editor.extensions.state.dataFiles).toEqual([]);
        expect(editor.extensions.state.tools).toEqual([]);
        expect(editor.extensions.state.handles).toEqual([]);
        expect(editor.extensions.state.bounds).toEqual([]);
        expect(editor.extensions.state.outlines).toEqual([]);
        expect(editor.extensions.state.icons).toEqual([]);
        expect(editor.extensions.state.itemNames).toEqual([]);
        expect(editor.extensions.state.fieldControls).toEqual([]);
        expect(editor.extensions.state.uiWritebacks).toEqual([]);
      }),
    );
  });

  test("rejects duplicate panel, card, action, and same-tool shortcut without leaking partial registrations", async () => {
    const editor = makeEditor();

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* editor.panel(
            { id: "dup", title: "A", icon: "tree", area: "left", render: () => null },
            "plugin-a",
          );
          const dupPanel = yield* Effect.exit(
            editor.panel(
              { id: "dup", title: "B", icon: "tree", area: "left", render: () => null },
              "plugin-b",
            ),
          );
          expect(Exit.isFailure(dupPanel)).toBe(true);
          if (Exit.isFailure(dupPanel)) {
            const err = dupPanel.cause.reasons[0];
            expect(err?._tag).toBe("Fail");
            if (err?._tag === "Fail") {
              expect(err.error).toBeInstanceOf(DuplicateRegistrationError);
              if (err.error instanceof DuplicateRegistrationError) {
                expect(err.error.what).toBe("panel");
                expect(err.error.owner).toBe("plugin-b");
                expect(err.error.existingOwner).toBe("plugin-a");
              }
            }
          }

          yield* editor.componentCard({ component: "Sprite", render: () => null }, "plugin-a");
          const dupCard = yield* Effect.exit(
            editor.componentCard({ component: "Sprite", render: () => null }, "plugin-b"),
          );
          expect(Exit.isFailure(dupCard)).toBe(true);

          yield* editor.action(
            { id: "act.a", title: "A", shortcut: "Mod+1", run: () => {} },
            "plugin-a",
          );
          // Same shortcut for another action without tool must fail without registering `act.b`.
          const dupShortcut = yield* Effect.exit(
            editor.action(
              { id: "act.b", title: "B", shortcut: "Mod+1", run: () => {} },
              "plugin-b",
            ),
          );
          expect(Exit.isFailure(dupShortcut)).toBe(true);
          expect(editor.extensions.state.actions.map((a) => a.id)).toEqual(["act.a"]);

          // Same shortcut scoped to a different tool is allowed.
          yield* editor.action(
            { id: "act.tool", title: "Tool", shortcut: "Mod+1", tool: "tiles", run: () => {} },
            "plugin-b",
          );
          expect(editor.extensions.state.actions.map((a) => a.id)).toEqual(["act.a", "act.tool"]);
        }),
      ),
    );
  });

  test("rolls back earlier registrations when a plugin fails midway inside PluginHost", async () => {
    const editor = makeEditor();

    const failingPlugin = definePlugin({
      name: "editor-half-broken",
      requires: [mods.EditorServiceKey],
      layer: () =>
        Layer.effectDiscard(
          Effect.gen(function* () {
            const ed = yield* mods.EditorServiceKey;
            yield* ed.panel(
              { id: "ephemeral", title: "Temp", icon: "tree", area: "left", render: () => null },
              "editor-half-broken",
            );
            // Collide with itself on duplicate action id to force rollback.
            yield* ed.action({ id: "same", title: "1", run: () => {} }, "editor-half-broken");
            yield* ed.action({ id: "same", title: "2", run: () => {} }, "editor-half-broken");
          }),
        ),
    });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const hostCtx = yield* Layer.build(PluginHost.layer);
          const host = Context.get(hostCtx, PluginHost);
          yield* host.load({
            plugin: definePlugin({
              name: "editor-service",
              provides: [mods.EditorServiceKey],
              layer: () => Layer.succeed(mods.EditorServiceKey, editor),
            }),
          });
          const exit = yield* Effect.exit(host.load({ plugin: failingPlugin }));
          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            const reason = exit.cause.reasons[0];
            expect(reason?._tag).toBe("Fail");
            if (reason?._tag === "Fail") {
              expect(reason.error).toBeInstanceOf(PluginLoadError);
            }
          }
          // Every partial registration from the failed plugin must be rolled back.
          expect(editor.extensions.state.panels).toEqual([]);
          expect(editor.extensions.state.actions).toEqual([]);
        }),
      ),
    );
  });

  test("bindPageLifecycle preserves plugins and page resources on BFCache pagehide/pageshow and tears down on genuine unload or startup failure", async () => {
    const editor = makeEditor();
    const consoleLog = new mods.ConsoleLog();
    const pageTarget = new EventTarget();
    const events: string[] = [];
    let restores = 0;
    let unloads = 0;

    const makePageTransition = (type: "pagehide" | "pageshow", persisted: boolean): Event => {
      const ev = new Event(type);
      Object.defineProperty(ev, "persisted", { value: persisted });
      return ev;
    };

    await mods.openScopedEditor((pageScope) =>
      Effect.gen(function* () {
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            events.push("acquire:connection");
          }),
          () =>
            Effect.sync(() => {
              events.push("release:connection");
            }),
        );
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
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            events.push("acquire:root");
          }),
          () =>
            Effect.sync(() => {
              events.push("release:root");
            }),
        );
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            mods.bindPageLifecycle(pageScope, {
              target: pageTarget,
              close: mods.closeEditorScope,
              onRestore: () => {
                restores++;
              },
              onUnload: () => {
                unloads++;
              },
            }),
          ),
          (stop) => Effect.sync(stop),
        );
      }),
    );

    expect(editor.extensions.state.panels.map((p) => p.id)).toContain("viewport");

    // BFCache suspend (`persisted: true`) must NOT tear down plugins or page resources.
    pageTarget.dispatchEvent(makePageTransition("pagehide", true));
    expect(editor.extensions.state.panels.map((p) => p.id)).toContain("viewport");
    expect(events).toEqual(["acquire:connection", "acquire:root"]);

    // BFCache restore (`pageshow` with `persisted: true`) triggers `onRestore` while plugins stay live.
    pageTarget.dispatchEvent(makePageTransition("pageshow", true));
    expect(restores).toBe(1);
    expect(unloads).toBe(0);
    expect(editor.extensions.state.panels.map((p) => p.id)).toContain("viewport");

    // Genuine unload (`persisted: false`) invokes `onUnload` synchronously and closes the unified page scope in LIFO order.
    pageTarget.dispatchEvent(makePageTransition("pagehide", false));
    expect(unloads).toBe(1);
    pageTarget.dispatchEvent(makePageTransition("pagehide", false));
    expect(events).toEqual([
      "acquire:connection",
      "acquire:root",
      "release:root",
      "release:connection",
    ]);
    expect(editor.extensions.state.panels).toEqual([]);
    expect(editor.extensions.state.actions).toEqual([]);

    // Repeated events after unload are no-ops.
    pageTarget.dispatchEvent(makePageTransition("pagehide", false));
    pageTarget.dispatchEvent(makePageTransition("pageshow", true));
    expect(restores).toBe(1);
    expect(events).toHaveLength(4);

    // Mid-startup failure rolls back already-acquired page resources automatically.
    let leakedReleased = false;
    await expect(
      mods.openScopedEditor(() =>
        Effect.gen(function* () {
          yield* Effect.acquireRelease(Effect.void, () =>
            Effect.sync(() => {
              leakedReleased = true;
            }),
          );
          return yield* Effect.fail(new Error("boom during startup"));
        }),
      ),
    ).rejects.toThrow("boom during startup");
    expect(leakedReleased).toBe(true);
  });

  test("EditCamera detaches pagehide listener on plugin unload so only the active camera writes on pagehide", async () => {
    const writes: { readonly key: string; readonly value: string }[] = [];
    const backing = makeStorage();
    const spyStorage: Storage = {
      get length() {
        return backing.length;
      },
      clear: () => backing.clear(),
      getItem: (key) => backing.getItem(key),
      key: (index) => backing.key(index),
      removeItem: (key) => backing.removeItem(key),
      setItem: (key, value) => {
        writes.push({ key, value });
        backing.setItem(key, value);
      },
    };

    // Direct two-generation camera lifecycle on one EventTarget.
    const target = new EventTarget();
    const cam1 = new mods.EditCamera(spyStorage, "cam.test");
    const stop1 = cam1.persist(target);
    cam1.open("scenes/a.scene");
    cam1.pan(10, 20);
    stop1();

    const cam2 = new mods.EditCamera(spyStorage, "cam.test");
    const stop2 = cam2.persist(target);
    expect(cam2.open("scenes/a.scene")).toBe(true);
    expect(cam2.state).toEqual(cam1.state);
    cam2.pan(30, 40);

    writes.length = 0;
    target.dispatchEvent(new Event("pagehide"));
    expect(writes).toHaveLength(1);
    const saved = JSON.parse(writes[0]!.value) as [
      string,
      { readonly state: { readonly x: number; readonly y: number } },
    ][];
    expect(saved[0]?.[1].state).toEqual(cam2.state);
    stop2();

    // Even when `storage.setItem` throws (e.g. quota exceeded), cleanup must still detach `pagehide`.
    let throwingWrites = 0;
    const quotaTarget = new EventTarget();
    const throwingStorage: Storage = {
      ...spyStorage,
      getItem: () => null,
      setItem: () => {
        throwingWrites++;
        throw new Error("QuotaExceededError");
      },
    };
    const camQuota = new mods.EditCamera(throwingStorage, "cam.quota");
    const stopQuota = camQuota.persist(quotaTarget);
    expect(() => stopQuota()).toThrow("QuotaExceededError");
    expect(throwingWrites).toBe(1);
    quotaTarget.dispatchEvent(new Event("pagehide"));
    expect(throwingWrites).toBe(1);

    // End-to-end through PluginHost unloading & reloading viewport and particles plugins.
    const winTarget = new EventTarget();
    Object.assign(globalThis, {
      sessionStorage: spyStorage,
      window: Object.assign(winTarget, { innerWidth: 1280, innerHeight: 720 }),
    });

    const editor = makeEditor();
    const consoleLog = new mods.ConsoleLog();
    const particlesPlugin = mods.plugins.find((plugin) => plugin.name === "editor-particles");
    expect(particlesPlugin).toBeDefined();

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
            { plugin: particlesPlugin! },
          ]);

          yield* host.unload("editor-viewport");
          yield* host.unload("editor-particles");
          yield* host.load({ plugin: mods.createViewportPlugin(consoleLog) });

          writes.length = 0;
          winTarget.dispatchEvent(new Event("pagehide"));
          expect(writes.filter((w) => w.key === "takten-editor.places")).toHaveLength(1);
          expect(writes.filter((w) => w.key === "takten-editor.particles")).toHaveLength(0);
        }),
      ),
    );
  });

  test("uiWriteback validates adapter/order through Effect error channel and rejects duplicate adapter IDs", async () => {
    const editor = makeEditor();

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          // Nullish adapter must fail via Effect error channel rather than throwing synchronously.
          const nullExit = yield* Effect.exit(
            editor.uiWriteback(null as unknown as never, "plugin-a"),
          );
          expect(Exit.isFailure(nullExit)).toBe(true);
          if (Exit.isFailure(nullExit)) {
            const err = nullExit.cause.reasons[0];
            expect(err?._tag).toBe("Fail");
            if (err?._tag === "Fail") {
              expect(err.error).toBeInstanceOf(mods.EditorRegistrationError);
            }
          }

          // Non-finite order must fail with EditorRegistrationError.
          const nanOrderExit = yield* Effect.exit(
            editor.uiWriteback(
              {
                id: "bad-order",
                title: "Bad Order",
                order: Number.NaN,
                canWriteBack: () => true,
                writeBack: () => {},
              },
              "plugin-a",
            ),
          );
          expect(Exit.isFailure(nanOrderExit)).toBe(true);
          if (Exit.isFailure(nanOrderExit)) {
            const err = nanOrderExit.cause.reasons[0];
            expect(err?._tag).toBe("Fail");
            if (err?._tag === "Fail") {
              expect(err.error).toBeInstanceOf(mods.EditorRegistrationError);
              if (err.error instanceof mods.EditorRegistrationError) {
                expect(err.error.reason).toContain("finite number");
              }
            }
          }

          yield* editor.uiWriteback(
            {
              id: "ui.writeback.shared",
              title: "First",
              order: 5,
              canWriteBack: () => true,
              writeBack: () => ({ applied: true }),
            },
            "plugin-a",
          );

          // Duplicate adapter.id must be rejected with DuplicateRegistrationError.
          const dupExit = yield* Effect.exit(
            editor.uiWriteback(
              {
                id: "ui.writeback.shared",
                title: "Second",
                order: 10,
                canWriteBack: () => true,
                writeBack: () => ({ applied: true }),
              },
              "plugin-b",
            ),
          );
          expect(Exit.isFailure(dupExit)).toBe(true);
          if (Exit.isFailure(dupExit)) {
            const err = dupExit.cause.reasons[0];
            expect(err?._tag).toBe("Fail");
            if (err?._tag === "Fail") {
              expect(err.error).toBeInstanceOf(DuplicateRegistrationError);
              if (err.error instanceof DuplicateRegistrationError) {
                expect(err.error.what).toBe("ui writeback");
                expect(err.error.existingOwner).toBe("plugin-a");
              }
            }
          }

          expect(editor.extensions.state.uiWritebacks.map((a) => a.id)).toEqual([
            "ui.writeback.shared",
          ]);
        }),
      ),
    );
  });
});
