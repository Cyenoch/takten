import type { EntityId, World } from "@takten/ecs";
import {
  prepared,
  prepareScoped,
  AssetCapacityError,
  PreparationFailure,
  type Prepared,
  type Preparation,
  Assets,
  type AssetLoader,
  type AssetsApi,
  type LoaderBinding,
} from "@takten/assets";
import type { App } from "@takten/core";
import type { Mat2d } from "@takten/math";
import {
  listenScoped,
  PlatformError,
  type DownloadError,
  type PlatformApi as Platform,
  type Viewport,
  type WebGL2Error,
} from "@takten/platform";
import {
  emptyStats,
  isCanvasTextureHandle,
  pickQuality,
  postChain,
  RenderBase,
  showsLayer,
  worldOfCamera,
  type CanvasTextureDescriptor,
  type DrawnPart,
  type DrawnSprite,
  type Layers,
  type QualityTier,
  type View3D,
  type RenderProof,
  type VariantRequest,
  type ShaderDef,
  type SpatialAAPolicy,
  type SpatialRender,
  type SpatialWarmupReport,
  type TargetView,
  type TextureSize,
  type View,
  type View2D,
  type ViewCost,
  WebGPUError,
} from "@takten/render";
import { Deferred, Effect, Exit, Fiber, type Scope } from "effect";
import {
  Container,
  Mesh,
  Rectangle,
  RenderTexture,
  Sprite,
  SystemRunner,
  Texture,
  type Renderer,
  TextureSource,
  type WebGLRenderer,
  type WebGPURenderer,
} from "pixi.js";

import { ColorMesh } from "./batchNodes";
import { PixiCanvasTextureStore } from "./canvasTextures";
import { clearColor, Compositor, type ViewOutput } from "./compositor";
import { DebugPicture } from "./debug";
import {
  openWebGL2,
  WebGLContextLost,
  type Drawable,
  type FrameScope,
  type OpenRenderer,
  type RendererOptions,
} from "./device";
import { activeDiagnostic, DiagnosticSession } from "./diagnostics";
import { glTimer, qualityCaps } from "./gpuCaps";
import { DrawList, place } from "./drawList";
import { attachGlobalUbo, detachGlobalUbo, GlobalUboController } from "./globalUbo";
import { createMaterialSync, shaderLoader } from "./materials";
import { isMiniGame } from "./miniGame";
import {
  resolveMultiViewBudget,
  type MultiViewBudget,
  type MultiViewBudgetMode,
} from "./multiViewBudget";
import { loadWebGPU, webGPUCode } from "./programs";
import {
  isPortraitTextureHandle,
  PrefabPortraitCache,
  type PrefabPortraitHandle,
  type PrefabPortraitOptions,
} from "./prefabPortrait";
import { ShadedSprite } from "./shadedSprites";
import type { CompiledPrefab, PrefabShape } from "@takten/scene/runtime";
import { forgetDrawCalls, SplitDividerOverlay } from "./splitDivider";
import { createSpriteSync } from "./sprites";
import { graphAttachmentBytes } from "./pool";
import { observeFramebuffers, GlFrameCounter, type FrameCounter } from "./stats";
import { checkTargetOrder } from "./targetOrder";
import { createTextureLoader, type TextureFilter } from "./textures";
import { uiBackdropBlurPipe } from "./uiBackdropBlur";
import { alignLogicalViewport } from "./viewport";
import type { SpatialFrame, SpatialOverlay } from "./three/frame";

declare const ENGINE_GRAPHICS3D: boolean | undefined;
declare const ENGINE_RENDER_DEBUG: boolean | undefined;
declare const ENGINE_WEBGPU: boolean | undefined;
declare const ENGINE_SPATIAL_AA: boolean | undefined;

export type PixiPlatform = Pick<
  Platform,
  | "name"
  | "clock"
  | "getCanvas"
  | "createWebGL2"
  | "webGPU"
  | "watchContext"
  | "getViewport"
  | "onResize"
  | "prepareAsset"
  | "loadImage"
  | "texturePath"
  | "compressedTexture"
  | "fetchText"
  | "fetchBytes"
  | "createCanvas"
> &
  Partial<Pick<Platform, "lifecycle">>;

export type { SpatialAA } from "@takten/render";

/** Trace toward the highest-priority shadow-casting directional light. */
export interface ContactShadows {
  /** Positive maximum ray length in metres. */
  readonly maxDistance: number;
  /** Positive view-space thickness of a visible occluder in metres. */
  readonly thickness: number;
}

/** Screen-space reflections of opaque geometry on glossy surfaces. */
export interface SpatialSSR {
  /** Perceptual roughness at which the reflection fully fades to the environment. Default 0.65. */
  readonly maxRoughness?: number;
  /** Upper bound for both receiver view depth and ray length in metres. Default 24. */
  readonly maxDistance?: number;
  /** View-space hit tolerance in metres. Default 0.15. */
  readonly thickness?: number;
}

/** Single-frame diffuse bounce from the visible opaque scene. */
export interface SpatialSSIL {
  /** Suppress the pass without discarding the other settings. Defaults to true. */
  readonly enabled?: boolean;
  /** Positive search radius in metres. Defaults to 2. */
  readonly radius?: number;
  /** Positive occluder thickness along the view axis in metres. Defaults to 0.2. */
  readonly thickness?: number;
  /** Nonnegative linear multiplier. Defaults to 1. Zero disables the pass. */
  readonly intensity?: number;
}

/** Auto-exposure bounds in stops and adaptation rates per second. */
export interface AutoExposure {
  readonly minEv: number;
  readonly maxEv: number;
  readonly speedUp: number;
  readonly speedDown: number;
  /** Bypass adaptation on this frame, e.g. after a camera cut. */
  readonly snap?: boolean;
}

export interface ColorGrade3D {
  /** A lut3d asset published by @takten/media/luts. */
  readonly lut: number;
  readonly intensity: number;
}

interface CommonOptions {
  /** Set false to target linear RGBA8 spatial views even on HDR-capable hardware. */
  readonly spatialHdr?: boolean;
  /** Meter each high-tier HDR view independently, before exposure and tone mapping. */
  readonly autoExposure?:
    AutoExposure | ((view: View3D, destination?: number) => AutoExposure | false);
  /** Apply triangular dither on 8-bit spatial display transfers. Disable for exact captures. */
  readonly deband?: boolean | ((view: View3D, destination?: number) => boolean);
  /** Grade straight linear display color after the camera curve. */
  readonly colorGrade?:
    ColorGrade3D | ((view: View3D, destination?: number) => ColorGrade3D | false);
  readonly residency?: Partial<import("@takten/graphics3d").ResidencyPolicy>;
  /** Keep 3D views pickable from their first display. Set false to skip pick snapshots
   * and automatic selection warmup. Spatial picks then report unavailable. Default true. */
  readonly spatialPicking?: boolean;
  /** Preserve premultiplied alpha when capturing a full-canvas view. */
  readonly transparent?: boolean;
  /** Default: `DEFAULT_LAYERS`. */
  readonly layers?: Layers;
  /** `nearest` for pixel art. Default `linear`. */
  readonly textureFilter?: TextureFilter;
  /** Upper limit for the device pixel ratio; phones at 3 cost twice the pixels of 2 for little. Default 2. */
  readonly maxPixelRatio?: number;
  /** 4x MSAA on the canvas. Default off, which phones need. */
  readonly antialias?: boolean;
  /** Default off. Auto skips hardware MSAA and uses FXAA on low, SMAA otherwise.
   * A selector receives the current camera and, for named targets, the output texture handle.
   * It must return the same choice for preparation, drawing and capture of the same view. */
  readonly aa?: SpatialAAPolicy;
  /** Optional opaque contact shadows on medium and high. A selector must agree across
   * preparation, rendering and capture for a view. Return false to skip a view. */
  readonly contactShadows?:
    ContactShadows | ((view: View3D, destination?: number) => ContactShadows | false);
  /** Optional high-tier HDR reflections. Return false to skip a camera or destination.
   * Preparation and drawing use the selector. Captures reuse the displayed settings. */
  readonly ssr?: SpatialSSR | ((view: View3D, destination?: number) => SpatialSSR | false);
  /** Optional high-tier indirect lighting. Select by camera and named destination. */
  readonly ssil?: SpatialSSIL | ((view: View3D, destination?: number) => SpatialSSIL | false);
  /** Multi-view split-screen GPU budget clamping policy. Default `"auto"`. */
  readonly multiViewBudget?: MultiViewBudgetMode;
}

interface WebGL2Options {
  /** Default: `webgl2`, which never asks the browser for WebGPU. */
  readonly backend?: "webgl2";
  /** Only with `backend: "webgpu"`. */
  readonly fallback?: never;
}

interface WebGPUOptions {
  /** Qualify resident particles, indirect drawing and lit fluid volumes before startup. */
  readonly particleCompute?: boolean;
  /** Every custom shader needs `wgsl` then. Where WebGPU does not work, building the renderer fails with `WebGPUError`. */
  readonly backend: "webgpu";
  /** Draws with WebGL2 instead where WebGPU does not work; `PixiRender.fallbackReason` says why. */
  readonly fallback?: "webgl2";
}

export type PixiRenderOptions = CommonOptions & (WebGL2Options | WebGPUOptions);

/** Everything a view needs when it does not cover the whole canvas. */
interface ViewSlot {
  /** Window onto the canvas; rendering to it clips to the viewport without a mask. */
  readonly target: Texture;
  readonly viewport: { x: number; y: number; width: number; height: number };
}

interface TargetFrame {
  target: TargetView;
  texture: RenderTexture;
  held: { age: number } | undefined;
}

/** What a sync module (sprites, text, shapes, particles, UI) gets to work with. */
export interface PixiSyncContext {
  readonly app: App;
  /** The World whose entities the sync mirrors, where that is not `app.world`: see `presentationContext`. */
  readonly world?: World;
  /** What a component draws goes through here. */
  readonly drawList: DrawList;
  /** One container per layer, in `Layers` order; world layers move with the camera, screen layers do not. */
  readonly layers: readonly Container[];
  /** The GPU texture of a loaded asset handle, or undefined while it is loading. */
  readonly textureOf: (handle: number) => Texture | undefined;
  /** Latest logical dimensions of a texture handle (reflecting pending live canvas resizes before GPU upload). */
  readonly textureSize?: (handle: number) => TextureSize | undefined;
  /** Monotonic upload/resize generation for live canvas handles (`0` for static textures). */
  readonly textureVersion?: (handle: number) => number;
  /** A loaded custom shader, see `Material`. */
  readonly shaderOf: (handle: number) => ShaderDef | undefined;
  /** Undefined while recovering a lost WebGPU device. */
  readonly renderer: () => Renderer | undefined;
}

/** The World whose entities a sync mirrors. */
export const worldOf = ({ app, world }: PixiSyncContext): World => world ?? app.world;

/**
 * The same, for a sync of the entities of `app.presentation`: it mirrors that World and draws into the layers and the
 * order of `context.drawList`.
 */
export function presentationContext(context: PixiSyncContext): PixiSyncContext {
  const { app, drawList, layers } = context;
  const world = app.presentation;
  return { ...context, world, drawList: new DrawList(app, layers, [], drawList, world) };
}

/** Mirrors some ECS components into Pixi objects once per frame, before drawing. */
export interface PixiSync {
  /** Stage queued uploads before the first picture without advancing the game. */
  prepareStartup?(signal: AbortSignal): Promise<void>;
  update(alpha: number): void;
  /** Flush shared resources once both worlds and the UI have submitted their visible work. */
  afterUpdate?(alpha: number): void;
  /** Re-syncs dependents when a live canvas texture changed structure/dimensions during this frame's upload. */
  onCanvasResize?(alpha: number): void;
  /** Resets non-Arena transient visuals (e.g. `AfterImages`) on timeline seek. */
  onTimelineSeek?(deltaSteps: number): void;
  /** Before the world layers of each view are drawn, render targets included: move what depends on the camera. */
  beforeView?(view: View): void;
  /** Whether it spreads work over frames and has some left, see `RenderApi.pending`. */
  pending?(): boolean;
  /** True when visible UI nodes require an offscreen scene target for Dual-Kawase backdrop blur. */
  needsBackdropTarget?(): boolean;
  dispose(): void;
}

export interface UiDiagnosticCounters {
  readonly uiSdfDraws: number;
  readonly uiTextDraws: number;
  readonly uiStencilMasks: number;
  readonly uiCanvasGroups: number;
  readonly uiBackdropBlurs: number;
  readonly uiBackdropBlurPasses: number;
  readonly uiPlacements: number;
  readonly uiSyncMs: number;
}

/** Sprites, particles and batched meshes have a `texture`, some sprites a `map`, meshes with a shader have resources, text has children. */
function reads(c: Container, texture: Texture): boolean {
  const { source } = texture;
  if ("texture" in c && (c.texture as Texture | null)?.source === source) return true;
  if (c instanceof ShadedSprite && c.map.source === source) return true;
  if (c instanceof Mesh && Object.values(c.shader?.resources ?? {}).includes(source)) return true;
  for (const child of c.children) {
    if (reads(child, texture)) return true;
  }
  return false;
}

function mapReader(node: Container, source: TextureSource): string | undefined {
  if (node instanceof ShadedSprite && node.map.source === source) return node.def?.name;
  if (node instanceof ColorMesh && node.shader?.resources.uMap === source)
    return node.customShaderDef?.name;
  for (const child of node.children) {
    if (!child.visible) continue;
    const name = mapReader(child, source);
    if (name) return name;
  }
  return undefined;
}

/** A clear or named target can finish a Pixi render before a later camera reads its images. */
function spatialCollectionScope(renderer: Renderer): FrameScope {
  const collect = new SystemRunner("postrender").add(renderer.gc);
  let depth = 0;
  let pending = false;
  // Pixi still schedules collection and checks whether it is due. Only group its postrender hook.
  renderer.runners.postrender.remove(renderer.gc).add({
    postrender() {
      if (depth) pending = true;
      else collect.emit();
    },
  });
  renderer.runners.destroy.add(collect);
  return {
    begin() {
      depth++;
    },
    end() {
      depth--;
      if (depth || !pending) return;
      pending = false;
      collect.emit();
    },
  };
}

/** Renderers on this page that are not destroyed: the editor has several. */
let alive = 0;

const IDENTITY_MATRIX: Readonly<Mat2d> = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };

export class PixiRender extends RenderBase {
  /** Why it draws with WebGL2 although WebGPU was asked for. */
  fallbackReason: string | undefined;
  private readonly stage = new Container();
  private readonly blank = new Container();
  /** World layers, rendered once per view. Screen layers live on `stage`. */
  private readonly world = new Container({ label: "world" });
  private readonly backdrop = new Container({ label: "backdrop" });
  private readonly backdropFill = new Sprite(Texture.WHITE);
  private readonly slots: ViewSlot[] = [];
  /** Made for the first shape: builds for players have none. */
  private debugPicture: DebugPicture | undefined;
  private readonly layerContainers: readonly Container[];
  private readonly targetWrites: TargetView[] = [];
  private readonly targetFrames: TargetFrame[] = [];
  private readonly targetReaders: Container[] = [];
  private readonly app: App;
  private readonly platform: PixiPlatform;
  private readonly wanted: PixiRenderOptions;
  private readonly antialias: boolean;
  private shaders: LoaderBinding<ShaderDef> | undefined;
  private readonly loadedShaders = new Set<ShaderDef>();
  private spatialFrame: SpatialFrame | undefined;
  override readonly spatial: SpatialRender;
  private compositor: Compositor | undefined;
  private framebuffers?: ReturnType<typeof observeFramebuffers>;
  private counter: FrameCounter | undefined;
  private readonly planarCosts: ViewCost[] = [];
  private textures: LoaderBinding<Texture> | undefined;
  private readonly pixiCanvases: PixiCanvasTextureStore;
  private readonly prefabPortraits: PrefabPortraitCache;
  private readonly globalUbo = new GlobalUboController();
  private readonly syncs: PixiSync[] = [];
  private readonly syncContext: PixiSyncContext;
  /** For the entities of `app.presentation`, made with the first sync that draws them. */
  private visualContext: PixiSyncContext | undefined;
  private readonly visualSyncs: PixiSync[] = [];
  private readonly multiViewBudgetMode: MultiViewBudgetMode;
  private mobile = false;
  private readsAstc: import("./astc").AstcSupport = false;
  private renderer: Renderer | undefined;
  private device: GPUDevice | undefined;
  particleCompute: import("./compute/runtime").ParticleCompute | undefined;
  /** Pure validation also serves generations whose dependencies finish loading after device loss. */
  particleComputeLayerIssue?: import("@takten/particles").ParticleComputeBackend["computeLayerIssue"];
  private restoreParticles?: ReturnType<import("./compute/runtime").ParticleCompute["suspend"]>;
  fluidVolumes?: Set<import("@takten/particles").FluidVolumeBinding>;
  volumeTextures?: Set<import("@takten/particles").VolumeTextureBinding>;
  private frameScope: FrameScope | undefined;
  private compile: OpenRenderer["compile"] | undefined;
  /** The canvas has given its WebGPU context and cannot give WebGL2 any more. */
  private canvasTaken = false;
  private deviceLosses = 0;
  private deviceGen = 0;
  private renderFrameSeq = 0;
  private opening = false;
  private drawing = false;
  private disposed = false;
  private sceneDestroyed = false;
  private stopSeekListener: (() => void) | undefined;
  private recoveryFiber: Fiber.Fiber<void, never> | undefined;
  private readonly openWebGPUOverride:
    ((options: RendererOptions) => Promise<OpenRenderer>) | undefined;
  private _lastUiDiagnostics: UiDiagnosticCounters | undefined;
  private backdropSlotTarget: Texture | undefined;
  private readonly backdropSlotViewport = { x: 0, y: 0, width: 0, height: 0 };
  private splitDividerOverlay: SplitDividerOverlay | undefined;

  static make(
    app: App,
    assets: AssetsApi,
    platform: PixiPlatform,
    layers: Layers,
    options: PixiRenderOptions,
    openWebGPUOverride?: (options: RendererOptions) => Promise<OpenRenderer>,
    graphics3D = false,
  ): Effect.Effect<PixiRender, WebGL2Error | WebGPUError, Scope.Scope> {
    return Effect.gen(function* () {
      const render = new PixiRender(app, platform, layers, options, openWebGPUOverride, graphics3D);
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          const fiber = render.takeRecoveryFiber();
          const closing = render.dispose();
          if (closing) yield* Effect.promise(() => closing);
          if (fiber) yield* Fiber.interrupt(fiber);
        }),
      );
      yield* Effect.addFinalizer(() => Effect.sync(() => render.disposeFeatures()));
      if (graphics3D) {
        if (typeof ENGINE_GRAPHICS3D !== "undefined" && !ENGINE_GRAPHICS3D) {
          throw new Error("[render-pixi] graphics3D() was excluded by this build");
        }
        if (typeof ENGINE_GRAPHICS3D === "undefined" || ENGINE_GRAPHICS3D) {
          const { SpatialFrame } = yield* Effect.promise(() => import("./three/frame"));
          render.spatialFrame = new SpatialFrame(
            app,
            assets,
            platform,
            render.syncContext.textureOf,
            (entity, of) => render.isEntityVisible(entity, of),
            options,
            render.syncContext.shaderOf,
          );
        }
      }
      yield* render.openAndUse();
      const filter = options.textureFilter ?? "linear";
      const textureLoader = yield* createTextureLoader(
        platform,
        filter,
        () => render.readsAstc,
        options.backend === "webgpu",
        render.spatialFrame,
      );
      render.bindLoaders(assets, textureLoader);
      render.addSync(createSpriteSync, { presentation: true });
      render.addSync(createMaterialSync, { presentation: true });
      yield* listenScoped(platform.onResize, (v: Viewport) =>
        render.resize(v.width, v.height, v.devicePixelRatio),
      );
      return render;
    });
  }

  private constructor(
    app: App,
    platform: PixiPlatform,
    layers: Layers,
    options: PixiRenderOptions,
    openWebGPUOverride?: (options: RendererOptions) => Promise<OpenRenderer>,
    graphics3D = false,
  ) {
    const viewport = platform.getViewport();
    super(
      layers,
      { width: viewport.width, height: viewport.height, pixelRatio: viewport.devicePixelRatio },
      options.maxPixelRatio ?? 2,
    );
    this.ledger.tracking = false;
    this.openWebGPUOverride = openWebGPUOverride;
    this.spatial = graphics3D
      ? {
          kind: "rendered",
          warmupView: (view, destination) =>
            this.prepareRenderer(undefined, "current", { view, destination }).pipe(
              Effect.flatMap((report) =>
                report
                  ? Effect.succeed(report)
                  : Effect.fail(
                      new PlatformError({
                        detail: "[render-pixi] camera " + view.camera + " warmup invalidated",
                      }),
                    ),
              ),
            ),
          model: (handle) => this.spatialFrame?.model(handle),
          modelSurface: (world, entity, options) => {
            if (!this.spatialFrame) throw new Error("[render-pixi] spatial renderer unavailable");
            return this.spatialFrame.modelSurface(world, entity, options);
          },
          bindUniforms: (owner, shader) => {
            if (!this.spatialFrame) throw new Error("[render-pixi] spatial renderer unavailable");
            return this.spatialFrame.materials.bind(owner, shader);
          },
          inspectDeblocking: (inspection) => this.spatialFrame?.inspectDeblocking(inspection),
          resolution: (ref, policy) => this.spatialFrame?.resolution(ref, policy),
          setCutaway: (...args) => this.spatialFrame?.cutaways.set(...args),
          pick: (view, x, y) =>
            this.spatialFrame?.pick(view, x, y) ??
            Promise.resolve({ kind: "unavailable", reason: "renderer closed" }),
        }
      : { kind: "disabled" };
    this.multiViewBudgetMode = options.multiViewBudget ?? "auto";
    this.app = app;
    this.platform = platform;
    this.pixiCanvases = new PixiCanvasTextureStore((w, h) => platform.createCanvas(w, h));
    this.wanted = options;
    this.antialias = options.antialias ?? false;
    this.backdrop.addChild(this.backdropFill);
    const containers = layers.defs.map((def) => {
      const world = def.space === "world";
      // As render groups, layers can be shown and hidden per view without rebuilding the others' draw calls.
      const layer = new Container({
        label: def.name,
        sortableChildren: true,
        isRenderGroup: world,
      });
      (world ? this.world : this.stage).addChild(layer);
      return layer;
    });
    this.layerContainers = containers;
    this.syncContext = {
      app,
      drawList: new DrawList(app, containers, layers.defs),
      layers: containers,
      textureOf: (h) => {
        if (isPortraitTextureHandle(h)) {
          return this.prefabPortraits.textureOf(h);
        }
        if (isCanvasTextureHandle(h)) {
          const live = this.pixiCanvases.get(h);
          if (!live) return undefined;
          return this.drawing && !this.pixiCanvases.isUploaded(h, this.renderer?.uid)
            ? undefined
            : live;
        }
        return this.textures?.get(h);
      },
      textureSize: (h) => this.textureSize(h),
      textureVersion: (h) =>
        isPortraitTextureHandle(h)
          ? this.prefabPortraits.versionOf(h)
          : this.pixiCanvases.versionOf(h),
      shaderOf: (h) => this.shaderOf(h),
      renderer: () => this.renderer,
    };
    this.prefabPortraits = new PrefabPortraitCache({
      renderer: () => this.renderer,
      isDisposed: () => this.disposed,
      isDrawing: () => this.drawing,
      textureOf: this.syncContext.textureOf,
      textureSize: this.syncContext.textureSize,
      textureVersion: this.syncContext.textureVersion,
      shaderOf: this.syncContext.shaderOf,
      layers,
      app,
      assetStatus: (h) => app.tryGet(Assets)?.status(h),
      defaultScaleMode: options.textureFilter ?? "linear",
    });
    this.stopSeekListener = app.onTimelineSeek((deltaSteps) => {
      if (deltaSteps !== 1 || app.executionPhase !== "stepping_once") {
        this.targetSamples.clear();
        this.spatialFrame?.invalidate();
      }
      for (const sync of this.syncs) sync.onTimelineSeek?.(deltaSteps);
      for (const sync of this.visualSyncs) sync.onTimelineSeek?.(deltaSteps);
    });
  }

  private bindLoaders(
    assets: AssetsApi,
    textureLoader: AssetLoader<Texture, DownloadError | PlatformError | Error>,
  ): void {
    this.textures = assets.setLoader("texture", textureLoader);
    this.shaders = assets.setLoader("shader", shaderLoader(this.platform, this.loadedShaders));
  }

  protected override onCanvasTextureCreate(desc: CanvasTextureDescriptor): void {
    const useShared = desc.sharedCanvas ?? isMiniGame(this.platform.name);
    this.pixiCanvases.create(
      desc.handle,
      desc.canvas,
      desc.width,
      desc.height,
      desc.pixelRatio,
      desc.scaleMode,
      useShared,
    );
  }

  protected override onCanvasTextureUpload(desc: CanvasTextureDescriptor): boolean {
    if (!this.renderer) return false;
    return this.pixiCanvases.upload(desc.handle, desc, this.renderer);
  }

  protected override onCanvasTextureDispose(desc: CanvasTextureDescriptor): void {
    this.pixiCanvases.dispose(desc.handle);
  }

  private readonly preparing = new Set<(detail: string) => void>();
  private detachPreparationLoss?: () => void;
  private cancelPreparations(detail: string) {
    // Resuming a waiter can synchronously register a request for the next generation.
    const pending = Array.from(this.preparing);
    for (const invalidate of pending) invalidate(detail);
  }
  private profileRevision = 0;
  override setQuality(tier: QualityTier | "auto"): void {
    const before = this.quality;
    super.setQuality(tier);
    if (before !== this.quality) {
      this.profileRevision++;
      this.cancelPreparations("Render quality changed");
    }
    this.syncBudgetSize();
  }

  override setViews(views: readonly View[], targetViews: readonly TargetView[] = []): void {
    super.setViews(views, targetViews);
    this.syncBudgetSize();
  }

  protected override resizeSurface(width: number, height: number): void {
    const budget = this.currentBudget(width, height);
    const prior = this.size;
    super.resizeSurface(width, height, budget.effectivePixelRatio);
    if (
      prior.width !== width ||
      prior.height !== height ||
      prior.pixelRatio !== this.size.pixelRatio
    ) {
      this.compositor?.targetPool.resized();
      if (this.spatialFrame) {
        this.targetSamples.clear();
        this.spatialFrame.invalidate();
      }
    }
    this.applySize();
  }

  get pixiRenderer(): Renderer | undefined {
    return this.renderer;
  }

  /** Editor helpers belong to the viewport and are detached when it closes. */
  setSpatialOverlay(overlay: SpatialOverlay | undefined): void {
    if (this.spatialFrame) this.spatialFrame.overlay = overlay;
  }

  /** Attach an independent inspector without replacing the viewport's own helpers. */
  addSpatialOverlay(overlay: SpatialOverlay): () => void {
    const frame = this.spatialFrame;
    if (!frame) throw new Error("[render-pixi] spatial rendering is disabled");
    frame.inspectors.add(overlay);
    return () => frame.inspectors.delete(overlay);
  }

  /** Top-down RGBA8 diagnostic of a displayed ID pass. RGB encodes world and slot, not a live entity. */
  readSpatialIds(view: View3D, destination?: number) {
    if ((typeof ENGINE_RENDER_DEBUG === "undefined" || ENGINE_RENDER_DEBUG) && this.spatialFrame)
      return this.spatialFrame.readIds(view, destination);
    throw new Error("[render-pixi] spatial diagnostics are disabled");
  }

  get multiViewBudget(): MultiViewBudget {
    return this.currentBudget();
  }

  textureSize(handle: number): TextureSize | undefined {
    if (isPortraitTextureHandle(handle)) {
      return this.prefabPortraits.textureSize(handle);
    }
    if (isCanvasTextureHandle(handle)) {
      return this.canvasTextures.sizeOf(handle);
    }
    const texture = this.textures?.get(handle);
    return texture && { width: texture.width, height: texture.height };
  }

  get prefabPortraitCache(): PrefabPortraitCache {
    return this.prefabPortraits;
  }

  /** Renders or acquires a ref-counted offscreen portrait texture for a compiled prefab. */
  acquirePrefabPortrait<TShape = PrefabShape>(
    options: PrefabPortraitOptions<TShape>,
  ): PrefabPortraitHandle {
    return this.prefabPortraits.acquire(options);
  }

  /** Convenience alias for `acquirePrefabPortrait`. */
  renderPrefabPortrait<TShape = PrefabShape>(
    options: PrefabPortraitOptions<TShape>,
  ): PrefabPortraitHandle {
    return this.prefabPortraits.acquire(options);
  }

  invalidatePrefabPortrait(keyOrHandle: string | number): boolean {
    return typeof keyOrHandle === "number"
      ? this.prefabPortraits.invalidateHandle(keyOrHandle)
      : this.prefabPortraits.invalidate(keyOrHandle);
  }

  invalidatePrefabPortraitsFor(prefabOrFile: string | CompiledPrefab): number {
    return this.prefabPortraits.invalidateByPrefab(prefabOrFile);
  }

  private get contextLost(): boolean {
    if (this.spatialFrame) return !this.spatialFrame.available;
    const renderer = this.renderer;
    return renderer?.name === "webgl" && (renderer as WebGLRenderer).context.isLost;
  }

  screenshot(): Effect.Effect<string, PlatformError> {
    return Effect.suspend(() => {
      if (!this.renderer || this.disposed || this.contextLost) {
        return Effect.fail(
          new PlatformError({
            detail: "[render-pixi] frame unavailable during recovery or after disposal",
          }),
        );
      }
      if (this.spatialFrame && !this.spatialFrame.canCapture) {
        return Effect.fail(
          new PlatformError({
            detail:
              "[render-pixi] spatial frame unavailable: draw a complete frame at the requested step after loading or recovery",
          }),
        );
      }
      const canvas = this.platform.getCanvas();
      if (!canvas.toDataURL) {
        return Effect.fail(
          new PlatformError({ detail: "[render-pixi] this canvas cannot export a PNG" }),
        );
      }
      // The drawing buffer is only readable in the same task that drew it.
      const scope = this.spatialFrame && this.frameScope;
      scope?.begin();
      try {
        this.draw(true);
        if (!this.contextLost) return Effect.succeed(canvas.toDataURL("image/png"));
      } catch (cause) {
        if (!(cause instanceof WebGLContextLost)) throw cause;
      } finally {
        scope?.end();
      }
      this.spatialFrame?.invalidate();
      return Effect.fail(
        new PlatformError({ detail: "[render-pixi] frame unavailable during context loss" }),
      );
    });
  }

  /**
   * Adds a module that mirrors components into Pixi objects every frame (text, shapes, particles, UI).
   * Feature plugins call this from their own render-pixi plugin instead of editing this class.
   */
  addSync(
    create: (ctx: PixiSyncContext) => PixiSync,
    /** `presentation`: it mirrors entities, so it does the same for those of `app.presentation`. */
    options: { readonly presentation?: boolean } = {},
  ): void {
    this.syncs.push(create(this.syncContext));
    if (options.presentation && this.app.hasPresentation) {
      this.visualContext ??= presentationContext(this.syncContext);
      this.visualSyncs.push(create(this.visualContext));
    }
  }

  protected override prepareVariants(
    request: VariantRequest,
    onProgress?: (fraction: number) => void,
  ): Preparation<readonly RenderProof[]> {
    const subject = request.variants.map((variant) => variant.id).join(", ") || "render";
    return prepareScoped(
      subject,
      Effect.gen({ self: this }, function* () {
        const frame = this.spatialFrame;
        const { backend, deviceGeneration, quality: tier, profileRevision } = this;
        if (!frame || !frame.available || backend === "none" || !request.variants.length)
          return yield* new PreparationFailure({
            subject,
            reason: "capability",
            detail: "A declared variant and an active spatial device are required",
          });
        const current = () =>
          !this.disposed &&
          !this.contextLost &&
          this.spatialFrame === frame &&
          frame.available &&
          this.deviceGeneration === deviceGeneration &&
          this.profileRevision === profileRevision &&
          this.quality === tier;
        const scope = yield* Effect.scope;
        let invalidReason: string | undefined;
        const invalidation = yield* Deferred.make<string>();
        const invalidate = (detail: string) => {
          if (invalidReason !== undefined) return;
          invalidReason = detail;
          Deferred.doneUnsafe(invalidation, Effect.succeed(detail));
        };
        const invalidated = Deferred.await(invalidation).pipe(
          Effect.flatMap((detail) =>
            Effect.fail(new PreparationFailure({ subject, reason: "invalidated", detail })),
          ),
        );
        const prepare = Effect.gen({ self: this }, function* () {
          const proofs: RenderProof[] = [];
          const sources: Prepared<readonly number[]>[] = [];
          for (const variant of request.variants) {
            const location = `${backend} ${variant.path} ${variant.passes.join("/")}`;
            if (!current())
              return yield* new PreparationFailure({
                subject,
                reason: "invalidated",
                detail: "Device or quality changed",
              });
            const plan = yield* Effect.try({
              try: () => frame.variantPlan(variant, tier),
              catch: (cause) =>
                new PreparationFailure({
                  subject: variant.id,
                  reason: "capability",
                  detail: location + ": " + String(cause),
                  cause,
                }),
            });
            const { roots, samples, particle, material } = plan;
            const source = yield* this.app
              .get(Assets)
              .prefetch({
                id: variant.id,
                revision: variant.revision,
                priority: "preparation",
                roots,
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new PreparationFailure({
                      subject: variant.id,
                      reason: cause._tag === "PreparationFailure" ? cause.reason : "execution",
                      detail: location + ": " + cause.message,
                      cause,
                    }),
                ),
              );
            sources.push(source);
            const state = source.inspect();
            if (state.kind !== "ready")
              return yield* new PreparationFailure({
                subject: variant.id,
                reason: "invalidated",
                detail: state.reason,
              });
            for (const [index, root] of roots.entries()) {
              if (root.asset !== "texture") continue;
              const texture = this.syncContext.textureOf(state.evidence[index]!);
              if (!texture)
                return yield* new PreparationFailure({
                  subject: variant.id,
                  reason: "invalidated",
                  detail: root.path + " was released",
                });
              const image = texture.source;
              const revoke = () => invalidate(root.path + ": texture storage changed");
              yield* Effect.acquireRelease(
                Effect.sync(() =>
                  image.on("unload", revoke).on("update", revoke).on("styleChange", revoke),
                ),
                () =>
                  Effect.sync(() =>
                    image.off("unload", revoke).off("update", revoke).off("styleChange", revoke),
                  ),
              );
            }
            let releasePass: (() => void) | undefined;
            yield* Effect.addFinalizer(() => Effect.sync(() => releasePass?.()));
            const valid = () =>
              current() &&
              invalidReason === undefined &&
              scope.state._tag !== "Closed" &&
              source.inspect().kind === "ready";
            yield* Effect.tryPromise({
              try: () =>
                plan.prepare(
                  state.evidence,
                  valid,
                  (release) => {
                    releasePass = release;
                  },
                  this.device,
                ),
              catch: (cause) =>
                new PreparationFailure({
                  subject: variant.id,
                  reason: !valid()
                    ? "invalidated"
                    : cause instanceof AssetCapacityError
                      ? "capacity"
                      : "execution",
                  detail: location + ": " + String(cause),
                  cause,
                }),
            });
            const { id, kind, path, revision, passes, scene, projection = "perspective" } = variant;
            proofs.push({
              id,
              kind,
              path,
              revision,
              passes,
              scene,
              projection,
              backend,
              deviceGeneration,
              tier,
              samples,
              particle,
              material,
            });
            onProgress?.(proofs.length / request.variants.length);
          }
          return prepared(proofs, () => {
            if (scope.state._tag === "Closed") return "scope closed";
            if (!current()) return "device or quality changed";
            if (invalidReason !== undefined) return invalidReason;
            for (const source of sources) {
              const state = source.inspect();
              if (state.kind === "invalidated") return state.reason;
            }
            return undefined;
          });
        });
        // A generation change also detaches a request waiting for a shared asset.
        return yield* Effect.acquireUseRelease(
          Effect.sync(() => this.preparing.add(invalidate)),
          () => Effect.raceFirst(prepare, invalidated),
          (_, exit) =>
            Effect.sync(() => {
              this.preparing.delete(invalidate);
              if (Exit.isFailure(exit)) invalidReason ??= "preparation cancelled";
            }),
        );
      }),
    );
  }

  protected override prepareCurrent(
    onProgress: ((fraction: number) => void) | undefined,
    phase: "startup" | "current",
  ): Effect.Effect<void, PlatformError> {
    return Effect.asVoid(this.prepareRenderer(onProgress, phase));
  }

  private prepareRenderer(
    onProgress: ((fraction: number) => void) | undefined,
    phase: "startup" | "current",
    selected?: { view: View3D; destination?: number },
  ): Effect.Effect<SpatialWarmupReport | void, PlatformError> {
    return Effect.suspend<SpatialWarmupReport | void, PlatformError, never>(() => {
      const { compositor, compile } = this;
      // Without a renderer there is a new device on its way, and then frames wait as they do without this.
      if (!compositor || !compile || this.contextLost) return Effect.void;
      this.syncGlobalUbo();
      // The app can be disposed and the device lost between two of them.
      const current = () => this.compositor === compositor && !this.disposed && !this.contextLost;
      const compileIfUsed = (what: Drawable, signal: AbortSignal) => {
        const active = () => current() && !signal.aborted;
        return active() ? compile(what, active) : Promise.resolve();
      };
      const prepare = (what: Drawable) => {
        if ((typeof ENGINE_WEBGPU === "undefined" || ENGINE_WEBGPU) && this.device)
          return Effect.promise((signal) => compileIfUsed(what, signal));
        return current() ? Effect.promise(() => compile(what, current)) : Effect.void;
      };
      const frame = this.spatialFrame;
      if (!frame) return compositor.prepare(prepare, this.loadedShaders, this.quality, onProgress);
      return Effect.gen({ self: this }, function* () {
        yield* compositor.prepare(
          prepare,
          this.loadedShaders,
          this.quality,
          (n) => onProgress?.(n / 2),
          selected,
        );
        if (!current()) return;
        return yield* Effect.tryPromise({
          try: async (signal) => {
            if (phase === "startup") {
              for (const sync of this.syncs) {
                if (!sync.prepareStartup) continue;
                await sync.prepareStartup(signal);
                if (!current() || signal.aborted) return;
              }
            }
            return frame.prepare(
              this.size,
              this.quality,
              signal,
              (n) => onProgress?.((1 + n) / 2),
              this.device,
              phase,
              (typeof ENGINE_SPATIAL_AA === "undefined" || ENGINE_SPATIAL_AA) && compositor.filter
                ? (view, destination, samples) =>
                    compositor.filter!.prepare(
                      view,
                      destination,
                      this.quality,
                      samples,
                      this.syncs.some((sync) => !!sync.needsBackdropTarget) ||
                        this.visualSyncs.some((sync) => !!sync.needsBackdropTarget),
                      signal,
                      compileIfUsed,
                    )
                : undefined,
              selected,
            );
          },
          catch: (cause) =>
            new PlatformError({
              detail: `[render-pixi] ${this.backend} preparation: ${String(cause)}`,
              cause,
            }),
        });
      });
    });
  }

  override get pending(): boolean {
    return (
      this.spatialFrame?.pending ||
      this.syncs.some((sync) => sync.pending?.() === true) ||
      this.visualSyncs.some((sync) => sync.pending?.() === true)
    );
  }

  override drawnParts(): readonly DrawnPart[] {
    return this.syncContext.drawList.drawnParts();
  }

  visitDrawnSprites(visit: (sprite: DrawnSprite) => boolean) {
    this.syncContext.drawList.visitDrawnSprites(visit);
  }

  override drawnPartsOf(entity: EntityId): readonly DrawnPart[] {
    return this.syncContext.drawList.drawnPartsOf(entity);
  }

  get lastUiDiagnostics(): UiDiagnosticCounters | undefined {
    return this._lastUiDiagnostics;
  }

  /** Includes on-demand passes such as ID readback after the last measured frame. */
  get compilationCount(): number | undefined {
    return this.counter?.compilationCount;
  }

  override get gpuTimingSupported(): boolean {
    if (this.counter) return this.counter.supportsGpuTiming;
    if (this.renderer?.name === "webgl")
      return !this.contextLost && !!glTimer((this.renderer as WebGLRenderer).gl);
    return Boolean(this.device?.features?.has?.("timestamp-query"));
  }

  protected override cancelGpuTimingQuery(frame: number): void {
    this.counter?.cancelTimestamp?.(frame);
    this.releaseIdleCounter();
  }

  protected override cancelAllGpuTimingQueries(): void {
    this.stopCounter();
  }

  /** `seconds` is the real time since the last frame. */
  frame(alpha: number, seconds: number): void {
    const frameSeq = this.renderFrameSeq++;
    this.beginRenderFrameMetrics(frameSeq, this.app);
    if (!this.disposed && this.renderer && !this.contextLost) {
      const capture = this.consumeDiagnosticRequest();
      this.counter?.pollTimestamps?.();
      // Nobody has seen the debug shapes of frames before this.
      this.debug.age(seconds);
      const measuring = this.collecting || !!capture || this.ledger.hasTraceListeners;
      if (measuring && !this.ledger.tracking) {
        this.ledger.tracking = true;
        this.framebuffers?.backfill();
        this.compositor?.targetPool.backfill();
        this.spatialFrame?.backfillResources();
      }
      this.ledger.tracking = measuring;
      this.planarCosts.length = 0;
      if (measuring) {
        this.counter ??= this.createCounter(this.renderer);
        this.counter.reset();
      } else this.releaseIdleCounter();
      const gen = this.deviceGeneration;
      const session = capture
        ? new DiagnosticSession(this.renderer, this.counter, {
            ...capture,
            deviceGeneration: gen,
            physicalIdOf: (src) => this.compositor?.targetPool.physicalIdOf(src),
            ledger: this.ledger,
          })
        : undefined;
      const { frameScope } = this;
      try {
        if (capture) this.counter?.beginTimestamps?.();
        frameScope?.begin();
        try {
          this.drawFrame(alpha, seconds);
          if (this.spatialFrame && !this.spatialFrame.available)
            throw new WebGLContextLost("WebGL2 context lost before frame publication");
          if (capture) this.counter?.finishTimestamps?.();
        } finally {
          frameScope?.end();
        }
        this.compositor?.endFrame();
        if (this.size.width > 0 && this.size.height > 0) {
          this.spatialFrame?.complete();
          this.publishCanvas();
        }
        const frameResources = measuring
          ? this.ledger.snapshot([...(this.spatialFrame?.viewCosts() ?? []), ...this.planarCosts])
          : undefined;
        this.setLastFrameResources(frameResources);
        if (session && frameResources && capture?.active) {
          const diagStats = emptyStats();
          this.counter?.write(diagStats, this.syncContext.drawList);
          if (this.collecting) Object.assign(this.stats, diagStats);
          const spatial = this.spatialFrame?.measure();
          const gpuSupported = this.gpuTimingSupported;
          // Visibility counters can share the frame sample even without timestamp queries.
          const pending = gpuSupported || !!this.counter?.hasOcclusionResults;
          const diagnostic = session.finish(this.backend, this.quality, diagStats, {
            resources: frameResources,
            gpuUnavailable: pending ? "pending" : "unsupported",
          });
          this._lastUiDiagnostics = {
            uiSdfDraws: session.uiSdfDraws,
            uiTextDraws: session.uiTextDraws,
            uiStencilMasks: session.uiStencilMasks,
            uiCanvasGroups: session.uiCanvasGroups,
            uiBackdropBlurs: session.uiBackdropBlurs,
            uiBackdropBlurPasses: session.uiBackdropBlurPasses,
            uiPlacements: session.uiPlacements,
            uiSyncMs: session.uiSyncMs,
          };
          const report = {
            ...diagnostic,
            frame: frameSeq,
            step: this.app.stepIndex,
            ...(spatial && { spatial }),
          };
          this.gpuTimings.beginFrame(frameSeq, gen, pending, report);
          if (capture.active)
            this.counter?.readTimestamps?.(
              session.passes,
              session.passTimestampRanges,
              (result) => {
                this.gpuTimings.complete(frameSeq, gen, result);
                this.releaseIdleCounter();
              },
              frameSeq,
            );
          this.setFrameDiagnostic(report);
        } else if (this.collecting) {
          this.counter?.write(this.stats, this.syncContext.drawList);
        }
      } catch (cause) {
        const lost = cause instanceof WebGLContextLost;
        if (capture)
          this.gpuTimings.complete(frameSeq, gen, { unavailable: lost ? "loss" : "interrupted" });
        if (!lost) throw cause;
        this.spatialFrame?.invalidate();
      } finally {
        this.spatialFrame?.discard();
        session?.dispose();
        if (capture) this.counter?.disarmTimestamps?.();
        this.releaseIdleCounter();
        this.ledger.tracking = this.collecting || this.ledger.hasTraceListeners;
      }
      if (session?.inspectLighting && session.lighting?.pixel && !this.contextLost)
        session.inspectLighting();
    }
    this.debug.clear();
  }

  private syncGlobalUbo(): void {
    this.globalUbo.sync(
      this.globalShaderParams,
      this.globalParamsBuffer,
      this.globalShaderParamsVersion,
      this.renderer?.gc?.now,
    );
  }

  private drawFrame(alpha: number, seconds: number): void {
    const { drawList } = this.syncContext;
    this.syncBudgetSize();
    this.syncGlobalUbo();
    this.canvasTextures.beginFrame();
    if (this.spatialFrame?.resetTimelineIfChanged()) this.targetSamples.clear();
    this.planTargets();
    drawList.begin(alpha, this.targetWrites);
    this.visualContext?.drawList.begin(alpha);
    for (const sync of this.syncs) sync.update(alpha);
    for (const sync of this.visualSyncs) sync.update(alpha);
    drawList.finish();
    const { shapes } = this.debug;
    if (shapes.length > 0) this.debugPicture ??= new DebugPicture(this.platform);
    this.debugPicture?.update(shapes);
    this.compositor?.update(alpha, this.quality);
    this.spatialFrame?.begin(
      alpha,
      seconds,
      this.quality,
      this.views,
      this.targetViews,
      this.targetWrites,
    );
    if (this.targetViews.length) {
      checkTargetOrder(
        this.targetViews,
        (view) => this.targetReads(view),
        (view, handle) => {
          if (view.kind === "3d") return this.spatialFrame?.materialReader(view, handle);
          const texture = this.textures?.get(handle);
          if (!texture) return;
          for (const node of this.planarReaders(view, texture)) {
            const reader = mapReader(node, texture.source);
            if (reader) return `${reader} (planar material, map)`;
          }
          return undefined;
        },
      );
    }
    if (this.canvasTextures.count > 0) {
      this.pixiCanvases.beginSync();
      this.markVisibleCanvasTextures();
      this.canvasTextures.syncFrame(seconds * 1000, true);
      if (this.pixiCanvases.consumeStructureChanged()) {
        for (const sync of this.syncs) sync.onCanvasResize?.(alpha);
        for (const sync of this.visualSyncs) sync.onCanvasResize?.(alpha);
      }
    }
    for (const sync of this.syncs) sync.afterUpdate?.(alpha);
    for (const sync of this.visualSyncs) sync.afterUpdate?.(alpha);
    const rendererUid = this.renderer?.uid;
    const hiddenUnuploaded = this.pixiCanvases.hasUnuploaded(rendererUid)
      ? this.collectUnuploadedNodes(rendererUid)
      : undefined;
    if (hiddenUnuploaded) {
      for (const c of hiddenUnuploaded) c.visible = false;
    }
    this.drawing = true;
    try {
      this.drawTargets();
      this.draw();
    } finally {
      this.drawing = false;
      this.compositor?.releaseBorrowedTargets();
      if (hiddenUnuploaded) {
        for (const c of hiddenUnuploaded) c.visible = true;
      }
    }
  }

  private collectUnuploadedNodes(rendererUid?: number): Container[] {
    const hidden: Container[] = [];
    const usesUnuploadedSource = (source: TextureSource | null | undefined): boolean => {
      const handle = this.pixiCanvases.handleOfSource(source);
      return handle !== undefined && !this.pixiCanvases.isUploaded(handle, rendererUid);
    };
    const visit = (c: Container): void => {
      if (!c.visible) return;
      if ("texture" in c && usesUnuploadedSource((c.texture as Texture | null)?.source)) {
        hidden.push(c);
        return;
      }
      if (c instanceof Mesh && c.shader) {
        for (const res of Object.values(c.shader.resources)) {
          if (
            res &&
            typeof res === "object" &&
            (res as { _resourceType?: string })._resourceType === "textureSource" &&
            usesUnuploadedSource(res as TextureSource)
          ) {
            hidden.push(c);
            return;
          }
        }
      }
      for (const child of c.children) visit(child);
    };
    for (const layer of this.layerContainers) {
      for (const child of layer.children) visit(child);
    }
    return hidden;
  }

  private markVisibleCanvasTextures(): void {
    const canvasVisible = this.size.width > 0 && this.size.height > 0;
    const activeViews: View[] = canvasVisible
      ? this.views.filter((v) => v.viewport.width > 0 && v.viewport.height > 0)
      : [];
    for (const target of this.targetWrites) activeViews.push(target.view);

    const touchSource = (source: TextureSource | null | undefined): void => {
      const handle = this.pixiCanvases.handleOfSource(source);
      if (handle !== undefined) this.canvasTextures.touch(handle);
    };

    const visitNode = (c: Container): void => {
      if (!c.visible || !c.renderable || c.alpha <= 0) return;
      if (c.scale.x === 0 || c.scale.y === 0) return;
      if ("cut" in c) {
        for (
          let w = (c as { cut?: { width: number; height: number; outer?: unknown } }).cut;
          w;
          w = w.outer as typeof w
        ) {
          if (w.width <= 0 || w.height <= 0) return;
        }
      }
      if ("texture" in c) touchSource((c.texture as Texture | null)?.source);
      if (c instanceof ShadedSprite) touchSource(c.map.source);
      if (c instanceof Mesh && c.shader) {
        for (const res of Object.values(c.shader.resources)) {
          if (res && typeof res === "object" && "_resourceType" in res) {
            if ((res as { _resourceType?: string })._resourceType === "textureSource") {
              touchSource(res as TextureSource);
            }
          }
        }
      }
      for (const child of c.children) visitNode(child);
    };

    this.layers.defs.forEach((def, index) => {
      const shown =
        def.space === "screen"
          ? canvasVisible
          : activeViews.some((view) => view.kind === "2d" && showsLayer(view, index));
      if (!shown) return;
      const container = this.layerContainers[index];
      if (container) {
        for (const child of container.children) visitNode(child);
      }
    });

    for (const view of activeViews) {
      if (view.kind === "3d" && this.spatialFrame) {
        for (const handle of this.spatialFrame.reads(view)) this.canvasTextures.touch(handle);
      }
      for (const pass of postChain(
        worldOfCamera(view, this.app.world),
        view.camera,
        this.quality,
      )) {
        if (pass.kind === "shader" && this.shaderOf(pass.shader) !== undefined && pass.map !== 0) {
          this.canvasTextures.touch(pass.map);
        } else if (pass.kind === "color" && pass.lut !== 0 && pass.lutStrength > 0) {
          this.canvasTextures.touch(pass.lut);
        }
      }
    }
  }

  private releaseIdleCounter(): void {
    if (
      !this.collecting &&
      !this.ledger.hasTraceListeners &&
      this.counter &&
      !this.counter.hasPendingTimestamps
    )
      this.stopCounter();
  }

  private stopCounter(): void {
    const counter = this.counter;
    this.counter = undefined;
    counter?.stop();
  }

  private createCounter(renderer: Renderer): FrameCounter {
    const gpu = renderer.name === "webgpu" ? webGPUCode() : undefined;
    return gpu
      ? new gpu.GpuFrameCounter(renderer as WebGPURenderer)
      : new GlFrameCounter(renderer as WebGLRenderer);
  }

  /** Not a reason to fall back: the game is wrong, and would only show it where WebGPU works. */
  private shaderOf(handle: number): ShaderDef | undefined {
    const def = this.shaders?.get(handle);
    if (def && def.wgsl === undefined && this.wanted.backend === "webgpu") {
      throw new Error(
        `[render-pixi] shader "${def.name}" has no wgsl, which every shader needs with backend: "webgpu"`,
      );
    }
    return def;
  }

  private openAndUse(): Effect.Effect<void, WebGL2Error | WebGPUError> {
    return Effect.uninterruptibleMask((restore) =>
      Effect.gen({ self: this }, function* () {
        this.opening = true;
        const exit = yield* Effect.exit(restore(this.open()));
        this.opening = false;
        if (Exit.isFailure(exit)) {
          if (this.disposed) this.destroyScene();
          return yield* Exit.failCause(exit.cause);
        }
        const opened = exit.value;
        if (this.disposed) {
          yield* Effect.promise(() => this.closeOpened(opened));
          this.destroyScene();
        } else {
          this.renderer = opened.renderer;
          this.device = opened.device;
          this.use(opened);
        }
      }),
    );
  }

  private open(): Effect.Effect<OpenRenderer, WebGL2Error | WebGPUError> {
    const { platform, antialias, wanted } = this;
    const options = {
      platform,
      antialias,
      ...this.size,
      graphics3D: !!this.spatialFrame,
      transparent: !!wanted.transparent,
      particleCompute: wanted.backend === "webgpu" && wanted.particleCompute,
    };
    const countAlive = (opened: OpenRenderer): Effect.Effect<OpenRenderer> =>
      Effect.sync(() => {
        alive++;
        return opened;
      });
    if (wanted.backend === "webgpu" && this.fallbackReason === undefined) {
      const tryWebGPU = Effect.gen({ self: this }, function* () {
        // Not a reason to fall back either: the build and the code disagree.
        const openWebGPU =
          this.openWebGPUOverride ?? (yield* Effect.promise(() => loadWebGPU())).openWebGPU;
        return yield* Effect.tryPromise({
          try: (signal) => {
            if (this.deviceLosses > 1) {
              return Promise.reject(new Error("the device was lost for the second time"));
            }
            let settled = false;
            const discardOnce = (late: OpenRenderer) => {
              if (settled) return;
              settled = true;
              this.discardOpened(late);
            };
            const pending = openWebGPU(options, signal);
            const onAbort = () => {
              void pending.then(discardOnce, () => {
                this.freeCanvas();
              });
            };
            if (signal.aborted) {
              onAbort();
              return Promise.reject(new Error("aborted"));
            }
            signal.addEventListener("abort", onAbort, { once: true });
            return pending.then((opened) => {
              signal.removeEventListener("abort", onAbort);
              if (signal.aborted || this.disposed) {
                discardOnce(opened);
                throw new Error("aborted");
              }
              settled = true;
              this.canvasTaken = true;
              return opened;
            });
          },
          catch: (cause) => {
            this.freeCanvas();
            const reason = cause instanceof Error ? cause.message : String(cause);
            return new WebGPUError({ reason, cause });
          },
        });
      });
      const opened: Effect.Effect<OpenRenderer, WebGL2Error | WebGPUError> =
        wanted.fallback === "webgl2"
          ? tryWebGPU.pipe(
              Effect.catch((error) =>
                Effect.suspend<OpenRenderer, WebGL2Error | WebGPUError, never>(() => {
                  if (this.disposed) return Effect.fail(error);
                  this.fallbackReason = error.reason;
                  return openWebGL2(options);
                }),
              ),
            )
          : tryWebGPU;
      return opened.pipe(Effect.flatMap(countAlive));
    }
    return openWebGL2(options).pipe(Effect.flatMap(countAlive));
  }

  /** Destroys a renderer that finished opening after interruption or disposal so it cannot leak GPU resources. */
  private discardOpened(opened: OpenRenderer): void {
    alive++;
    if (opened.backend === "webgpu") this.canvasTaken = true;
    void this.closeOpened(opened);
  }

  private async closeOpened(opened: OpenRenderer) {
    try {
      if (opened.spatial) await opened.spatial.dispose();
    } finally {
      this.close(opened.renderer, opened.device);
    }
  }

  /** Starts to draw with this renderer. */
  private use({
    renderer,
    backend,
    readsAstc,
    compile,
    device,
    frameScope,
    spatial,
  }: OpenRenderer): void {
    this.deviceGen++;
    this.ledger.setGeneration(this.deviceGen);
    if (renderer.name === "webgl")
      this.framebuffers = observeFramebuffers((renderer as WebGLRenderer).gl, this.ledger);
    this.readsAstc =
      readsAstc &&
      (device && !device.features.has("texture-compression-unaligned") ? "aligned" : true);
    if (spatial) {
      this.detachPreparationLoss = spatial.onContextLoss?.(() => {
        this.profileRevision++;
        this.cancelPreparations("Graphics context lost");
        this.clearSamples();
        this.spatialFrame?.invalidate();
      });
      spatial.allowHdr = this.wanted.spatialHdr !== false;
      spatial.attachLedger?.(this.ledger);
      this.spatialFrame?.connect(renderer, spatial, this.ledger, this.readsAstc);
    }
    this.particleCompute = spatial?.particleCompute;
    this.particleComputeLayerIssue ??= this.particleCompute?.computeLayerIssue;
    this.restoreParticles?.(this.particleCompute);
    this.restoreParticles = undefined;
    // Supplied voxels survive a backend change. Computed fields need a qualified device.
    if (spatial?.volumes) {
      const { volumes } = spatial;
      this.volumeTextures ??= volumes.textures;
      volumes.textures = this.volumeTextures;
      if (volumes.computed) {
        this.fluidVolumes ??= volumes.computed.bindings;
        volumes.computed.bindings = this.fluidVolumes;
      } else {
        this.fluidVolumes?.clear();
        this.fluidVolumes = undefined;
      }
    } else this.releaseVolumes();
    this.backend = backend;
    this.frameScope =
      typeof ENGINE_GRAPHICS3D === "undefined" || ENGINE_GRAPHICS3D
        ? (frameScope ?? (spatial && spatialCollectionScope(renderer)))
        : frameScope;
    this.compile = compile;
    this.pixiCanvases.invalidateForRenderer();
    this.canvasTextures.invalidateAllUploads();
    this.prefabPortraits.invalidateRenderTargets();
    let caps = qualityCaps(renderer, this.platform.name);
    this.mobile = caps.mobile;
    renderer.runners.contextChange.add({
      contextChange: () => {
        // Extensions are per context, and the pictures in render targets are gone.
        this.cancelPreparations("Graphics context changed");
        this.onDeviceGenerationLost(++this.deviceGen);
        this.framebuffers?.lost();
        this.compositor?.targetPool.onDeviceGenerationChanged();
        const restoredCaps = (caps = qualityCaps(renderer, this.platform.name));
        this.mobile = restoredCaps.mobile;
        this.deviceQuality = pickQuality(restoredCaps);
        this.targetSamples.clear();
        this.spatialFrame?.restore();
        this.pixiCanvases.invalidateForRenderer();
        this.canvasTextures.invalidateAllUploads();
        this.prefabPortraits.invalidateRenderTargets();
      },
    });
    this.deviceQuality = pickQuality(caps);
    attachGlobalUbo(renderer, this.globalUbo);
    this.syncGlobalUbo();
    this.compositor = new Compositor(renderer, {
      ...(this.spatialFrame && {
        drawSpatial: this.spatialFrame.draw,
        deband: this.spatialFrame.deband,
        ...((typeof ENGINE_SPATIAL_AA === "undefined" || ENGINE_SPATIAL_AA) && {
          spatialSamples: spatial?.sampleCount,
          aa: this.wanted.aa,
        }),
        postInputs: (world, entity) => this.spatialFrame?.materials.postInputs(world, entity),
      }),
      app: this.app,
      layers: this.layers,
      world: this.world,
      containers: this.layerContainers,
      drawList: this.syncContext.drawList,
      textureOf: this.syncContext.textureOf,
      shaderOf: this.syncContext.shaderOf,
      get halfFloat() {
        return caps.halfFloatTargets;
      },
      spatialProfile: spatial?.profile,
      antialias: this.antialias,
      features: () => this.renderFeatures,
      featureVersion: () => this.featureVersion,
      globalGroup: (def) => this.globalUbo.groupFor(def),
      ledger: this.ledger,
    });
    this.syncBudgetSize();
    this.applySize();
    void device?.lost.then(() => {
      // Also resolves when it is destroyed here.
      if (this.device === device && !this.disposed) {
        this.recoveryFiber = this.app.forkEngine(this.recover());
      }
    });
  }

  private takeRecoveryFiber(): Fiber.Fiber<void, never> | undefined {
    const fiber = this.recoveryFiber;
    this.recoveryFiber = undefined;
    return fiber;
  }

  /** A new device the first time. Frames until it is there draw nothing; textures are sent again from memory. */
  private recover(): Effect.Effect<void> {
    return Effect.suspend(() => {
      const { renderer } = this;
      this.renderer = undefined;
      this.device = undefined;
      this.restoreParticles = this.particleCompute?.suspend();
      this.particleCompute = undefined;
      this.detachPreparationLoss?.();
      this.detachPreparationLoss = undefined;
      this.cancelPreparations("Graphics device replaced");
      this.onDeviceGenerationLost(++this.deviceGen);
      this.compositor?.dispose();
      this.compositor = undefined;
      this.globalUbo.dispose();
      this.debugPicture?.destroy();
      this.debugPicture = undefined;
      for (const { target } of this.slots) target.destroy();
      this.backdropSlotTarget?.destroy();
      this.backdropSlotTarget = undefined;
      this.slots.length = 0;
      this.clearSamples();
      const closing = this.spatialFrame?.disconnect();
      this.pixiCanvases.invalidateForRenderer();
      this.canvasTextures.invalidateAllUploads();
      this.prefabPortraits.invalidateRenderTargets();
      for (const root of [this.world, this.stage, this.backdrop, this.blank]) forgetDrawCalls(root);
      if (this.splitDividerOverlay) forgetDrawCalls(this.splitDividerOverlay.container);
      this.deviceLosses++;
      return Effect.gen({ self: this }, function* () {
        if (closing)
          yield* Effect.uninterruptible(
            Effect.promise(() => closing).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  if (renderer) this.close(renderer, undefined, false);
                }),
              ),
            ),
          );
        else if (renderer) this.close(renderer, undefined, false);
        if (!this.disposed) yield* this.openAndUse();
      }).pipe(
        Effect.catch((error) =>
          Effect.sync(() => {
            if (this.disposed) return;
            this.backend = "none";
            this.spatialFrame?.failRecovery(error);
            this.restoreParticles?.();
            this.restoreParticles = undefined;
            this.releaseVolumes();
            reportError(error);
          }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            this.recoveryFiber = undefined;
          }),
        ),
      );
    });
  }

  /** A canvas that gave WebGPU never gives WebGL2, neither to this renderer nor to the next App. */
  private freeCanvas(): void {
    if (!this.canvasTaken) return;
    this.canvasTaken = false;
    this.platform.webGPU?.replaceCanvas();
  }

  /** A canvas in a collapsed panel has no size; the last one is kept until it has one again. */
  private applySize(): void {
    const { width, height, pixelRatio } = this.size;
    if (width > 0 && height > 0) this.renderer?.resize(width, height, pixelRatio);
  }

  private activeViewCountFor(width: number, height: number): number {
    if (!(width > 0 && height > 0)) return 0;
    const { views } = this;
    let count = 0;
    for (let i = 0; i < views.length; i++) {
      const vp = views[i]!.viewport;
      if (vp.width > 0 && vp.height > 0) count++;
    }
    return count;
  }

  private currentBudget(width = this.size.width, height = this.size.height): MultiViewBudget {
    return resolveMultiViewBudget({
      activeViewCount: this.activeViewCountFor(width, height),
      requestedPixelRatio: this.cappedPixelRatio,
      quality: this.quality,
      mobile: this.mobile,
      mode: this.multiViewBudgetMode,
    });
  }

  private syncBudgetSize(): MultiViewBudget {
    const budget = this.currentBudget();
    if (budget.effectivePixelRatio !== this.size.pixelRatio) {
      super.resizeSurface(this.size.width, this.size.height, budget.effectivePixelRatio);
      this.compositor?.targetPool.resized();
      this.applySize();
    }
    return budget;
  }

  private planarReaders(view: View, texture: Texture): Container[] {
    const { drawList } = this.syncContext;
    const readers = this.targetReaders;
    readers.length = 0;
    if (view.kind === "3d") return readers;
    for (let i = 0; i < this.layerContainers.length; i++) {
      if (this.layerContainers[i]!.parent !== this.world || !showsLayer(view, i)) continue;
      const drawn = drawList.drawnIn(i);
      for (const index of drawn.indices(view)) {
        const node = drawn.nodes[index]!;
        if (node.visible && reads(node, texture)) readers.push(node);
      }
      for (const node of drawList.directIn(i)) {
        if (node.visible && reads(node, texture)) readers.push(node);
      }
    }
    return readers;
  }

  private *targetReads(view: View): Iterable<number> {
    // A held target still owns its output, but reads nothing this frame.
    if (!this.targetWrites.some((target) => target.view === view)) return;
    if (view.kind === "3d") {
      if (this.spatialFrame) yield* this.spatialFrame.reads(view);
    } else {
      for (const { texture: handle } of this.targetViews) {
        const texture = this.textures?.get(handle);
        if (texture && this.planarReaders(view, texture).length) yield handle;
      }
    }
    for (const pass of postChain(worldOfCamera(view, this.app.world), view.camera, this.quality)) {
      if (pass.kind === "shader" && pass.map) yield pass.map;
      if (pass.kind === "color" && pass.lutStrength > 0 && pass.lut) yield pass.lut;
    }
  }

  protected override selectTargetView(target: TargetView): View | undefined {
    const texture = this.textures?.get(target.texture);
    if (!(texture instanceof RenderTexture)) return undefined;
    if (this.spatialFrame && !this.spatialFrame.timelineCurrent) return target.view;
    return this.holdTarget(target, texture)?.view ?? target.view;
  }

  override displayedTarget(handle: number): View | undefined {
    const last = this.targetSamples.get(handle);
    return last && last.resource === this.textures?.get(handle) ? last.view : undefined;
  }

  /** Decide once before culling. Readers need the dimensions of this frame's quad even on the first update. */
  private planTargets(): void {
    this.targetWrites.length = 0;
    let count = 0;
    for (const target of this.targetViews) {
      const texture = this.textures?.get(target.texture);
      if (!texture) continue;
      if (!(texture instanceof RenderTexture)) {
        throw new Error(
          `[render-pixi] RenderTarget2D.texture ${target.texture} is an image file; use targetTexture()`,
        );
      }
      const held = this.holdTarget(target, texture);
      const frame = this.targetFrames[count++];
      if (frame) {
        frame.target = target;
        frame.texture = texture;
        frame.held = held;
      } else this.targetFrames.push({ target, texture, held });
      if (held) continue;
      this.targetWrites.push(target);
      const { width, height } = target.view.viewport;
      if (texture.width !== width || texture.height !== height) {
        this.targetSamples.delete(target.texture);
        texture.resize(width, height);
      }
    }
    this.targetFrames.length = count;
  }

  /** Cameras that draw into a texture, in order, so that a later one can show what an earlier one drew. */
  private drawTargets(): void {
    const diagnostic = this.renderer && activeDiagnostic(this.renderer);
    for (const { target, texture, held } of this.targetFrames) {
      if (this.ledger.tracking)
        this.compositor?.targetPool.trackOutput(texture.source, target.texture);
      diagnostic?.recordOutput(texture.source, target.texture);
      if (held) {
        if (target.view.kind === "2d" && this.ledger.tracking)
          this.recordPlanar(target.view, target.texture);
        if (target.view.kind === "3d" && this.ledger.tracking && this.counter) {
          this.spatialFrame?.record(target.view, target.texture, this.counter, undefined, 1);
        }
        held.age++;
        continue;
      }
      // Commands on the same device queue are ordered. A later write cannot race an
      // already submitted read. Pending picks retain separate immutable coverage.
      this.targetSamples.delete(target.texture);
      try {
        this.drawTarget(target, texture);
      } catch (error) {
        this.spatialFrame?.failedTarget(target.texture);
        // Pixi keys its framebuffer by source and only detaches it on destroy.
        const failed = texture.source;
        const { width, height } = target.view.viewport;
        texture.source = new TextureSource({ width, height, scaleMode: failed.scaleMode });
        failed.destroy();
        throw error;
      }
      this.spatialFrame?.refresh(texture);
      // Only a view first drawn during staging needs a fresh publication.
      this.publishTarget(
        target,
        texture,
        target.view.kind === "3d" && this.spatialFrame?.pendingView(target.view),
      );
    }
  }

  private drawTarget(
    { view, clearAlpha, texture: destination, samples }: TargetView,
    texture: RenderTexture,
  ): void {
    // A picture cannot contain itself while it is being drawn.
    const hidden = this.planarReaders(view, texture);
    for (const c of hidden) c.visible = false;
    try {
      this.drawView(view, {
        target: texture,
        destination,
        clear: clearColor(view.clearColor, clearAlpha),
        samples,
        pixelRatio: 1,
      });
    } finally {
      for (const c of hidden) c.visible = true;
      hidden.length = 0;
    }
  }

  private drawView(view: View, out: ViewOutput): void {
    if (view.kind === "2d") this.syncContext.drawList.beforeView(view);
    else if (this.spatialFrame && out.destination === undefined)
      out = this.spatialFrame.scaled(view, out, this.quality);
    for (const sync of this.syncs) sync.beforeView?.(view);
    for (const sync of this.visualSyncs) sync.beforeView?.(view);
    if (
      !this.ledger.tracking ||
      out.capture ||
      !this.counter ||
      (view.kind === "3d" && !this.spatialFrame)
    ) {
      this.compositor?.draw(view, out);
    } else if (view.kind === "2d") {
      this.recordPlanar(view, out.destination, out);
    } else {
      this.spatialFrame?.record(
        view,
        out.destination,
        this.counter,
        () => this.compositor!.draw(view, out),
        out.pixelRatio,
        out.viewport,
        out,
      );
    }
  }

  private recordPlanar(view: View2D, destination?: number, out?: ViewOutput): void {
    const counter = this.counter!;
    const beforeDraws = counter.drawCount;
    const beforeVertices = counter.vertexCount;
    const beforePasses = counter.passCount;
    const diagnostic = activeDiagnostic(this.renderer!);
    const plan = diagnostic
      ? diagnostic.recordPlanar(view, destination, out && (() => this.compositor!.draw(view, out)))
      : out && this.compositor!.draw(view, out);
    const graph = plan?.compiled;
    const viewport = out?.viewport ?? view.viewport;
    const ratio = out?.pixelRatio ?? 1;
    const picture = graph?.textures.find((texture) => texture.handle === plan?.colorTarget);
    const samples = (picture?.desc.antialias ?? out?.target.source.antialias) ? 4 : 1;
    const vertices = counter.vertexCount - beforeVertices;
    this.planarCosts.push({
      view: {
        world: view.cameraWorld ? "presentation" : "game",
        entity: view.camera,
        seat: view.seat ?? 0,
        ...(destination !== undefined && { destination }),
      },
      hdr: (picture?.desc.format ?? out?.target.source.format) === "rgba16float",
      physicalWidth: Math.max(1, Math.round(viewport.width * ratio)),
      physicalHeight: Math.max(1, Math.round(viewport.height * ratio)),
      samples,
      passes: counter.passCount - beforePasses,
      draws: counter.drawCount - beforeDraws,
      instances: 0,
      ...(vertices > 0 && { triangles: Math.floor(vertices / 3) }),
      resolves: samples > 1 ? 1 : 0,
      opaqueCopies: 0,
      intermediateBytes: graphAttachmentBytes(graph),
      reasons: [],
    });
  }

  private draw(capture = false): void {
    const { renderer, compositor } = this;
    const views = capture ? this.displayedViews : this.views;
    if (!renderer) return;
    const budget = this.syncBudgetSize();
    const { size } = this;
    if (size.width === 0 || size.height === 0) return;
    const { pixelRatio } = size;
    uiBackdropBlurPipe(renderer)?.setQuality(budget.suppressBackdropBlur ? "low" : this.quality);
    const needsBackdrop =
      !budget.suppressBackdropBlur &&
      compositor !== undefined &&
      this.quality !== "low" &&
      (this.syncs.some((sync) => sync.needsBackdropTarget?.() === true) ||
        this.visualSyncs.some((sync) => sync.needsBackdropTarget?.() === true));
    const sceneRt = needsBackdrop
      ? compositor.targetPool.acquire({
          width: size.width,
          height: size.height,
          resolution: pixelRatio,
          format: "rgba8unorm",
        })
      : undefined;
    try {
      // All canvas passes must resolve through the same TextureSource as the view slots.
      // Pixi creates a second WebGPU canvas configuration for the implicit root RenderTarget.
      const screen = sceneRt ?? renderer.view.texture;
      const covered = views.length > 0 && this.coversCanvas(views[0] as View);
      renderer.background.color = covered ? (views[0] as View).clearColor : this.clearColor;
      if (!covered) {
        // Not `renderer.clear`: it clears whatever was bound last, which can be a render target.
        const clearBg = renderer.background.colorRgba;
        renderer.render({
          container: this.blank,
          target: screen,
          clear: true,
          clearColor: clearBg,
        });
      }
      views.forEach((view, i) => {
        const activeSlot = sceneRt ? this.backdropSlot(sceneRt, view) : this.slot(i, view);
        if (activeSlot.viewport.width <= 0 || activeSlot.viewport.height <= 0) return;
        if (i === 0 && covered) {
          this.drawView(view, {
            capture,
            target: activeSlot.target,
            clear: clearColor(view.clearColor, this.wanted.transparent ? 0 : 1),
            pixelRatio,
            viewport: activeSlot.viewport,
          });
          return;
        }
        this.backdropFill.tint = view.clearColor;
        this.backdropFill.setSize(activeSlot.viewport.width, activeSlot.viewport.height);
        renderer.render({ container: this.backdrop, target: activeSlot.target, clear: false });
        this.drawView(view, {
          capture,
          target: activeSlot.target,
          clear: undefined,
          pixelRatio,
          viewport: activeSlot.viewport,
        });
      });
      const diag = activeDiagnostic(renderer);
      const renderUi = () => {
        if (this.screenLayersHidden) return;
        place(this.stage, this.screenLayerTransform ?? IDENTITY_MATRIX);
        renderer.render({
          container: this.stage,
          target: screen,
          clear: false,
        });
      };
      if (
        diag &&
        !this.screenLayersHidden &&
        this.stage.children.some((c) => c.visible && c.children.length > 0)
      ) {
        const { width, height } = this.size;
        const src = (sceneRt ?? renderer.view.texture).source;
        diag.beginPass(
          "ui",
          sceneRt ? "ui-backdrop-scene" : "canvas",
          src.format ?? "rgba8unorm",
          Math.max(1, Math.round(width * pixelRatio)),
          Math.max(1, Math.round(height * pixelRatio)),
          0,
          undefined,
          src,
          { uiGroup: "screen-ui" },
        );
        try {
          renderUi();
        } finally {
          diag.endPass();
        }
      } else {
        renderUi();
      }
      if (sceneRt && compositor) {
        compositor.copyToTarget(sceneRt, renderer.view.texture);
      }
      if (views.length > 0 && compositor) {
        let hasPerViewAfterUi = false;
        let hasScreenAfterUi = false;
        for (const f of this.renderFeatures) {
          if (f.hook !== "afterUI") continue;
          if (f.postScope === "per-view") hasPerViewAfterUi = true;
          else hasScreenAfterUi = true;
        }
        if (hasPerViewAfterUi) {
          for (let i = 0; i < views.length; i++) {
            const view = views[i] as View;
            const viewSlot = this.slot(i, view);
            if (viewSlot.viewport.width <= 0 || viewSlot.viewport.height <= 0) continue;
            compositor.drawAfterUI(
              view,
              viewSlot.target,
              pixelRatio,
              "per-view",
              viewSlot.viewport,
            );
          }
        }
        this.drawSplitDividers(renderer, size.width, size.height, pixelRatio);
        if (hasScreenAfterUi) {
          const primary = views[0] as View;
          const screenView =
            primary.viewport.x === 0 &&
            primary.viewport.y === 0 &&
            primary.viewport.width === size.width &&
            primary.viewport.height === size.height
              ? primary
              : {
                  ...primary,
                  viewport: { x: 0, y: 0, width: size.width, height: size.height },
                };
          compositor.drawAfterUI(screenView, renderer.view.texture, pixelRatio, "screen");
        }
      } else {
        this.drawSplitDividers(renderer, size.width, size.height, pixelRatio);
      }
      views.forEach((view, i) => {
        const viewSlot = this.slot(i, view);
        if (viewSlot.viewport.width <= 0 || viewSlot.viewport.height <= 0) return;
        if (view.kind === "2d")
          this.debugPicture?.drawView(renderer, view, viewSlot.target, viewSlot.viewport);
      });
      this.debugPicture?.drawScreen(renderer);
    } finally {
      if (sceneRt && compositor) compositor.targetPool.release(sceneRt);
    }
  }

  private drawSplitDividers(
    renderer: Renderer,
    width: number,
    height: number,
    pixelRatio: number,
  ): void {
    if (!this.splitDividersConfig) return;
    this.splitDividerOverlay ??= new SplitDividerOverlay();
    if (this.splitDividerOverlay.update(this.splitDividersConfig, width, height, pixelRatio)) {
      this.splitDividerOverlay.draw(renderer, renderer.view.texture);
    }
  }

  private alignFrame(
    view: View,
    frame: Rectangle,
    outViewport: { x: number; y: number; width: number; height: number },
  ): void {
    const { width, height, pixelRatio } = this.size;
    const targetW = Math.max(1, Math.round(width * pixelRatio));
    const targetH = Math.max(1, Math.round(height * pixelRatio));
    const aligned = alignLogicalViewport(
      view.viewport,
      width,
      height,
      targetW,
      targetH,
      pixelRatio,
    );
    frame.set(aligned.x, aligned.y, aligned.width, aligned.height);
    outViewport.x = aligned.x;
    outViewport.y = aligned.y;
    outViewport.width = aligned.width;
    outViewport.height = aligned.height;
  }

  private backdropSlot(sceneRt: RenderTexture, view: View): ViewSlot {
    if (!this.backdropSlotTarget || this.backdropSlotTarget.source !== sceneRt.source) {
      this.backdropSlotTarget?.destroy();
      this.backdropSlotTarget = new Texture({ source: sceneRt.source, frame: new Rectangle() });
    }
    this.alignFrame(view, this.backdropSlotTarget.frame, this.backdropSlotViewport);
    return { target: this.backdropSlotTarget, viewport: this.backdropSlotViewport };
  }

  private coversCanvas({ viewport }: View): boolean {
    const { width, height } = this.size;
    return (
      viewport.x <= 0 &&
      viewport.y <= 0 &&
      viewport.x + viewport.width >= width &&
      viewport.y + viewport.height >= height
    );
  }

  private slot(i: number, view: View): ViewSlot {
    const { source } = (this.renderer as Renderer).view.texture;
    let slot = this.slots[i];
    if (!slot || slot.target.source !== source) {
      slot?.target.destroy();
      slot = {
        target: new Texture({ source, frame: new Rectangle() }),
        viewport: { x: 0, y: 0, width: 0, height: 0 },
      };
      this.slots[i] = slot;
    }
    this.alignFrame(view, slot.target.frame, slot.viewport);
    return slot;
  }

  private releaseVolumes() {
    this.volumeTextures?.clear();
    this.volumeTextures = undefined;
    this.fluidVolumes?.clear();
    this.fluidVolumes = undefined;
  }

  private dispose(): void | Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.detachPreparationLoss?.();
    this.cancelPreparations("Renderer disposed");
    this.restoreParticles?.();
    this.restoreParticles = undefined;
    this.particleCompute = undefined;
    this.releaseVolumes();
    this.clearSamples();
    this.stopSeekListener?.();
    this.stopSeekListener = undefined;
    const { renderer } = this;
    this.renderer = undefined;
    this.stopCounter();
    this.consumeDiagnosticRequest();
    this.setFrameDiagnostic(undefined);
    this.gpuTimings.dispose();
    this.setLastFrameResources(undefined);
    // What reads textures goes before the textures.
    const closing = this.spatialFrame?.dispose();
    this.spatialFrame = undefined;
    for (const sync of this.syncs) sync.dispose();
    for (const sync of this.visualSyncs) sync.dispose();
    this.compositor?.dispose();
    this.prefabPortraits.dispose();
    this.canvasTextures.disposeAll();
    this.pixiCanvases.disposeAll();
    this.globalUbo.dispose();
    this.textures?.release();
    this.shaders?.release();

    if (!renderer) {
      this.ledger.dispose();
      // `openAndUse` does it when it gets there.
      if (!this.opening) this.destroyScene();
      return;
    }
    for (const { target } of this.slots) target.destroy();
    this.backdropSlotTarget?.destroy();
    this.backdropSlotTarget = undefined;
    this.debugPicture?.destroy();
    this.destroyScene();
    const { device } = this;
    this.device = undefined;
    if (closing) return closing.finally(() => this.close(renderer, device));
    this.close(renderer, device);
  }

  private destroyScene(): void {
    if (this.sceneDestroyed) return;
    this.sceneDestroyed = true;
    this.splitDividerOverlay?.destroy();
    this.splitDividerOverlay = undefined;
    for (const root of [this.world, this.stage, this.backdrop, this.blank]) {
      root.destroy({ children: true });
    }
  }

  /** `last`: no other renderer of this App follows. */
  private close(renderer: Renderer, device: GPUDevice | undefined, last = true): void {
    detachGlobalUbo(renderer);
    // Pixi ends by losing the WebGL context, and a canvas never gets another one. The canvas belongs to the
    // platform, and the next App (editor play / stop, the only canvas of a mini game) has to draw on it.
    if (renderer.name === "webgl") {
      const { extensions } = (renderer as WebGLRenderer).context;
      extensions.loseContext = null as unknown as WEBGL_lose_context;
    } else {
      // Pixi frees its uniform buffers before the filters let go of them, and warns about each.
      const { filter } = renderer as unknown as {
        filter?: { _globalFilterBindGroup?: { destroy(): void } };
      };
      filter?._globalFilterBindGroup?.destroy();
    }
    alive--;
    // Pixi would also free what other renderers are using.
    renderer.destroy({ removeView: false, releaseGlobalResources: last && alive === 0 });
    this.framebuffers?.dispose();
    this.framebuffers = undefined;
    if (last) this.ledger.dispose();
    device?.destroy();
    if (last) this.freeCanvas();
  }
}
