import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { dirname, join } from "node:path";
import { EditSession } from "@takten/commands";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import type { EntityId } from "@takten/ecs";
import { mat2d, type Vec2 } from "@takten/math";
import { DEFAULT_LAYERS, Render, type DebugDraw } from "@takten/render";
import {
  ComponentRegistry,
  compileScene,
  parseDocument,
  resolveDocument,
  spawnScene,
  type DocumentSet,
} from "@takten/scene";
import type { ClientState, SessionClient } from "@takten/session/client";
import { authoring as spriteAuthoring } from "@takten/sprite/authoring";
import { GlobalTransform2D, transformPlugin } from "@takten/transform";
import { authoring as transformAuthoring } from "@takten/transform/authoring";
import { definePlugin, PluginHost } from "@takten/tools-host/plugins";
import { Context, Effect, Layer } from "effect";
import type { DragEvent as ReactDragEvent } from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { installPatchedGlobals, withPatchedGlobals } from "../../testing";
import type { EditableProject } from "../../project";
import { compileEditorTestModule, EDITOR_TEST_BUILD_TIMEOUT_MS } from "../../ui/testBundle";
import type { takeOutsideFiles as TakeOutsideFilesType } from "../assets/drag";
import type { computePlacementLayout as ComputePlacementLayoutType } from "../assets/files";
import type { engineKinds as EngineKindsType } from "../assets/kinds";
import type { EditorService, EditorServiceKey as EditorServiceKeyType } from "../editor";
import type { EditorProvider as EditorProviderType } from "../hooks";
import type { ServiceClient } from "../service";
import type { Store as StoreType } from "../store";
import type {
  entityViewFlags as EntityViewFlagsType,
  isViewportEditable as IsViewportEditableType,
} from "../tree";
import type { EditCamera as EditCameraType } from "./camera";
import { canvasColor } from "./colors";
import type {
  drawEntities as DrawEntitiesType,
  drawPlacementGhost as DrawPlacementGhostType,
} from "./draw";
import type { EditView as EditViewType } from "./editView";
import type { EntityShapes as EntityShapesType } from "./entityShapes";
import type { frameHandles as FrameHandlesType } from "./frameHandles";
import type {
  commandGesture as CommandGestureType,
  moveGesture as MoveGestureType,
} from "./gestures";
import type {
  clampPillPosition as ClampPillPositionType,
  clearDragHud as ClearDragHudType,
  DragHudPill as DragHudPillType,
  formatDragHud as FormatDragHudType,
  readDragHud as ReadDragHudType,
  setDragHud as SetDragHudType,
  ViewportCursorState,
  ViewportStatusHud as ViewportStatusHudType,
} from "./hud";
import type {
  createDropPreviewController as CreateDropPreviewControllerType,
  snapPlacementPoint as SnapPlacementPointType,
} from "./plugin";
import type { selectGesture as SelectGestureType } from "./select";
import type {
  rotateCommands as RotateCommandsType,
  transformStarts as TransformStartsType,
  worldScaleCommands as WorldScaleCommandsType,
} from "./transform";
import type { Viewport, ViewportPointer, ViewportTool } from "./types";
import type { Values as ValuesType } from "./values";
import type { transformPlugin as TransformPluginType } from "../../plugins/transform";

interface CompiledMods {
  readonly EditorService: typeof EditorService;
  readonly EditorServiceKey: typeof EditorServiceKeyType;
  readonly EditorProvider: typeof EditorProviderType;
  readonly Store: typeof StoreType;
  readonly entityViewFlags: typeof EntityViewFlagsType;
  readonly isViewportEditable: typeof IsViewportEditableType;
  readonly engineKinds: typeof EngineKindsType;
  readonly takeOutsideFiles: typeof TakeOutsideFilesType;
  readonly computePlacementLayout: typeof ComputePlacementLayoutType;
  readonly EditCamera: typeof EditCameraType;
  readonly EditView: typeof EditViewType;
  readonly EntityShapes: typeof EntityShapesType;
  readonly frameHandles: typeof FrameHandlesType;
  readonly commandGesture: typeof CommandGestureType;
  readonly moveGesture: typeof MoveGestureType;
  readonly selectGesture: typeof SelectGestureType;
  readonly rotateCommands: typeof RotateCommandsType;
  readonly transformStarts: typeof TransformStartsType;
  readonly worldScaleCommands: typeof WorldScaleCommandsType;
  readonly drawEntities: typeof DrawEntitiesType;
  readonly drawPlacementGhost: typeof DrawPlacementGhostType;
  readonly DragHudPill: typeof DragHudPillType;
  readonly ViewportStatusHud: typeof ViewportStatusHudType;
  readonly formatDragHud: typeof FormatDragHudType;
  readonly clampPillPosition: typeof ClampPillPositionType;
  readonly setDragHud: typeof SetDragHudType;
  readonly clearDragHud: typeof ClearDragHudType;
  readonly readDragHud: typeof ReadDragHudType;
  readonly Values: typeof ValuesType;
  readonly createDropPreviewController: typeof CreateDropPreviewControllerType;
  readonly snapPlacementPoint: typeof SnapPlacementPointType;
  readonly transformPlugin: typeof TransformPluginType;
}

let mods: CompiledMods;
let restoreGlobals: (() => void) | null = null;

beforeAll(async () => {
  const viewportDir = import.meta.dir;
  const clientDir = dirname(viewportDir);
  const srcDir = dirname(clientDir);
  ({ mods } = await compileEditorTestModule<CompiledMods>({
    resolveFrom: viewportDir,
    tsx: true,
    code: `
export { EditorService, EditorServiceKey } from ${JSON.stringify(join(clientDir, "editor.ts"))};
export { EditorProvider } from ${JSON.stringify(join(clientDir, "hooks.ts"))};
export { Store } from ${JSON.stringify(join(clientDir, "store.ts"))};
export { entityViewFlags, isViewportEditable } from ${JSON.stringify(join(clientDir, "tree.ts"))};
export { engineKinds } from ${JSON.stringify(join(clientDir, "assets/kinds.ts"))};
export { takeOutsideFiles } from ${JSON.stringify(join(clientDir, "assets/drag.ts"))};
export { computePlacementLayout } from ${JSON.stringify(join(clientDir, "assets/files.ts"))};
export { EditCamera } from ${JSON.stringify(join(viewportDir, "camera.ts"))};
export { EditView } from ${JSON.stringify(join(viewportDir, "editView.ts"))};
export { EntityShapes } from ${JSON.stringify(join(viewportDir, "entityShapes.ts"))};
export { frameHandles } from ${JSON.stringify(join(viewportDir, "frameHandles.ts"))};
export { commandGesture, moveGesture } from ${JSON.stringify(join(viewportDir, "gestures.ts"))};
export { selectGesture } from ${JSON.stringify(join(viewportDir, "select.ts"))};
export {
  rotateCommands,
  transformStarts,
  worldScaleCommands,
} from ${JSON.stringify(join(viewportDir, "transform.ts"))};
export { drawEntities, drawPlacementGhost } from ${JSON.stringify(join(viewportDir, "draw.ts"))};
export {
  DragHudPill,
  ViewportStatusHud,
  formatDragHud,
  clampPillPosition,
  setDragHud,
  clearDragHud,
  readDragHud,
} from ${JSON.stringify(join(viewportDir, "hud.tsx"))};
export { Values } from ${JSON.stringify(join(viewportDir, "values.tsx"))};
export { createDropPreviewController, snapPlacementPoint } from ${JSON.stringify(join(viewportDir, "plugin.tsx"))};
export { transformPlugin } from ${JSON.stringify(join(srcDir, "plugins/transform/index.ts"))};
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
  mods.entityViewFlags.set({ byFile: {} });
});

const FILE = "scenes/main.scene";
const OTHER_FILE = "scenes/other.scene";
const PREFAB = "prefabs/crate.prefab";
const ME = "user:test";

function makeRegistry() {
  return new ComponentRegistry({ names: { layer: ["world"] } }).use(
    transformAuthoring,
    spriteAuthoring,
  );
}

function makeEditor(
  entities: Record<string, unknown>,
  options: {
    readonly lockedFields?: ReadonlySet<string>;
    readonly extraDocs?: Record<string, unknown>;
    readonly manualSync?: boolean;
  } = {},
) {
  const registry = makeRegistry();
  const docs: DocumentSet = new Map(
    Object.entries({
      [FILE]: { entities },
      [PREFAB]: {
        root: "body",
        entities: {
          body: {
            Transform2D: { x: 0, y: 0 },
            NineSlice: { width: 96, height: 40 },
          },
        },
      },
      ...options.extraDocs,
    }).map(([file, raw]) => [file, parseDocument(JSON.stringify(raw), file, registry)]),
  );
  const session = new EditSession({ documents: docs, registry });
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const fn of listeners) fn();
  };
  const state = (): ClientState => ({
    connection: "open",
    source: null,
    startScene: FILE,
    assetsFolder: "assets/",
    assets: ["sprites/hero.png"],
    catalog: { commands: [], definitions: {}, components: {}, presets: [] },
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
  let dragOpenedCount = 0;
  let dragUpdates = 0;
  let bailedCount = 0;
  let committedCount = 0;
  const connection = {
    get state() {
      return state();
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
      dragOpenedCount++;
      const tx = session.begin(ME, label);
      const startMark = tx.mark();
      return {
        update(commands: readonly { name: string; input: unknown }[]) {
          dragUpdates++;
          tx.bailTo(startMark);
          for (const cmd of commands) tx.run(cmd.name, cmd.input);
        },
        async commit() {
          committedCount++;
          tx.commit();
          notify();
        },
        async bail() {
          bailedCount++;
          tx.bail();
        },
      };
    },
    request: async () => {},
    settled: async () => {},
    dispose: () => {},
  } as unknown as SessionClient;

  const project = {
    name: "gizmos-test",
    root: "/tmp/gizmos-test",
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
    service: {
      get: async () => ({ tables: [], localeMessages: [] }),
      post: async () => ({}),
      subscribe: () => () => {},
    } as unknown as ServiceClient,
    project,
    buildId: "test",
  });
  if (options.lockedFields) {
    const locked = options.lockedFields;
    editor.lockOf = (entity, _comp, field) => (locked.has(`${entity}.${field}`) ? "locked" : null);
  }
  editor.open(FILE);
  return {
    editor,
    session,
    registry,
    stats: {
      get dragOpenedCount() {
        return dragOpenedCount;
      },
      get dragUpdates() {
        return dragUpdates;
      },
      get bailedCount() {
        return bailedCount;
      },
      get committedCount() {
        return committedCount;
      },
    },
  };
}

/**
 * Compiles the live session document through `@takten/scene` and `@takten/transform` so every
 * matrix reads real `GlobalTransform2D` computed by Takten's ECS transform system (including
 * hierarchies and `Inherit2D`).
 */
function makeHierarchicalViewport(
  editor: EditorService,
  session: EditSession,
  registry: ComponentRegistry,
  sizes: Record<
    string,
    { readonly width: number; readonly height: number; readonly anchor?: Vec2 }
  >,
  options: { readonly snapping?: boolean; readonly pixel?: number } = {},
) {
  const values = new mods.Store<{ readonly shown: unknown; readonly dragging: boolean }>({
    shown: null,
    dragging: false,
  });
  const worldState = () => {
    const file = editor.ui.state.file ?? FILE;
    const { world } = buildTestApp(createApp({ maxEntities: 32 }).use(transformPlugin));
    const compiled = compileScene(file, {
      documents: session.documents,
      registry,
      resolveAsset: () => 0,
    });
    const instance = spawnScene(world, compiled);
    return { world, instance };
  };
  const matrix = (id: string) => {
    const { world, instance } = worldState();
    const entity = instance.entities.get(id);
    if (entity === undefined || !world.has(entity, GlobalTransform2D)) return null;
    const g = world.get(entity, GlobalTransform2D);
    return { a: g.a, b: g.b, c: g.c, d: g.d, tx: g.tx, ty: g.ty };
  };
  const corners = (id: string): readonly Vec2[] | null => {
    const m = matrix(id);
    const s = sizes[id];
    if (!m || !s) return null;
    const ax = s.anchor?.x ?? 0.5;
    const ay = s.anchor?.y ?? 0.5;
    const left = -ax * s.width;
    const top = -ay * s.height;
    return [
      [left, top],
      [left + s.width, top],
      [left + s.width, top + s.height],
      [left, top + s.height],
    ].map(([px, py]) => mat2d.transformPoint({ x: 0, y: 0 }, m, px!, py!));
  };

  const viewport: Viewport & { values: typeof values } = {
    editor,
    app: {} as never,
    pixel: options.pixel ?? 1,
    step: 1,
    snapping: options.snapping ?? false,
    values,
    get selection() {
      return editor.ui.state.selection;
    },
    entity: () => undefined,
    matrix,
    corners,
    pick: () => null,
    isBackground: () => false,
    isHeldAt: () => false,
    box(id) {
      const m = matrix(id);
      const c = corners(id);
      if (!m || !c) return null;
      const xs = c.map((p) => p.x);
      const ys = c.map((p) => p.y);
      const x = Math.min(...xs);
      const y = Math.min(...ys);
      return {
        origin: { x: m.tx, y: m.ty },
        rect: { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y },
      };
    },
    boxesBeside: () => [],
    snap(x, y) {
      if (!this.snapping) return { x, y };
      const g = editor.viewport.state.gridSize;
      return { x: Math.round(x / g) * g, y: Math.round(y / g) * g };
    },
    showValues(tag) {
      values.set({ shown: tag as unknown });
    },
    overlay: null,
  };
  return { viewport, matrix, worldState };
}

function makeSceneViewport(
  entities: Record<string, unknown>,
  sizes: Record<
    string,
    { readonly width: number; readonly height: number; readonly anchor?: Vec2 }
  >,
  options: {
    readonly lockedFields?: ReadonlySet<string>;
    readonly extraDocs?: Record<string, unknown>;
    readonly manualSync?: boolean;
    readonly snapping?: boolean;
    readonly pixel?: number;
    readonly select?: readonly string[];
  } = {},
) {
  const created = makeEditor(entities, options);
  const vp = makeHierarchicalViewport(
    created.editor,
    created.session,
    created.registry,
    sizes,
    options,
  );
  if (options.select) created.editor.select([...options.select]);
  return { ...created, ...vp };
}

async function commitHandleDrag(
  handle: ReturnType<NonNullable<ReturnType<typeof mods.frameHandles>["press"]>> | undefined,
  to: ViewportPointer,
) {
  expect(handle).not.toBeNull();
  handle!.move(to);
  handle!.end(to);
  await Promise.resolve();
}

function* loadTransformPlugin(editor: EditorService) {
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
    { plugin: mods.transformPlugin },
  ]);
}

function attachScreenShapes(
  viewport: Viewport,
  session: EditSession,
  registry: ComponentRegistry,
  worldState: () => ReturnType<ReturnType<typeof makeHierarchicalViewport>["worldState"]>,
  options: {
    readonly camMatrix: {
      readonly a: number;
      readonly b: number;
      readonly c: number;
      readonly d: number;
      readonly tx: number;
      readonly ty: number;
    };
    readonly screenLayerTransform?: {
      readonly a: number;
      readonly b: number;
      readonly c: number;
      readonly d: number;
      readonly tx: number;
      readonly ty: number;
    };
    readonly layers: readonly { readonly space: "world" | "screen" }[];
    readonly layerIndex?: number;
    readonly sizes?: Record<string, { readonly width: number; readonly height: number }>;
    readonly defaultSize?: { readonly width: number; readonly height: number };
    readonly refreshOnDocChange?: boolean;
    readonly bindBox?: boolean;
    readonly bindProjection?: boolean;
  },
) {
  let cachedDoc: ReturnType<typeof resolveDocument> | null = null;
  let state = worldState();
  const refresh = () => {
    if (options.refreshOnDocChange) {
      const nextDoc = resolveDocument(session.documents, registry, FILE);
      if (nextDoc !== cachedDoc) {
        cachedDoc = nextDoc;
        state = worldState();
      }
    }
    return state;
  };
  const layer = options.layerIndex ?? 0;
  const fallbackW = options.defaultSize?.width ?? 40;
  const fallbackH = options.defaultSize?.height ?? 40;
  const render = {
    layers: { defs: options.layers },
    views: [{ matrix: options.camMatrix }],
    ...(options.screenLayerTransform !== undefined
      ? { screenLayerTransform: options.screenLayerTransform }
      : {}),
    drawnPartsOf: (entity: EntityId) => {
      const cur = refresh();
      const name = options.sizes
        ? [...cur.instance.entities.entries()].find(([, id]) => id === entity)?.[0]
        : undefined;
      const size = name && options.sizes ? options.sizes[name] : undefined;
      const w = size?.width ?? fallbackW;
      const h = size?.height ?? fallbackH;
      return [
        {
          entity,
          layer,
          matrix: cur.world.get(entity, GlobalTransform2D),
          bounds: { x: -w / 2, y: -h / 2, width: w, height: h },
        },
      ];
    },
    drawnParts: () =>
      [...refresh().instance.entities.values()].flatMap((e) => render.drawnPartsOf(e)),
  };
  const shapes = new mods.EntityShapes(
    viewport as never,
    {
      get world() {
        return refresh().world;
      },
      get: () => render,
    } as never,
    () => refresh().instance,
    () => resolveDocument(session.documents, registry, FILE),
    () => ({ bounds: [], outlines: [], icons: [] }),
  );
  viewport.matrix = shapes.matrix.bind(shapes) as never;
  viewport.corners = shapes.corners.bind(shapes) as never;
  if (options.bindBox) viewport.box = shapes.box.bind(shapes) as never;
  if (options.bindProjection) {
    (viewport as { projection?: typeof shapes.projection }).projection =
      shapes.projection.bind(shapes);
  }
  return shapes;
}

function makeDropPreviewSetup(
  editor: EditorService,
  loadImageSize: (
    path: string,
  ) => Promise<{ readonly width: number; readonly height: number } | null>,
) {
  let borderActive = false;
  const controller = mods.createDropPreviewController(editor, {
    loadImageSize,
    onActiveChange: (active) => {
      borderActive = active;
    },
  });
  const fakeView = {
    overlay: null as ((draw: DebugDraw) => void) | null,
    cursor: new mods.Store<ViewportCursorState>({ world: null, screen: null }),
    pixel: 1,
    worldAt: ({ clientX, clientY }: { clientX: number; clientY: number }) => ({
      x: clientX,
      y: clientY,
    }),
    focus() {},
  } as unknown as EditViewType;
  controller.setView(fakeView);
  return {
    controller,
    fakeView,
    isBorderActive: () => borderActive,
  };
}

interface RecordedDraw {
  readonly kind: "rect" | "line" | "path" | "circle" | "text";
  readonly points?: readonly number[];
  readonly rect?: readonly [number, number, number, number];
  readonly center?: Vec2;
  readonly radius?: number;
  readonly text?: string;
  readonly color?: number;
  readonly alpha?: number;
  readonly width?: number;
  readonly fill?: boolean;
}

function makeDebugRecorder() {
  const calls: RecordedDraw[] = [];
  const debug = {
    line(x1: number, y1: number, x2: number, y2: number, style = {}) {
      calls.push({ kind: "line", points: [x1, y1, x2, y2], ...style });
    },
    path(points: readonly number[], _closed: boolean, style = {}) {
      calls.push({ kind: "path", points: [...points], ...style });
    },
    rect(x: number, y: number, width: number, height: number, style = {}) {
      calls.push({ kind: "rect", rect: [x, y, width, height], ...style });
    },
    circle(x: number, y: number, radius: number, style = {}) {
      calls.push({ kind: "circle", center: { x, y }, radius, ...style });
    },
    text(x: number, y: number, text: string, style = {}) {
      calls.push({ kind: "text", center: { x, y }, text, ...style });
    },
  } as unknown as DebugDraw;
  return { debug, calls };
}

const ptr = (x: number, y: number, extra: Partial<ViewportPointer> = {}): ViewportPointer => ({
  x,
  y,
  shift: false,
  alt: false,
  mod: false,
  clicks: 1,
  ...extra,
});

describe("MF-1 & SF-2: Group edge vs corner representability, 90-deg edge mapping, and displacement resize", () => {
  test("suppresses world-axis edge handles when any member is rotated 45 deg while keeping uniform corner resize honest", async () => {
    const { viewport, matrix } = makeSceneViewport(
      {
        a: { Transform2D: { x: 0, y: 0, rotation: Math.PI / 4, scaleX: 1, scaleY: 1 } },
        b: { Transform2D: { x: 200, y: 0, rotation: Math.PI / 4, scaleX: 1, scaleY: 1 } },
      },
      { a: { width: 100, height: 100 }, b: { width: 100, height: 100 } },
      { select: ["a", "b"] },
    );

    const handles = mods.frameHandles(viewport);
    const halfDiag = 50 * Math.SQRT2;
    // Right edge would induce shear -> must NOT exist; corner handle remains available and uniform.
    expect(handles.hover?.(ptr(200 + halfDiag, 0))).toBeNull();
    expect(handles.hover?.(ptr(200 + halfDiag, halfDiag))).toBe("nwse-resize");

    // Dragging bottom-right corner from 6px inside hit target with 0 pointer displacement does NOT jump!
    const insideCorner = ptr(200 + halfDiag - 4, halfDiag - 4);
    const resize = handles.press?.(insideCorner);
    expect(resize).not.toBeNull();
    resize!.move(insideCorner);
    expect(mods.readDragHud(viewport)).toEqual(
      expect.objectContaining({
        kind: "resize",
        width: expect.closeTo(200 + 2 * halfDiag, 4),
        height: expect.closeTo(2 * halfDiag, 4),
      }),
    );

    // Dragging corner +100% along diagonal scales uniformly without shear or anchor drift.
    const anchor = { x: -halfDiag, y: -halfDiag };
    const v0 = { x: 200 + 2 * halfDiag, y: 2 * halfDiag };
    await commitHandleDrag(resize!, ptr(insideCorner.x + v0.x, insideCorner.y + v0.y));

    const mB = matrix("b")!;
    expect(Math.hypot(mB.a, mB.b)).toBeCloseTo(2, 3);
    expect(Math.hypot(mB.c, mB.d)).toBeCloseTo(2, 3);
    expect(mB.tx).toBeCloseTo(anchor.x + (200 - anchor.x) * 2, 2);
  });

  test("maps world-axis edge resize onto 90-degree rotated entity local scale without shear and computes honest bounds", async () => {
    const { viewport, matrix } = makeSceneViewport(
      {
        a: { Transform2D: { x: 100, y: 100, rotation: Math.PI / 2, scaleX: 1, scaleY: 1 } },
        b: { Transform2D: { x: 200, y: 100, rotation: 0, scaleX: 1, scaleY: 1 } },
      },
      { a: { width: 40, height: 140 }, b: { width: 40, height: 140 } },
      { select: ["a", "b"] },
    );

    const handles = mods.frameHandles(viewport);
    // a rotated 90 deg -> world width 140 (x: 30..170), b -> (180..220). Unified AABB: x=30..220 (w=190), y=30..170 (h=140).
    expect(handles.hover?.(ptr(220, 100))).toBe("ew-resize");
    await commitHandleDrag(handles.press?.(ptr(220, 100)), ptr(410, 100)); // Double world width (190 -> 380) around left anchor x=30.

    const mA = matrix("a")!;
    const mB = matrix("b")!;
    // For a (rotated 90 deg), local Y aligns with world X so scaleY doubles while scaleX stays 1!
    expect(Math.hypot(mA.a, mA.b)).toBeCloseTo(1, 3);
    expect(Math.hypot(mA.c, mA.d)).toBeCloseTo(2, 3);
    expect(mA.a * mA.c + mA.b * mA.d).toBeCloseTo(0, 4);
    expect(mB.a).toBeCloseTo(2, 3);
    expect(mB.d).toBeCloseTo(1, 3);
  });

  test("snaps uniform corner resize deterministically along dominant axis and collapses thin bounds cleanly", () => {
    const { editor, viewport } = makeSceneViewport(
      {
        a: { Transform2D: { x: 16, y: 10, scaleX: 1, scaleY: 1 } },
        b: { Transform2D: { x: 116, y: 10, scaleX: 1, scaleY: 1 } },
      },
      { a: { width: 32, height: 10 }, b: { width: 32, height: 10 } },
      { snapping: true, select: ["a", "b"] },
    );
    // Thin group bounds: x=0..132 (width=132), y=5..15 (height=10 < LEAST=32).
    editor.viewport.set({ snap: true, gridSize: 16 });

    const handles = mods.frameHandles(viewport);
    // Corners are collapsed for thin bounds; only left/right edge handles are exposed.
    expect(handles.hover?.(ptr(132, 15))).toBe("ew-resize");
    expect(handles.hover?.(ptr(66, 5))).toBeNull();
  });

  test("suppresses edge handles for near-axis 0.0006 rad rotations, supports rounded 90-deg at 50x, and never opens a drag on calculation error", async () => {
    // 0.0006 rad passes loose 1e-3 initial checks but shears past 5x -> edge handle must be suppressed!
    const nearAxis = makeSceneViewport(
      {
        a: { Transform2D: { x: 0, y: 0, rotation: 0.0006, scaleX: 1, scaleY: 1 } },
        b: { Transform2D: { x: 200, y: 0, rotation: 0.0006, scaleX: 1, scaleY: 1 } },
      },
      { a: { width: 100, height: 100 }, b: { width: 100, height: 100 } },
      { select: ["a", "b"] },
    );
    const nearVp = nearAxis.viewport;
    const nearHandles = mods.frameHandles(nearVp);
    expect(nearHandles.hover?.(ptr(250, 0))).toBeNull();
    expect(nearHandles.hover?.(ptr(250, 50))).toBe("nwse-resize");
    expect(() =>
      mods.worldScaleCommands(
        nearAxis.editor,
        mods.transformStarts(nearVp, ["x", "y", "scaleX", "scaleY"]),
        { x: -50, y: 0 },
        { x: 5, y: 1 },
      ),
    ).toThrow(/cannot represent asymmetric world scale without shear/);

    // First-move calculation failure in commandGesture must not open a session drag transaction.
    let failCount = 0;
    const firstFail = mods.commandGesture(
      nearVp,
      "viewport.resize",
      () => {
        failCount++;
        throw new Error("boom-on-first");
      },
      () => {},
    );
    expect(() => firstFail.move(ptr(10, 10))).toThrow("boom-on-first");
    expect(failCount).toBe(1);
    expect(nearAxis.stats.dragOpenedCount).toBe(0);
    expect(nearAxis.session.history).toHaveLength(0);

    // Later-move failure must bail the already-opened drag cleanly and clear drag HUD.
    let step = 0;
    let commitFailed = false;
    const laterFail = mods.commandGesture(
      nearVp,
      "viewport.resize",
      () => {
        step++;
        if (step === 2) throw new Error("boom-on-second");
        return [];
      },
      () => {
        commitFailed = true;
      },
    );
    mods.setDragHud(nearVp, { kind: "resize", width: 100, height: 100, at: ptr(0, 0) });
    laterFail.move(ptr(10, 10));
    expect(nearAxis.stats.dragOpenedCount).toBe(1);
    expect(() => laterFail.move(ptr(20, 20))).toThrow("boom-on-second");
    expect(nearAxis.stats.bailedCount).toBe(1);
    expect(mods.readDragHud(nearVp)).toBeNull();
    expect(commitFailed).toBe(true);

    // Command-rounded 90 deg rotation (1.570796) allows edge handles and scales 50x without throwing.
    const rounded90 = makeSceneViewport(
      {
        a: { Transform2D: { x: 0, y: 0, rotation: 1.570796, scaleX: 1, scaleY: 1 } },
        b: { Transform2D: { x: 200, y: 0, rotation: 0, scaleX: 1, scaleY: 1 } },
      },
      { a: { width: 40, height: 140 }, b: { width: 40, height: 140 } },
      { select: ["a", "b"] },
    );
    expect(mods.frameHandles(rounded90.viewport).hover?.(ptr(220, 0))).toBe("ew-resize");
    const starts = mods.transformStarts(rounded90.viewport, ["x", "y", "scaleX", "scaleY"]);
    expect(() =>
      mods.worldScaleCommands(rounded90.editor, starts, { x: -50, y: 0 }, { x: 50, y: 1 }),
    ).not.toThrow();
  });
});

describe("MF-2 & MF-3: Consistent group cohorts, selected child geometry, Inherit2D opt-outs, and parent rotation", () => {
  test("locks on one cohort member suppress inconsistent group resize while preserving group rotate across all cohort members", async () => {
    const { session, registry, viewport } = makeSceneViewport(
      {
        a: { Transform2D: { x: 0, y: 0 } },
        b: { Transform2D: { x: 100, y: 0 } },
        c: { Transform2D: { x: 300, y: 0 } },
      },
      {
        a: { width: 40, height: 40 },
        b: { width: 40, height: 40 },
        c: { width: 40, height: 40 },
      },
      { lockedFields: new Set(["c.scaleX"]), select: ["a", "b", "c"] },
    );

    const handles = mods.frameHandles(viewport);
    // C.scaleX is locked -> group resize handles must NOT be offered for A+B while C is in frame.
    expect(handles.hover?.(ptr(320, 20))).toBeNull();
    // Unified bounds cover A[-20]..C[320] -> pivot at x=150, top=-20 -> rotate knob at (150, -42).
    expect(handles.hover?.(ptr(150, -42))).toBe("grab");

    await commitHandleDrag(handles.press?.(ptr(150, -42)), ptr(192, 0)); // +90 deg around (150, 0)

    const after = resolveDocument(session.documents, registry, FILE);
    for (const id of ["a", "b", "c"]) {
      expect(
        (after.entities.get(id)?.components["Transform2D"] as { rotation?: number } | undefined)
          ?.rotation,
      ).toBeCloseTo(Math.PI / 2, 4);
    }
  });

  test("includes selected child geometry extending past parent drawable and honors Inherit2D opt-outs", async () => {
    const { viewport, matrix } = makeSceneViewport(
      {
        parent: { Transform2D: { x: 0, y: 0 } },
        child: { parent: "parent", Transform2D: { x: 200, y: 0 } },
        optOutChild: {
          parent: "parent",
          Transform2D: { x: 0, y: 100 },
          Inherit2D: { position: false },
        },
        other: { Transform2D: { x: -100, y: 0 } },
      },
      {
        parent: { width: 40, height: 40 },
        child: { width: 40, height: 40 },
        optOutChild: { width: 40, height: 40 },
        other: { width: 40, height: 40 },
      },
      { select: ["parent", "child", "optOutChild", "other"] },
    );

    const handles = mods.frameHandles(viewport);
    // Bounds include `child` at x=200 (right edge x=220) and `other` at x=-100 (left edge x=-120), `optOutChild` at y=100 (bottom y=120).
    // Right-bottom corner is (220, 120), NOT parent's (20, 20)!
    expect(handles.hover?.(ptr(220, 120))).toBe("nwse-resize");
    // Double size around top-left (-120, -20): width 340 -> 680, height 140 -> 280.
    await commitHandleDrag(handles.press?.(ptr(220, 120)), ptr(560, 260));

    // `child` inherits parent's transform (no double write): world x = (-120 + (0 - -120)*2) + 200*2 = 120 + 400 = 520.
    expect(matrix("child")!.tx).toBeCloseTo(520, 1);
    expect(Math.hypot(matrix("child")!.a, matrix("child")!.b)).toBeCloseTo(2, 3);
    // `optOutChild` opted out of parent position, so it received its own position write:
    // world y = -20 + (100 - -20)*2 = 220, while scale inherited from parent = 2!
    expect(matrix("optOutChild")!.ty).toBeCloseTo(220, 1);
    expect(Math.hypot(matrix("optOutChild")!.a, matrix("optOutChild")!.b)).toBeCloseTo(2, 3);
  });

  test("forbids world rotation under non-uniform (2, 1) parents and rotates accurately when Inherit2D.scale=false or parent is uniform (2, 2)", async () => {
    // Non-uniform parent (2, 1): group rotate handle must be suppressed and rotateCommands throws explicitly.
    const skewed = makeSceneViewport(
      {
        tank: { Transform2D: { x: 0, y: 0, scaleX: 2, scaleY: 1 } },
        turret: { parent: "tank", Transform2D: { x: 50, y: 0, rotation: 0 } },
        extra: { Transform2D: { x: 200, y: 0 } },
      },
      { turret: { width: 40, height: 40 }, extra: { width: 40, height: 40 } },
      { select: ["turret", "extra"] },
    );
    const skewedHandles = mods.frameHandles(skewed.viewport);
    // Pivot x=150, top=-20 -> rotate knob would be at (150, -42), suppressed due to non-uniform parent!
    expect(skewedHandles.hover?.(ptr(150, -42))).toBeNull();
    const starts = mods.transformStarts(skewed.viewport, ["x", "y", "rotation"]);
    expect(() => mods.rotateCommands(skewed.editor, starts, { x: 150, y: 0 }, Math.PI / 4)).toThrow(
      /non-uniform parent/,
    );

    // With Inherit2D.scale = false under (2, 1) parent, AND uniform mirrored (-2, 2) parent: rotation IS exact.
    const valid = makeSceneViewport(
      {
        skewParent: { Transform2D: { x: 0, y: 0, scaleX: 2, scaleY: 1 } },
        optOut: { parent: "skewParent", Transform2D: { x: 50, y: 0 }, Inherit2D: { scale: false } },
        mirrorParent: { Transform2D: { x: 0, y: 0, scaleX: -2, scaleY: 2, rotation: Math.PI / 2 } },
        mirrorChild: { parent: "mirrorParent", Transform2D: { x: 0, y: 0, rotation: 0 } },
      },
      { optOut: { width: 40, height: 40 }, mirrorChild: { width: 40, height: 40 } },
      { select: ["optOut", "mirrorChild"] },
    );
    const beforeOpt = valid.matrix("optOut")!;
    const beforeMir = valid.matrix("mirrorChild")!;
    const validHandles = mods.frameHandles(valid.viewport);
    // Bounds: optOut at (100, 0) [80..120], mirrorChild at (0, 0) [-40..40]. Unified [-40..120, -40..40], pivot=(40, 0), knob=(40, -62).
    expect(validHandles.hover?.(ptr(40, -62))).toBe("grab");
    // +45 degrees around pivot (40, 0).
    await commitHandleDrag(
      validHandles.press?.(ptr(40, -62)),
      ptr(40 + 62 * Math.SQRT1_2, -62 * Math.SQRT1_2),
    );

    const afterOpt = valid.matrix("optOut")!;
    const afterMir = valid.matrix("mirrorChild")!;
    const deltaOpt = Math.atan2(afterOpt.b, afterOpt.a) - Math.atan2(beforeOpt.b, beforeOpt.a);
    const deltaMir = Math.atan2(afterMir.b, afterMir.a) - Math.atan2(beforeMir.b, beforeMir.a);
    expect(Math.cos(deltaOpt - Math.PI / 4)).toBeCloseTo(1, 3);
    expect(Math.cos(deltaMir - Math.PI / 4)).toBeCloseTo(1, 3);
  });

  test("rotates child +90 deg transitively when intermediate ancestor opts out of Inherit2D.rotation, and gates group rotate by ancestor locks", async () => {
    const chain = makeSceneViewport(
      {
        a: { Transform2D: { x: 0, y: 0, rotation: 0 } },
        intermediate: {
          parent: "a",
          Transform2D: { x: 0, y: 0, rotation: 0 },
          Inherit2D: { rotation: false },
        },
        child: { parent: "intermediate", Transform2D: { x: 0, y: 0, rotation: 0 } },
        sprite: { Transform2D: { x: 200, y: 0, rotation: 0 } },
      },
      {
        a: { width: 40, height: 40 },
        child: { width: 40, height: 40 },
        sprite: { width: 40, height: 40 },
      },
      { select: ["a", "child", "sprite"] },
    );

    const handles = mods.frameHandles(chain.viewport);
    // Bounds: x=-20..220 (center=100), y=-20..20 -> knob=(100, -42).
    expect(handles.hover?.(ptr(100, -42))).toBe("grab");
    // +90 deg clockwise around (100, 0): from (100, -42) -> (142, 0).
    await commitHandleDrag(handles.press?.(ptr(100, -42)), ptr(142, 0));

    const mA = chain.matrix("a")!;
    const mInt = chain.matrix("intermediate")!;
    const mChild = chain.matrix("child")!;
    const mSprite = chain.matrix("sprite")!;
    expect(Math.cos(Math.atan2(mA.b, mA.a) - Math.PI / 2)).toBeCloseTo(1, 3);
    expect(Math.cos(Math.atan2(mInt.b, mInt.a))).toBeCloseTo(1, 3);
    expect(Math.cos(Math.atan2(mChild.b, mChild.a) - Math.PI / 2)).toBeCloseTo(1, 3);
    expect(Math.cos(Math.atan2(mSprite.b, mSprite.a) - Math.PI / 2)).toBeCloseTo(1, 3);

    // If `a.rotation` is locked in the same chain, multi-rotate handle must not appear.
    const lockedParent = makeSceneViewport(
      {
        a: { Transform2D: { x: 0, y: 0, rotation: 0 } },
        intermediate: {
          parent: "a",
          Transform2D: { x: 0, y: 0, rotation: 0 },
          Inherit2D: { rotation: false },
        },
        child: { parent: "intermediate", Transform2D: { x: 0, y: 0, rotation: 0 } },
      },
      { a: { width: 40, height: 40 }, child: { width: 40, height: 40 } },
      { lockedFields: new Set(["a.rotation"]), select: ["a", "child"] },
    );
    expect(mods.frameHandles(lockedParent.viewport).hover?.(ptr(0, -42))).toBeNull();
  });

  test("positions and turns descendants accurately against post-edit parent transforms for Inherit2D.rotation=false and Inherit2D.position=false", async () => {
    // Probe 1: a (rot 90) -> mid (local (0, -50), Inherit2D.rotation: false) -> child (local (20, 0)), b at (200, 0).
    // Child starts at (70, 0); 90-deg group turn around (100, 0) puts child center at (100, -30) and world rot at +90 deg.
    const sizes1 = {
      a: { width: 40, height: 40 },
      child: { width: 20, height: 20 },
      b: { width: 40, height: 40 },
    };
    const probe1 = makeSceneViewport(
      {
        a: { Transform2D: { x: 0, y: 0, rotation: Math.PI / 2 } },
        mid: {
          parent: "a",
          Transform2D: { x: 0, y: -50, rotation: 0 },
          Inherit2D: { rotation: false },
        },
        child: { parent: "mid", Transform2D: { x: 20, y: 0, rotation: 0 } },
        b: { Transform2D: { x: 200, y: 0, rotation: 0 } },
      },
      sizes1,
    );
    expect([probe1.matrix("child")!.tx, probe1.matrix("child")!.ty].map(Math.round)).toEqual([
      70, 0,
    ]);
    // Select child BEFORE ancestor a to also verify top-down ordering independence.
    probe1.editor.select(["child", "a", "b"]);
    await commitHandleDrag(mods.frameHandles(probe1.viewport).press?.(ptr(100, -42)), ptr(142, 0));

    const childAfter1 = probe1.matrix("child")!;
    expect(childAfter1.tx).toBeCloseTo(100, 2);
    expect(childAfter1.ty).toBeCloseTo(-30, 2);
    expect(Math.cos(Math.atan2(childAfter1.b, childAfter1.a) - Math.PI / 2)).toBeCloseTo(1, 3);

    // Probe 1 with locked child.x -> knob must be suppressed and direct commandGesture rejects before opening transaction.
    const probe1Locked = makeSceneViewport(
      {
        a: { Transform2D: { x: 0, y: 0, rotation: Math.PI / 2 } },
        mid: {
          parent: "a",
          Transform2D: { x: 0, y: -50, rotation: 0 },
          Inherit2D: { rotation: false },
        },
        child: { parent: "mid", Transform2D: { x: 20, y: 0, rotation: 0 } },
        b: { Transform2D: { x: 200, y: 0, rotation: 0 } },
      },
      sizes1,
      { lockedFields: new Set(["child.x"]), select: ["a", "child", "b"] },
    );
    expect(mods.frameHandles(probe1Locked.viewport).hover?.(ptr(100, -42))).toBeNull();

    // Probe 2: a (rot 0) -> mid (local (10, 0), Inherit2D.position: false) -> child (local (20, 0)), b at (200, 0).
    // Child starts at (30, 0); 90-deg group turn around (100, 0) inverts post-edit rotated mid basis to land at (100, -70) with rot +90 deg.
    const probe2 = makeSceneViewport(
      {
        a: { Transform2D: { x: 0, y: 0, rotation: 0 } },
        mid: {
          parent: "a",
          Transform2D: { x: 10, y: 0, rotation: 0 },
          Inherit2D: { position: false },
        },
        child: { parent: "mid", Transform2D: { x: 20, y: 0, rotation: 0 } },
        b: { Transform2D: { x: 200, y: 0, rotation: 0 } },
      },
      sizes1,
    );
    expect([probe2.matrix("child")!.tx, probe2.matrix("child")!.ty].map(Math.round)).toEqual([
      30, 0,
    ]);
    probe2.editor.select(["a", "child", "b"]);
    await commitHandleDrag(mods.frameHandles(probe2.viewport).press?.(ptr(100, -42)), ptr(142, 0));

    const childAfter2 = probe2.matrix("child")!;
    expect(childAfter2.tx).toBeCloseTo(100, 2);
    expect(childAfter2.ty).toBeCloseTo(-70, 2);
    expect(Math.cos(Math.atan2(childAfter2.b, childAfter2.a) - Math.PI / 2)).toBeCloseTo(1, 3);
  });

  test("resizes descendants accurately across Inherit2D.scale=false, Inherit2D.position=false, and Inherit2D.rotation=false, rejecting blocked or sheared cases pre-transaction", async () => {
    const sizes = {
      a: { width: 40, height: 140 },
      child: { width: 20, height: 40 },
      b: { width: 40, height: 140 },
    };

    // 1) Inherit2D.scale=false on mid: child keeps world position and gains world scale when group stretches 2x horizontally.
    const scaleOpt = makeSceneViewport(
      {
        a: { Transform2D: { x: 0, y: 0, scaleX: 1, scaleY: 1 } },
        mid: { parent: "a", Transform2D: { x: 10, y: 0 }, Inherit2D: { scale: false } },
        child: { parent: "mid", Transform2D: { x: 20, y: 0, scaleX: 1, scaleY: 1 } },
        b: { Transform2D: { x: 200, y: 0, scaleX: 1, scaleY: 1 } },
      },
      sizes,
      { select: ["a", "child", "b"] },
    );
    // Group AABB: x=-20..220 (width=240), y=-70..70 (height=140 >= 120). Right edge at (220, 0), left anchor at (-20, 0).
    expect(mods.frameHandles(scaleOpt.viewport).hover?.(ptr(220, 0))).toBe("ew-resize");
    // Stretch 2x horizontally (width 240 -> 480: right edge from 220 to 460).
    await commitHandleDrag(mods.frameHandles(scaleOpt.viewport).press?.(ptr(220, 0)), ptr(460, 0));

    const mChildScaleOpt = scaleOpt.matrix("child")!;
    // Target world x = -20 + (30 - -20) * 2 = 80; world scale = (2, 1).
    expect(mChildScaleOpt.tx).toBeCloseTo(80, 2);
    expect(Math.hypot(mChildScaleOpt.a, mChildScaleOpt.b)).toBeCloseTo(2, 3);
    expect(Math.hypot(mChildScaleOpt.c, mChildScaleOpt.d)).toBeCloseTo(1, 3);

    // 2) Inherit2D.position=false on mid: post-edit scaled mid basis must be inverted so child hits exact world center without double scaling.
    const posOpt = makeSceneViewport(
      {
        a: { Transform2D: { x: 0, y: 0, scaleX: 1, scaleY: 1 } },
        mid: { parent: "a", Transform2D: { x: 10, y: 0 }, Inherit2D: { position: false } },
        child: { parent: "mid", Transform2D: { x: 20, y: 0, scaleX: 1, scaleY: 1 } },
        b: { Transform2D: { x: 200, y: 0, scaleX: 1, scaleY: 1 } },
      },
      sizes,
      { select: ["a", "child", "b"] },
    );
    await commitHandleDrag(mods.frameHandles(posOpt.viewport).press?.(ptr(220, 0)), ptr(460, 0));

    const mChildPosOpt = posOpt.matrix("child")!;
    expect(mChildPosOpt.tx).toBeCloseTo(80, 2);
    expect(Math.hypot(mChildPosOpt.a, mChildPosOpt.b)).toBeCloseTo(2, 3);
    expect(Math.hypot(mChildPosOpt.c, mChildPosOpt.d)).toBeCloseTo(1, 3);

    // 3) Inherit2D.rotation=false on mid with a rotated 90 deg: world-axis 2x stretch moves and scales child cleanly.
    const rotOpt = makeSceneViewport(
      {
        a: { Transform2D: { x: 0, y: 0, rotation: Math.PI / 2, scaleX: 1, scaleY: 1 } },
        mid: { parent: "a", Transform2D: { x: 0, y: -50 }, Inherit2D: { rotation: false } },
        child: { parent: "mid", Transform2D: { x: 20, y: 0, scaleX: 1, scaleY: 1 } },
        b: { Transform2D: { x: 200, y: 0, scaleX: 1, scaleY: 1 } },
      },
      {
        a: { width: 140, height: 40 },
        child: { width: 20, height: 40 },
        b: { width: 40, height: 140 },
      },
      { select: ["a", "child", "b"] },
    );
    await commitHandleDrag(mods.frameHandles(rotOpt.viewport).press?.(ptr(220, 0)), ptr(460, 0));

    const mChildRotOpt = rotOpt.matrix("child")!;
    // Child starts at (70, 0) -> -20 + (70 - -20) * 2 = 160; world scale = (2, 1).
    expect(mChildRotOpt.tx).toBeCloseTo(160, 2);
    expect(Math.hypot(mChildRotOpt.a, mChildRotOpt.b)).toBeCloseTo(2, 3);
    expect(Math.hypot(mChildRotOpt.c, mChildRotOpt.d)).toBeCloseTo(1, 3);

    // 4) Unrepresentable 45-deg child under Inherit2D.scale=false suppresses edge handle while keeping corner resize,
    //    and locked child.scaleX rejects worldScaleCommands before opening a drag transaction.
    const skewedChild = makeSceneViewport(
      {
        a: { Transform2D: { x: 0, y: 0, scaleX: 1, scaleY: 1 } },
        mid: { parent: "a", Transform2D: { x: 10, y: 0 }, Inherit2D: { scale: false } },
        child: { parent: "mid", Transform2D: { x: 20, y: 0, rotation: Math.PI / 4 } },
        b: { Transform2D: { x: 200, y: 0 } },
      },
      sizes,
      { select: ["a", "child", "b"] },
    );
    expect(mods.frameHandles(skewedChild.viewport).hover?.(ptr(220, 0))).toBeNull();
    expect(mods.frameHandles(skewedChild.viewport).hover?.(ptr(220, 70))).toBe("nwse-resize");

    const lockedScale = makeSceneViewport(
      {
        a: { Transform2D: { x: 0, y: 0, scaleX: 1, scaleY: 1 } },
        mid: { parent: "a", Transform2D: { x: 10, y: 0 }, Inherit2D: { scale: false } },
        child: { parent: "mid", Transform2D: { x: 20, y: 0 } },
        b: { Transform2D: { x: 200, y: 0 } },
      },
      sizes,
      { lockedFields: new Set(["child.scaleX"]), select: ["a", "child", "b"] },
    );
    expect(mods.frameHandles(lockedScale.viewport).hover?.(ptr(220, 70))).toBeNull();
    const badStarts = mods.transformStarts(lockedScale.viewport, []);
    const failingGesture = mods.commandGesture(lockedScale.viewport, "viewport.resize", () =>
      mods.worldScaleCommands(lockedScale.editor, badStarts, { x: -20, y: 0 }, { x: 2, y: 2 }),
    );
    expect(() => failingGesture.move(ptr(220, 70))).toThrow(/locked scale field/);
    expect(lockedScale.stats.dragOpenedCount).toBe(0);
    expect(lockedScale.session.history).toHaveLength(0);
  });

  test("preserves screen-layer camera projection across root and parented group resize and rotation, and keeps large-coordinate edge resize translation-invariant", async () => {
    // 1) Screen-layer group resize and rotation under 2x zoom & (200, 100) camera translation.
    const camMatrix = { a: 2, b: 0, c: 0, d: 2, tx: 200, ty: 100 };
    const screenSizes = {
      a: { width: 80, height: 80 },
      child: { width: 40, height: 40 },
      b: { width: 80, height: 80 },
    };
    const screenEntities = {
      a: { Transform2D: { x: 100, y: 100 } },
      mid: { parent: "a", Transform2D: { x: 0, y: -20 }, Inherit2D: { rotation: false } },
      child: { parent: "mid", Transform2D: { x: 20, y: 0 } },
      b: { Transform2D: { x: 200, y: 100 } },
    };
    const screenScene = makeSceneViewport(screenEntities, screenSizes, { select: ["a", "b"] });
    attachScreenShapes(
      screenScene.viewport,
      screenScene.session,
      screenScene.registry,
      screenScene.worldState,
      {
        camMatrix,
        layers: [{ space: "screen" }],
        sizes: screenSizes,
        refreshOnDocChange: true,
      },
    );

    // First verify root pair [a, b] double size via bottom-right corner (20, 20) -> (110, 60) around (-70, -20).
    await commitHandleDrag(
      mods.frameHandles(screenScene.viewport).press?.(ptr(20, 20)),
      ptr(110, 60),
    );

    expect(screenScene.matrix("a")!.tx).toBeCloseTo(140, 2);
    expect(screenScene.matrix("a")!.ty).toBeCloseTo(140, 2);
    expect(screenScene.matrix("a")!.a).toBeCloseTo(2, 3);
    expect(screenScene.matrix("b")!.tx).toBeCloseTo(340, 2);

    // Next test screen-layer group rotation on [a, child, b] (+90 deg around viewport center).
    const rotScreen = makeSceneViewport(screenEntities, screenSizes, {
      select: ["a", "child", "b"],
    });
    attachScreenShapes(
      rotScreen.viewport,
      rotScreen.session,
      rotScreen.registry,
      rotScreen.worldState,
      {
        camMatrix,
        layers: [{ space: "screen" }],
        defaultSize: { width: 80, height: 80 },
      },
    );
    // Screen box: a at vp (-50, 0) [x:-70..-30, y:-20..20]; child at vp (-40, -10) [x:-60..-20, y:-30..10];
    // b at vp (0, 0) [x:-20..20, y:-20..20]. Bounds x:-70..20, y:-30..20 -> pivot=(-25, -5), knob=(-25, -52).
    // +90 deg clockwise around (-25, -5) with radius 47: (-25, -52) -> (22, -5).
    await commitHandleDrag(
      mods.frameHandles(rotScreen.viewport).press?.(ptr(-25, -52)),
      ptr(22, -5),
    );

    // Pivot in doc coords: (150, 90). a (100, 100) -> +90 deg puts a at (140, 40);
    // child (120, 80) -> +90 deg puts child at (160, 60) with world rotation +90 deg!
    expect(rotScreen.matrix("a")!.tx).toBeCloseTo(140, 2);
    expect(rotScreen.matrix("a")!.ty).toBeCloseTo(40, 2);
    expect(rotScreen.matrix("child")!.tx).toBeCloseTo(160, 2);
    expect(rotScreen.matrix("child")!.ty).toBeCloseTo(60, 2);
    expect(
      Math.cos(
        Math.atan2(rotScreen.matrix("child")!.b, rotScreen.matrix("child")!.a) - Math.PI / 2,
      ),
    ).toBeCloseTo(1, 3);

    // 2) Large-coordinate edge resize parity (1,000,000 vs 0): translating by 1e6 preserves exact relative delta.
    const pairSizes = { a: { width: 40, height: 140 }, b: { width: 40, height: 140 } };
    const originPair = makeSceneViewport(
      { a: { Transform2D: { x: 0 } }, b: { Transform2D: { x: 200 } } },
      pairSizes,
      { select: ["a", "b"] },
    );
    await commitHandleDrag(
      mods.frameHandles(originPair.viewport).press?.(ptr(220, 0)),
      ptr(226, 0),
    );

    const farPair = makeSceneViewport(
      { a: { Transform2D: { x: 1_000_000 } }, b: { Transform2D: { x: 1_000_200 } } },
      pairSizes,
      { select: ["a", "b"] },
    );
    await commitHandleDrag(
      mods.frameHandles(farPair.viewport).press?.(ptr(1_000_220, 0)),
      ptr(1_000_226, 0),
    );

    expect(originPair.matrix("b")!.tx).toBeCloseTo(205.5, 3);
    expect(farPair.matrix("b")!.tx).toBeCloseTo(1_000_205.5, 3);
    expect(farPair.matrix("b")!.tx - 1_000_000).toBeCloseTo(originPair.matrix("b")!.tx, 3);
    expect(farPair.matrix("b")!.a).toBeCloseTo(1.025, 3);
  });

  test("rotates flattened screen-layer roots in screen coordinates via direct EntityShapes projection and shapes.matrix-only fallbacks", async () => {
    const camMatrix = { a: 2, b: 0, c: 0, d: 2, tx: 200, ty: 100 };
    const runFlattenedCase = async (
      aTransform: {
        readonly x: number;
        readonly y: number;
        readonly scaleX: number;
        readonly scaleY?: number;
      },
      bTransform: { readonly x: number; readonly y: number; readonly scaleX?: number },
      bindDirectProjection: boolean,
      dragFrom: Vec2,
      dragTo: Vec2,
    ) => {
      const scene = makeSceneViewport(
        { a: { Transform2D: aTransform }, b: { Transform2D: bTransform } },
        { a: { width: 80, height: 80 }, b: { width: 80, height: 80 } },
        { select: ["a", "b"] },
      );
      attachScreenShapes(scene.viewport, scene.session, scene.registry, scene.worldState, {
        camMatrix,
        layers: [{ space: "world" }, { space: "screen" }],
        layerIndex: 1,
        defaultSize: { width: 80, height: 80 },
        bindBox: true,
        bindProjection: bindDirectProjection,
      });

      await commitHandleDrag(
        mods.frameHandles(scene.viewport).press?.(ptr(dragFrom.x, dragFrom.y)),
        ptr(dragTo.x, dragTo.y),
      );

      expect(scene.session.history).toHaveLength(1);
      return scene.matrix("a")!;
    };

    // 1) Codex shapes.matrix-only fixture with flattened a (scaleX: 0) and non-flat b (frame [-50, 20] -> pivot (-15, 0)):
    const flatMatrixOnly = await runFlattenedCase(
      { x: 100, y: 100, scaleX: 0 },
      { x: 200, y: 100 },
      false,
      { x: -15, y: -42 },
      { x: 27, y: 0 },
    );
    expect(flatMatrixOnly.tx).toBeCloseTo(170, 3);
    expect(flatMatrixOnly.ty).toBeCloseTo(30, 3);
    expect(Math.hypot(flatMatrixOnly.c, flatMatrixOnly.d)).toBeCloseTo(1, 3);
    expect(flatMatrixOnly.c).toBeCloseTo(-1, 3);

    // 2) Full EditView-style viewport.projection path including rank-0 (scaleX: 0, scaleY: 0):
    const flatFullProj = await runFlattenedCase(
      { x: 100, y: 100, scaleX: 0, scaleY: 0 },
      { x: 200, y: 100 },
      true,
      { x: -15, y: -42 },
      { x: 27, y: 0 },
    );
    expect(flatFullProj.tx).toBeCloseTo(170, 3);
    expect(flatFullProj.ty).toBeCloseTo(30, 3);

    // 3) Both entities rank-1 (scaleX: 0) without viewport.projection: recovers similarity projection (frame [-50..0, 0] -> knob (-25, -22)):
    const bothFlat = await runFlattenedCase(
      { x: 100, y: 100, scaleX: 0 },
      { x: 200, y: 100, scaleX: 0 },
      false,
      { x: -25, y: -22 },
      { x: -3, y: 0 },
    );
    expect(bothFlat.tx).toBeCloseTo(150, 3);
    expect(bothFlat.ty).toBeCloseTo(50, 3);
    expect(Math.hypot(bothFlat.c, bothFlat.d)).toBeCloseTo(1, 3);
    expect(bothFlat.c).toBeCloseTo(-1, 3);
  });
});

describe("MF-4 & SF-4: Tool/file switch cancels active gesture, pins file, and syncs cursor on rendered camera", () => {
  test("mid-drag tool switch and file switch cancel captured EditView gesture, bail transaction, and pin original file", async () => {
    const { editor, session, registry, stats } = makeEditor(
      { hero: { Transform2D: { x: 100, y: 100 } } },
      { extraDocs: { [OTHER_FILE]: { entities: { hero: { Transform2D: { x: 500, y: 500 } } } } } },
    );
    const listeners = new Map<string, ((event: unknown) => void)[]>();
    const container = {
      style: { cursor: "" },
      ownerDocument: { defaultView: { addEventListener() {}, removeEventListener() {} } },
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

    const camera = new mods.EditCamera(localStorage);
    const view = Object.create(mods.EditView.prototype) as EditViewType & Record<string, unknown>;
    const { viewport: helperVp } = makeHierarchicalViewport(editor, session, registry, {
      hero: { width: 40, height: 40 },
    });
    const nudge = { end() {}, cancel: () => false, press: () => false, release() {} };
    Object.assign(view, {
      editor,
      container,
      camera,
      cursor: new mods.Store<ViewportCursorState>({ world: null, screen: null }),
      values: new mods.Store({ shown: null, dragging: false }),
      choice: new mods.Store({ at: null, ids: [] }),
      problem: new mods.Store({ document: null, frame: null }),
      nudge,
      revealing: { cancel() {} },
      gesture: null,
      rightPressed: null,
      last: null,
      over: null,
      shown: {
        file: FILE,
        documents: session.documents,
        lighting: true,
        pose: null,
        data: new Map(),
      },
      tool: null,
      handles: new Map(),
      render: {
        screenToWorld: (x: number, y: number) => ({
          x: camera.state.x + (x - 400) / camera.state.zoom,
          y: camera.state.y + (y - 300) / camera.state.zoom,
        }),
        worldToScreen: (x: number, y: number) => ({ x, y }),
        size: { width: 800, height: 600, pixelRatio: 1 },
      },
      shapes: {
        pickAll: () => [],
        markerAt: () => null,
        isBackground: () => false,
        isEligible: () => true,
        isVisible: () => true,
        box: helperVp.box.bind(helperVp),
        boxesBeside: () => [],
        alwaysShown: () => [],
        outlines: () => [],
        markers: () => [],
        projection: () => ({ a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 }),
        look() {},
      },
      app: { world: { has: () => false }, components: new Map() },
      matrix: helperVp.matrix,
      corners: helperVp.corners,
      box: helperVp.box,
      boxesBeside: () => [],
      snap: helperVp.snap,
      isBackground: () => false,
      showValues: (tag: unknown) =>
        (view["values"] as StoreType<{ shown: unknown; dragging: boolean }>).set({ shown: tag }),
      markDirty() {},
    });
    Object.defineProperty(view, "selection", {
      get: () => editor.ui.state.selection,
      configurable: true,
    });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* loadTransformPlugin(editor);
          yield* editor.viewportTool(
            { id: "select", title: "Select", icon: "select", create: mods.frameHandles },
            "test",
          );

          const controller = new AbortController();
          const proto = mods.EditView.prototype as unknown as Record<string, unknown>;
          const { debug } = makeDebugRecorder();
          const renderApi = Object.assign(view["render"] as unknown as Record<string, unknown>, {
            debug,
          });
          const restoreRaf = installPatchedGlobals({
            requestAnimationFrame: () => 1,
            cancelAnimationFrame: () => {},
          });
          Object.assign(view, {
            stop: controller,
            lastSize: { width: 800, height: 600, pixelRatio: 1 },
            background: 0x111111,
            dirty: false,
            toFrame: false,
            frameRequest: 0,
            stopStores: [] as (() => void)[],
            entityToDocId: new Map(),
            log: { inEditView: (fn: () => void) => fn() },
            dataFiles: { sync() {} },
            sync() {},
            shouldDraw: () => false,
            markDirty() {
              view["dirty"] = true;
            },
            placeValues() {},
            redrawOnResize() {},
            app: {
              get: (service: unknown) => (service === Render ? renderApi : undefined),
              tryGet: () => undefined,
              world: { snapshot: () => new Uint8Array(0), has: () => false },
              components: new Map(),
              frame() {},
            },
          });
          (proto["start"] as (platform: { onResize: (cb: () => void) => () => void }) => void).call(
            view,
            { onResize: () => () => {} },
          );
          try {
            editor.select(["hero"]);
            editor.viewport.set({ tool: "select" });
            (proto["interactions"] as () => unknown[]).call(view);

            // Press bottom-right corner of hero (100+20, 100+20) -> world (120, 120) -> screen (520, 420).
            container.dispatch("pointerdown", { button: 0, clientX: 520, clientY: 420, detail: 1 });
            container.dispatch("pointermove", { clientX: 540, clientY: 440 });
            expect(view["gesture"]).not.toBeNull();
            expect(mods.readDragHud(view)).not.toBeNull();
            expect(stats.dragUpdates).toBe(1);

            // Press R (switch tool to scale) mid-drag -> real EditView.start subscription cancels & bails!
            editor.viewport.set({ tool: "scale" });
            expect(view["gesture"]).toBeNull();
            expect(mods.readDragHud(view)).toBeNull();
            expect(stats.bailedCount).toBe(1);
            expect(session.history).toHaveLength(0);

            // Pointer move after tool switch must NOT drive old gesture!
            container.dispatch("pointermove", { clientX: 600, clientY: 500 });
            expect(stats.dragUpdates).toBe(1);

            // Now test file switch mid-drag via real EditView.start ui subscription:
            editor.viewport.set({ tool: "select" });
            (proto["interactions"] as () => unknown[]).call(view);
            container.dispatch("pointerdown", { button: 0, clientX: 520, clientY: 420, detail: 1 });
            container.dispatch("pointermove", { clientX: 540, clientY: 440 });
            expect(view["gesture"]).not.toBeNull();
            editor.open(OTHER_FILE);
            expect(view["gesture"]).toBeNull();
            expect(mods.readDragHud(view)).toBeNull();
            expect(stats.bailedCount).toBe(2);
            const otherDoc = resolveDocument(session.documents, registry, OTHER_FILE);
            expect(otherDoc.entities.get("hero")?.components["Transform2D"]).toEqual({
              x: 500,
              y: 500,
            });

            // SF-4: stationary pointer over canvas refreshes world coordinates when real EditView.draw() runs.
            container.dispatch("pointermove", { clientX: 500, clientY: 300 });
            expect(view.cursor.state.world).toEqual({ x: 100, y: 0 });
            camera.set({ x: 200, y: 0, zoom: 2 });
            (proto["draw"] as () => void).call(view);
            expect(view.cursor.state.world).toEqual({ x: 250, y: 0 });

            // R2-SF-2: active drop preview cursor takes precedence over EditView.draw() until released.
            (
              view as unknown as {
                setDropCursor: (world: Vec2 | null, screen: Vec2 | null) => void;
              }
            ).setDropCursor({ x: 320, y: 160 }, { x: 400, y: 300 });
            camera.set({ x: 400, y: 50, zoom: 1 });
            (proto["draw"] as () => void).call(view);
            expect(view.cursor.state).toEqual({
              world: { x: 320, y: 160 },
              screen: { x: 400, y: 300 },
            });
            (
              view as unknown as {
                setDropCursor: (world: Vec2 | null, screen: Vec2 | null) => void;
              }
            ).setDropCursor(null, null);
            (proto["draw"] as () => void).call(view);
            expect(view.cursor.state.world).toEqual({ x: 500, y: 50 });
          } finally {
            cancelAnimationFrame(view["frameRequest"] as number);
            controller.abort();
            for (const stop of (view["stopStores"] as (() => void)[]) ?? []) stop();
            restoreRaf();
          }
        }),
      ),
    );
  });
});

describe("MF-5: Placement layout parity & deferred image decode token safety", () => {
  test("separates NineSlice/Primitive2D/Collider2D visual footprints from placement spacing matching placeFiles", async () => {
    const { editor } = makeEditor({});
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* mods.engineKinds(editor);
          const imageSizes = new Map([["sprites/hero.png", { width: 64, height: 48 }]]);
          const layout = mods.computePlacementLayout(
            editor,
            [PREFAB, "assets/sprites/hero.png"],
            { x: 100, y: 80 },
            imageSizes,
          );
          // Prefab reserves 32 spacing width (matches placeFiles!), picture is 64 wide -> offset[0]=0, offset[1]=32 + (64-32)/2 = 48.
          expect(layout.offsets).toEqual([0, 48]);
          // Visual footprint of prefab uses its real NineSlice (96x40) centered at 100+0, while picture uses 64x48 centered at 100+48.
          expect(layout.boxes[0]).toEqual({ x: 52, y: 60, width: 96, height: 40 });
          expect(layout.boxes[1]).toEqual({ x: 116, y: 56, width: 64, height: 48 });
        }),
      ),
    );
  });

  test("late image decode refreshes dimensions at the latest snapped point B without jumping back to stale point A or resurrecting after leave", async () => {
    const { editor } = makeEditor({});
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* mods.engineKinds(editor);
          let resolveDecode!: (size: { width: number; height: number } | null) => void;
          const decodePromise = new Promise<{ width: number; height: number } | null>((res) => {
            resolveDecode = res;
          });
          const { controller, fakeView, isBorderActive } = makeDropPreviewSetup(
            editor,
            () => decodePromise,
          );
          // Drag over point A (64, 64) while image is uncached -> default 32x32 box.
          controller.update(["assets/sprites/hero.png"], { x: 64, y: 64 }, { x: 64, y: 64 });
          expect(isBorderActive()).toBe(true);
          const recA = makeDebugRecorder();
          fakeView.overlay!(recA.debug);
          expect(recA.calls.find((c) => c.kind === "rect" && c.fill)?.rect).toEqual([
            48, 48, 32, 32,
          ]);

          // Move to point B (256, 128) BEFORE decode finishes.
          controller.update(["assets/sprites/hero.png"], { x: 256, y: 128 }, { x: 256, y: 128 });
          // Now decode finishes with 80x40 -> ghost must stay at B (256, 128) with new size [216, 108, 80, 40]!
          resolveDecode({ width: 80, height: 40 });
          yield* Effect.promise(() => Promise.resolve());

          const recB = makeDebugRecorder();
          fakeView.overlay!(recB.debug);
          expect(recB.calls.find((c) => c.kind === "rect" && c.fill)?.rect).toEqual([
            216, 108, 80, 40,
          ]);

          controller.clear();
          expect(isBorderActive()).toBe(false);
          expect(fakeView.overlay).toBeNull();
        }),
      ),
    );
  });

  test("preserves per-drop coordinates across overlapping external drops, cancels on scene change, and reports image decode rejections once", async () => {
    const { editor, session, registry } = makeEditor(
      {},
      { extraDocs: { [OTHER_FILE]: { entities: {} } } },
    );
    const pendingUploads: { resolve: (files: readonly string[]) => void }[] = [];
    const releaseOutside = mods.takeOutsideFiles({
      pathsOf: () => ["assets/sprites/hero.png"],
      pathOf: (name) => `assets/sprites/${name}`,
      add: () =>
        new Promise<readonly string[]>((resolve) => {
          pendingUploads.push({ resolve });
        }),
    });

    const pendingDecodes: (() => void)[] = [];
    const flushAsync = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
    const FakeImage = class {
      src = "";
      naturalWidth = 64;
      naturalHeight = 64;
      decode() {
        return new Promise<void>((resolve) => {
          pendingDecodes.push(resolve);
        });
      }
    };

    try {
      await withPatchedGlobals({ Image: FakeImage }, () =>
        Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              yield* mods.engineKinds(editor);

              let loadFailures = 0;
              let reportedCount = 0;
              const prevReport = editor.report.bind(editor);
              editor.report = (error) => {
                reportedCount++;
                prevReport(error);
              };
              const { controller } = makeDropPreviewSetup(editor, async () => {
                loadFailures++;
                throw new Error("unexpected decode crash");
              });

              // Unexpected loadImageSize rejection reports once via editor.report and does not retry infinitely.
              controller.update(["assets/sprites/broken.png"], { x: 16, y: 16 }, { x: 16, y: 16 });
              yield* Effect.promise(flushAsync);
              controller.update(["assets/sprites/broken.png"], { x: 32, y: 32 }, { x: 32, y: 32 });
              yield* Effect.promise(flushAsync);
              expect(loadFailures).toBe(1);
              expect(reportedCount).toBe(1);
              controller.clear();

              const makeDropEvent = (name: string, clientX: number, clientY: number) =>
                ({
                  clientX,
                  clientY,
                  ctrlKey: false,
                  metaKey: false,
                  preventDefault() {},
                  stopPropagation() {},
                  dataTransfer: {
                    types: ["Files"],
                    files: [{ name }],
                    items: [],
                    effectAllowed: "all",
                    dropEffect: "none",
                  },
                }) as unknown as ReactDragEvent;

              // Drop A at (32, 48) and Drop B at (256, 512) while Drop A's upload is still pending.
              expect(controller.drop(makeDropEvent("drop-a.png", 32, 48))).toBe(true);
              expect(controller.drop(makeDropEvent("drop-b.png", 256, 512))).toBe(true);
              expect(pendingUploads).toHaveLength(2);

              // Resolve Drop B BEFORE Drop A: each retains its own captured coordinates!
              pendingUploads[1]!.resolve(["assets/sprites/drop-b.png"]);
              yield* Effect.promise(flushAsync);
              pendingDecodes.shift()!();
              yield* Effect.promise(flushAsync);

              pendingUploads[0]!.resolve(["assets/sprites/drop-a.png"]);
              yield* Effect.promise(flushAsync);
              pendingDecodes.shift()!();
              yield* Effect.promise(flushAsync);

              const mainDoc = resolveDocument(session.documents, registry, FILE);
              expect(mainDoc.entities.get("drop-a")?.components["Transform2D"]).toEqual({
                x: 32,
                y: 48,
              });
              expect(mainDoc.entities.get("drop-b")?.components["Transform2D"]).toEqual({
                x: 256,
                y: 512,
              });

              // Drop C uploaded while in FILE, then scene switches BEFORE decode completes -> OTHER_FILE untouched!
              expect(controller.drop(makeDropEvent("drop-c.png", 99, 77))).toBe(true);
              pendingUploads[2]!.resolve(["assets/sprites/drop-c.png"]);
              yield* Effect.promise(flushAsync);
              editor.open(OTHER_FILE);
              pendingDecodes.shift()!();
              yield* Effect.promise(flushAsync);

              const otherDoc = resolveDocument(session.documents, registry, OTHER_FILE);
              expect(otherDoc.entities.size).toBe(0);
            }),
          ),
        ),
      );
    } finally {
      releaseOutside();
    }
  });

  test("late image decode does not resurrect ghost or border after dragleave/clear", async () => {
    const { editor } = makeEditor({});
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* mods.engineKinds(editor);
          let resolveDecode!: (size: { width: number; height: number } | null) => void;
          const { controller, fakeView, isBorderActive } = makeDropPreviewSetup(
            editor,
            () =>
              new Promise((res) => {
                resolveDecode = res;
              }),
          );
          controller.update(["assets/sprites/hero.png"], { x: 64, y: 64 }, { x: 64, y: 64 });
          controller.clear();
          expect(isBorderActive()).toBe(false);
          expect(fakeView.overlay).toBeNull();

          resolveDecode({ width: 80, height: 40 });
          yield* Effect.promise(() => Promise.resolve());
          expect(isBorderActive()).toBe(false);
          expect(fakeView.overlay).toBeNull();
        }),
      ),
    );
  });
});

describe("MF-6 & SF-1 & SF-3 & SF-5: Authoritative Move HUD, scaleTool parity, off-center anchor, and locked hover exclusion", () => {
  test("shared moveGesture publishes exact Shift-constrained delta and selectGesture marquee reports zero move HUD", () => {
    const { editor, session, registry } = makeEditor({
      a: { Transform2D: { x: 0, y: 0 } },
      b: { Transform2D: { x: 100, y: 0 } },
    });
    const { viewport } = makeHierarchicalViewport(editor, session, registry, {
      a: { width: 40, height: 40 },
      b: { width: 40, height: 40 },
    });
    editor.select(["a"]);

    // Shift-constrained move: pointer moves (+40, +10), Shift constrains Y to 0 -> DragHud must report ΔX +40  ΔY 0!
    const g = mods.moveGesture(viewport, ptr(0, 0))!;
    viewport.values.set({ dragging: true });
    g.move(ptr(40, 10, { shift: true }));
    const hud = mods.readDragHud(viewport);
    expect(hud).toEqual(expect.objectContaining({ kind: "move", dx: 40, dy: 0 }));
    expect(mods.formatDragHud(hud!)).toBe("ΔX +40  ΔY 0");
    g.cancel();
    viewport.values.set({ dragging: false });
    expect(mods.readDragHud(viewport)).toBeNull();

    // Select marquee changing selection from `a` (0,0) to `b` (100,0) must NOT publish a move DragHud!
    const fakeEditView = {
      ...viewport,
      shapes: {
        pickAll: () => [],
        isBackground: () => false,
        markerAt: () => null,
        isOnOutline: () => false,
        isEligible: () => true,
        within: () => ["b"],
      },
      onCanvas: (p: Vec2) => p,
      lastClick: null,
      choice: { set: () => {} },
    };
    const sg = mods.selectGesture(fakeEditView as never, ptr(-200, -200));
    viewport.values.set({ dragging: true });
    sg.move(ptr(200, 200));
    expect(editor.ui.state.selection).toEqual(["b"]);
    expect(mods.readDragHud(fakeEditView)).toBeNull();
    sg.end(ptr(200, 200));
    viewport.values.set({ dragging: false });
  });

  test("scaleTool center cursor and drag projection agree at 0 deg, 45 deg, and mirrored scaleX=-1", async () => {
    const { editor, viewport } = makeSceneViewport(
      { box: { Transform2D: { x: 100, y: 100, rotation: 0, scaleX: 1, scaleY: 1 } } },
      { box: { width: 64, height: 64 } },
      { select: ["box"] },
    );
    const tools: ViewportTool[] = [];
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* loadTransformPlugin(editor);
          tools.push(...editor.extensions.state.tools);
        }),
      ),
    );
    const scaleTool = tools.find((t) => t.id === "scale")!;
    const interaction = scaleTool.create(viewport);

    // 45 deg: center cursor is ew-resize, and dragging +X increases uniform scale!
    await editor.run("component.set", {
      file: FILE,
      entity: "box",
      component: "Transform2D",
      fields: { rotation: Math.PI / 4 },
    });
    expect(interaction.hover?.(ptr(100, 100))).toBe("ew-resize");
    // Rendered X arm endpoint is at 100 + 64 * cos(45), 100 + 64 * sin(45).
    expect(interaction.hover?.(ptr(100 + 64 * Math.SQRT1_2, 100 + 64 * Math.SQRT1_2))).toBe(
      "nwse-resize",
    );
    const center45 = interaction.press?.(ptr(100, 100));
    expect(center45).not.toBeNull();
    center45!.move(ptr(132, 100));
    expect(mods.readDragHud(viewport)).toEqual(
      expect.objectContaining({ kind: "scale", scaleX: expect.any(Number) }),
    );
    const hud45 = mods.readDragHud(viewport);
    expect(hud45?.kind).toBe("scale");
    if (hud45?.kind === "scale") expect(hud45.scaleX).toBeGreaterThan(1);
    center45!.cancel();

    // Mirrored scaleX = -1, rotation = 0: center cursor is nwse-resize, and dragging (-dx, -dy) increases scale!
    await editor.run("component.set", {
      file: FILE,
      entity: "box",
      component: "Transform2D",
      fields: { rotation: 0, scaleX: -1, scaleY: 1 },
    });
    expect(interaction.hover?.(ptr(100, 100))).toBe("nwse-resize");
    const centerMirrored = interaction.press?.(ptr(100, 100));
    expect(centerMirrored).not.toBeNull();
    centerMirrored!.move(ptr(68, 68));
    const hudMir = mods.readDragHud(viewport);
    expect(hudMir?.kind).toBe("scale");
    if (hudMir?.kind === "scale") expect(hudMir.scaleX).toBeGreaterThan(1);
    centerMirrored!.cancel();
  });

  test("single-entity off-center anchor (anchorX: 1, anchorY: 0) suppresses zero-length edges so NaN cannot occur", () => {
    const { editor, session, registry } = makeEditor({
      panel: { Transform2D: { x: 0, y: 0, scaleX: 1, scaleY: 1 } },
    });
    editor.select(["panel"]);
    // 160x160 anchored at top-right (1, 0): box spans [-160..0, 0..160].
    const { viewport } = makeHierarchicalViewport(editor, session, registry, {
      panel: { width: 160, height: 160, anchor: { x: 1, y: 0 } },
    });
    const handles = mods.frameHandles(viewport);
    // Right edge (0, 80), top edge (-80, 0), and top-right origin corner (0, 0) have zero projected arm -> suppressed!
    expect(handles.hover?.(ptr(0, 80))).toBeNull();
    expect(handles.hover?.(ptr(-80, 0))).toBeNull();
    expect(handles.hover?.(ptr(0, 0))).toBeNull();
    expect(handles.press?.(ptr(0, 80))).toBeNull();
    // Left edge (-160, 80), bottom edge (-80, 160), and bottom-left corner (-160, 160) remain active!
    expect(handles.hover?.(ptr(-160, 80))).toBe("ew-resize");
    expect(handles.hover?.(ptr(-80, 160))).toBe("ns-resize");
    expect(handles.hover?.(ptr(-160, 160))).toBe("nesw-resize");
  });

  test("drawEntities excludes row-locked entities from hover pre-selection outline via real isViewportEditable", () => {
    const { editor, session, registry } = makeEditor({
      lockedHero: { Transform2D: { x: 100, y: 100 } },
    });
    mods.entityViewFlags.set({
      byFile: { [FILE]: { hidden: new Set(), locked: new Set(["lockedHero"]), solo: null } },
    });
    const { viewport } = makeHierarchicalViewport(editor, session, registry, {
      lockedHero: { width: 40, height: 40 },
    });
    const doc = resolveDocument(session.documents, registry, FILE);
    const shapes = {
      alwaysShown: () => [],
      pickAll: () => (mods.isViewportEditable(FILE, doc, "lockedHero") ? ["lockedHero"] : []),
      isBackground: () => false,
      isEligible: (id: string) => mods.isViewportEditable(FILE, doc, id),
      isVisible: () => true,
      frame: (id: string) => viewport.corners(id),
      outlines: () => [],
      markers: () => [],
    } as unknown as EntityShapesType;

    const rec = makeDebugRecorder();
    mods.drawEntities(
      rec.debug,
      viewport,
      shapes,
      0x222222,
      [],
      { x: 100, y: 100 },
      { dragging: false },
    );
    expect(rec.calls.some((c) => c.color === canvasColor.mark)).toBe(false);
  });

  test("DragHudPill uses symbol formatting and ViewportStatusHud renders live world cursor, snap, selection, and zoom", () => {
    expect(mods.formatDragHud({ kind: "move", dx: 24, dy: -16 })).toBe("ΔX +24  ΔY -16");
    expect(mods.formatDragHud({ kind: "rotate", degrees: 45 })).toBe("Δ +45°");
    expect(mods.formatDragHud({ kind: "resize", width: 128, height: 64 })).toBe("128 × 64");
    expect(mods.formatDragHud({ kind: "scale", scaleX: 1.5, scaleY: 1.5 })).toBe("1.50×");
    expect(mods.formatDragHud({ kind: "scale", scaleX: 1.5, scaleY: 1 })).toBe("1.50× , 1.00×");
    expect(
      mods.clampPillPosition(
        { x: 780, y: 580 },
        { width: 100, height: 24 },
        { width: 800, height: 600 },
      ),
    ).toEqual({ left: 666, top: 538 });

    const { editor, session, registry } = makeEditor({
      player: { Transform2D: { x: 0, y: 0 } },
      crate: { Transform2D: { x: 50, y: 50 } },
    });
    editor.select(["player"]);
    const { viewport } = makeHierarchicalViewport(editor, session, registry, {
      player: { width: 32, height: 32 },
    });
    const cursor = new mods.Store<ViewportCursorState>({
      world: { x: 124, y: -64 },
      screen: { x: 300, y: 200 },
    });
    const camera = new mods.EditCamera(localStorage);
    camera.set({ x: 0, y: 0, zoom: 2 });
    const viewWithCursor = Object.assign(viewport, {
      cursor,
      problem: new mods.Store({ document: null, frame: null }),
    });

    viewport.values.set({
      dragging: true,
      shown: {
        entity: "player",
        component: "Transform2D",
        fields: ["x", "y"],
        at: () => ({ x: 0, y: 0 }),
      },
    });
    mods.setDragHud(viewport, { kind: "move", dx: 32, dy: -16 });

    editor.viewport.set({ snap: true, gridSize: 32 });
    const html = renderToStaticMarkup(
      createElement(
        mods.EditorProvider,
        { value: editor },
        createElement(mods.DragHudPill, { view: viewWithCursor as never }),
        createElement(mods.Values, { view: viewWithCursor as never }),
        createElement(mods.ViewportStatusHud, {
          view: viewWithCursor as never,
          camera,
          left: 8,
          right: 8,
        }),
      ),
    );
    expect(html).toContain("ΔX +32  ΔY -16");
    expect(html).not.toContain("<input");
    expect(html).toContain("X 124  Y -64");
    expect(html).toContain("Snap 32px");
    expect(html).toContain("player");
    expect(html).toContain("200%");
  });

  test("[P2-C Part C] drawEntities suppresses hover outline when hoveringHandle is true and draws transform origin pivot crosshairs", () => {
    const { editor, session, registry } = makeEditor({
      anchored: { Transform2D: { x: 120, y: 80, scaleX: 1, scaleY: 1 } },
      second: { Transform2D: { x: 260, y: 140, scaleX: 1, scaleY: 1 } },
      unselected: { Transform2D: { x: 100, y: 100, scaleX: 1, scaleY: 1 } },
    });
    const { viewport } = makeHierarchicalViewport(
      editor,
      session,
      registry,
      {
        anchored: { width: 80, height: 40, anchor: { x: 1, y: 0 } },
        second: { width: 40, height: 40 },
        unselected: { width: 40, height: 40 },
      },
      { pixel: 2 },
    );

    const shapes = {
      alwaysShown: () => [],
      pickAll: () => ["unselected"],
      isBackground: () => false,
      isEligible: () => true,
      isVisible: () => true,
      frame: (id: string) => viewport.corners(id),
      matrix: (id: string) => viewport.matrix(id),
      outlines: () => [],
      markers: () => [],
    } as unknown as EntityShapesType;

    // 1. Handle-hover suppression: hoveringHandle: false draws hover mark; hoveringHandle: true suppresses it.
    editor.select(["anchored"]);
    const recNormalHover = makeDebugRecorder();
    mods.drawEntities(
      recNormalHover.debug,
      viewport,
      shapes,
      0x222222,
      [],
      { x: 100, y: 100 },
      { dragging: false, hoveringHandle: false, activeTool: "select" },
    );
    expect(recNormalHover.calls.some((c) => c.color === canvasColor.mark)).toBe(true);

    const recHandleHover = makeDebugRecorder();
    mods.drawEntities(
      recHandleHover.debug,
      viewport,
      shapes,
      0x222222,
      [],
      { x: 100, y: 100 },
      { dragging: false, hoveringHandle: true, activeTool: "select" },
    );
    expect(recHandleHover.calls.some((c) => c.color === canvasColor.mark)).toBe(false);

    // 2. Transform pivot crosshair omitted for "select" and non-transform tools, drawn for move/rotate/scale.
    const countCrosshairRings = (calls: readonly RecordedDraw[], at: Vec2, color: number) =>
      calls.filter(
        (c) =>
          c.kind === "circle" &&
          c.color === color &&
          c.center?.x === at.x &&
          c.center?.y === at.y &&
          c.radius === 3 * viewport.pixel,
      ).length;
    const countCrosshairTicks = (calls: readonly RecordedDraw[], at: Vec2, color: number) =>
      calls.filter(
        (c) =>
          c.kind === "line" &&
          c.color === color &&
          c.points !== undefined &&
          ((c.points[1] === at.y && c.points[3] === at.y) ||
            (c.points[0] === at.x && c.points[2] === at.x)),
      ).length;

    expect(countCrosshairRings(recNormalHover.calls, { x: 120, y: 80 }, canvasColor.accent)).toBe(
      0,
    );

    const recTilemap = makeDebugRecorder();
    mods.drawEntities(recTilemap.debug, viewport, shapes, 0x222222, [], null, {
      activeTool: "tilemap",
    });
    expect(countCrosshairRings(recTilemap.calls, { x: 120, y: 80 }, canvasColor.accent)).toBe(0);

    // Multi-select + off-center anchor: crosshair lands on exact Transform2D origin (120, 80) and (260, 140),
    // NOT visual center (80, 100), with both ink halo and accent ring + 4 cardinal ticks scaled by pixel=2.
    editor.select(["anchored", "second"]);
    for (const tool of ["move", "rotate", "scale"] as const) {
      const recLight = makeDebugRecorder();
      mods.drawEntities(recLight.debug, viewport, shapes, 0xf7f7f8, [], null, { activeTool: tool });
      for (const origin of [
        { x: 120, y: 80 },
        { x: 260, y: 140 },
      ]) {
        expect(countCrosshairRings(recLight.calls, origin, canvasColor.accent)).toBe(1);
        expect(countCrosshairRings(recLight.calls, origin, 0x000000)).toBe(1);
        expect(countCrosshairTicks(recLight.calls, origin, canvasColor.accent)).toBe(4);
        expect(countCrosshairTicks(recLight.calls, origin, 0x000000)).toBe(4);
      }
      // Off-center visual box center (80, 100) must NOT receive a crosshair.
      expect(countCrosshairRings(recLight.calls, { x: 80, y: 100 }, canvasColor.accent)).toBe(0);
    }

    // 3. Screen-layer entity uses EntityShapes.matrix(id) in viewport draw space (no double-transform).
    const { world } = buildTestApp(createApp({ maxEntities: 16 }).use(transformPlugin));
    const compiled = compileScene(FILE, {
      documents: session.documents,
      registry,
      resolveAsset: () => 0,
    });
    const instance = spawnScene(world, compiled);
    const hudEntity = instance.entities.get("anchored")!;
    const screenLayerIdx = DEFAULT_LAYERS.defs.findIndex((l) => l.space === "screen");
    expect(screenLayerIdx).toBeGreaterThan(-1);
    const fakeRender = {
      layers: DEFAULT_LAYERS,
      views: [{ matrix: { a: 2, b: 0, c: 0, d: 2, tx: -100, ty: -40 } }],
      size: { width: 800, height: 600 },
      drawnParts: () => [
        {
          entity: hudEntity,
          layer: screenLayerIdx,
          matrix: { a: 1, b: 0, c: 0, d: 1, tx: 120, ty: 80 },
          bounds: { x: 0, y: 0, width: 20, height: 20 },
        },
      ],
      drawnPartsOf: (e: EntityId) =>
        e === hudEntity
          ? [
              {
                entity: hudEntity,
                layer: screenLayerIdx,
                matrix: { a: 1, b: 0, c: 0, d: 1, tx: 120, ty: 80 },
                bounds: { x: 0, y: 0, width: 20, height: 20 },
              },
            ]
          : [],
    };
    const fakeApp = {
      world,
      components: {
        get: (name: string) => (name === "Transform2D" ? GlobalTransform2D : undefined),
      },
      get: (svc: unknown) => (svc === Render ? fakeRender : undefined),
    } as never;
    const screenShapes = new mods.EntityShapes(
      { ...viewport, app: fakeApp, selection: ["anchored"] },
      fakeApp,
      () => instance,
      () => resolveDocument(session.documents, registry, FILE),
      () => ({ bounds: [], outlines: [], icons: [] }),
    );
    const expectedWorldOrigin = screenShapes.matrix("anchored")!;
    // Inverse of view.matrix (scale 2, tx -100, ty -40) applied to (120, 80) -> ((120+100)/2, (80+40)/2) = (110, 60).
    expect(expectedWorldOrigin.tx).toBeCloseTo(110, 5);
    expect(expectedWorldOrigin.ty).toBeCloseTo(60, 5);

    editor.select(["anchored"]);
    const recScreen = makeDebugRecorder();
    mods.drawEntities(recScreen.debug, viewport, screenShapes, 0x18181b, [], null, {
      activeTool: "move",
    });
    expect(countCrosshairRings(recScreen.calls, { x: 110, y: 60 }, canvasColor.accent)).toBe(1);
    expect(countCrosshairRings(recScreen.calls, { x: 110, y: 60 }, 0xffffff)).toBe(1);
  });

  test("EditView artboard screenLayerTransform frames, picks, and transforms screen-layer entities in artboard coordinates without affecting pinned Play mode", async () => {
    const camMatrix = { a: 0.5, b: 0, c: 0, d: 0.5, tx: 100, ty: 50 };
    const uiEntities = {
      backdrop: { Transform2D: { x: 640, y: 360 } },
      badge: { Transform2D: { x: 200, y: 120 } },
    };
    const uiSizes = {
      backdrop: { width: 1280, height: 720 },
      badge: { width: 80, height: 40 },
    };

    // EditView artboard mode: screenLayerTransform === view.matrix -> artboard coordinates and non-empty extent().
    const artboard = makeSceneViewport(uiEntities, uiSizes, { select: ["badge"] });
    const artboardShapes = attachScreenShapes(
      artboard.viewport,
      artboard.session,
      artboard.registry,
      artboard.worldState,
      {
        camMatrix,
        screenLayerTransform: camMatrix,
        layers: [{ space: "world" }, { space: "screen" }],
        layerIndex: 1,
        sizes: uiSizes,
        refreshOnDocChange: true,
        bindProjection: true,
      },
    );
    expect(artboardShapes.matrix("backdrop")?.tx).toBeCloseTo(640, 5);
    expect(artboardShapes.matrix("backdrop")?.ty).toBeCloseTo(360, 5);
    expect(artboardShapes.extent("backdrop")).toEqual([
      { x: 0, y: 0 },
      { x: 1280, y: 0 },
      { x: 1280, y: 720 },
      { x: 0, y: 720 },
    ]);
    expect(artboardShapes.pickAll(210, 125)).toEqual(["badge", "backdrop"]);

    // Dragging badge +40, +20 in artboard space updates Transform2D directly in artboard units.
    await commitHandleDrag(mods.moveGesture(artboard.viewport, { x: 200, y: 120 }), ptr(240, 140));
    expect(artboard.matrix("badge")?.tx).toBeCloseTo(240, 2);
    expect(artboard.matrix("badge")?.ty).toBeCloseTo(140, 2);

    // Runtime Play mode (screenLayerTransform omitted): screen layers stay 1:1 canvas-pinned and excluded from extent().
    const play = makeSceneViewport(uiEntities, uiSizes, { select: ["badge"] });
    const playShapes = attachScreenShapes(
      play.viewport,
      play.session,
      play.registry,
      play.worldState,
      {
        camMatrix,
        layers: [{ space: "world" }, { space: "screen" }],
        layerIndex: 1,
        sizes: uiSizes,
      },
    );
    expect(playShapes.extent("backdrop")).toEqual([]);
    // Inverse of camMatrix (scale 0.5, tx 100, ty 50) on (640, 360) -> ((640-100)/0.5, (360-50)/0.5) = (1080, 620).
    expect(playShapes.matrix("backdrop")?.tx).toBeCloseTo(1080, 5);
    expect(playShapes.matrix("backdrop")?.ty).toBeCloseTo(620, 5);
  });

  test("ViewportStatusHud remains visible on non-fatal viewport errors and shows a Console jump badge", () => {
    const { editor, session, registry } = makeEditor({
      player: { Transform2D: { x: 0, y: 0 } },
    });
    const { viewport } = makeHierarchicalViewport(editor, session, registry, {
      player: { width: 32, height: 32 },
    });
    const cursor = new mods.Store<ViewportCursorState>({ world: null, screen: null });
    const camera = new mods.EditCamera(localStorage);
    const problemView = Object.assign(viewport, {
      cursor,
      problem: new mods.Store<{ readonly document: string | null; readonly frame: string | null }>({
        document: null,
        frame: "Frame render error",
      }),
    });

    const html = renderToStaticMarkup(
      createElement(
        mods.EditorProvider,
        { value: editor },
        createElement(mods.ViewportStatusHud, {
          view: problemView as never,
          camera,
          left: 8,
          right: 8,
        }),
      ),
    );
    expect(html).toContain("data-viewport-status-hud");
    expect(html).toContain("data-viewport-error-badge");
    expect(html).toContain("Scene error");
    expect(html).not.toContain("Frame render error</pre>");
  });
});
