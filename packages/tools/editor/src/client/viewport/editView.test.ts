import { beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { animationPlugin, Animations } from "@takten/animation";
import { compileClip } from "@takten/animation/documents";
import { showPose } from "@takten/animation/editing";
import { assetsPlugin } from "@takten/assets";
import { Camera2D, cameraPlugin } from "@takten/camera";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { defineComponent, f32 } from "@takten/ecs";
import { DEFAULT_LAYERS, headlessRender, Render } from "@takten/render";
import {
  ComponentRegistry,
  compileScene,
  parseDocument,
  resolveDocument,
  spawnScene,
} from "@takten/scene";
import { Text2D, fixedGlyphs, textPlugin, textString } from "@takten/text";
import { authoring as textAuthoring } from "@takten/text/authoring";
import { addTransform, transformPlugin } from "@takten/transform";
import { authoring as transformAuthoring } from "@takten/transform/authoring";
import { Effect } from "effect";

import { EMPTY_CONTENT_META, EMPTY_CONTENT_SNAPSHOT } from "../../contentTypes";
import type { EditableProject } from "../../project";
import { withPatchedGlobals } from "../../testing";
import { compileEditorTestModule, EDITOR_TEST_BUILD_TIMEOUT_MS } from "../../ui/testBundle";
import { installTestDom } from "../../ui/testDomHarness";
import type { Pose } from "../pose";
import { Store } from "../store";
import { EditCamera } from "./camera";
import { canvasColor } from "./colors";
import type {
  assetResolver as AssetResolverType,
  EditView as EditViewType,
  handleViewportEscape as HandleEscapeType,
} from "./editView";

let assetResolver: typeof AssetResolverType;
let EditViewClass: typeof EditViewType;
let handleViewportEscape: typeof HandleEscapeType;

beforeAll(async () => {
  const viewportDir = import.meta.dir;
  ({
    mods: { assetResolver, EditView: EditViewClass, handleViewportEscape },
  } = await compileEditorTestModule<{
    readonly assetResolver: typeof AssetResolverType;
    readonly EditView: typeof EditViewType;
    readonly handleViewportEscape: typeof HandleEscapeType;
  }>({
    resolveFrom: viewportDir,
    code: `export { assetResolver, EditView, handleViewportEscape } from ${JSON.stringify(join(viewportDir, "editView.ts"))};\n`,
  }));
}, EDITOR_TEST_BUILD_TIMEOUT_MS);

test("the edit viewport opens a presentation-only prefab and scrubs its clip", async () => {
  const Glow = defineComponent("Glow", { amount: f32(0) });
  const registry = new ComponentRegistry().register(Glow);
  const file = "glow.prefab";
  const documents = new Map([
    [
      file,
      parseDocument('{"root":"glow","entities":{"glow":{"Glow":{"amount":2}}}}', file, registry),
    ],
  ]);
  const resolved = resolveDocument(documents, registry, file);
  let wantedPose: Pose | null = null;
  const pose = new Store({ shown: null });
  const editor = {
    registry,
    project: {
      dataKinds: [],
      generatedFiles: [],
      viewSize: { width: 640, height: 360 },
      game: {
        configure: () =>
          Effect.succeed(
            createApp({ maxEntities: 8 })
              .use(transformPlugin)
              .use(assetsPlugin)
              .use(animationPlugin())
              .use(headlessRender())
              .presentationComponent(Glow),
          ),
      },
    },
    connection: new Store({
      documents,
      assets: [],
      data: new Map(),
      status: { unsaved: [], conflicts: [] },
    }),
    contentSnapshot: new Store(EMPTY_CONTENT_SNAPSHOT),
    contentMeta: new Store(EMPTY_CONTENT_META),
    ui: new Store({ file, selection: [] }),
    viewport: new Store({ lighting: true, grid: false, ui: false }),
    extensions: new Store({ handles: [], bounds: [], outlines: [], icons: [] }),
    running: new Store({ resolved: null }),
    marks: new Store({ entities: [] }),
    pose,
    get wantedPose() {
      return wantedPose;
    },
    validDocument: () => resolved,
    problemsOf: () => resolved.diagnostics,
  } as unknown as Parameters<typeof EditViewClass.open>[0]["editor"];
  const dom = installTestDom();
  const camera = new EditCamera({ getItem: () => null } as unknown as Storage);
  try {
    await withPatchedGlobals({ matchMedia: () => ({ addEventListener() {} }) }, async () => {
      const view = await EditViewClass.open({
        container: dom.doc.body as unknown as HTMLElement,
        editor,
        camera,
        log: {
          configure() {},
          inEditView(fn: () => void) {
            fn();
          },
        } as Parameters<typeof EditViewClass.open>[0]["log"],
      });
      try {
        const root = view.entity("glow");
        expect(view.problem.state.document).toBeNull();
        expect(view.app.world.getField(root!, Glow, "amount")).toBe(2);
        view.app.get(Animations).defineClip(
          "pulse",
          compileClip(
            {
              length: 1,
              tracks: { "Glow.amount": { keys: { 0: 2, 1: 10 } } },
            },
            "pulse.clip.json",
            { registry },
          ),
        );
        wantedPose = {
          file,
          of: "pulse",
          apply: (app, entity) => showPose(app, entity("glow")!, "pulse", 0.5),
          rewrite: (commands) => commands,
        };
        await dom.flushRaf(1);
        expect(view.problem.state.document).toBeNull();
        expect(view.app.world.getField(root!, Glow, "amount")).toBe(6);
        expect(view.app.stepIndex).toBe(0);
      } finally {
        view.dispose();
      }
    });
  } finally {
    dom.cleanup();
  }
});

function createTestTextApp(customResolve?: EditableProject["game"]["resolveAsset"]) {
  const app = buildTestApp(
    createApp({ maxEntities: 8 })
      .use(assetsPlugin)
      .use(transformPlugin)
      .use(textPlugin({ glyphs: fixedGlyphs })),
  );
  const project = {
    game: customResolve ? { resolveAsset: customResolve } : {},
  } as unknown as EditableProject;
  return { app, resolveAsset: assetResolver(project, app) };
}

describe("EditView assetResolver", () => {
  test("resolves { asset: 'string' } fields via pinText so Text2D handles survive in StringTable", () => {
    const registry = new ComponentRegistry({ names: { layer: ["default"] } }).use(
      transformAuthoring,
      textAuthoring,
    );
    const { app, resolveAsset } = createTestTextApp();
    const empty = app.world.snapshot();

    const file = "scenes/launch.scene";
    const doc = parseDocument(
      JSON.stringify({
        entities: {
          title: {
            Text2D: {
              text: "xiaoshuiguai.cn",
              message: true,
              params: '{"tier":1}',
            },
          },
        },
      }),
      file,
      registry,
    );
    const documents = new Map([[file, doc]]);
    const instance = spawnScene(
      app.world,
      compileScene(file, { documents, registry, resolveAsset }),
    );
    const entity = instance.entities.get("title")!;
    const textHandle = app.world.get(entity, Text2D).text;
    const paramsHandle = app.world.get(entity, Text2D).params;

    expect(textString(app.world, textHandle)).toBe("xiaoshuiguai.cn");
    expect(textString(app.world, paramsHandle)).toBe('{"tier":1}');

    // Advancing steps and sweeping must not discard pinned handles, and restoring snapshot clears them cleanly.
    app.step();
    expect(textString(app.world, textHandle)).toBe("xiaoshuiguai.cn");
    app.world.restore(empty);
    expect(() => textString(app.world, textHandle)).toThrow(/no string has the handle/);
  });

  test("routes 'string' assets through pinText even when game provides a custom resolveAsset", () => {
    const seen: string[] = [];
    const { app, resolveAsset } = createTestTextApp(() => (kind, path) => {
      seen.push(`${kind}:${path}`);
      return 12345;
    });

    const handle = resolveAsset("string", "xiaoshuiguai.cn");
    expect(textString(app.world, handle)).toBe("xiaoshuiguai.cn");
    expect(resolveAsset("clip", "idle.clip")).toBe(12345);
    expect(seen).toEqual(["clip:idle.clip"]);
  });
});

describe("layered Escape viewport fallback", () => {
  function makeEscapeHarness(
    initialTool: string,
    actions: readonly { readonly tool?: string; readonly shortcut?: string }[] = [],
  ) {
    let tool = initialTool;
    let selection = ["hero", "enemy"];
    let valuesCleared = 0;
    const editor = {
      get activeTool() {
        return { id: tool };
      },
      viewport: {
        set(next: { readonly tool?: string }) {
          if (next.tool !== undefined) tool = next.tool;
        },
      },
      extensions: { state: { actions } },
      blocked: () => null,
      select(next: readonly string[]) {
        selection = [...next];
      },
    };
    return {
      editor: editor as never,
      get tool() {
        return tool;
      },
      get selection() {
        return selection;
      },
      get valuesCleared() {
        return valuesCleared;
      },
      clearValues: () => {
        valuesCleared++;
      },
    };
  }

  test("cancels active drag/nudge first without changing tool or clearing selection", () => {
    const h = makeEscapeHarness("move");
    const handled = handleViewportEscape({
      editor: h.editor,
      cancelGesture: () => true,
      clearValues: h.clearValues,
    });
    expect(handled).toBe(true);
    expect(h.tool).toBe("move");
    expect(h.selection).toEqual(["hero", "enemy"]);
  });

  test("first Escape on move/rotate/scale drops back to select while preserving selection, second Escape falls through to clear selection", () => {
    for (const active of ["move", "rotate", "scale"] as const) {
      const h = makeEscapeHarness(active);
      const first = handleViewportEscape({
        editor: h.editor,
        cancelGesture: () => false,
        clearValues: h.clearValues,
      });
      expect(first).toBe(true);
      expect(h.tool).toBe("select");
      expect(h.selection).toEqual(["hero", "enemy"]);
      expect(h.valuesCleared).toBe(1);

      const second = handleViewportEscape({
        editor: h.editor,
        cancelGesture: () => false,
        clearValues: h.clearValues,
      });
      expect(second).toBe(false);
    }
  });

  test("yields to tools that own a tool-scoped Escape action (e.g. tiles/paths)", () => {
    const h = makeEscapeHarness("tiles", [{ tool: "tiles", shortcut: "Escape" }]);
    const handled = handleViewportEscape({
      editor: h.editor,
      cancelGesture: () => false,
      clearValues: h.clearValues,
    });
    expect(handled).toBe(false);
    expect(h.tool).toBe("tiles");
    expect(h.selection).toEqual(["hero", "enemy"]);
  });
});

describe("EditView ergonomics & lifecycle guards", () => {
  function makeListenerTarget() {
    const listeners = new Map<string, ((event: unknown) => void)[]>();
    return {
      style: { cursor: "" },
      addEventListener(type: string, fn: (event: unknown) => void) {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
      dispatch(type: string, event: Record<string, unknown> = {}) {
        for (const fn of listeners.get(type) ?? []) fn(event);
      },
      focus() {},
      setPointerCapture() {},
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
    };
  }

  function makeFakeEditView(wheelBehavior: "zoom" | "pan" = "pan") {
    const container = makeListenerTarget();
    const win = makeListenerTarget();
    const fullContainer = {
      ...container,
      ownerDocument: { defaultView: win },
    };
    const panCalls: { dx: number; dy: number }[] = [];
    const nudge = {
      end() {},
      cancel: () => false,
      press: () => false,
      release() {},
    };
    const proto = EditViewClass.prototype as unknown as Record<string, unknown>;
    const view = Object.create(EditViewClass.prototype) as Record<string, unknown>;
    Object.assign(view, {
      container: fullContainer,
      camera: {
        pan(dx: number, dy: number) {
          panCalls.push({ dx, dy });
        },
        zoomAt() {},
        stay() {},
      },
      editor: {
        ui: { state: { selection: [] } },
        activeTool: { id: "select" },
        viewport: { set() {} },
        extensions: { state: { actions: [] } },
        blocked: () => null,
        select() {},
      },
      getWheelBehavior: () => wheelBehavior,
      classifyWheel: (
        event: { ctrlKey?: boolean; metaKey?: boolean; deltaMode?: number; deltaY: number },
        behavior: "zoom" | "pan",
      ) => (event.ctrlKey || event.metaKey ? "pinch" : behavior === "pan" ? "pan" : "wheel-zoom"),
      nudge,
      revealing: { cancel() {} },
      values: { set() {} },
      gesture: null,
      rightPressed: null,
      last: null,
      over: null,
      render: { screenToWorld: (x: number, y: number) => ({ x, y }) },
      shapes: { pickAll: () => [], markerAt: () => null, isBackground: () => false },
      handles: new Map(),
      tool: null,
      interactions: () => [],
      markDirty() {},
    });
    const controller = new AbortController();
    (proto["listen"] as (signal: AbortSignal) => void).call(view, controller.signal);
    return { view, container: fullContainer, win, panCalls };
  }

  test("a handle tag stays open for its controls and closes on focus loss", () => {
    const { view, container, win } = makeFakeEditView();
    const input = {};
    const values = {
      shown: "point" as string | null,
      set(next: { shown: string | null }) {
        this.shown = next.shown;
      },
    };
    view["values"] = values;
    view["valuesBox"] = { contains: (node: unknown) => node === input };
    container.dispatch("blur", { currentTarget: container, relatedTarget: input });
    expect(values.shown).toBe("point");
    win.dispatch("blur");
    expect(values.shown).toBeNull();
    values.shown = "point";
    container.dispatch("blur", { currentTarget: container, relatedTarget: {} });
    expect(values.shown).toBeNull();
  });

  test("cancelGesture resets cursor and window/container blur cancels active Alt+Drag gesture", () => {
    const { view, container, win } = makeFakeEditView();
    let cancelled = 0;
    view["gesture"] = {
      cursor: "copy",
      move() {},
      end() {},
      cancel() {
        cancelled++;
      },
    };
    container.style.cursor = "copy";

    win.dispatch("blur");
    expect(cancelled).toBe(1);
    expect(view["gesture"]).toBeNull();
    expect(container.style.cursor).toBe("");

    // Also cancels on container blur.
    view["gesture"] = {
      cursor: "copy",
      move() {},
      end() {},
      cancel() {
        cancelled++;
      },
    };
    container.style.cursor = "copy";
    container.dispatch("blur");
    expect(cancelled).toBe(2);
    expect(view["gesture"]).toBeNull();
    expect(container.style.cursor).toBe("");
  });

  test("canOpenContextMenu suppresses mid-drag and right-drag past CLICK_RANGE, allows stationary right-click", () => {
    const { view, container } = makeFakeEditView();
    const canOpen = EditViewClass.prototype.canOpenContextMenu.bind(view);

    // Mid-drag suppression:
    view["gesture"] = { move() {}, end() {}, cancel() {} };
    expect(canOpen({ clientX: 50, clientY: 50 })).toBe(false);
    view["gesture"] = null;

    // Stationary right-click opens:
    container.dispatch("pointerdown", { button: 2, clientX: 100, clientY: 100 });
    expect(canOpen({ clientX: 101, clientY: 101 })).toBe(true);

    // Right-drag beyond CLICK_RANGE suppresses contextmenu:
    container.dispatch("pointerdown", { button: 2, clientX: 100, clientY: 100 });
    container.dispatch("pointermove", { clientX: 120, clientY: 100 });
    container.dispatch("pointerup", { button: 2, clientX: 120, clientY: 100 });
    expect(canOpen({ clientX: 120, clientY: 100 })).toBe(false);
  });

  test("wheel pan normalizes DOM_DELTA_LINE (deltaMode=1) instead of panning raw line count", () => {
    const { container, panCalls } = makeFakeEditView("pan");
    container.dispatch("wheel", {
      deltaX: 0,
      deltaY: 3,
      deltaMode: 1,
      ctrlKey: false,
      metaKey: false,
      preventDefault() {},
    });
    expect(panCalls).toEqual([{ dx: -0, dy: -72 }]);
  });

  test("Alt+hover in move mode only shows copy cursor when hovering the move tool itself, not unrelated handles", () => {
    const { view } = makeFakeEditView();
    const hoverCursor = (
      EditViewClass.prototype as unknown as Record<
        string,
        (p: Record<string, unknown>, space: boolean) => string
      >
    )["hoverCursor"]!;

    const handleInteraction = { hover: () => "nwse-resize" };
    const moveTool = { active: { hover: () => null as string | null } };
    view["editor"] = { activeTool: { id: "move" } };
    view["tool"] = moveTool;
    view["interactions"] = () => [handleInteraction, moveTool.active];

    const altPointer = { x: 10, y: 10, shift: false, alt: true, mod: false, clicks: 1 };
    expect(hoverCursor.call(view, altPointer, false)).toBe("nwse-resize");

    moveTool.active.hover = () => "move";
    expect(hoverCursor.call(view, altPointer, false)).toBe("copy");
  });

  test("container does not intercept Escape locally so central selectNone routes Escape from any focused UI", () => {
    const { container } = makeFakeEditView();
    let prevented = false;
    container.dispatch("keydown", {
      key: "Escape",
      defaultPrevented: false,
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      preventDefault() {
        prevented = true;
      },
    });
    expect(prevented).toBe(false);
  });

  test("EditView.draw forwards activeTool and interaction handle-hover suppression to drawEntities", () => {
    const { view } = makeFakeEditView();
    const debugCalls: Array<{ readonly kind: string; readonly color?: number }> = [];
    const debug = {
      line: (_x1: number, _y1: number, _x2: number, _y2: number, s: { color?: number } = {}) =>
        debugCalls.push({ kind: "line", ...s }),
      path: (_pts: readonly number[], _closed: boolean, s: { color?: number } = {}) =>
        debugCalls.push({ kind: "path", ...s }),
      rect: (_x: number, _y: number, _w: number, _h: number, s: { color?: number } = {}) =>
        debugCalls.push({ kind: "rect", ...s }),
      circle: (_x: number, _y: number, _r: number, s: { color?: number } = {}) =>
        debugCalls.push({ kind: "circle", ...s }),
      text: () => {},
    };
    let hoverCursor: string | null = "nwse-resize";
    Object.assign(view, {
      background: 0x222222,
      instance: { entities: new Map() },
      over: { x: 100, y: 100 },
      dropCursorActive: true,
      overlay: null,
      placeValues() {},
      camera: { state: { x: 0, y: 0, zoom: 1 } },
      editor: {
        ui: { state: { selection: ["selected"] } },
        document: { kind: "none" },
        activeTool: { id: "move" },
        viewport: { state: { grid: false, gridSize: 16 } },
        marks: { state: { entities: [] } },
      },
      render: {
        debug,
        size: { width: 800, height: 600 },
        screenToWorld: (x: number, y: number) => ({ x, y }),
      },
      shapes: {
        look() {},
        alwaysShown: () => [],
        pickAll: () => ["other"],
        isBackground: () => false,
        isEligible: () => true,
        isVisible: () => true,
        frame: () => [
          { x: 0, y: 0 },
          { x: 20, y: 0 },
          { x: 20, y: 20 },
          { x: 0, y: 20 },
        ],
        matrix: () => ({ a: 1, b: 0, c: 0, d: 1, tx: 10, ty: 10 }),
        outlines: () => [],
        markers: () => [],
      },
      values: { state: { dragging: false } },
      interactions: () => [{ hover: () => hoverCursor, draw() {} }],
    });
    Object.defineProperty(view, "pixel", { value: 1, configurable: true });
    Object.defineProperty(view, "selection", { value: ["selected"], configurable: true });

    const drawFn = (EditViewClass.prototype as unknown as { draw(): void }).draw;
    drawFn.call(view);
    // Hovering handle suppresses canvasColor.mark, while move tool draws pivot crosshair (canvasColor.accent).
    expect(debugCalls.some((c) => c.color === canvasColor.mark)).toBe(false);
    expect(debugCalls.some((c) => c.kind === "circle" && c.color === canvasColor.accent)).toBe(
      true,
    );

    debugCalls.length = 0;
    hoverCursor = null;
    drawFn.call(view);
    // When not hovering any handle, hover pre-selection outline (canvasColor.mark) is drawn.
    expect(debugCalls.some((c) => c.color === canvasColor.mark)).toBe(true);
  });

  test("screen layers sit in the frame of the game camera, can be hidden, and are reset on dispose", () => {
    const { view } = makeFakeEditView();
    const debugLines: Array<{
      readonly x1: number;
      readonly y1: number;
      readonly x2: number;
      readonly y2: number;
    }> = [];
    const debug = {
      line: (x1: number, y1: number, x2: number, y2: number) => debugLines.push({ x1, y1, x2, y2 }),
      path: () => {},
      rect: () => {},
      circle: () => {},
      text: () => {},
    };
    const storageMap = new Map<string, string>();
    const storage = {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => void storageMap.set(k, v),
    } as unknown as Storage;
    const camera = new EditCamera(storage);
    let screenLayerTransform:
      { a: number; b: number; c: number; d: number; tx: number; ty: number } | undefined;
    let screenLayersHidden = false;
    const app = buildTestApp(
      createApp({ maxEntities: 8, presentationEntities: 8 })
        .use(transformPlugin)
        .use(cameraPlugin)
        .use(headlessRender({ size: { width: 1000, height: 800, pixelRatio: 1 } })),
    );
    // Both Worlds have a camera with the same ID. The presentation camera owns the canvas.
    const other = app.world.spawn();
    addTransform(app.world, other, { x: -500 });
    app.world.add(other, Camera2D);
    app.world.flush();
    const shown = app.presentation.spawn();
    expect(shown).toBe(other);
    addTransform(app.presentation, shown, { x: 100, y: 50 });
    app.presentation.add(shown, Camera2D, { clearColor: 0x18181b });
    app.frame(0);
    const gameView = app.get(Render).views[0]!;
    let viewsSet: unknown[] = [gameView];
    const fakeRender = {
      debug,
      layers: DEFAULT_LAYERS,
      size: { width: 1000, height: 800, pixelRatio: 1 },
      get views() {
        return viewsSet;
      },
      setViews(next: unknown[]) {
        viewsSet = next;
      },
      get screenLayerTransform() {
        return screenLayerTransform;
      },
      setScreenLayerTransform(m: typeof screenLayerTransform) {
        screenLayerTransform = m;
      },
      get screenLayersHidden() {
        return screenLayersHidden;
      },
      setScreenLayersHidden(hidden: boolean) {
        screenLayersHidden = hidden;
      },
      drawnParts: () => [
        {
          entity: 1,
          layer: DEFAULT_LAYERS.index("ui"),
          matrix: { a: 1, b: 0, c: 0, d: 1, tx: 640, ty: 360 },
          bounds: { x: -50, y: -50, width: 100, height: 100 },
        },
      ],
      screenToWorld: (x: number, y: number) => ({ x, y }),
      setEntityVisibilityFilter() {},
    };
    Object.assign(view, {
      background: 0x18181b,
      camera,
      render: fakeRender,
      instance: { entities: new Map() },
      spawned: null,
      posed: null,
      over: null,
      dropCursorActive: true,
      overlay: null,
      placeValues() {},
      free: () => ({ x: 0, y: 0, width: 1000, height: 800 }),
      stop: new AbortController(),
      frameRequest: 0,
      stopStores: [],
      entityToDocId: new Map(),
      tool: null,
      handles: new Map(),
      nudge: { cancel() {} },
      revealing: { cancel() {} },
      cancelGesture() {},
      editor: {
        project: { viewSize: { width: 1280, height: 720 } },
        ui: { state: { selection: [] } },
        document: { kind: "none" },
        viewport: { state: { grid: false, gridSize: 16, ui: true } },
        marks: { state: { entities: [] } },
      },
      shapes: {
        look() {},
        alwaysShown: () => [],
        extent: () => [],
        outlines: () => [],
        markers: () => [],
      },
      values: { state: { dragging: false } },
      interactions: () => [],
      app,
    });
    Object.defineProperty(view, "pixel", {
      get: () => 1 / camera.state.zoom,
      configurable: true,
    });
    Object.defineProperty(view, "selection", { value: [], configurable: true });

    const setViewFn = (EditViewClass.prototype as unknown as { setView(): void }).setView;
    const drawFn = (EditViewClass.prototype as unknown as { draw(): void }).draw;

    camera.pan(120, -40);
    camera.zoomAt(0.5, { x: 640, y: 360 });
    setViewFn.call(view);
    const editorView = camera.view(fakeRender.size, 0x18181b);
    // The top-left corner of the game's screen is the top-left corner of its frame in the world.
    const onCanvas = (m: NonNullable<typeof screenLayerTransform>, x: number, y: number) => ({
      x: m.a * x + m.c * y + m.tx,
      y: m.b * x + m.d * y + m.ty,
    });
    const topLeft = onCanvas(screenLayerTransform!, 0, 0);
    // The frame is the game's 1280x720 screen, not the editor's 1000x800 canvas.
    const expected = onCanvas(editorView.matrix, 100 - 640, 50 - 360);
    expect(topLeft.x).toBeCloseTo(expected.x, 6);
    expect(topLeft.y).toBeCloseTo(expected.y, 6);
    expect(screenLayersHidden).toBe(false);

    // Frame All takes in the game frame [-540..740] x [-310..410].
    (view as unknown as EditViewType).frameAll();
    expect(camera.state.x).toBeCloseTo(100, 2);
    expect(camera.state.y).toBeCloseTo(50, 2);

    // The dashed frame is drawn around the game frame, not at the world origin.
    viewsSet = [gameView];
    setViewFn.call(view);
    drawFn.call(view);
    expect(debugLines.length).toBeGreaterThan(0);
    for (const seg of debugLines) {
      expect(seg.x1).toBeGreaterThanOrEqual(-540 - 1e-6);
      expect(seg.x1).toBeLessThanOrEqual(740 + 1e-6);
      expect(seg.y1).toBeGreaterThanOrEqual(-310 - 1e-6);
      expect(seg.y1).toBeLessThanOrEqual(410 + 1e-6);
    }
    expect(debugLines.some((seg) => seg.x1 < 0 && seg.y1 < 0)).toBe(true);

    expect(debugLines.some((seg) => seg.x1 < -400 || seg.x1 > 600)).toBe(true);

    // Without a game camera the screen's corner is the world's origin.
    viewsSet = [{ ...gameView, camera: 0 }];
    setViewFn.call(view);
    const origin = onCanvas(screenLayerTransform!, 0, 0);
    const expectedOrigin = onCanvas(camera.view(fakeRender.size, 0x18181b).matrix, 0, 0);
    expect(origin.x).toBeCloseTo(expectedOrigin.x, 6);
    expect(origin.y).toBeCloseTo(expectedOrigin.y, 6);

    // Show UI off hides the screen layers.
    (
      view as unknown as { editor: { viewport: { state: { ui: boolean } } } }
    ).editor.viewport.state.ui = false;
    viewsSet = [gameView];
    setViewFn.call(view);
    expect(screenLayersHidden).toBe(true);

    // dispose() clears edit-mode screenLayerTransform so runtime Play stays unaffected.
    const prevCancelRaf = globalThis.cancelAnimationFrame;
    globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame;
    try {
      (view as unknown as EditViewType).dispose();
    } finally {
      globalThis.cancelAnimationFrame = prevCancelRaf;
    }
    expect(screenLayerTransform).toBeUndefined();
    expect(screenLayersHidden).toBe(false);
  });

  test("EditView wires declared takten.json subpackages into Platform.loadSubpackage without blocking assets and registers authoring-only components", async () => {
    const AuthoringOnly = defineComponent("AuthoringOnly", { slot: f32(3) });
    const registry = new ComponentRegistry().use(transformAuthoring).register(AuthoringOnly);
    const file = "props.scene";
    const documents = new Map([
      [
        file,
        parseDocument(
          JSON.stringify({
            entities: { prop: { Transform2D: { x: 10, y: 20 }, AuthoringOnly: { slot: 7 } } },
          }),
          file,
          registry,
        ),
      ],
    ]);
    const resolved = resolveDocument(documents, registry, file);
    const loadedSubpackages: string[] = [];
    let undeclaredFailed = false;
    const editor = {
      registry,
      project: {
        dataKinds: [],
        generatedFiles: [],
        viewSize: { width: 640, height: 360 },
        subpackages: ["sfx", "art"],
        game: {
          configure: () =>
            Effect.gen(function* () {
              const { Platform } = yield* Effect.promise(() => import("@takten/platform"));
              const platform = yield* Platform;
              yield* platform.loadSubpackage("sfx");
              loadedSubpackages.push("sfx");
              yield* platform.loadSubpackage("art");
              loadedSubpackages.push("art");
              const exit = yield* Effect.exit(platform.loadSubpackage("missing-pkg"));
              if (exit._tag === "Failure") undeclaredFailed = true;
              return createApp({ maxEntities: 8 })
                .use(transformPlugin)
                .use(assetsPlugin)
                .use(headlessRender());
            }),
        },
      },
      connection: new Store({
        documents,
        assets: ["audio/sfx/hit.mp3"],
        data: new Map(),
        status: { unsaved: [], conflicts: [] },
      }),
      contentSnapshot: new Store({
        ...EMPTY_CONTENT_SNAPSHOT,
        assetSubpackages: { "audio/sfx/hit.mp3": "sfx" },
      }),
      contentMeta: new Store(EMPTY_CONTENT_META),
      ui: new Store({ file, selection: [] }),
      viewport: new Store({ lighting: true, grid: false, ui: false }),
      extensions: new Store({ handles: [], bounds: [], outlines: [], icons: [] }),
      running: new Store({ resolved: null }),
      marks: new Store({ entities: [] }),
      pose: new Store({ shown: null }),
      wantedPose: null,
      validDocument: () => resolved,
      problemsOf: () => resolved.diagnostics,
    } as unknown as Parameters<typeof EditViewClass.open>[0]["editor"];

    const dom = installTestDom();
    const camera = new EditCamera({ getItem: () => null } as unknown as Storage);
    try {
      await withPatchedGlobals({ matchMedia: () => ({ addEventListener() {} }) }, async () => {
        const view = await EditViewClass.open({
          container: dom.doc.body as unknown as HTMLElement,
          editor,
          camera,
          log: {
            configure() {},
            inEditView(fn: () => void) {
              fn();
            },
          } as Parameters<typeof EditViewClass.open>[0]["log"],
        });
        try {
          expect(loadedSubpackages).toEqual(["sfx", "art"]);
          expect(undeclaredFailed).toBe(true);
          expect(view.problem.state.document).toBeNull();
          const prop = view.entity("prop");
          expect(prop).toBeDefined();
          expect(view.app.world.getField(prop!, AuthoringOnly, "slot")).toBe(7);
        } finally {
          view.dispose();
        }
      });
    } finally {
      dom.cleanup();
    }
  });
});
