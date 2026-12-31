import { FRAME_ORDER, type App, type WorldRef } from "@takten/core";
import type { EntityId, World } from "@takten/ecs";
import {
  DataReader,
  materialTextureKind,
  PreparationFailure,
  type Preparation,
  type ModelDescriptor3D,
} from "@takten/assets";
import type { Mat2d, Vec2 } from "@takten/math";
import type { PlatformError } from "@takten/platform";
import { Context, Effect, Schema } from "effect";

import {
  CanvasTextureRegistry,
  type CanvasHandle,
  type CanvasTexture,
  type CanvasTextureDescriptor,
  type CanvasTextureOptions,
} from "./canvasTexture";
import { DebugDraw } from "./debug";
import {
  GpuTimingCorrelator,
  PhysicalResourceLedger,
  type FrameSubmissions,
  type GpuTimingSample,
  type LifetimeSample,
  type RenderFrameDiagnostic,
  type RenderResources,
} from "./diagnostics";
import type { DrawnPart, DrawnSprite } from "./drawnPart";
import type { RenderFeature } from "./graph";
import type { Layers } from "./layers";
import {
  captureLightingPixel,
  lightingPixelError,
  sameLightingPixel,
  sameLightingView,
  type SpatialLightingRequest,
} from "./lightingDiagnostic";
import type { ModelSurface, ModelSurfaceOptions } from "./modelSurface";
import type { QualityTier } from "./quality";
import {
  readGlobalShaderParamValue,
  sampleSpatialMaterial,
  sameGlobalShaderParamsSchema,
  writeGlobalShaderParamsInto,
  type GlobalShaderParamsDef,
  type SpatialMaterialValues,
  type SurfaceProgram,
  type ShaderDef,
  type UniformWriter,
  type Uniforms,
  type UniformValue,
} from "./shader";
import { validateSplitDividerConfig, type SplitDividerConfig } from "./splitDivider";
import { emptyStats, type RenderStats } from "./stats";
import type { TargetView } from "./target";
import type { VisualPoint } from "./view3D";
import {
  requireView2D,
  screenToWorld,
  view2D,
  worldToScreen,
  type View,
  type View2D,
  type View3D,
  type ViewRef,
} from "./view";

/** Order of the render frame callbacks. Callbacks in between (0 by default) see this frame's views. */
export { FRAME_ORDER };

/** A restore can reuse both the current step and every entity ID. */
export function trackRenderTimeline(app: App) {
  const epoch = app.timelineEpoch;
  const game = app.world.restoreCount;
  const presentation = app.hasPresentation ? app.presentation.restoreCount : undefined;
  return () =>
    epoch === app.timelineEpoch &&
    game === app.world.restoreCount &&
    presentation === (app.hasPresentation ? app.presentation.restoreCount : undefined);
}

/** What a renderer draws with; `none` draws nothing, as on a server. */
export type GpuBackend = "webgl2" | "webgpu";

/**
 * A game that asked for WebGPU without a fallback cannot draw here. Releases tell the player with
 * the text `noWebGPU` of the start screen.
 */
export class WebGPUError extends Schema.TaggedError<WebGPUError>()("WebGPUError", {
  reason: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `[render-pixi] cannot draw with WebGPU: ${this.reason}`;
  }
}

export interface RenderSize {
  /** Logical (CSS) pixels, the space of pointer coordinates. */
  readonly width: number;
  readonly height: number;
  readonly pixelRatio: number;
}

export interface TextureSize {
  readonly width: number;
  readonly height: number;
}

/** The identity belongs to the displayed World. A replacement never inherits a pending hit. */
export type SpatialPick =
  | { readonly kind: "hit"; readonly world: World; readonly entity: EntityId }
  | { readonly kind: "miss" | "stale" }
  | { readonly kind: "unavailable"; readonly reason: string };

interface ModelInspection {
  model(handle: number): ModelDescriptor3D | undefined;
}

export interface CutawayFocus {
  readonly at: VisualPoint;
  /** Nonzero 32-bit mask. Bitwise expressions and unsigned literals select the same groups. */
  readonly groups: number;
  readonly radiusPixels: number;
  readonly fadeSeconds: number;
}

export interface DeblockInspection {
  readonly mode: "off" | "on" | "split" | "diff";
  readonly gain?: number;
}

export type SpatialRender =
  | { readonly kind: "disabled" }
  | (ModelInspection & { readonly kind: "inspection" })
  | (ModelInspection & {
      readonly kind: "rendered";
      /** Warm one camera in the current scene without publishing a frame. */
      warmupView?(
        view: View3D,
        destination?: number,
      ): Effect.Effect<SpatialWarmupReport, PlatformError>;
      /** Cap the screen view's physical world pixels. Omit the policy to use tier defaults. */
      resolution?(camera: ViewRef, policy?: import("./spatialQuality").ResolutionPolicy): void;
      /** Set a display-only override. Omit to restore each material's setting. */
      inspectDeblocking?(inspection?: DeblockInspection): void;
      /** Capture the requested pose before emission, independently of camera preparation. */
      modelSurface(world: World, entity: EntityId, options: ModelSurfaceOptions): ModelSurface;
      bindUniforms<U extends Uniforms>(
        owner: WorldRef,
        shader: SurfaceProgram<U> | ShaderDef<U>,
      ): UniformWriter<U>;
      /** Replace this view's disjoint focus masks together. Omit inactive foci to clear their groups. */
      setCutaway(view: ViewRef, ...foci: (CutawayFocus | undefined)[]): void;
      /** Logical viewport coordinates, before camera post processing. */
      pick(view: View3D, x: number, y: number): Promise<SpatialPick>;
    });

export interface SpatialWarmupReport {
  readonly durationMs: number;
  /** Distinct source materials submitted for compilation. Cached variants can share a pipeline. */
  readonly materials: number;
  /** New linked programs, where the backend exposes a program list. */
  readonly programs?: number;
}

interface VariantSource {
  readonly id: string;
  readonly revision: string;
  readonly path: string;
  readonly scene?: string;
  /** Omit for the device's screen profile. A requested count must be available. */
  readonly samples?: 1 | 2 | 4;
  /** View-direction shader inputs differ between the two projections. Defaults to perspective. */
  readonly projection?: "perspective" | "orthographic";
  readonly passes: readonly ("color" | "pick" | "shadow")[];
}
interface MaterialSelection {
  readonly slot: string;
  readonly shading?: "basic" | "standard" | "physical" | "toon";
  readonly alphaMode: "opaque" | "mask" | "blend" | "hash";
  readonly alphaCutoff?: number;
  readonly side?: "front" | "back" | "double";
  readonly texture?: string;
  readonly detail?: string;
  readonly layers?: string;
}

export type RenderVariant = VariantSource &
  (
    | { readonly kind: "model" }
    | (MaterialSelection & {
        readonly kind: "material";
        readonly program?: SurfaceProgram;
        readonly uniforms?: SpatialMaterialValues["uniforms"];
      })
    | {
        readonly kind: "particle";
        readonly space?: "world" | "local";
        readonly programRevision?: string;
      }
  );
export interface RenderProof extends Omit<VariantSource, "samples"> {
  readonly kind: RenderVariant["kind"];
  readonly projection: "perspective" | "orthographic";
  readonly samples: number;
  readonly material?: MaterialSelection & { readonly programRevision?: string };
  readonly particle?: {
    readonly execution: "cpu";
    readonly space: "world" | "local";
    readonly programRevision: string;
    readonly outputs: readonly string[];
  };
  readonly backend: GpuBackend;
  readonly deviceGeneration: number;
  readonly tier: QualityTier;
}
export interface VariantRequest {
  readonly variants: readonly RenderVariant[];
}

/** Check a build selection or a direct request and capture its inputs before any async work. */
export function renderVariant(input: RenderVariant, location: string): RenderVariant {
  const r = new DataReader(input, location);
  const name = (field: string) => {
    if (!r.at(field).string().trim()) r.at(field).fail("expected a nonempty name");
  };
  for (const field of ["id", "revision", "path"]) name(field);
  r.at("kind").oneOf(["model", "material", "particle"]);
  if (r.has("scene")) r.at("scene").string();
  if (r.has("projection")) r.at("projection").oneOf(["perspective", "orthographic"]);
  if (r.has("samples") && ![1, 2, 4].includes(r.at("samples").integer()))
    r.at("samples").fail("expected 1, 2 or 4");
  const passes = r
    .at("passes")
    .list()
    .map((pass) => pass.oneOf(["color", "shadow", "pick"]));
  if (!passes.length || new Set(passes).size !== passes.length)
    r.at("passes").fail("expected one or more distinct render passes");
  if (input.kind === "particle") {
    if (passes.some((pass) => pass !== "color"))
      r.at("passes").fail("particle programs draw color only");
    if (r.has("space")) r.at("space").oneOf(["world", "local"]);
  }
  if (input.kind !== "material") return { ...input, passes };
  name("slot");
  r.at("alphaMode").oneOf(["opaque", "mask", "blend", "hash"]);
  if (r.has("alphaCutoff")) r.at("alphaCutoff").number(0, 1);
  if (r.has("side")) r.at("side").oneOf(["front", "back", "double"]);
  if (r.has("shading")) r.at("shading").oneOf(["basic", "standard", "physical", "toon"]);
  const { program, texture, detail, layers, uniforms } = input;
  for (const field of ["texture", "detail", "layers"] as const) {
    if (!r.has(field)) continue;
    name(field);
    if ((materialTextureKind(input[field]!) === "layers") !== (field === "layers"))
      r.at(field).fail(
        field === "layers" ? "expected a .layers.png texture" : "expected a 2D texture",
      );
    const read = field === "texture" ? "map" : field;
    if (!(program ? program.spatial[read] : read === "map")) r.at(field).fail("unused texture");
  }
  if (!program) {
    if (uniforms) r.at("uniforms").fail("expected a surface program");
    return { ...input, passes };
  }
  if ((program.spatial.color || program.spatial.depth) && input.alphaMode !== "blend")
    r.at("alphaMode").fail(program.sourceFile + ": opaque surface cannot read its own attachment");
  const values = sampleSpatialMaterial(program, {
    uniforms: uniforms ?? {},
    time: 0,
    map: Number(!!texture),
    detail: Number(!!detail),
    layers: Number(!!layers),
  });
  return { ...input, passes, uniforms: values.uniforms };
}

/** A single observer's claim on the next submitted frame. */
export interface FrameDiagnosticHandle {
  consume(): RenderFrameDiagnostic | undefined;
  cancel(): void;
}

interface Observer extends FrameDiagnosticHandle {
  readonly submissions?: FrameSubmissions;
  readonly lighting?: SpatialLightingRequest;
}

interface CaptureBatch {
  readonly observers: Set<Observer>;
  pixel?: SpatialLightingRequest["pixel"];
  report?: RenderFrameDiagnostic;
  captureError?: string;
  frame?: number;
  step?: number;
  game?: App["world"];
}

/** Views, light tables and timestamps belong to the frame. A replay belongs to a pixel request. */
function observerReport(
  batch: CaptureBatch,
  request?: SpatialLightingRequest,
): RenderFrameDiagnostic {
  const report = batch.report!;
  const pixel = request?.pixel;
  const pixelError = pixel && lightingPixelError(pixel, report, batch.pixel);
  const { spatial } = report;
  const hidePixel = !pixel || !!pixelError;
  const filter =
    hidePixel &&
    spatial &&
    spatial.views.some((view) => (request ? view.lighting?.pixel : view.lighting));
  if (!batch.captureError && !pixelError && !filter) return report;
  return {
    ...report,
    ...(batch.captureError && { captureError: batch.captureError }),
    ...(pixelError && { pixelError }),
    ...(filter && {
      spatial: {
        ...spatial,
        views: spatial.views.map((view) => {
          const { lighting, ...details } = view;
          if (!request) return details;
          if (!lighting?.pixel) return view;
          const { pixel: _, ...tables } = lighting;
          return { ...details, lighting: tables };
        }),
      },
    }),
    // Timing may complete after this observer has consumed its view of the frame.
    get gpuMs() {
      return report.gpuMs;
    },
    get gpuUnavailable() {
      return report.gpuUnavailable;
    },
  };
}

export interface RenderApi {
  readonly spatial: SpatialRender;
  /** What it draws with. Known once built, and can change later when a WebGPU device is lost. */
  readonly backend: GpuBackend | "none";
  /** The renderer that owns captured frames, which can host a different GPU API. */
  readonly diagnosticBackend: RenderFrameDiagnostic["backend"];
  readonly layers: Layers;
  readonly size: RenderSize;
  /** The canvas pixel ratio requested before the cap and any view budget. */
  readonly requestedPixelRatio: number;
  /**
   * This frame's views in draw order; the first is the main one. Never empty: without an active camera
   * it is the whole canvas with world (0, 0) in the centre.
   */
  readonly views: readonly View[];
  /** Views drawn into textures this frame, before `views`. They never are the main view. */
  readonly targetViews: readonly TargetView[];
  /** Last completed canvas pass, empty before the first display. */
  readonly displayedViews: readonly View[];
  /** Last completed pass for the currently bound texture generation. */
  displayedTarget(texture: number): View | undefined;
  /** View selected for this frame, including a retained texture pose between refreshes. */
  targetViewForFrame(texture: number): View | undefined;
  /** Commit presentation state once, only if this candidate actually reaches its destination. */
  onPresented(view: View, commit: () => void): void;
  readonly debug: DebugDraw;
  /** The mode selected by the player, including automatic device selection. */
  readonly requestedQuality: QualityTier | "auto";
  /** The effective tier on the current device. */
  readonly quality: QualityTier;
  /** Persistent allocations deducted before the backend admits per-frame particle outputs. */
  readonly effectUsage: {
    instances: number;
    batches: number;
    triangles: number;
    trailPoints: number;
  };
  setQuality(tier: QualityTier | "auto"): void;
  /** Called by the camera feature every frame. */
  setViews(views: readonly View[], targetViews?: readonly TargetView[]): void;
  /** 0xRRGGBB behind every view, and of the default view when there is no camera. */
  setClearColor(color: number): void;
  /** The backend follows its platform's size by itself; call this only to override it. */
  resize(width: number, height: number, pixelRatio: number): void;
  /** Sets a positive finite cap on canvas resolution now and for future resizes. */
  setMaxPixelRatio(max: number): void;
  /** Logical canvas pixels to world, through the main view unless another is given. */
  screenToWorld(x: number, y: number, view?: View2D): Vec2;
  worldToScreen(x: number, y: number, view?: View2D): Vec2;
  /** Size in pixels of a loaded texture, undefined until then. */
  textureSize(handle: number): TextureSize | undefined;
  /**
   * Registers an external live 2D or shared canvas as a renderable texture with explicit dirty/throttled
   * GPU uploads. Call `dispose()` on the returned handle to immediately stop uploads and release GPU memory.
   */
  createCanvasTexture(canvas: CanvasHandle, options?: CanvasTextureOptions): CanvasTexture;
  /** PNG data URL of what the last frame drew, at canvas resolution. */
  screenshot(): Effect.Effect<string, PlatformError>;
  /**
   * Compiles the shaders that the world needs as it is now, so that nothing has to wait for them when it is drawn for
   * the first time: custom shaders that are loaded, lights, flashes, and the post effects of cameras, also those with
   * `enabled: false`. The start of a game does it; call it again behind your own loading screen, after
   * `Assets.whenLoaded`. `onProgress` reports the fraction of warmup work completed, if there is work to do.
   * A shader that does not compile is reported as an error, as when it is drawn.
   */
  prepare(onProgress?: (fraction: number) => void): Effect.Effect<void, PlatformError>;
  /** @internal The player prepares published visuals before the first pose input callback. */
  prepare(
    request: "startup",
    onProgress?: (fraction: number) => void,
  ): Effect.Effect<void, PlatformError>;
  prepare(
    request: VariantRequest,
    onProgress?: (fraction: number) => void,
  ): Preparation<readonly RenderProof[]>;
  /**
   * Whether the last frame left something out that the next ones will bring, like characters, which are drawn a few per
   * frame. Files that are still loading are not part of it, see `Assets.whenLoaded`.
   */
  readonly pending: boolean;
  /** The last frame's numbers while someone collects them. The same object every frame. */
  readonly stats: Readonly<RenderStats>;
  /** Counts `stats` from the next frame on, until every caller has called what this returns. */
  collectStats(): () => void;
  /** Monotonic graphics device generation incremented on context/device replacement. */
  readonly deviceGeneration: number;
  /** Number of screen presentations committed in the most recent render frame. */
  readonly lastFramePresents: number;
  /** Number of offscreen render-target publications committed in the most recent render frame. */
  readonly lastFrameOffscreenWrites: number;
  /** Whether the active backend supports asynchronous GPU frame timing queries. */
  readonly gpuTimingSupported: boolean;
  /** Capture the next frame. Keep the handle for independent consumption or cancellation. */
  requestFrameDiagnostic(
    submissions?: FrameSubmissions,
    lighting?: SpatialLightingRequest,
  ): FrameDiagnosticHandle;
  /** Consume the latest observer's report when there is only one reader. */
  consumeFrameDiagnostic(): RenderFrameDiagnostic | undefined;
  /** Subscribes to physical allocation create/retire/release/loss events (captures stacks only while subscribed). */
  traceResources(listener: (entry: LifetimeSample) => void): () => void;
  /** Resolves an interned `stackId` captured by `traceResources`. */
  resolveResourceStack(stackId: number): string | undefined;
  /** Current physical resource counts and per-view cost summary. */
  renderResources(): RenderResources;
  /** Subscribes to asynchronous GPU timing completions correlated by `(frame, deviceGeneration)`. */
  onGpuTiming(listener: (sample: GpuTimingSample) => void): () => void;
  /** Expires a pending GPU timing query when its retained frame slot is evicted from history. */
  expireGpuTiming?(frame: number): void;
  /** Cancels all pending GPU timing queries (e.g. on pause or profiler detach). */
  cancelPendingGpuTimings?(reason?: "expired" | "interrupted"): void;
  /**
   * What the last frame drew, back to front, for tools that pick and frame entities. Worked out when asked. Outlines,
   * after-images and endless tilings are not in it, and a backend that draws nothing has none.
   */
  drawnParts(): readonly DrawnPart[];
  /** Inspect regular sprites from both Worlds on demand. Return false to stop. */
  visitDrawnSprites?(visit: (sprite: DrawnSprite) => boolean): void;
  /** The same for one entity, also while no view shows it. */
  drawnPartsOf(entity: EntityId): readonly DrawnPart[];
  /**
   * Registers an optional read-only predicate controlling whether an entity is submitted for drawing. With
   * `"presentation"` it is asked about the entities of `app.presentation` and no others: an entity id says nothing
   * outside of its World.
   */
  setEntityVisibilityFilter?(
    filter: ((entity: EntityId) => boolean) | undefined,
    of?: "presentation",
  ): void;
  /** Returns whether `entity` should be submitted for drawing (true when no filter is set). */
  isEntityVisible?(entity: EntityId, of?: "presentation"): boolean;
  /** Configures screen-space split-screen divider lines drawn over active views (`undefined` clears). */
  setSplitDividers?(config: SplitDividerConfig | undefined): void;
  /**
   * Optional edit-mode transform applied to `space: "screen"` layers (artboard projection in `EditView`).
   * Undefined in runtime Play mode so screen layers render 1:1 with canvas CSS pixels.
   */
  readonly screenLayerTransform?: Readonly<Mat2d>;
  setScreenLayerTransform?(matrix: Readonly<Mat2d> | undefined): void;
  /** Edit mode only: `space: "screen"` layers are not drawn. Always false in a running game. */
  readonly screenLayersHidden?: boolean;
  setScreenLayersHidden?(hidden: boolean): void;
  /** The returned disposer removes only this registration. Closing the renderer releases all live features. */
  addFeature(feature: RenderFeature): () => void;
  /** Removes a previously registered RenderGraph feature by `id`. */
  removeFeature(id: string): boolean;
  /** Monotonically incremented whenever registered RenderFeatures change (including same-id replacements). */
  readonly featureVersion: number;
  /** Active shared global shader parameter schema, if registered. */
  readonly globalShaderParams: GlobalShaderParamsDef | undefined;
  /** Monotonically incremented whenever global shader parameter values change. */
  readonly globalShaderParamsVersion: number;
  /** Registers the shared global shader parameter block for this renderer (idempotent for the same `def`). */
  registerGlobalShaderParams<U extends Uniforms>(def: GlobalShaderParamsDef<U>): void;
  /** Updates one or more global shader parameters in place (zero steady-state heap allocations). */
  setGlobalShaderParams<U extends Uniforms>(
    def: GlobalShaderParamsDef<U>,
    values: { readonly [K in keyof U]?: UniformValue<U[K]> },
  ): void;
  /** Copies the packed `std140` global shader parameter floats in place into `target` starting at `offset`. */
  readGlobalShaderParamsInto<U extends Uniforms>(
    def: GlobalShaderParamsDef<U>,
    target: Float32Array,
    offset?: number,
  ): number;
  /** Reads a single typed global shader parameter value. */
  getGlobalShaderParam<U extends Uniforms, K extends keyof U & string>(
    def: GlobalShaderParamsDef<U>,
    field: K,
  ): UniformValue<U[K]>;
}

export class Render extends Context.Service<Render, RenderApi>()("@takten/render/Render") {}

/** Validates a 2D affine matrix as finite and invertible before applying it to screen layers. */
const isValidScreenTransform = (m: Readonly<Mat2d>): boolean =>
  Number.isFinite(m.a) &&
  Number.isFinite(m.b) &&
  Number.isFinite(m.c) &&
  Number.isFinite(m.d) &&
  Number.isFinite(m.tx) &&
  Number.isFinite(m.ty) &&
  m.a * m.d - m.b * m.c !== 0;

/** The part of `RenderApi` that does not touch a GPU. Backends extend it. */
export abstract class RenderBase implements RenderApi {
  readonly spatial: SpatialRender = { kind: "disabled" };
  backend: GpuBackend | "none" = "none";
  get diagnosticBackend(): RenderFrameDiagnostic["backend"] {
    return this.backend;
  }
  readonly layers: Layers;
  readonly debug = new DebugDraw();
  readonly stats: RenderStats = emptyStats();
  protected readonly ledger = new PhysicalResourceLedger(0);
  protected readonly gpuTimings = new GpuTimingCorrelator(0);
  private _lastFramePresents = 0;
  private _lastFrameOffscreenWrites = 0;
  private lastFrameResources: RenderResources | undefined;
  private collectors = 0;
  private diagnosticRequest?: CaptureBatch;
  private submitting?: CaptureBatch;
  private frameDiagnostic?: FrameDiagnosticHandle;
  protected clearColor = 0x000000;
  /** What the device can handle; backends set it once they know. */
  protected deviceQuality: QualityTier = "low";
  readonly effectUsage = { instances: 0, batches: 0, triangles: 0, trailPoints: 0 };
  private chosenQuality: QualityTier | undefined;
  private maxPixelRatio: number;
  private _requestedPixelRatio: number;
  private currentSize: RenderSize;
  private cameraViews: readonly View[] = [];
  private cameraTargets: readonly TargetView[] = [];
  private canvasSample: readonly View[] = [];
  private readonly commits = new WeakMap<View, () => void>();
  protected readonly targetSamples = new Map<
    number,
    { view: View; age: number; resource: unknown; pending: boolean }
  >();
  private defaultViews: readonly View[] | undefined;
  private readonly registered = new Map<string, { feature: RenderFeature }>();
  private features: readonly RenderFeature[] | undefined = [];
  private _featureVersion = 0;
  private _globalParamsDef: GlobalShaderParamsDef | undefined;
  private _globalParamsBuffer = new Float32Array(0);
  private _globalParamsVersion = 0;
  private entityVisibilityFilter: ((entity: EntityId) => boolean) | undefined;
  private visualVisibilityFilter: ((entity: EntityId) => boolean) | undefined;
  protected splitDividersConfig: SplitDividerConfig | undefined;
  private _screenLayerTransform: Readonly<Mat2d> | undefined;
  private _screenLayersHidden = false;
  protected readonly canvasTextures: CanvasTextureRegistry;

  constructor(layers: Layers, size: RenderSize, maxPixelRatio = Infinity) {
    this.layers = layers;
    this.maxPixelRatio = maxPixelRatio;
    this._requestedPixelRatio = size.pixelRatio;
    this.currentSize = { ...size, pixelRatio: this.cappedPixelRatio };
    this.canvasTextures = new CanvasTextureRegistry({
      onCreate: (desc) => this.onCanvasTextureCreate(desc),
      onUpload: (desc) => this.onCanvasTextureUpload(desc),
      onDispose: (desc) => this.onCanvasTextureDispose(desc),
    });
  }

  createCanvasTexture(canvas: CanvasHandle, options?: CanvasTextureOptions): CanvasTexture {
    return this.canvasTextures.create(canvas, options);
  }

  protected onCanvasTextureCreate(_desc: CanvasTextureDescriptor): void {}
  protected onCanvasTextureUpload(_desc: CanvasTextureDescriptor): boolean | void {}
  protected onCanvasTextureDispose(_desc: CanvasTextureDescriptor): void {}

  get size(): RenderSize {
    return this.currentSize;
  }

  get requestedPixelRatio(): number {
    return this._requestedPixelRatio;
  }

  get views(): readonly View[] {
    if (this.cameraViews.length > 0) return this.cameraViews;
    const { width, height } = this.currentSize;
    this.defaultViews ??= [
      view2D({
        x: 0,
        y: 0,
        zoom: 1,
        rotation: 0,
        viewport: { x: 0, y: 0, width, height },
        clearColor: this.clearColor,
      }),
    ];
    return this.defaultViews;
  }

  get targetViews(): readonly TargetView[] {
    return this.cameraTargets;
  }

  get requestedQuality(): QualityTier | "auto" {
    return this.chosenQuality ?? "auto";
  }

  get quality(): QualityTier {
    return this.chosenQuality ?? this.deviceQuality;
  }

  setQuality(tier: QualityTier | "auto"): void {
    this.chosenQuality = tier === "auto" ? undefined : tier;
  }

  setViews(views: readonly View[], targetViews: readonly TargetView[] = []): void {
    this.cameraViews = views;
    this.cameraTargets = targetViews;
    for (const [texture, { view }] of this.targetSamples) {
      const next = targetViews.find((target) => target.texture === texture)?.view;
      if (
        !next ||
        next.kind !== view.kind ||
        next.camera !== view.camera ||
        next.cameraWorld !== view.cameraWorld ||
        next.seat !== view.seat
      )
        this.targetSamples.delete(texture);
    }
  }

  get displayedViews(): readonly View[] {
    return this.canvasSample;
  }

  displayedTarget(texture: number): View | undefined {
    return this.targetSamples.get(texture)?.view;
  }

  onPresented(view: View, commit: () => void): void {
    const previous = this.commits.get(view);
    this.commits.set(
      view,
      previous
        ? () => {
            previous();
            commit();
          }
        : commit,
    );
  }

  private commitView(view: View) {
    const commit = this.commits.get(view);
    if (commit) {
      this.commits.delete(view);
      commit();
    }
  }

  protected beginRenderFrameMetrics(frame = 0, app?: App): void {
    if (this.diagnosticRequest && app) {
      this.diagnosticRequest.frame = frame;
      this.diagnosticRequest.step = app.stepIndex;
      this.diagnosticRequest.game = app.world;
    }
    this._lastFramePresents = 0;
    this._lastFrameOffscreenWrites = 0;
    this.lastFrameResources = undefined;
    this.ledger.setFrame(frame);
  }

  protected setLastFrameResources(resources: RenderResources | undefined): void {
    this.lastFrameResources = resources;
  }

  get deviceGeneration(): number {
    return this.ledger.deviceGeneration;
  }

  get lastFramePresents(): number {
    return this._lastFramePresents;
  }

  get lastFrameOffscreenWrites(): number {
    return this._lastFrameOffscreenWrites;
  }

  get gpuTimingSupported(): boolean {
    return false;
  }

  traceResources(listener: (entry: LifetimeSample) => void): () => void {
    return this.ledger.trace(listener);
  }

  resolveResourceStack(stackId: number): string | undefined {
    return this.ledger.stackOf(stackId);
  }

  renderResources(): RenderResources {
    return this.lastFrameResources ?? this.ledger.snapshot();
  }

  onGpuTiming(listener: (sample: GpuTimingSample) => void): () => void {
    return this.gpuTimings.subscribe(listener);
  }

  expireGpuTiming(frame: number): void {
    this.cancelGpuTimingQuery(frame);
    this.gpuTimings.expire(frame);
  }

  cancelPendingGpuTimings(reason: "expired" | "interrupted" = "interrupted"): void {
    this.gpuTimings.cancelAll(reason);
    this.cancelAllGpuTimingQueries();
  }

  protected cancelGpuTimingQuery(_frame: number): void {}
  protected cancelAllGpuTimingQueries(): void {}

  protected onDeviceGenerationLost(nextGeneration = this.ledger.deviceGeneration + 1): void {
    const prev = this.ledger.deviceGeneration;
    this.gpuTimings.onDeviceLoss(nextGeneration);
    this.cancelAllGpuTimingQueries();
    this.ledger.loseGeneration(prev, nextGeneration);
  }

  protected publishCanvas() {
    this._lastFramePresents++;
    this.canvasSample = this.views;
    for (const view of this.canvasSample) this.commitView(view);
  }

  protected clearSamples() {
    this.canvasSample = [];
    this.targetSamples.clear();
  }

  targetViewForFrame(texture: number): View | undefined {
    const target = this.targetViews.find((entry) => entry.texture === texture);
    return target && this.selectTargetView(target);
  }

  protected selectTargetView(target: TargetView): View | undefined {
    return this.holdTarget(target)?.view ?? target.view;
  }

  protected holdTarget(target: TargetView, resource?: unknown) {
    const last = this.targetSamples.get(target.texture);
    const { width, height } = target.view.viewport;
    if (
      !last ||
      last.pending ||
      last.resource !== resource ||
      last.view.viewport.width !== width ||
      last.view.viewport.height !== height
    )
      return;
    return target.everyFrames === 0 || last.age + 1 < target.everyFrames ? last : undefined;
  }

  protected publishTarget({ texture, view }: TargetView, resource?: unknown, pending = false) {
    this._lastFrameOffscreenWrites++;
    this.targetSamples.set(texture, { view, age: 0, resource, pending });
    this.commitView(view);
  }

  setClearColor(color: number): void {
    this.clearColor = color;
    this.defaultViews = undefined;
  }

  resize(width: number, height: number, pixelRatio: number): void {
    if (!Number.isFinite(width) || width < 0) {
      throw new RangeError(`[render] resize width must be finite and >= 0, got ${width}`);
    }
    if (!Number.isFinite(height) || height < 0) {
      throw new RangeError(`[render] resize height must be finite and >= 0, got ${height}`);
    }
    if (!Number.isFinite(pixelRatio) || pixelRatio <= 0) {
      throw new RangeError(
        `[render] requestedPixelRatio must be finite and > 0, got ${pixelRatio}`,
      );
    }
    this._requestedPixelRatio = pixelRatio;
    this.resizeSurface(width, height);
  }

  setMaxPixelRatio(max: number): void {
    if (!Number.isFinite(max) || max <= 0) {
      throw new RangeError(`[render] maxPixelRatio must be finite and > 0, got ${max}`);
    }
    if (max === this.maxPixelRatio) return;
    this.maxPixelRatio = max;
    this.resizeSurface(this.size.width, this.size.height);
  }

  protected get cappedPixelRatio(): number {
    return Math.min(this.maxPixelRatio, this.requestedPixelRatio);
  }

  protected resizeSurface(width: number, height: number, pixelRatio = this.cappedPixelRatio): void {
    this.currentSize = { width, height, pixelRatio };
    this.defaultViews = undefined;
  }

  screenToWorld(x: number, y: number, view?: View2D): Vec2 {
    return screenToWorld(requireView2D(view ?? this.views[0]!), x, y);
  }

  worldToScreen(x: number, y: number, view?: View2D): Vec2 {
    return worldToScreen(requireView2D(view ?? this.views[0]!), x, y);
  }

  collectStats(): () => void {
    this.collectors++;
    let collecting = true;
    return () => {
      if (!collecting) return;
      collecting = false;
      this.collectors--;
      if (this.collectors === 0) {
        delete this.stats.textureUploads;
        Object.assign(this.stats, emptyStats());
      }
    };
  }

  requestFrameDiagnostic(
    submissions?: FrameSubmissions,
    lighting?: SpatialLightingRequest,
  ): FrameDiagnosticHandle {
    const batch: CaptureBatch = (this.diagnosticRequest ??= { observers: new Set<Observer>() });
    const pixel = lighting?.pixel && captureLightingPixel(lighting.pixel);
    let consumed = false;
    const observer: Observer = {
      submissions,
      lighting: lighting && { pixel },
      consume: () => {
        const report = batch.report;
        if (!report || consumed || !batch.observers.has(observer)) return;
        consumed = true;
        if (this.frameDiagnostic === observer) this.frameDiagnostic = undefined;
        return observerReport(batch, observer.lighting);
      },
      cancel: () => {
        if (!batch.observers.delete(observer)) return;
        if (this.frameDiagnostic === observer) {
          this.frameDiagnostic = undefined;
          for (const other of batch.observers) this.frameDiagnostic = other;
        }
        if (batch.observers.size) return;
        if (this.diagnosticRequest === batch) this.diagnosticRequest = undefined;
        this.releaseCaptureTiming(batch);
      },
    };
    batch.observers.add(observer);
    return observer;
  }

  consumeFrameDiagnostic(): RenderFrameDiagnostic | undefined {
    return this.frameDiagnostic?.consume();
  }

  private releaseCaptureTiming(batch: CaptureBatch): void {
    const report = batch.report;
    const frame = batch.frame ?? report?.frame;
    if (report && frame !== undefined && this.gpuTimings.owns(frame, report))
      this.expireGpuTiming(frame);
  }

  protected get diagnosticArmed(): boolean {
    return !!this.diagnosticRequest;
  }

  protected consumeDiagnosticRequest() {
    const batch = this.diagnosticRequest;
    this.submitting = batch;
    this.diagnosticRequest = undefined;
    if (!batch) return;
    this.frameDiagnostic = undefined;
    let submissions: FrameSubmissions | undefined;
    let lighting: SpatialLightingRequest | undefined;
    // Share the tables. The first pixel owns the replay, and other observers check the result.
    for (const observer of batch.observers) {
      if (observer.submissions) submissions = observer.submissions;
      if (observer.lighting && !lighting?.pixel) lighting = observer.lighting;
    }
    const pixel = lighting?.pixel;
    batch.pixel = pixel;
    // Publication callbacks may withdraw one or all observers while the backend submits.
    return {
      submissions,
      get active() {
        return batch.observers.size > 0;
      },
      lighting: pixel
        ? {
            get pixel() {
              for (const observer of batch.observers) {
                const other = observer.lighting?.pixel;
                if (other && sameLightingPixel(other, pixel)) return pixel;
              }
              return undefined;
            },
          }
        : lighting,
    };
  }

  protected setFrameDiagnostic(diagnostic: RenderFrameDiagnostic | undefined): void {
    this.frameDiagnostic = undefined;
    const batch = this.submitting;
    if (!diagnostic || !batch) return;
    this.submitting = undefined;
    batch.report = diagnostic;
    if (!batch.observers.size) {
      this.releaseCaptureTiming(batch);
      return;
    }
    batch.captureError = this.submissionError(batch, diagnostic);
    for (const observer of batch.observers) this.frameDiagnostic = observer;
  }

  private submissionError(
    batch: CaptureBatch,
    diagnostic: RenderFrameDiagnostic,
  ): string | undefined {
    if (diagnostic.backend !== this.diagnosticBackend)
      return "Diagnostic backend differs from the active renderer";
    if (
      diagnostic.deviceGeneration !== undefined &&
      diagnostic.deviceGeneration !== this.deviceGeneration
    )
      return "Diagnostic belongs to a different device generation";
    if (batch.frame === undefined) return;
    if (
      diagnostic.frame !== batch.frame ||
      diagnostic.step !== batch.step ||
      diagnostic.deviceGeneration !== this.deviceGeneration
    )
      return "Diagnostic belongs to a different frame, step or device generation";
    for (const row of diagnostic.spatial?.views ?? []) {
      if (!row.refreshed) continue;
      const views =
        row.target === undefined ? this.displayedViews : [this.displayedTarget(row.target)];
      if (
        !views.some(
          (view) =>
            view?.kind === "3d" &&
            sameLightingView(row, {
              camera: view.camera,
              seat: view.seat,
              target: row.target,
              world: view.cameraWorld && view.cameraWorld !== batch.game ? "presentation" : "game",
            }),
        )
      )
        return "Diagnostic camera differs from the displayed view";
    }
    return;
  }

  drawnParts(): readonly DrawnPart[] {
    return [];
  }

  drawnPartsOf(_entity: EntityId): readonly DrawnPart[] {
    return [];
  }

  setEntityVisibilityFilter(
    filter: ((entity: EntityId) => boolean) | undefined,
    of?: "presentation",
  ): void {
    if (of === "presentation") this.visualVisibilityFilter = filter;
    else this.entityVisibilityFilter = filter;
  }

  isEntityVisible(entity: EntityId, of?: "presentation"): boolean {
    const filter =
      of === "presentation" ? this.visualVisibilityFilter : this.entityVisibilityFilter;
    return filter === undefined || filter(entity);
  }

  setSplitDividers(config: SplitDividerConfig | undefined): void {
    if (config !== undefined) validateSplitDividerConfig(config);
    this.splitDividersConfig = config;
  }

  get screenLayerTransform(): Readonly<Mat2d> | undefined {
    return this._screenLayerTransform;
  }

  setScreenLayerTransform(matrix: Readonly<Mat2d> | undefined): void {
    if (matrix !== undefined && !isValidScreenTransform(matrix)) {
      throw new Error("[render] screenLayerTransform must be finite and invertible");
    }
    this._screenLayerTransform = matrix;
  }

  get screenLayersHidden(): boolean {
    return this._screenLayersHidden;
  }

  setScreenLayersHidden(hidden: boolean): void {
    this._screenLayersHidden = hidden;
  }

  get featureVersion(): number {
    return this._featureVersion;
  }

  addFeature(feature: RenderFeature): () => void {
    if (!this.features)
      throw new Error(`[render] cannot add feature "${feature.id}" after shutdown`);
    if (
      feature.postScope !== undefined &&
      feature.postScope !== "per-view" &&
      feature.postScope !== "screen"
    ) {
      throw new Error(
        `[render] RenderFeature "${feature.id}" has invalid postScope "${String(feature.postScope)}"`,
      );
    }
    // Registration identity outlives removal if a caller keeps the old disposer.
    const { id } = feature;
    const previous = this.registered.get(id);
    const registration = { feature };
    this.registered.set(id, registration);
    this.publishFeatures();
    if (previous && previous.feature !== feature) previous.feature.dispose?.();
    return () => {
      if (this.registered.get(id) === registration) this.removeFeature(id);
    };
  }

  removeFeature(id: string): boolean {
    const removed = this.registered.get(id);
    if (!removed) return false;
    this.registered.delete(id);
    this.publishFeatures();
    removed.feature.dispose?.();
    return true;
  }

  private publishFeatures(): void {
    this.features = Array.from(this.registered.values(), ({ feature }) => feature);
    this._featureVersion++;
  }

  protected get renderFeatures(): readonly RenderFeature[] {
    return this.features ?? [];
  }

  protected disposeFeatures(): void {
    const features = this.features;
    if (!features) return;
    this.features = undefined;
    this.registered.clear();
    if (!features.length) return;
    this._featureVersion++;
    const failures: unknown[] = [];
    for (const feature of features) {
      try {
        feature.dispose?.();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw new AggregateError(failures, "[render] feature cleanup failed");
  }

  get globalShaderParams(): GlobalShaderParamsDef | undefined {
    return this._globalParamsDef;
  }

  get globalShaderParamsVersion(): number {
    return this._globalParamsVersion;
  }

  protected get globalParamsBuffer(): Float32Array {
    return this._globalParamsBuffer;
  }

  registerGlobalShaderParams<U extends Uniforms>(def: GlobalShaderParamsDef<U>): void {
    if (this._globalParamsDef !== undefined) {
      if (sameGlobalShaderParamsSchema(this._globalParamsDef, def)) return;
      throw new Error(
        `[render] global shader params already registered as "${this._globalParamsDef.name}"; cannot replace with "${def.name}"`,
      );
    }
    this._globalParamsBuffer = new Float32Array(def.layout.floatLength);
    if (def.defaults !== undefined) {
      writeGlobalShaderParamsInto(def, def.defaults, this._globalParamsBuffer, 0);
    }
    this._globalParamsDef = def;
    this._globalParamsVersion++;
  }

  private ensureGlobalParamsRegistered<U extends Uniforms>(def: GlobalShaderParamsDef<U>): void {
    if (this._globalParamsDef === undefined) {
      this.registerGlobalShaderParams(def);
    } else if (!sameGlobalShaderParamsSchema(this._globalParamsDef, def)) {
      throw new Error(
        `[render] global shader params mismatch: registered "${this._globalParamsDef.name}", got "${def.name}"`,
      );
    }
  }

  setGlobalShaderParams<U extends Uniforms>(
    def: GlobalShaderParamsDef<U>,
    values: { readonly [K in keyof U]?: UniformValue<U[K]> },
  ): void {
    this.ensureGlobalParamsRegistered(def);
    writeGlobalShaderParamsInto(def, values, this._globalParamsBuffer, 0);
    this._globalParamsVersion++;
  }

  readGlobalShaderParamsInto<U extends Uniforms>(
    def: GlobalShaderParamsDef<U>,
    target: Float32Array,
    offset = 0,
  ): number {
    this.ensureGlobalParamsRegistered(def);
    const { floatLength } = def.layout;
    if (!Number.isInteger(offset) || offset < 0) {
      throw new Error(
        `[render] global shader params "${def.name}": invalid target offset ${offset}`,
      );
    }
    if (target.length - offset < floatLength) {
      throw new Error(
        `[render] global shader params "${def.name}": target Float32Array too small (need ${floatLength} at offset ${offset}, got ${target.length})`,
      );
    }
    target.set(this._globalParamsBuffer, offset);
    return floatLength;
  }

  getGlobalShaderParam<U extends Uniforms, K extends keyof U & string>(
    def: GlobalShaderParamsDef<U>,
    field: K,
  ): UniformValue<U[K]> {
    this.ensureGlobalParamsRegistered(def);
    return readGlobalShaderParamValue(def, field, this._globalParamsBuffer, 0);
  }

  prepare(onProgress?: (fraction: number) => void): Effect.Effect<void, PlatformError>;
  /** @internal The player prepares published visuals before the first pose input callback. */
  prepare(
    request: "startup",
    onProgress?: (fraction: number) => void,
  ): Effect.Effect<void, PlatformError>;
  prepare(
    request: VariantRequest,
    onProgress?: (fraction: number) => void,
  ): Preparation<readonly RenderProof[]>;
  prepare(
    request?: "startup" | VariantRequest | ((fraction: number) => void),
    onProgress?: (fraction: number) => void,
  ): Effect.Effect<void, PlatformError> | Preparation<readonly RenderProof[]> {
    if (request === "startup") return this.prepareCurrent(onProgress, request);
    if (typeof request !== "object") return this.prepareCurrent(request, "current");
    return Effect.gen({ self: this }, function* () {
      const variants: RenderVariant[] = [];
      const ids = new Set<string>();
      for (const input of request.variants) {
        const variant = yield* Effect.try({
          try: () => {
            if (ids.has(input.id)) throw new Error("Duplicate variant id " + input.id);
            return renderVariant(input, input.path);
          },
          catch: (cause) =>
            new PreparationFailure({
              subject: input.id || "render",
              reason: "capability",
              detail: this.backend + " " + input.path + ": " + String(cause),
              cause,
            }),
        });
        ids.add(variant.id);
        variants.push(variant);
      }
      return yield* this.prepareVariants({ variants }, onProgress);
    });
  }

  protected prepareVariants(
    request: VariantRequest,
    _onProgress?: (fraction: number) => void,
  ): Preparation<readonly RenderProof[]> {
    return Effect.fail(
      new PreparationFailure({
        subject: request.variants[0]?.id ?? "render",
        reason: "capability",
        detail: "No spatial device for variant preparation",
      }),
    );
  }

  protected prepareCurrent(
    _onProgress: ((fraction: number) => void) | undefined,
    _phase: "startup" | "current",
  ): Effect.Effect<void, PlatformError> {
    return Effect.void;
  }

  get pending(): boolean {
    return false;
  }

  protected get collecting(): boolean {
    return this.collectors > 0;
  }

  abstract textureSize(handle: number): TextureSize | undefined;
  abstract screenshot(): Effect.Effect<string, PlatformError>;
}
