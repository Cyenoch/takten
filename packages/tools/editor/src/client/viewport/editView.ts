import { NULL_ENTITY, type EntityId } from "@takten/ecs";
import { Assets, assetsPlugin } from "@takten/assets";
import type { DataSet } from "@takten/commands";
import { buildApp, type App } from "@takten/core";
import { logger } from "@takten/log";
import { mat2d, type Mat2d, type Rect, type Vec2 } from "@takten/math";
import { Platform, type PlatformApi } from "@takten/platform";
import { FRAME_ORDER, Render, worldOfCamera, type DebugDraw, type RenderApi } from "@takten/render";
import { PixiRender } from "@takten/render-pixi";
import { UiApi } from "@takten/ui";
import { currentSceneContext, presentationPartId } from "@takten/scene/runtime";
import {
  compileChanges,
  compilePrefab,
  compileScene,
  DocumentError,
  documentKind,
  patchScene,
  provideScenes,
  scenesPlugin,
  spawnScene,
  type DocumentSet,
  type ResolvedDocument,
  type SceneInstance,
} from "@takten/scene";
import { Debouncer } from "@tanstack/react-pacer";
import { Effect, type Scope, SubscriptionRef } from "effect";

import type { ConsoleLog } from "../console/log";
import type { EditorService } from "../editor";
import { createPlatform } from "../platform";
import { liveDocument } from "../play/live";
import { NO_VALUES, poseValues, withPose, type Pose } from "../pose";
import { collisionOptions, prepareEditDocuments } from "../projectDocuments";
import { closeEditorScope, openScopedEditor, runEditorPromise } from "../runtime";
import { Store } from "../store";
import { entityViewFlags, flagsForFile, type EntityViewFlags } from "../tree";
import {
  createViewportWheelClassifier,
  normalizeWheelDelta,
  viewportWheelZoomFactor,
  type WheelBehavior,
} from "../../ui/zoom";
import { assetResolver, createEditorLiveTablesPlugin, editModelRequests } from "./assetResolver";
import type { Box } from "./align";
import type { EditCamera } from "./camera";
import { AppDataFiles } from "./dataFiles";
import { EditModels } from "./editModels";
import { dashes, drawEntities, inkOn } from "./draw";
import { around, EntityShapes } from "./entityShapes";
import { clearDragHud, type ViewportCursorState } from "./gestures";
import { drawGrid } from "./grid";
import { gameCameraView } from "./gameView";
import { lightsOff } from "./lighting";
import { Nudge } from "./nudge";
import { bindViewportResizeRedraw } from "./resizeSync";
import { CLICK_RANGE, entitiesAt, holds, selectGesture } from "./select";
import type { SpatialPlace, SpatialView } from "./spatialView";
import type {
  Gesture,
  ValueTag,
  Viewport,
  ViewportHandles,
  ViewportInteraction,
  ViewportPointer,
  ViewportTool,
} from "./types";

declare const ENGINE_GRAPHICS3D: boolean;
const log = logger("editor");

const isMac = /Mac|iP(?:hone|ad|od)/.test(navigator.platform);

export { assetResolver };

export interface EditViewOptions {
  readonly editor: EditorService;
  readonly spatialPlace?: SpatialPlace;
  readonly container: HTMLElement;
  readonly camera: EditCamera;
  readonly log: ConsoleLog;
  readonly wheelBehavior?: () => WheelBehavior;
}

/**
 * Layered viewport Escape handling:
 * 1) cancels an active drag or arrow nudge first, keeping tool and selection;
 * 2) drops a non-`select` transform tool back to `select` without clearing selection
 *    (unless the active tool owns its own tool-scoped Escape action);
 * 3) otherwise returns false so the global `selectNone` action clears selection.
 */
export function handleViewportEscape(options: {
  readonly editor: EditorService;
  cancelGesture(): boolean;
  clearValues(): void;
}): boolean {
  if (options.cancelGesture()) return true;
  const active = options.editor.activeTool;
  if (!active || active.id === "select") return false;
  const hasOwnEscape = options.editor.extensions.state.actions.some(
    (action) =>
      action.tool === active.id &&
      action.shortcut === "Escape" &&
      options.editor.blocked(action) === null,
  );
  if (hasOwnEscape) return false;
  options.clearValues();
  options.editor.viewport.set({ tool: "select" });
  return true;
}

/** Pixels between what was clicked and a panel that would have covered it. */
const UNCOVER_SPACE = 16;
/** Milliseconds in which the panels of a new selection come. What was framed before them is framed again. */
const PANELS_COME = 400;
/** Pixels between a handle and its values. */
const VALUES_SPACE = 14;
const VALUES_EDGE = 8;

/** Where something of this size goes next to a point: on the side away from `from`, if there is room. */
function besidePoint(
  { x, y }: Vec2,
  from: Vec2 | undefined,
  size: { readonly width: number; readonly height: number },
  view: { readonly width: number; readonly height: number },
): { readonly left: number; readonly top: number } {
  const inView = (left: number, top: number) => ({
    left: Math.min(Math.max(left, VALUES_EDGE), view.width - size.width - VALUES_EDGE),
    top: Math.min(Math.max(top, VALUES_EDGE), view.height - size.height - VALUES_EDGE),
  });
  const [dx, dy] = from ? [x - from.x, y - from.y] : [0, 0];
  if (Math.abs(dx) > 4 * Math.abs(dy)) {
    const left = dx > 0 ? x + VALUES_SPACE : x - VALUES_SPACE - size.width;
    const place = inView(left, y - size.height / 2);
    if (place.left === left) return place;
  }
  const above = y - VALUES_SPACE - size.height;
  const below = y + VALUES_SPACE;
  const hasRoomBelow = below + size.height + VALUES_EDGE <= view.height;
  const isAbove = above >= VALUES_EDGE && (dy < 0 || !hasRoomBelow);
  return inView(x - size.width / 2, isAbove ? above : below);
}
/** Milliseconds a panel takes to be where it stays. */
const UNCOVER_AFTER = 60;

/** The open document, compiled like in the game and drawn by the game's own renderer, with editing on top. */
export class EditView implements Viewport {
  /** Why the document that is open is not the one shown, and why nothing is drawn. */
  readonly problem = new Store<{ readonly document: string | null; readonly frame: string | null }>(
    {
      document: null,
      frame: null,
    },
  );
  /** Entities under one marker, for the user to choose from, and where it is in the world. */
  readonly choice = new Store<{ readonly at: Vec2 | null; readonly ids: readonly string[] }>({
    at: null,
    ids: [],
  });
  /** What is shown beside a handle, and whether it is being dragged. */
  readonly values = new Store<{ readonly shown: ValueTag | null; readonly dragging: boolean }>({
    shown: null,
    dragging: false,
  });
  /** Live pointer coordinates in both rendered world space and container-relative CSS pixels. */
  readonly cursor = new Store<ViewportCursorState>({ world: null, screen: null });
  private dropCursorActive = false;
  /** The element that shows them. */
  valuesBox: HTMLElement | null = null;
  /** What was clicked last, in pixels of the canvas. Another click there takes what is below it. */
  lastClick: Vec2 | null = null;
  private render!: RenderApi;
  spatial?: SpatialView;
  get planar() {
    return this.spatial?.planar ?? true;
  }
  authorable(entity: EntityId) {
    const id = this.instance?.stableIds.get(entity);
    return id && this.shapes.isEligible(id) ? id : undefined;
  }
  /** The world as the game's own startup leaves it. */
  private empty!: Uint8Array;
  private instance: SceneInstance | null = null;
  private readonly waitingModels = new Set<string>();
  private shown: {
    readonly documents: DocumentSet;
    readonly flags: EntityViewFlags;
    readonly file: string | null;
    readonly lighting: boolean;
    readonly pose: Pose | null;
    readonly data: DataSet;
  } | null = null;
  /** What `instance` was made of. Older than `shown` while the document has errors. */
  private spawned: ResolvedDocument | null = null;
  /** The world without the pose that is in it. Null while there is none. */
  private unposed: {
    readonly world: Uint8Array;
    readonly values: ResolvedDocument;
    readonly names: ReadonlyMap<EntityId, string>;
  } | null = null;
  /** `spawned` with the pose. */
  private posed: ResolvedDocument | null = null;
  private tool: { readonly def: ViewportTool; readonly active: ViewportInteraction } | null = null;
  private readonly handles = new Map<ViewportHandles, ViewportInteraction>();
  private gesture: Gesture | null = null;
  private readonly nudge = new Nudge(this);
  private last: ViewportPointer | null = null;
  /** Where the mouse is on the canvas, in pixels. */
  private over: Vec2 | null = null;
  private background = 0;
  private readonly lightsOff: () => void;
  /** The lights of the instance are not like in the document. */
  private isUnlit = false;
  /** The document was opened for the first time. */
  private toFrame = false;
  /** Settles after the opening scene has been drawn at its final zoom. */
  firstFrame: Promise<void> = Promise.resolve();
  readonly shapes: EntityShapes;
  private readonly stop = new AbortController();
  private frameRequest = 0;
  private readonly revealing = new Debouncer(() => this.uncover(), { wait: UNCOVER_AFTER });
  private framed: { readonly rect: Rect; readonly moves: number; readonly time: number } | null =
    null;
  private dirty = true;
  private settleUntil = 0;
  private lastLook = 0;
  private lastSize = { width: 0, height: 0, pixelRatio: 0 };
  private watchingAssets = false;
  private stopStores: (() => void)[] = [];
  private _overlay: ((debug: DebugDraw) => void) | null = null;
  private collisionPreview?: (debug: DebugDraw) => void;

  reviewCollision(draw: (debug: DebugDraw) => void) {
    this.collisionPreview = draw;
    this.markDirty(false);
    return () => {
      if (this.collisionPreview !== draw) return;
      delete this.collisionPreview;
      this.markDirty(false);
    };
  }
  /** Corners, in the world, of what the game's own camera shows: where its screen layers are drawn. */
  private gameFrame: readonly Vec2[] = [];
  private screenLayerCache: {
    readonly doc: ResolvedDocument | null;
    readonly defs: RenderApi["layers"]["defs"];
    readonly result: boolean;
  } | null = null;
  private emptyHintEl: HTMLElement | null = null;

  readonly editor: EditorService;
  private readonly container: HTMLElement;
  private readonly camera: EditCamera;
  private readonly log: ConsoleLog;
  private readonly getWheelBehavior: () => WheelBehavior;
  private readonly classifyWheel = createViewportWheelClassifier();
  private rightPressed: { readonly x: number; readonly y: number; dragged: boolean } | null = null;

  private constructor(
    { editor, container, camera, log, wheelBehavior }: EditViewOptions,
    readonly app: App,
    readonly platform: PlatformApi,
    private readonly scope: Scope.Closeable,
    private readonly dataFiles: AppDataFiles,
    private readonly models: EditModels | undefined,
  ) {
    this.editor = editor;
    this.container = container;
    this.camera = camera;
    this.log = log;
    this.getWheelBehavior = wheelBehavior ?? (() => "zoom");
    this.shapes = new EntityShapes(
      this,
      app,
      () => this.instance,
      () => this.posed ?? this.spawned,
      () => editor.extensions.state,
    );
    this.lightsOff = lightsOff(app);
  }

  static async open(options: EditViewOptions): Promise<EditView> {
    const { editor, container, log } = options;
    const { project, connection } = editor;
    return openScopedEditor((scope) =>
      Effect.gen(function* () {
        let view: EditView | undefined;
        const models = project.dataKinds.some((kind) => kind.suffix === ".voxel")
          ? new EditModels(editor, () => view?.markDirty(true))
          : undefined;
        if (models) {
          yield* Effect.addFinalizer(() => Effect.sync(() => models.dispose()));
          yield* models.prime();
        }
        const platform = yield* createPlatform(
          container,
          connection.state.assets,
          editor.project.generatedFiles,
          {
            codeHash: project.codeHash,
            previewTexture: (path) =>
              view?.lightReview?.texture?.path === path
                ? view.lightReview.texture.bytes
                : undefined,
            ...(models && { models }),
            subpackages: () => editor.contentSnapshot.state.subpackages,
            knownSubpackages: () => [
              ...(editor.project.subpackages ?? []),
              ...Object.values(editor.contentSnapshot.state.assetSubpackages ?? {}),
              ...Object.values(editor.contentSnapshot.state.sceneSubpackages ?? {}),
              ...Object.keys(editor.project.codeLoaders ?? {}),
            ],
            dataFiles: () => ({
              ...editor.contentSnapshot.state.subpackageTables,
              ...editor.contentSnapshot.state.localePayloads,
            }),
          },
        );
        // The shell waits for the scene before showing the window. Let this preview's
        // initial asset downloads exhaust their normal retry budget while hidden.
        const openingHidden = document.hidden && document.getElementById("editor-loading") !== null;
        if (openingHidden) yield* SubscriptionRef.set(platform.hidden, false);
        let dataFiles!: AppDataFiles;
        const liveTablesPlugin = createEditorLiveTablesPlugin(editor);
        const { registry } = editor;
        const compiled = prepareEditDocuments(editor, connection.state.documents);
        // A hidden viewport can restart while Play owns the published project documents.
        if (!editor.running.state.resolved) compiled.publish();
        const { documents, navigation3D } = compiled;
        const builder = yield* project.game
          .configure(
            {
              ...collisionOptions(project, registry),
              defaultPlugins: [assetsPlugin, liveTablesPlugin],
            },
            navigation3D ? { navigation3D } : {},
          )
          .pipe(Effect.provideService(Platform, platform));
        compiled.validateBuilder(builder);
        if (!builder.has("tables")) {
          if (!builder.has("assets")) builder.use(assetsPlugin);
          builder.use(liveTablesPlugin);
        }
        builder.use(scenesPlugin).use({
          name: "editor.view",
          build(b) {
            for (const type of registry.list()) {
              if (type.relation) {
                if (!b.hasRelation(type.name)) b.relation(type.def);
              } else if (!b.hasComponent(type.name)) {
                b.presentationComponent(type.def);
              }
            }
            // Before the game asks for them.
            b.startup((started) => {
              models?.start(started);
              dataFiles = new AppDataFiles(editor, started, true);
              dataFiles.sync();
            });
            // Right after the camera feature has set the views of the game's own cameras.
            b.frame("editor.camera", () => () => view?.setView(), FRAME_ORDER.views + 0.5);
            b.frame("editor.overlay", () => () => view?.draw());
            // After the game, which can have systems that change its lights.
            b.frame("editor.lighting", () => () => view?.light(), FRAME_ORDER.draw - 1);
          },
        });
        const app = yield* buildApp(builder.includePresentationComponentsInPreview()).pipe(
          Effect.provideService(Platform, platform),
        );
        // What the game gets ready may be the scenes it can switch to. None of them is entered here.
        provideScenes(
          app,
          Object.values(documents).filter(({ file }) => documentKind(file) === "scene"),
          { resolveAsset: assetResolver(project, app), names: registry.nameLists },
        );
        log.configure();
        view = new EditView(options, app, platform, scope, dataFiles, models);
        const render = app.get(Render);
        if (
          (typeof ENGINE_GRAPHICS3D === "undefined" || ENGINE_GRAPHICS3D) &&
          render instanceof PixiRender &&
          render.spatial.kind === "rendered"
        ) {
          const { SpatialView } = yield* Effect.promise(() => import("./spatialView"));
          const opened = view;
          let brush;
          if (editor.hasCommand("terrain.stroke")) {
            const { TerrainBrush } = yield* Effect.promise(() => import("./terrainBrush"));
            brush = new TerrainBrush(opened, container);
          }
          view.spatial = new SpatialView(
            opened,
            render,
            container,
            () => opened.markDirty(false),
            brush,
            options.spatialPlace,
          );
        }
        view.start();
        if (openingHidden) {
          view.firstFrame = view.firstFrame.finally(() =>
            runEditorPromise(SubscriptionRef.set(platform.hidden, document.hidden)),
          );
        }
        return view;
      }),
    );
  }

  get pixel(): number {
    return 1 / this.camera.state.zoom;
  }

  get selection(): readonly string[] {
    return this.editor.ui.state.selection.filter(
      (id) => this.instance?.entities.has(id) && this.shapes.isEligible(id),
    );
  }

  get snapping(): boolean {
    return this.editor.viewport.state.snap && !this.last?.mod;
  }

  entity(id: string): EntityId | undefined {
    return this.instance?.entities.get(id);
  }

  matrix(id: string, drawnLike?: string): Mat2d | null {
    return this.shapes.matrix(id, drawnLike);
  }

  projection(id: string, drawnLike?: string): Readonly<Mat2d> {
    return this.shapes.projection(id, drawnLike);
  }

  corners(id: string): readonly Vec2[] | null {
    return this.shapes.corners(id);
  }

  pick(x: number, y: number): string | null {
    return this.shapes.pickAll(x, y)[0] ?? null;
  }

  isBackground(id: string): boolean {
    return this.shapes.isBackground(id);
  }

  isHeldAt(x: number, y: number): boolean {
    return holds(this, { x, y }, this.selection);
  }

  box(id: string): Box | null {
    return this.shapes.box(id);
  }

  boxesBeside(ids: readonly string[]): readonly Box[] {
    return this.shapes.boxesBeside(ids);
  }

  get step(): number {
    if (this.snapping) return this.editor.viewport.state.gridSize;
    return this.pixel > 0.2 ? 1 : 0.1;
  }

  showValues(shown: ValueTag | null): void {
    this.values.set({ shown });
    if (!shown) this.focus();
  }

  /** Where they are on the canvas. Called every frame. */
  private placeValues(): void {
    const { shown } = this.values.state;
    if (!shown) return;
    if (!this.selection.includes(shown.entity)) return this.values.set({ shown: null });
    const at = shown.at();
    const box = this.valuesBox;
    if (!at || !box) return;
    const { x, y } = this.render.worldToScreen(at.x, at.y);
    const from = shown.awayFrom && this.render.worldToScreen(shown.awayFrom.x, shown.awayFrom.y);
    const size = { width: box.offsetWidth, height: box.offsetHeight };
    const { left, top } = besidePoint({ x, y }, from, size, this.render.size);
    box.style.translate = `${Math.round(left)}px ${Math.round(top)}px`;
  }

  snap(x: number, y: number): Vec2 {
    if (!this.snapping) return { x, y };
    const { gridSize } = this.editor.viewport.state;
    return { x: Math.round(x / gridSize) * gridSize, y: Math.round(y / gridSize) * gridSize };
  }

  /** Moves the view to the selection, or to everything if nothing is selected. */
  frameSelection(): void {
    if (this.spatial && !this.planar) return this.spatial.frame(this.editor.ui.state.selection);
    const visibleSelected = this.editor.ui.state.selection.filter(
      (id) => this.instance?.entities.has(id) && this.shapes.isVisible(id),
    );
    if (visibleSelected.length > 0) this.frameEntities(visibleSelected);
    else this.frameAll();
  }

  private frameRect(points: readonly Vec2[]): void {
    if (points.length === 0) return;
    const rect = around(points);
    this.camera.frame(rect, this.render.size, this.free());
    this.framed = { rect, moves: this.camera.moves, time: performance.now() };
  }

  private frameEntities(ids: readonly string[]): void {
    this.frameRect(ids.flatMap((id) => this.shapes.extent(id)));
  }

  /** The view has another size. False if it was not just framed, and the picture should stay where it is. */
  frameAgain(): boolean {
    const { framed, camera } = this;
    if (!framed || framed.moves !== camera.moves) return false;
    if (performance.now() - framed.time > PANELS_COME) return false;
    const { width, height } = this.container.getBoundingClientRect();
    camera.frame(framed.rect, { ...this.render.size, width, height }, this.free());
    this.framed = { ...framed, moves: camera.moves };
    return true;
  }

  /** The part of the view that no panel lies over, in its pixels. */
  private free(): Rect {
    const { container } = this;
    const view = container.getBoundingClientRect();
    let { left, right } = view;
    for (const float of container.ownerDocument.querySelectorAll<HTMLElement>("[data-float]")) {
      const box = float.getBoundingClientRect();
      if (float.dataset.float === "left") left = Math.max(left, box.right);
      else right = Math.min(right, box.left);
    }
    return { x: left - view.left, y: 0, width: right - left, height: view.height };
  }

  /** Moves the view just so far that all of the selection can be seen, after the panels that come with it. */
  revealSelection(): void {
    this.revealing.maybeExecute();
  }

  private uncover(): void {
    if (this.stop.signal.aborted || !this.planar) return;
    const points = this.selection.flatMap((id) => this.shapes.extent(id));
    if (points.length === 0) return;
    const object = around(points.map(({ x, y }) => this.render.worldToScreen(x, y)));
    const free = this.free();
    const by = (from: number, length: number, start: number, end: number) => {
      // What does not fit, like a whole floor, cannot be uncovered.
      if (length > end - start - 2 * UNCOVER_SPACE) return 0;
      const before = Math.max(0, start + UNCOVER_SPACE - from);
      return before - Math.max(0, from + length + UNCOVER_SPACE - end);
    };
    this.camera.glide(
      by(object.x, object.width, free.x, free.x + free.width),
      by(object.y, object.height, free.y, free.y + free.height),
    );
  }

  /** A hidden window can suspend animation frames until the workspace is handed off. */
  private async frameFirst(fit: boolean): Promise<void> {
    const assets = this.app.tryGet(Assets);
    const file = this.shown?.file;
    // Bring the scene into view before measuring the parts visible to the renderer.
    if (fit) this.fitDocument();
    const { moves } = this.camera;
    const spatialMoves = this.spatial?.moves;
    const planar = this.planar;
    // Failed assets already have diagnostics. Draw what did load.
    if (assets) await runEditorPromise(assets.whenLoaded().pipe(Effect.ignore));
    if (this.stop.signal.aborted) return;
    this.log.inEditView(() => {
      this.markDirty(true);
      this.frame();
      // Bounds come from the renderer's last draw, including the loaded textures.
      if (
        fit &&
        this.shown?.file === file &&
        this.camera.moves === moves &&
        this.spatial?.moves === spatialMoves &&
        this.planar === planar
      ) {
        this.frameSelection();
        this.markDirty(true);
        this.frame();
      }
    });
  }

  private fitDocument(): void {
    if (this.spatial && !this.planar) return this.frameSelection();
    const beforeMoves = this.camera.moves;
    this.frameSelection();
    if (this.camera.moves === beforeMoves) {
      this.camera.set({ x: 0, y: 0, zoom: 1 });
    }
  }

  private hasScreenLayerContent(): boolean {
    const defs = this.render?.layers?.defs;
    if (!defs?.some((d) => d.space === "screen")) return false;
    const doc = this.posed ?? this.spawned ?? null;
    const cached = this.screenLayerCache;
    if (cached && cached.doc === doc && cached.defs === defs) {
      return cached.result;
    }
    let found = false;
    if (doc) {
      for (const entity of doc.entities.values()) {
        for (const fields of Object.values(entity.components)) {
          const layer = fields["layer"];
          if (
            (typeof layer === "string" &&
              defs.some((d) => d.name === layer && d.space === "screen")) ||
            (typeof layer === "number" && defs[layer]?.space === "screen")
          ) {
            found = true;
            break;
          }
        }
        if (found) break;
      }
    }
    if (!found && this.render.drawnParts?.().some((part) => defs[part.layer]?.space === "screen")) {
      found = true;
    }
    if (doc !== null) {
      this.screenLayerCache = { doc, defs, result: found };
    }
    return found;
  }

  /** Moves the view to everything there is. */
  frameAll(): void {
    if (this.spatial && !this.planar) return this.spatial.frame([]);
    const points = [...(this.instance?.entities.keys() ?? [])].flatMap((id) =>
      this.shapes.extent(id),
    );
    if (this.editor.viewport.state.ui && this.hasScreenLayerContent()) {
      points.push(...this.gameFrame);
    }
    this.frameRect(points);
  }

  /**
   * Where something new has to be drawn to be seen at a place, if that is not where everything starts: on the layer of
   * what is there already, or the next one if that layer has an order of its own.
   */
  layerAbove({ x, y }: Vec2): string | null {
    if (!this.planar) return null;
    const { defs } = this.render.layers;
    const at = this.shapes.frontLayerAt(x, y);
    const below = defs[at ?? 0];
    const next = defs[(at ?? 0) + 1];
    if (at === null || !below || below.space === "screen") return null;
    return below.sort !== "y" && next?.space === "world" ? next.name : below.name;
  }

  /** The world point in the middle of the view, where new entities go. */
  get center(): Vec2 {
    const { x, y } = this.camera.state;
    return this.snap(Math.round(x), Math.round(y));
  }

  /** Takes back what the pointer is doing. False if it was doing nothing. */
  cancelGesture(): boolean {
    const spatial = this.spatial?.cancel() ?? false;
    const { gesture } = this;
    this.gesture = null;
    this.values.set({ shown: null, dragging: false });
    clearDragHud(this);
    this.container.style.cursor = "";
    gesture?.cancel();
    return this.nudge.cancel() || gesture !== null || spatial;
  }

  /** Layered Escape: cancels active gesture/nudge, else returns non-`select` tool to `select`. */
  handleEscape(): boolean {
    return handleViewportEscape({
      editor: this.editor,
      cancelGesture: () => this.cancelGesture() || this.spatial?.terrain?.exit() === true,
      clearValues: () => this.values.set({ shown: null }),
    });
  }

  /** False while a viewport drag is active or after a right-button drag past `CLICK_RANGE`. */
  canOpenContextMenu(at: { readonly clientX: number; readonly clientY: number }): boolean {
    if (!this.planar) return false;
    const right = this.rightPressed;
    this.rightPressed = null;
    if (this.gesture !== null) return false;
    if (
      right &&
      (right.dragged || Math.hypot(at.clientX - right.x, at.clientY - right.y) >= CLICK_RANGE)
    ) {
      return false;
    }
    return true;
  }

  /** The point of the world at a place of the window. */
  worldAt(at: { readonly clientX: number; readonly clientY: number }): Vec2 {
    const { left, top } = this.container.getBoundingClientRect();
    return this.render.screenToWorld(at.clientX - left, at.clientY - top);
  }

  /** Selects what is at this place of the window, unless it is already, and says what else is there. */
  selectForMenu(at: { readonly clientX: number; readonly clientY: number }): readonly string[] {
    const place = this.worldAt(at);
    const { hits, under } = entitiesAt(this, place);
    this.values.set({ shown: null });
    const { selection } = this;
    const [front] = under;
    if (front !== undefined && ![...hits, ...under].some((id) => selection.includes(id))) {
      this.editor.select([front]);
    }
    return under;
  }

  /** Resolves the snapped world coordinate and hit entities for a viewport right-click menu. */
  menuTargetAt(at: { readonly clientX: number; readonly clientY: number }): {
    readonly under: readonly string[];
    readonly world: Vec2;
  } {
    const raw = this.worldAt(at);
    const world = this.snap(Math.round(raw.x), Math.round(raw.y));
    const under = this.selectForMenu(at);
    return { under, world };
  }

  focus(): void {
    this.container.focus({ preventScroll: true });
  }

  async screenshot(): Promise<string> {
    this.drawFrame();
    return runEditorPromise(this.render.screenshot());
  }

  /** An asset refresh replaces the renderer while the author stays in the scene. */
  rememberSpatialPlace() {
    const file = this.shown?.file;
    if (file && file === this.editor.ui.state.file && this.spatial && !this.planar)
      return this.spatial.remember(file);
    return undefined;
  }

  dispose(): void {
    this.cancelGesture();
    this.nudge.cancel();
    this.spatial?.dispose();
    this.revealing.cancel();
    this.stop.abort();
    cancelAnimationFrame(this.frameRequest);
    for (const stop of this.stopStores) stop();
    this.stopStores = [];
    this.render?.setScreenLayerTransform?.(undefined);
    this.render?.setScreenLayersHidden?.(false);
    this.render?.setEntityVisibilityFilter?.(undefined);
    this.render?.setEntityVisibilityFilter?.(undefined, "presentation");
    this.tool?.active.dispose?.();
    for (const handles of this.handles.values()) handles.dispose?.();
    this.emptyHintEl?.remove();
    this.emptyHintEl = null;
    closeEditorScope(this.scope);
  }

  private markDirty(settle: boolean): void {
    this.dirty = true;
    if (settle) this.settleUntil = performance.now() + 500;
  }

  private watchAssets(): void {
    const assets = this.app.tryGet(Assets);
    if (!assets || this.watchingAssets) return;
    this.watchingAssets = true;
    let immediate = true;
    const done = () => {
      this.watchingAssets = false;
      if (!immediate && !this.stop.signal.aborted) this.markDirty(true);
    };
    void runEditorPromise(assets.whenLoaded()).then(done, done);
    setTimeout(() => void (immediate = false), 0);
  }

  private shouldDraw(): boolean {
    const { width, height, pixelRatio } = this.render.size;
    if (
      width !== this.lastSize.width ||
      height !== this.lastSize.height ||
      pixelRatio !== this.lastSize.pixelRatio
    ) {
      this.lastSize = { width, height, pixelRatio };
      this.markDirty(true);
    }
    if (this.dirty || this.toFrame || this.gesture !== null || this._overlay !== null) return true;
    if (this.tool?.def.when !== undefined) return true;
    for (const def of this.handles.keys()) {
      if (def.animated) return true;
    }
    const now = performance.now();
    if (now < this.settleUntil && now - this.lastLook >= 200) {
      this.lastLook = now;
      return true;
    }
    return false;
  }

  private redrawOnResize(nextSize: {
    readonly width: number;
    readonly height: number;
    readonly pixelRatio: number;
  }): void {
    if (this.stop.signal.aborted) return;
    const { left, top, width, height } = this.container.getBoundingClientRect();
    if (width > 0 && height > 0) {
      this.camera.centre({ x: left + width / 2, y: top + height / 2 }, this.frameAgain());
    }
    this.lastSize = {
      width: nextSize.width,
      height: nextSize.height,
      pixelRatio: nextSize.pixelRatio,
    };
    this.dirty = true;
    this.log.inEditView(() => this.frame());
  }

  private start(): void {
    const { platform } = this;
    this.render = this.app.get(Render);
    // The interface is laid out for the game's screen, not for the editor's canvas around it.
    this.app
      .tryGet(UiApi)
      ?.setScreen({ ...platform.getViewport(), ...this.editor.project.viewSize });
    this.empty = this.app.world.snapshot();
    const { signal } = this.stop;
    this.listen(signal);
    const { editor, camera } = this;
    this.render.setEntityVisibilityFilter?.((entity) => {
      const docId = this.instance?.stableIds.get(entity);
      return docId === undefined || this.shapes.isVisible(docId);
    });
    this.render.setEntityVisibilityFilter?.((entity) => {
      const scene = currentSceneContext(this.app)?.instance;
      if (!scene || scene.file !== this.spawned?.file) return true;
      const id = presentationPartId(this.app, scene, entity);
      return id === undefined || this.shapes.isVisible(id);
    }, "presentation");
    const settle = () => this.markDirty(true);
    const redraw = () => this.markDirty(false);
    this.stopStores = [
      editor.connection.subscribe(settle),
      editor.contentSnapshot.subscribe(settle),
      editor.contentMeta.subscribe(settle),
      editor.ui.subscribe(() => {
        if (this.gesture !== null && editor.ui.state.file !== this.shown?.file) {
          this.cancelGesture();
        }
        settle();
      }),
      editor.viewport.subscribe(() => {
        if (this.gesture !== null && editor.activeTool !== this.tool?.def) {
          this.cancelGesture();
        }
        settle();
      }),
      editor.extensions.subscribe(settle),
      camera.subscribe(settle),
      editor.pose.subscribe(() => {
        if (editor.wantedPose !== this.shown?.pose) redraw();
      }),
      editor.marks.subscribe(redraw),
      editor.running.subscribe(() => {
        this.spatial?.running();
        if (this.gesture !== null && editor.running.state.resolved !== null) {
          this.cancelGesture();
        }
        redraw();
      }),
      entityViewFlags.subscribe(redraw),
      this.values.subscribe(redraw),
      this.choice.subscribe(redraw),
      bindViewportResizeRedraw({
        onResize: platform.onResize,
        getSize: () => this.render.size,
        getLastSize: () => this.lastSize,
        onRedraw: (next) => this.redrawOnResize(next),
      }),
    ];
    this.markDirty(true);
    const tick = () => {
      this.frameRequest = requestAnimationFrame(tick);
      this.log.inEditView(() => this.frame());
    };
    this.log.inEditView(() => this.frame(true));
    this.frameRequest = requestAnimationFrame(tick);
  }

  private lightReview?: {
    texture?: { path: string; bytes: Uint8Array<ArrayBuffer> };
    bind: () => (() => void) | undefined;
    dispose: () => void;
  };

  reviewLighting(review: NonNullable<EditView["lightReview"]>, signal: AbortSignal) {
    const lifetime = AbortSignal.any([this.stop.signal, signal]);
    lifetime.throwIfAborted();
    this.lightReview = review;
    this.markDirty(false);
    lifetime.addEventListener(
      "abort",
      () => {
        review.dispose();
        if (this.lightReview !== review) return;
        this.lightReview = undefined;
        this.markDirty(true);
      },
      { once: true },
    );
    return lifetime;
  }

  private drawFrame() {
    this.spatial?.syncGesture(this.posed ?? this.spawned, this.instance?.entities);
    const restore = this.lightReview?.bind();
    try {
      this.app.frame(0);
    } finally {
      restore?.();
    }
  }

  private frame(initial = false): void {
    try {
      this.camera.advance();
      this.models?.sync(this.app);
      this.dataFiles.sync();
      this.sync();
      if (!this.shouldDraw()) return;
      this.dirty = false;
      this.drawFrame();
      if (this.render.pending && this.spatial && !this.spatial.planar) this.markDirty(false);
      this.problem.set({ frame: null });
      const fit = this.toFrame;
      this.toFrame = false;
      if (initial && this.instance) this.firstFrame = this.frameFirst(fit);
      else if (fit) void this.frameFirst(true);
    } catch (error) {
      // It is the same in every frame until something changes.
      const frame =
        this.spatial?.modelProblem() ?? (error instanceof Error ? error.message : String(error));
      if (frame === this.problem.state.frame) return;
      this.problem.set({ frame });
      log.error("{error}", { error });
    }
  }

  /** Brings the world to the document if it changed. One with errors leaves the last good state on screen. */
  private sync(): void {
    const { documents, data } = this.editor.connection.state;
    const { file } = this.editor.ui.state;
    const { lighting } = this.editor.viewport.state;
    const pose = this.editor.wantedPose;
    const { shown } = this;
    const sameFile = shown?.file === file;
    const sameDocument = sameFile && shown?.documents === documents && shown?.lighting === lighting;
    const flags = flagsForFile(file);
    // Its values can be from a data file.
    const samePose = shown?.pose === pose && (!pose || shown?.data === data);
    if (sameDocument && samePose && shown?.flags === flags) return;
    this.spatial?.cancel();
    this.shown = { documents, file, lighting, pose, data, flags };
    this.leavePose(sameDocument && pose !== null);
    if (!sameFile) {
      if (shown?.file) this.spatial?.remember(shown.file);
      this.cancelGesture();
      this.clear();
    }
    if (file === null || !documents.has(file)) {
      if (sameFile && this.spatial?.settings.state.mode === "model") return;
      if (sameFile) this.clear();
      const kind = file && this.editor.kindOf(file);
      const previewModel = kind && kind.asset === "model3d" && !kind.view;
      if (file && this.spatial && previewModel) {
        const path = this.editor.assetPathOf(file);
        if (path !== null) {
          this.spatial.openModel(path);
          this.watchAssets();
          this.toFrame = this.spatial.open(file, "model");
        }
      } else {
        this.spatial?.setMode("2d");
        if (file && previewModel) {
          this.problem.set({ document: `${file} requires graphics3D and a spatial renderer` });
          return;
        }
      }
      this.problem.set({ document: null });
      return;
    }
    try {
      const next = this.editor.validDocument(file);
      if (!sameDocument || this.spawned !== next) {
        this.show(next, documents);
        this.watchAssets();
      } else if (this.waitingModels.size && shown?.flags !== flags) {
        editModelRequests(next, assetResolver(this.editor.project, this.app), this.waitingModels);
        this.watchAssets();
      }
      if (pose) {
        this.enterPose(pose);
        this.watchAssets();
      }
      this.markDirty(!sameDocument);
      this.problem.set({ document: null });
      if (!sameFile) {
        this.toFrame = !this.camera.open(file);
        if (this.spatial) {
          const has3D = [...next.entities.values()].some((item) => item.components.Transform3D);
          const first = this.spatial.open(file, has3D ? "3d" : "2d");
          if (!this.planar) this.toFrame = first;
        }
      }
    } catch (error) {
      this.leavePose(false);
      this.editor.pose.set({ shown: null, values: NO_VALUES });
      if (!(error instanceof Error)) throw error;
      if (!(error instanceof DocumentError)) log.error("{error}", { error });
      const { message } = (error instanceof DocumentError && error.issues[0]) || error;
      this.problem.set({ document: message });
    }
  }

  private show(next: ResolvedDocument, documents: DocumentSet): void {
    const { registry, project } = this.editor;
    const { world } = this.app;
    const { file } = next;
    const options = {
      documents,
      registry,
      mergedPreview: true,
      resolveAsset: editModelRequests(next, assetResolver(project, this.app), this.waitingModels),
    };
    const { instance, spawned } = this;
    const sameEntities =
      spawned?.entities.size === next.entities.size &&
      [...next.entities.keys()].every((id) => spawned.entities.has(id));
    const lightsBack = this.isUnlit && this.editor.viewport.state.lighting;
    // With other entities it is not patched: what has the same depth is drawn in the order the game spawns it.
    if (instance && spawned && sameEntities && !lightsBack) {
      try {
        this.instance = patchScene(world, instance, compileChanges(spawned, next, options));
        this.spawned = next;
        return;
      } catch (error) {
        log.warn("{file} is spawned again because patching failed: {error}", { file, error });
      }
    }
    // Before compiling, which already writes texts into the World.
    this.clear();
    try {
      const compile = documentKind(file) === "prefab" ? compilePrefab : compileScene;
      this.instance = spawnScene(world, compile(file, options));
      this.spawned = next;
    } catch (error) {
      this.clear();
      throw error;
    }
  }

  private enterPose(pose: Pose): void {
    const { app, editor, instance, spawned } = this;
    if (!instance || !spawned) return;
    const names =
      this.unposed?.names ?? new Map([...instance.entities].map(([id, entity]) => [entity, id]));
    const read = () => liveDocument(app, editor.registry, names, spawned, true);
    this.unposed ??= { world: app.world.snapshot(), values: read(), names };
    pose.apply(app, (id) => this.entity(id));
    const values = poseValues(this.unposed.values, read());
    this.posed = withPose(spawned, values);
    editor.pose.set({ shown: pose, values });
  }

  /**
   * A pose can write anything, also what is in no document, and leaves alone what one before it has written. So the whole
   * world goes back, and `forNext` keeps it for the next moment of the same document.
   */
  private leavePose(forNext: boolean): void {
    if (!this.unposed) return;
    this.app.world.restore(this.unposed.world);
    this.posed = null;
    if (!forNext) this.unposed = null;
  }

  /** Also removes what a document that failed halfway has left, and makes the next one use the same slots. */
  private clear(): void {
    this.spatial?.closeDocument();
    this.waitingModels.clear();
    this.app.world.restore(this.empty);
    this.instance = null;
    this.spawned = null;
    this.unposed = null;
    this.posed = null;
    this.isUnlit = false;
    if (this.emptyHintEl) this.emptyHintEl.style.display = "none";
  }

  private light(): void {
    if (this.editor.viewport.state.lighting) return;
    this.lightsOff();
    this.isUnlit = true;
  }

  /** Looks from the edit camera, at the background of the game's main camera. */
  private setView(): void {
    // Still the game's own camera, set just before: the editor's view replaces it below.
    if (this.spatial?.setView()) {
      if (this.emptyHintEl) this.emptyHintEl.style.display = "none";
      return;
    }
    const shown = this.render.views.find((v) => v.kind === "2d");
    this.background = shown?.clearColor ?? 0;
    const view = this.camera.view(this.render.size, this.background);
    this.render.setViews([view], this.render.targetViews);
    this.render.setScreenLayersHidden?.(!this.editor.viewport.state.ui);
    // Like the game view in other editors: the screen is laid out at the size the game runs at (see `start`) and
    // shown where the game's camera puts it. Without a camera, the screen's corner is the world's origin.
    const { width, height } = this.editor.project.viewSize;
    const game =
      shown && shown.camera !== NULL_ENTITY
        ? gameCameraView(
            worldOfCamera(shown, this.app.world),
            shown.camera,
            this.editor.project.viewSize,
          )
        : null;
    const toWorld = game ? mat2d.invert(mat2d.identity(), game.matrix) : mat2d.identity();
    const corner = (x: number, y: number) => mat2d.transformPoint({ x: 0, y: 0 }, toWorld, x, y);
    this.gameFrame = [corner(0, 0), corner(width, 0), corner(width, height), corner(0, height)];
    this.render.setScreenLayerTransform?.(mat2d.multiply(toWorld, view.matrix, toWorld));
  }

  /** What handles and tools are there for right now. The first gets the pointer first. */
  private interactions(): ViewportInteraction[] {
    const { handles } = this.editor.extensions.state;
    const { selection } = this;
    const { world, components } = this.app;
    const wanted = handles.filter(({ component }) => {
      const def = components.get(component);
      return (
        def !== undefined &&
        selection.length > 0 &&
        selection.every((id) => world.has(this.entity(id) as EntityId, def))
      );
    });
    for (const [def, active] of this.handles) {
      if (wanted.includes(def)) continue;
      active.dispose?.();
      this.handles.delete(def);
    }
    for (const def of wanted) {
      if (!this.handles.has(def)) this.handles.set(def, def.create(this));
    }
    const def = this.editor.activeTool;
    if (def !== this.tool?.def) {
      if (this.gesture !== null) this.cancelGesture();
      this.tool?.active.dispose?.();
      this.tool = def ? { def, active: def.create(this) } : null;
    }
    return [...this.handles.values(), ...(this.tool ? [this.tool.active] : [])];
  }

  private syncCursor(world: Vec2 | null, screen: Vec2 | null): void {
    const prev = this.cursor?.state;
    if (!prev) return;
    const sameVec = (a: Vec2 | null, b: Vec2 | null) =>
      a === b || (a !== null && b !== null && a.x === b.x && a.y === b.y);
    if (sameVec(prev.world, world) && sameVec(prev.screen, screen)) return;
    this.cursor.set({ world, screen });
  }

  /**
   * Locks or releases viewport cursor coordinates for an active file-drag preview so per-frame
   * `draw()` does not overwrite snapped drop coordinates with stale `this.over`.
   */
  setDropCursor(world: Vec2 | null, screen: Vec2 | null): void {
    this.dropCursorActive = world !== null || screen !== null;
    this.syncCursor(world, screen);
  }

  private draw(): void {
    if (!this.planar) return;
    const { debug, size } = this.render;
    const { grid, gridSize } = this.editor.viewport.state;
    this.shapes.look(performance.now());
    const ink = inkOn(this.background);
    if (grid) drawGrid(debug, this.camera.state, size, gridSize, ink);
    if (this.editor.viewport.state.ui && this.hasScreenLayerContent()) {
      const points = this.gameFrame.flatMap(({ x, y }) => [x, y]);
      for (const dash of dashes({ points, closed: true }, this.pixel)) {
        debug.line(...dash, { color: ink, alpha: 0.3, width: 1 });
      }
    }
    const marks = this.editor.marks.state.entities.filter(
      (id) => this.instance?.entities.has(id) && this.shapes.isVisible(id),
    );
    const pointer = this.over && this.render.screenToWorld(this.over.x, this.over.y);
    if (!this.dropCursorActive) this.syncCursor(pointer, this.over);
    const interactions = this.interactions();
    const hoverPointer: ViewportPointer | null = pointer
      ? {
          x: pointer.x,
          y: pointer.y,
          shift: this.last?.shift ?? false,
          alt: this.last?.alt ?? false,
          mod: this.last?.mod ?? false,
          clicks: 0,
        }
      : null;
    const hoveringHandle =
      hoverPointer !== null &&
      interactions.some((interaction) => interaction.hover?.(hoverPointer) != null);
    drawEntities(debug, this, this.shapes, this.background, marks, pointer, {
      dragging: this.values.state.dragging,
      activeTool: this.editor.activeTool?.id,
      hoveringHandle,
    });
    for (const interaction of interactions) interaction.draw?.(debug);
    this.collisionPreview?.(debug);
    this.overlay?.(debug);
    this.placeValues();
    this.syncEmptyHint();
  }

  private syncEmptyHint(): void {
    const file = this.spawned?.file;
    const isNonVisualPrefab =
      typeof file === "string" &&
      documentKind(file) === "prefab" &&
      this.spawned!.entities.size > 0 &&
      this.render.drawnParts().length === 0 &&
      [...(this.instance?.entities.keys() ?? [])].every(
        (id) => this.shapes.extent(id).length === 0,
      );
    if (!isNonVisualPrefab) {
      if (this.emptyHintEl) this.emptyHintEl.style.display = "none";
      return;
    }
    if (!this.emptyHintEl) {
      const doc = this.container?.ownerDocument;
      if (typeof doc?.createElement !== "function") return;
      const el = doc.createElement("div");
      el.setAttribute("data-viewport-empty-hint", "");
      el.textContent = "Simulation prefab — no visual components; edit in Inspector";
      Object.assign(el.style, {
        position: "absolute",
        insetInlineStart: "50%",
        insetBlockStart: "50%",
        transform: "translate(-50%, -50%)",
        padding: "6px 12px",
        borderRadius: "6px",
        fontSize: "12px",
        pointerEvents: "none",
        userSelect: "none",
        whiteSpace: "nowrap",
        opacity: "0.75",
      });
      this.container.appendChild(el);
      this.emptyHintEl = el;
    }
    const dark = inkOn(this.background) === 0xffffff;
    this.emptyHintEl.style.color = dark ? "#cdd6f4" : "#4c4f69";
    this.emptyHintEl.style.backgroundColor = dark
      ? "rgb(30 30 46 / 0.8)"
      : "rgb(239 241 245 / 0.85)";
    this.emptyHintEl.style.display = "block";
  }

  /** In pixels of the canvas. */
  onCanvas({ x, y }: Vec2): Vec2 {
    return this.render.worldToScreen(x, y);
  }

  /** In pixels of the window, for what is shown next to a place in the world. */
  toPage({ x, y }: Vec2): Vec2 {
    const { left, top } = this.container.getBoundingClientRect();
    const at = this.render.worldToScreen(x, y);
    return { x: left + at.x, y: top + at.y };
  }

  get overlay(): ((debug: DebugDraw) => void) | null {
    return this._overlay;
  }

  set overlay(next: ((debug: DebugDraw) => void) | null) {
    if (this._overlay === next) return;
    this._overlay = next;
    this.markDirty(false);
  }

  private hoverCursor(pointer: ViewportPointer, space: boolean): string {
    if (space) return "grab";
    const interactionCursor =
      this.interactions()
        .map((i) => i.hover?.(pointer) ?? null)
        .find((c) => c !== null) ?? null;
    const toolId = this.editor.activeTool?.id;
    if (pointer.alt && (toolId === "select" || toolId === "move")) {
      if (toolId === "move" && this.tool?.active.hover?.(pointer) != null) return "copy";
      if (interactionCursor === null) {
        const [front] = entitiesAt(this, pointer).under;
        const hasMovable =
          holds(this, pointer, this.selection) ||
          (front !== undefined && !this.isBackground(front));
        if (hasMovable) return "copy";
      }
    }
    return interactionCursor ?? "";
  }

  private pointer(event: MouseEvent): ViewportPointer {
    this.dropCursorActive = false;
    const at = this.container.getBoundingClientRect();
    this.over = { x: event.clientX - at.left, y: event.clientY - at.top };
    const { x, y } = this.render.screenToWorld(this.over.x, this.over.y);
    this.syncCursor({ x, y }, this.over);
    return {
      x,
      y,
      shift: event.shiftKey,
      alt: event.altKey,
      mod: isMac ? event.metaKey : event.ctrlKey,
      clicks: event.detail,
    };
  }

  private listen(signal: AbortSignal): void {
    const { container, camera } = this;
    let space = false;
    const { ui } = this.editor;
    /** When the pointer went down. */
    let pressed = { x: 0, y: 0, selection: ui.state.selection };
    const pan = (event: PointerEvent): Gesture => {
      let [x, y] = [event.clientX, event.clientY];
      const drag = (move: PointerEvent) => {
        camera.pan(move.clientX - x, move.clientY - y);
        [x, y] = [move.clientX, move.clientY];
      };
      const end = new AbortController();
      container.addEventListener("pointermove", drag, { signal: end.signal });
      const stop = () => end.abort();
      return { move() {}, end: stop, cancel: stop };
    };
    const mark = () => this.markDirty(false);
    for (const type of [
      "pointerdown",
      "pointermove",
      "pointerup",
      "pointerleave",
      "pointercancel",
      "wheel",
      "keydown",
      "keyup",
      "blur",
    ] as const) {
      container.addEventListener(type, mark, { signal });
    }
    container.addEventListener(
      "pointerdown",
      (event) => {
        if (!this.planar) return;
        if (event.button === 2) {
          if (!this.gesture) {
            this.rightPressed = { x: event.clientX, y: event.clientY, dragged: false };
          }
          return;
        }
        if (this.gesture || event.button > 1) return;
        this.rightPressed = null;
        this.nudge.end();
        // What is pressed must not move away below the pointer.
        this.revealing.cancel();
        camera.stay();
        pressed = { x: event.clientX, y: event.clientY, selection: ui.state.selection };
        container.focus({ preventScroll: true });
        // A drag goes on outside the viewport, and ends there too.
        container.setPointerCapture(event.pointerId);
        this.values.set({ shown: null, dragging: true });
        const pointer = (this.last = this.pointer(event));
        if (event.button === 1 || space) {
          event.preventDefault();
          this.gesture = pan(event);
          container.style.cursor = "grabbing";
          return;
        }
        for (const interaction of this.interactions()) {
          this.gesture = interaction.press?.(pointer) ?? null;
          if (this.gesture) return;
        }
        this.gesture = selectGesture(this, pointer);
      },
      { signal },
    );
    container.addEventListener(
      "pointermove",
      (event) => {
        if (!this.planar) return;
        if (
          this.rightPressed &&
          Math.hypot(event.clientX - this.rightPressed.x, event.clientY - this.rightPressed.y) >=
            CLICK_RANGE
        ) {
          this.rightPressed.dragged = true;
        }
        const pointer = (this.last = this.pointer(event));
        if (this.gesture) {
          const cursor = (this.gesture as { readonly cursor?: string }).cursor;
          if (cursor !== undefined) container.style.cursor = cursor;
          try {
            this.gesture.move(pointer);
          } catch (error) {
            this.cancelGesture();
            this.editor.report(error);
          }
          return;
        }
        container.style.cursor = this.hoverCursor(pointer, space);
      },
      { signal },
    );
    container.addEventListener(
      "pointerup",
      (event) => {
        if (!this.planar) return;
        if (event.button > 1) {
          if (
            event.button === 2 &&
            this.rightPressed &&
            Math.hypot(event.clientX - this.rightPressed.x, event.clientY - this.rightPressed.y) >=
              CLICK_RANGE
          ) {
            this.rightPressed.dragged = true;
          }
          return;
        }
        const { gesture } = this;
        this.gesture = null;
        this.values.set({ dragging: false });
        container.style.cursor = "";
        gesture?.end(this.pointer(event));
        const { x, y, selection } = pressed;
        const isClick = Math.hypot(event.clientX - x, event.clientY - y) < CLICK_RANGE;
        // Whoever drags has put it where it is.
        if (isClick && ui.state.selection !== selection) this.revealSelection();
      },
      { signal },
    );
    container.addEventListener(
      "pointerleave",
      () => {
        if (!this.planar) return;
        this.over = null;
        if (!this.dropCursorActive) this.syncCursor(null, null);
        for (const interaction of this.interactions()) interaction.leave?.();
      },
      { signal },
    );
    container.addEventListener("pointercancel", () => this.cancelGesture(), { signal });
    container.addEventListener(
      "wheel",
      (event) => {
        if (!this.planar) return;
        event.preventDefault();
        const kind = this.classifyWheel(event, this.getWheelBehavior());
        if (kind === "pan") {
          const delta = normalizeWheelDelta(event);
          camera.pan(-delta.x, -delta.y);
        } else {
          camera.zoomAt(viewportWheelZoomFactor(event, kind), this.pointer(event));
        }
      },
      { signal, passive: false },
    );
    container.addEventListener(
      "keydown",
      (event) => {
        if (!/^[-.\d]$/.test(event.key) || event.metaKey || event.ctrlKey || event.altKey) return;
        // The field that gets the focus also gets what was typed.
        this.valuesBox?.querySelector<HTMLInputElement>("input:not([readonly])")?.focus();
      },
      { signal },
    );
    container.addEventListener(
      "keydown",
      (event) => {
        if (!this.planar) return;
        const isOther = event.metaKey || event.ctrlKey || event.altKey || this.gesture !== null;
        // Who paints does not mean to move the map.
        const isPainting = this.tool?.def.when !== undefined;
        if (!isOther && !isPainting && this.nudge.press(event)) event.preventDefault();
        // Escape takes it back, and everything else goes on from what it has become.
        else if (event.key !== "Escape" && event.key !== "Shift") this.nudge.end();
      },
      { signal },
    );
    container.addEventListener("keyup", ({ key: name }) => this.nudge.release(name), { signal });
    const onBlur = (event: FocusEvent) => {
      this.nudge.end();
      // The canvas loses focus before the click reaches a handle's input or button.
      const toValues =
        event.currentTarget === container &&
        this.valuesBox?.contains(event.relatedTarget as Node | null);
      if (this.gesture || !toValues) this.cancelGesture();
      this.rightPressed = null;
      space = false;
      this.markDirty(false);
    };
    container.addEventListener("blur", onBlur, { signal });
    container.ownerDocument.defaultView?.addEventListener("blur", onBlur, { signal });
    const key = (event: KeyboardEvent) => {
      if (!this.planar) return;
      if (event.key === "Alt" && !this.gesture && this.last) {
        const nextPointer = { ...this.last, alt: event.type === "keydown" };
        this.last = nextPointer;
        container.style.cursor = this.hoverCursor(nextPointer, space);
        return;
      }
      if (event.code !== "Space") return;
      space = event.type === "keydown";
      if (!this.gesture) {
        container.style.cursor = this.last
          ? this.hoverCursor(this.last, space)
          : space
            ? "grab"
            : "";
      }
      event.preventDefault();
    };
    container.addEventListener("keydown", key, { signal });
    container.addEventListener("keyup", key, { signal });
  }
}
