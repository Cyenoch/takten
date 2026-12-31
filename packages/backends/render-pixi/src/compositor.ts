import { Camera3D } from "@takten/camera";
import type { EntityId, World } from "@takten/ecs";
import { Time, type App } from "@takten/core";
import type { LightGroup } from "@takten/light2d";
import {
  buildRenderGraph,
  spatialCameraPost,
  type SpatialAA,
  type SpatialCameraPost,
  planPost,
  planPostInto,
  POST_EFFECTS,
  qualityRenderProfile,
  RenderTarget2D,
  showsLayer,
  worldOfCamera,
  type CompiledRenderGraph,
  type CompiledRenderPass,
  type FeatureRecordContext,
  type GlobalShaderParamsDef,
  type Layers,
  type MutablePostStage,
  type PhysicalResourceLedger,
  type PostPass,
  type PostPassScratchPool,
  type PostScope,
  type PostStage,
  type QualityRenderProfile,
  type QualityTier,
  type RenderFeature,
  type RenderGraphBuilder,
  type RenderPassContext,
  type RenderPassHook,
  type RenderPassSpec,
  type ShaderDef,
  type View,
  type View2D,
  type View3D,
  requireView2D,
} from "@takten/render";
import { Effect } from "effect";
import {
  Container,
  Matrix,
  RenderTexture,
  type Renderer,
  type Texture,
  type TextureSource,
  type TEXTURE_FORMATS,
  type UniformGroup,
  type WebGLRenderer,
  type WebGPURenderer,
} from "pixi.js";

import { SpatialFilter, type AAMode } from "./aa";
import type { PixiRenderOptions } from "./backend";
import { batchDrawables, spatialBatchDrawables } from "./batcher";
import type { BloomInputMode, BloomLevelDesc } from "./bloom";
import { isBatchedSpriteShader } from "./customUniforms";
import type { Drawable } from "./device";
import { activeDiagnostic } from "./diagnostics";
import type { DrawList } from "./drawList";
import { canvasGroupPipe } from "./groupFade";
import { LightRenderer, type LightBufferInfo } from "./lights";
import { COPY_FRAGMENT } from "./lightShaders";
import { createMeshShaderWarmup } from "./meshNode";
import { FullscreenPass } from "./pass";
import { pixelGrid, PixelPass, type PixelGrid } from "./pixelPicture";
import { TargetPool } from "./pool";
import { PostRenderer, postVariants, stageColorSpace } from "./post";
import { RunQuads, spriteSlots } from "./shadedSprites";
import { bytesPerPixel } from "./stats";
import { uiBackdropBlurPipe } from "./uiBackdropBlur";
import { yieldWarmupTask } from "./warmupTask";

declare const ENGINE_SPATIAL_AA: boolean | undefined;

type Rgba = [number, number, number, number];

/** Where a view goes. Without `clear` the target already has its background. */
export interface ViewOutput {
  readonly capture?: boolean;
  readonly target: Texture;
  readonly destination?: number;
  readonly samples?: number;
  readonly worldWidth?: number;
  readonly worldHeight?: number;
  readonly clear: Rgba | undefined;
  readonly pixelRatio: number;
  /** Of the pictures in between. Default rgba8unorm. */
  readonly format?: TEXTURE_FORMATS;
  /** Physical-pixel-aligned viewport override in logical coordinates (defaults to `view.viewport`). */
  readonly viewport?: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
}

export type SpatialTarget = Texture | { publish(texture: Texture): void };

export interface CompositorOptions {
  readonly aa?: PixiRenderOptions["aa"];
  readonly deband?: (view: View3D, destination?: number) => boolean | undefined;
  readonly spatialSamples?: (requested?: number, tier?: QualityTier) => number;
  readonly postInputs?: (world: World, entity: EntityId) => Float32Array | undefined;
  readonly drawSpatial?: (
    view: View3D,
    out: ViewOutput,
    target: SpatialTarget,
    linearOutput: boolean,
    post: SpatialCameraPost,
    deband: boolean,
  ) => void;
  readonly app: App;
  readonly layers: Layers;
  /** Holds the world layers; `containers` has one per layer, in the order of `layers`. */
  readonly world: Container;
  readonly containers: readonly Container[];
  readonly drawList: DrawList;
  readonly textureOf: (handle: number) => Texture | undefined;
  readonly shaderOf: (handle: number) => ShaderDef | undefined;
  readonly halfFloat: boolean;
  readonly spatialProfile?: (tier: QualityTier) => QualityRenderProfile;
  readonly antialias: boolean;
  readonly features?: () => readonly RenderFeature[];
  readonly featureVersion?: () => number;
  readonly globalGroup?: (def: GlobalShaderParamsDef) => UniformGroup;
  readonly ledger?: PhysicalResourceLedger;
}

/** 0xRRGGBB as a premultiplied clear colour. */
export const clearColor = (color: number, alpha = 1): Rgba => [
  (((color >> 16) & 0xff) / 255) * alpha,
  (((color >> 8) & 0xff) / 255) * alpha,
  ((color & 0xff) / 255) * alpha,
  alpha,
];

interface GroupFrameData {
  readonly layers: number[];
  readonly info: LightBufferInfo;
  normalsDrawn: boolean;
}

interface ViewFrameState {
  post?: SpatialCameraPost;
  requestedAA: SpatialAA;
  missingShader: boolean;
  view: View;
  out: ViewOutput;
  pixelRatio: number;
  viewportX: number;
  viewportY: number;
  width: number;
  height: number;
  time: number;
  tier: QualityTier;
  groups: LightGroup[] | undefined;
  grid: PixelGrid | undefined;
  clear: Rgba | undefined;
  readonly shownLayers: number[];
  readonly pixelLayers: number[];
  readonly sharpLayers: number[];
  readonly groupData: GroupFrameData[];
  readonly sharpGroupData: GroupFrameData[];
  readonly stages: PostStage[];
  readonly readyStages: PostStage[];
}

interface RecordedGraph {
  readonly tokens: readonly (string | number | boolean)[];
  readonly compiled: CompiledRenderGraph;
}

interface RecordedView extends RecordedGraph {
  readonly colorTarget: number;
  readonly frameState: ViewFrameState;
}

interface ViewPlan {
  targetSource: TextureSource;
  camera: EntityId;
  usedAt: number;
  recording?: RecordedView;
  readonly stagePool: MutablePostStage[];
  readonly passScratch: PostPass[];
  readonly postPassPool: PostPassScratchPool;
  readonly frameState: ViewFrameState;
}

const PLAN_KEEP_FRAMES = 60;

interface AfterUiScissor {
  readonly gl: WebGL2RenderingContext;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

interface AfterUiPlan {
  readonly scope: PostScope;
  readonly target: Texture;
  readonly camera: EntityId;
  usedAt: number;
  recording?: RecordedGraph;
  view: View;
  width: number;
  height: number;
  pixelRatio: number;
  tier: QualityTier;
}

function createGroupFrameData(): GroupFrameData {
  return {
    layers: [],
    info: { width: 1, height: 1, useNormals: false, lightFormat: "rgba8unorm" },
    normalsDrawn: false,
  };
}

function tokensEqual(
  a: readonly (string | number | boolean)[],
  b: readonly (string | number | boolean)[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function filterIntersect(
  source: readonly number[],
  allowed: readonly number[],
  out: number[],
): void {
  out.length = 0;
  for (let i = 0; i < source.length; i++) {
    const l = source[i]!;
    if (allowed.includes(l)) out.push(l);
  }
}

/** Draws one view via a compiled RenderGraph: its layers, the light on them, then its post effects. */
export class Compositor {
  private readonly targets: TargetPool;
  private readonly lights: LightRenderer | undefined;
  private readonly post: PostRenderer;
  private preparedMsaaRestore = false;
  declare readonly filter?: SpatialFilter;
  private readonly copy = new FullscreenPass(
    { gl: COPY_FRAGMENT, wgsl: (code) => code.COPY_WGSL },
    {},
    ["uTexture"],
    "normal",
  );
  private readonly pixels = new PixelPass();
  private readonly matrix = new Matrix();
  private readonly viewPlans: ViewPlan[] = [];
  private readonly tokensScratch: (string | number | boolean)[] = [];
  private readonly resolvedScratch: (Texture | undefined)[] = [];
  private readonly aliasedFromScratch: (string | undefined)[] = [];
  private readonly bloomLevelsScratch: BloomLevelDesc[] = [];
  private readonly measureSizeScratch = { width: 1, height: 1, pixelRatio: 1 };
  private readonly postViewScratch: {
    width: number;
    height: number;
    pixelRatio: number;
    time: number;
    tier: QualityTier;
    camera: EntityId | undefined;
    cameraWorld: World | undefined;
  } = {
    width: 1,
    height: 1,
    pixelRatio: 1,
    time: 0,
    tier: "low",
    camera: undefined,
    cameraWorld: undefined,
  };
  private readonly passCtx: RenderPassContext;
  private readonly afterUiPlans: AfterUiPlan[] = [];
  private activeOutput: Texture | undefined;
  private frame = 0;
  private tier: QualityTier = "low";
  private _compileCount = 0;
  private _lastGraph: CompiledRenderGraph | undefined;

  constructor(
    private readonly renderer: Renderer,
    private readonly options: CompositorOptions,
  ) {
    const { app, layers, drawList, textureOf, shaderOf } = options;
    // A restored WebGL context can expose a different set of attachment formats.
    const halfFloat = () => options.halfFloat;
    this.targets = new TargetPool(options.ledger);
    this.lights = app.plugins.includes("light2d")
      ? new LightRenderer(app, layers, textureOf, this.targets, halfFloat, drawList)
      : undefined;
    this.post = new PostRenderer(
      this.targets,
      textureOf,
      shaderOf,
      halfFloat,
      app.world,
      options.globalGroup,
      options.postInputs,
    );
    if (
      (typeof ENGINE_SPATIAL_AA === "undefined" || ENGINE_SPATIAL_AA) &&
      options.aa &&
      options.aa !== "off"
    ) {
      this.filter = new SpatialFilter(
        options.aa,
        renderer,
        this.targets,
        options,
        this.post,
        this.copy,
      );
    }
    canvasGroupPipe(renderer)?.setPool(this.targets);
    uiBackdropBlurPipe(renderer)?.setPool(this.targets);
    this.passCtx = {
      texture: <T = unknown>(handle: number): T => {
        const tex = handle === 0 ? this.activeOutput : this.resolvedScratch[handle];
        if (!tex) {
          throw new Error(
            `[render-pixi] RenderGraph pass requested unavailable texture handle ${handle}`,
          );
        }
        return tex as unknown as T;
      },
    };
  }

  get targetPool(): TargetPool {
    return this.targets;
  }

  copyToTarget(source: Texture, target: Texture): void {
    this.copy.draw(this.renderer, { uTexture: source.source }, target);
  }

  /** Number of RenderGraph compilations performed since creation (0 on steady-state frames). */
  get compileCount(): number {
    return this._compileCount;
  }

  /** Most recently executed compiled RenderGraph plan (for diagnostics/testing). */
  get lastGraph(): CompiledRenderGraph | undefined {
    return this._lastGraph;
  }

  /** On tile-based GPUs, Pixi restores the canvas when a later view or UI reopens an MSAA pass. */
  private prepareMsaaRestore(renderer: WebGPURenderer): void {
    const { antialias, format } = renderer.view.texture.source;
    if (this.preparedMsaaRestore || !antialias || !renderer.device.extensions.tileBased) return;
    const target = RenderTexture.create({ width: 1, height: 1, format, antialias });
    const container = new Container();
    try {
      renderer.render({ container, target, clear: false });
      this.preparedMsaaRestore = true;
    } finally {
      container.destroy();
      target.destroy(true);
    }
  }

  /** Warm the whole scene or just one spatial camera's display passes. */
  prepare(
    compile: (what: Drawable) => Effect.Effect<void>,
    defs: Iterable<ShaderDef>,
    tier: QualityTier,
    onProgress?: (fraction: number) => void,
    selected?: { view: View3D; destination?: number },
  ): Effect.Effect<void> {
    return Effect.suspend(() => {
      const { app, shaderOf } = this.options;
      const { world } = app;
      const canvas = this.renderer.view.texture;
      const gpu = this.renderer.name === "webgpu";
      // Even a target-only frame can reopen the canvas for the UI pass.
      if (gpu) this.prepareMsaaRestore(this.renderer as WebGPURenderer);
      // Also of cameras that are visuals, so that their first frame compiles nothing.
      const worlds = selected ? [] : app.hasPresentation ? [world, app.presentation] : [world];
      const inPost = new Set<ShaderDef>();
      const chains = worlds.flatMap((of) => {
        const cameras = new Set<EntityId>();
        for (const def of Object.values(POST_EFFECTS)) {
          const q = of.query(def);
          for (let i = 0, n = q.count(); i < n; i++) {
            const owner = q.seek(i);
            if (def === POST_EFFECTS.shader) {
              const shader = shaderOf(of.getField(owner, POST_EFFECTS.shader, "shader"));
              if (shader) inPost.add(shader);
              cameras.add(of.getField(owner, POST_EFFECTS.shader, "camera") || owner);
            } else cameras.add(owner);
          }
        }
        return [...cameras].flatMap((camera) => {
          const spatial =
            !!this.options.drawSpatial &&
            of.componentCount(Camera3D) > 0 &&
            of.has(camera, Camera3D);
          const target =
            gpu && of.has(camera, RenderTarget2D)
              ? this.post.warmupNamedTarget(of.getField(camera, RenderTarget2D, "texture"))
              : canvas;
          return postVariants(of, camera, tier, spatial).map((passes) => ({
            spatial,
            passes,
            target,
          }));
        });
      });
      const output =
        gpu && selected?.destination !== undefined
          ? this.post.warmupNamedTarget(selected.destination)
          : canvas;
      if (selected) {
        const { view } = selected;
        for (const passes of postVariants(worldOfCamera(view, world), view.camera, tier, true))
          chains.push({ spatial: true, passes, target: output });
      }
      const targets: Texture[] = selected ? [] : [canvas];
      if (chains.some(({ spatial, passes }) => !spatial && passes.length > 0))
        targets.push(this.picture(tier, this.options.antialias));
      const spriteDefs = selected ? [] : [...defs].filter((d) => !inPost.has(d));
      const onSprites = spriteDefs.map((d) =>
        isBatchedSpriteShader(d)
          ? new RunQuads(d, spriteSlots(this.renderer, d))
          : createMeshShaderWarmup(d),
      );
      const normalTarget = selected ? undefined : this.lights?.normalTarget();
      const surfaces = normalTarget
        ? spriteDefs
            .filter(isBatchedSpriteShader)
            .map((d) => new RunQuads(d, spriteSlots(this.renderer, d, true), true))
        : [];
      const groupPipe = selected ? undefined : canvasGroupPipe(this.renderer);
      const drawables: Drawable[] = [
        ...(normalTarget
          ? [
              ...surfaces.map((q) => q.into(normalTarget)),
              ...spriteDefs.map((def) => this.lights!.materialDrawable(def, normalTarget)),
            ]
          : []),
        ...targets.flatMap((target) => [
          ...batchDrawables(this.renderer, target),
          ...onSprites.map((quads) => quads.into(target)),
          ...(groupPipe ? [groupPipe.into(target)] : []),
          ...(this.lights?.drawables(tier, target) ?? []),
        ]),
        ...chains.flatMap(({ passes, spatial, target }) =>
          this.post.drawables(planPost(passes), target, tier, spatial),
        ),
      ];
      if (selected && output === canvas) {
        // WebGL starts its first batch with flash enabled. WebGPU needs only
        // the plain normal blend before the camera sprite overwrites the canvas.
        const batches = batchDrawables(this.renderer, canvas);
        if (gpu) drawables.push(batches[0]!);
        else drawables.push(...batches);
      }
      if (gpu && this.options.drawSpatial) {
        drawables.push(...spatialBatchDrawables(this.renderer, output));
        if (chains.some(({ spatial, passes }) => spatial && passes.length > 0))
          drawables.push(...spatialBatchDrawables(this.renderer, this.picture(tier, false, "3d")));
        if (worlds.some((of) => of.query(RenderTarget2D).count() > 0)) {
          drawables.push(...spatialBatchDrawables(this.renderer, this.post.warmupNamedTarget()));
        }
      }
      // One after the other: where compiling holds up the page, a loading screen can move in between.
      const release = gpu ? this.targets.retainForWarmup(drawables) : undefined;
      const yieldTask = Effect.promise(yieldWarmupTask);
      return Effect.forEach(
        drawables,
        (what, index) =>
          Effect.gen(function* () {
            yield* compile(what);
            onProgress?.((index + 1) / drawables.length);
            yield* yieldTask;
          }),
        { discard: true },
      ).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            release?.();
            for (const quads of onSprites) quads.destroy();
            for (const quads of surfaces) quads.destroy();
          }),
        ),
      );
    });
  }

  /** Once per frame, before any view. */
  update(alpha: number, tier: QualityTier): void {
    this.tier = tier;
    if (typeof ENGINE_SPATIAL_AA === "undefined" || ENGINE_SPATIAL_AA) this.filter?.backfill();
    this.lights?.update(alpha, tier);
  }

  draw(view: View, out: ViewOutput): RecordedView {
    const plan = this.acquireViewPlan(view, out);
    plan.frameState.requestedAA = "off";
    if (
      (typeof ENGINE_SPATIAL_AA === "undefined" || ENGINE_SPATIAL_AA) &&
      this.filter &&
      view.kind === "3d"
    ) {
      const filter = this.filter;
      const requested = filter.mode(view, out.destination);
      plan.frameState.requestedAA = requested;
      const samples = this.options.spatialSamples?.(out.samples, this.tier) ?? 1;
      return this.drawGraph(plan, view, out, filter.select(requested, this.tier, samples));
    }
    return this.drawGraph(plan, view, out);
  }

  private drawGraph(plan: ViewPlan, view: View, out: ViewOutput, aa?: AAMode): RecordedView {
    const state = plan.frameState;
    const { app, layers } = this.options;
    const { defs } = layers;

    const vp = out.viewport ?? view.viewport;
    // Split views and dynamic world resolution can resize independently of the canvas.
    if (
      state.width !== vp.width ||
      state.height !== vp.height ||
      state.pixelRatio !== out.pixelRatio ||
      state.out.worldWidth !== out.worldWidth ||
      state.out.worldHeight !== out.worldHeight
    )
      this.targets.resized();
    state.view = view;
    state.out = out;
    state.pixelRatio = out.pixelRatio;
    state.viewportX = vp.x;
    state.viewportY = vp.y;
    state.width = vp.width;
    state.height = vp.height;
    state.time = app.world.resource(Time).elapsed;
    state.tier = this.tier;
    state.clear = out.clear;

    state.shownLayers.length = 0;
    for (let i = 0; i < defs.length; i++) {
      if (defs[i]!.space === "world" && showsLayer(view, i)) state.shownLayers.push(i);
    }

    state.grid = view.kind === "2d" ? pixelGrid(view, out.pixelRatio, vp) : undefined;
    state.pixelLayers.length = 0;
    state.sharpLayers.length = 0;
    if (state.grid) {
      for (let i = 0; i < state.shownLayers.length; i++) {
        const idx = state.shownLayers[i]!;
        if (defs[idx]?.fullResolution) state.sharpLayers.push(idx);
        else state.pixelLayers.push(idx);
      }
    }

    state.groups =
      view.kind === "2d"
        ? this.lights?.forView(
            view,
            state.shownLayers,
            (out.clear?.[3] ?? 1) > 0 && view.clearColor !== 0,
          )
        : undefined;
    if (state.groups && this.lights) {
      const targetLayers = state.grid ? state.pixelLayers : state.shownLayers;
      const sz = this.measureSizeScratch;
      const targetW = state.grid ? state.grid.view.viewport.width : state.width;
      const targetH = state.grid ? state.grid.view.viewport.height : state.height;
      const targetRatio = state.grid ? 1 : state.pixelRatio;
      for (let i = 0; i < state.groups.length; i++) {
        const group = state.groups[i]!;
        const data = (state.groupData[i] ??= createGroupFrameData());
        sz.width = targetW;
        sz.height = targetH;
        sz.pixelRatio = targetRatio;
        filterIntersect(group.layers, targetLayers, data.layers);
        this.lights.measureGroup(group, data.layers, sz, this.tier, data.info);
        if (state.grid && state.sharpLayers.length > 0) {
          const sharpData = (state.sharpGroupData[i] ??= createGroupFrameData());
          sz.width = state.width;
          sz.height = state.height;
          sz.pixelRatio = state.pixelRatio;
          filterIntersect(group.layers, state.sharpLayers, sharpData.layers);
          this.lights.measureGroup(group, sharpData.layers, sz, this.tier, sharpData.info);
        }
      }
    }

    planPostInto(
      worldOfCamera(view, app.world),
      view.camera,
      this.tier,
      plan.stagePool,
      state.stages,
      plan.passScratch,
      plan.postPassPool,
      view.kind === "3d",
    );
    state.missingShader = this.post.resolveStages(
      state.stages,
      state.readyStages,
      view.kind === "3d",
    );

    const profile =
      view.kind === "3d" && this.options.spatialProfile
        ? this.options.spatialProfile(this.tier)
        : qualityRenderProfile(this.tier, this.options.halfFloat, view.kind);
    if (view.kind === "3d") {
      state.post = spatialCameraPost(
        app.world,
        view,
        this.tier,
        out.worldHeight ?? Math.max(1, Math.round(state.height * state.pixelRatio)),
        profile.linearHdr,
        plan.passScratch,
      );
    }
    const outFormat = out.format ?? "rgba8unorm";
    const hasPost = state.stages.length > 0;
    const deband =
      view.kind === "3d" &&
      (out.target.source.format ?? outFormat).includes("8unorm") &&
      this.options.deband?.(view, out.destination) !== false;
    const tokens = this.tokensScratch;
    tokens.length = 0;
    tokens.push(
      this.tier,
      state.width,
      state.height,
      state.pixelRatio,
      out.worldWidth ?? 0,
      out.worldHeight ?? 0,
      outFormat,
      profile.hdrFormat,
      this.options.halfFloat,
      this.options.antialias,
      out.clear !== undefined,
      hasPost,
      deband,
      state.readyStages.length,
    );
    if ((typeof ENGINE_SPATIAL_AA === "undefined" || ENGINE_SPATIAL_AA) && aa) tokens.push(aa);
    if (state.grid) {
      tokens.push(
        true,
        state.grid.view.viewport.width,
        state.grid.view.viewport.height,
        state.sharpLayers.length > 0,
      );
    } else {
      tokens.push(false, 0, 0, false);
    }
    const groupCount = state.groups?.length ?? 0;
    tokens.push(groupCount);
    for (let i = 0; i < groupCount; i++) {
      const group = state.groups![i]!;
      const gd = state.groupData[i]!;
      tokens.push(
        group.lit,
        gd.layers.length > 0,
        gd.info.useNormals,
        gd.info.width,
        gd.info.height,
        gd.info.lightFormat,
      );
      if (state.grid && state.sharpLayers.length > 0) {
        const sgd = state.sharpGroupData[i]!;
        tokens.push(
          sgd.layers.length > 0,
          sgd.info.useNormals,
          sgd.info.width,
          sgd.info.height,
          sgd.info.lightFormat,
        );
      }
    }
    const readyCount = state.readyStages.length;
    const linearInput = view.kind === "3d" && readyCount > 0;
    const picPxW = Math.max(1, Math.round(state.width * state.pixelRatio));
    const picPxH = Math.max(1, Math.round(state.height * state.pixelRatio));
    for (let k = 0; k < readyCount; k++) {
      const stage = state.readyStages[k]!;
      const cs = stageColorSpace(profile.linearHdr, k, readyCount, linearInput);
      tokens.push(
        stage.reader?.kind === "shader"
          ? `shader${stage.reader.shader}`
          : (stage.reader?.kind ?? ""),
      );
      for (let c = 0; c < stage.colors.length; c++) tokens.push(stage.colors[c]!.kind);
      tokens.push(cs);
      if (linearInput && stage.reader?.kind === "shader") tokens.push(stage.reader.scale);
      if (stage.reader?.kind === "bloom") {
        const levels = this.post.bloom.planLevels(
          picPxW,
          picPxH,
          this.tier,
          this.bloomLevelsScratch,
        );
        tokens.push("bloomLevels", levels);
        for (let b = 0; b < levels; b++) {
          const lv = this.bloomLevelsScratch[b]!;
          tokens.push(lv.width, lv.height, lv.format);
        }
      }
    }
    const features = this.options.features?.();
    tokens.push(this.options.featureVersion?.() ?? 0);
    if (features) {
      for (let i = 0; i < features.length; i++) {
        const f = features[i]!;
        if (f.hook !== "afterUI" && f.isActive(view, app.world, this.tier)) {
          tokens.push(f.hook, f.id);
        }
      }
    }

    if (!plan.recording || !tokensEqual(plan.recording.tokens, tokens)) {
      // Recording a feature can throw. Only publish the key with its complete graph.
      plan.recording = undefined;
      plan.recording = this.compileViewGraph(plan, profile, outFormat, hasPost, deband, aa);
      this._compileCount++;
    }

    this._lastGraph = plan.recording.compiled;
    this.executeCompiledGraph(
      plan.recording.compiled,
      out.target,
      outFormat,
      out.pixelRatio,
      view,
      out.destination,
    );
    return plan.recording;
  }

  /** Runs active `afterUI` `RenderFeature`s matching `scope` (`"screen"` by default) on `target`. */
  drawAfterUI(
    view: View,
    target: Texture,
    pixelRatio: number,
    scope: PostScope = "screen",
    viewport?: { readonly width: number; readonly height: number },
  ): void {
    const features = this.options.features?.();
    if (!features || features.length === 0) return;
    const { world } = this.options.app;
    const tokens = this.tokensScratch;
    tokens.length = 0;
    const vp = viewport ?? view.viewport;
    tokens.push(
      scope,
      this.tier,
      vp.width,
      vp.height,
      pixelRatio,
      this.options.featureVersion?.() ?? 0,
    );
    let activeCount = 0;
    for (let i = 0; i < features.length; i++) {
      const f = features[i]!;
      const fScope = f.postScope ?? "screen";
      if (f.hook === "afterUI" && fScope === scope && f.isActive(view, world, this.tier)) {
        tokens.push(f.id);
        activeCount++;
      }
    }
    if (activeCount === 0) return;

    let plan: AfterUiPlan | undefined;
    for (let i = 0; i < this.afterUiPlans.length; i++) {
      const candidate = this.afterUiPlans[i]!;
      if (
        candidate.scope === scope &&
        candidate.target === target &&
        candidate.camera === view.camera &&
        candidate.view.kind === view.kind &&
        candidate.view.cameraWorld === view.cameraWorld
      ) {
        plan = candidate;
        plan.usedAt = this.frame;
        break;
      }
    }
    if (!plan) {
      plan = {
        scope,
        target,
        camera: view.camera,
        usedAt: this.frame,
        view,
        width: vp.width,
        height: vp.height,
        pixelRatio,
        tier: this.tier,
      };
      this.afterUiPlans.push(plan);
    } else {
      if (plan.width !== vp.width || plan.height !== vp.height || plan.pixelRatio !== pixelRatio)
        this.targets.resized();
      plan.view = view;
      plan.width = vp.width;
      plan.height = vp.height;
      plan.pixelRatio = pixelRatio;
      plan.tier = this.tier;
    }
    if (!plan.recording || !tokensEqual(plan.recording.tokens, tokens)) {
      plan.recording = undefined;
      const holder = plan;
      const compiled = buildRenderGraph((builder, outputTarget) => {
        const ctx: FeatureRecordContext = {
          get view() {
            return holder.view;
          },
          world,
          get tier() {
            return holder.tier;
          },
          colorTarget: outputTarget,
          outputTarget,
          get pixelRatio() {
            return holder.pixelRatio;
          },
          get width() {
            return holder.width;
          },
          get height() {
            return holder.height;
          },
        };
        for (let i = 0; i < features.length; i++) {
          const f = features[i]!;
          const fScope = f.postScope ?? "screen";
          if (
            f.hook === "afterUI" &&
            fScope === scope &&
            f.isActive(holder.view, world, holder.tier)
          ) {
            f.record(builder, ctx);
          }
        }
      });
      plan.recording = { tokens: tokens.slice(), compiled };
    }

    const gl =
      scope === "per-view" && this.renderer.name === "webgl"
        ? (this.renderer as WebGLRenderer).gl
        : undefined;
    const canScissor =
      gl !== undefined &&
      target.source.pixelHeight > 1 &&
      typeof gl.scissor === "function" &&
      typeof gl.enable === "function" &&
      typeof gl.disable === "function" &&
      typeof gl.isEnabled === "function" &&
      typeof gl.getParameter === "function";

    let scissor: AfterUiScissor | undefined;
    if (canScissor && gl) {
      const res = target.source._resolution || pixelRatio || 1;
      const px = Math.round(target.frame.x * res);
      const py = Math.round(target.frame.y * res);
      const pw = Math.max(1, Math.round(target.frame.width * res));
      const ph = Math.max(1, Math.round(target.frame.height * res));
      const scissorY =
        target.source === this.renderer.view?.texture?.source
          ? target.source.pixelHeight - py - ph
          : py;
      scissor = { gl, x: px, y: scissorY, width: pw, height: ph };
    }
    this.executeCompiledGraph(
      plan.recording.compiled,
      target,
      target.source.format ?? "rgba8unorm",
      pixelRatio,
      view,
      undefined,
      scissor,
    );
  }

  private executeCompiledGraph(
    compiled: CompiledRenderGraph,
    outputTarget: Texture,
    outputFormat: string,
    pixelRatio: number,
    view: View,
    destination?: number,
    scissor?: AfterUiScissor,
  ): void {
    const diag = activeDiagnostic(this.renderer);
    this.targets.resolveGraph(
      compiled,
      this.resolvedScratch,
      diag ? this.aliasedFromScratch : undefined,
    );
    this.activeOutput = outputTarget;
    const prevScissorTest = scissor
      ? Boolean(scissor.gl.isEnabled(scissor.gl.SCISSOR_TEST))
      : false;
    const prevScissorBox = scissor
      ? (scissor.gl.getParameter(scissor.gl.SCISSOR_BOX) as Int32Array | undefined)
      : undefined;
    const runPass = (pass: CompiledRenderPass) => {
      if (scissor) {
        if (pass.writes.includes(compiled.outputHandle)) {
          scissor.gl.enable(scissor.gl.SCISSOR_TEST);
          scissor.gl.scissor(scissor.x, scissor.y, scissor.width, scissor.height);
        } else {
          scissor.gl.disable(scissor.gl.SCISSOR_TEST);
        }
      }
      pass.execute(this.passCtx);
    };
    try {
      const { passes, textures } = compiled;
      if (!diag) {
        for (let i = 0; i < passes.length; i++) {
          runPass(passes[i]!);
        }
        return;
      }

      const viewTextureSource = this.renderer.view?.texture?.source;
      const isScreen = outputTarget.source === viewTextureSource;
      const outFmt = outputTarget.source.format || outputFormat;
      const outRes = outputTarget.source.resolution || pixelRatio || 1;
      const outW = Math.max(
        1,
        Math.round((outputTarget.frame.width || outputTarget.source.width) * outRes),
      );
      const outH = Math.max(
        1,
        Math.round((outputTarget.frame.height || outputTarget.source.height) * outRes),
      );
      const outName = isScreen ? "canvas" : outputTarget.label || "output";
      const outBytes = isScreen ? 0 : outW * outH * bytesPerPixel(outFmt);

      const attribution = {
        view: {
          world: view.cameraWorld ? ("presentation" as const) : ("game" as const),
          entity: view.camera,
          seat: view.seat ?? 0,
          ...(destination !== undefined && { destination }),
        },
      };
      for (let i = 0; i < passes.length; i++) {
        const pass = passes[i]!;
        const writeHandle = pass.writes[0] ?? 0;
        if (writeHandle === 0) {
          diag.beginPass(
            pass.name,
            outName,
            outFmt,
            outW,
            outH,
            outBytes,
            undefined,
            outputTarget.source,
            attribution,
          );
        } else {
          const tex = textures.find((t) => t.handle === writeHandle);
          const resolved = this.resolvedScratch[writeHandle];
          const tW = tex
            ? Math.max(1, Math.round(tex.desc.width * tex.desc.resolution))
            : (resolved?.source.pixelWidth ?? 1);
          const tH = tex
            ? Math.max(1, Math.round(tex.desc.height * tex.desc.resolution))
            : (resolved?.source.pixelHeight ?? 1);
          const tFmt = tex?.desc.format ?? resolved?.source.format ?? "rgba8unorm";
          const tName = tex?.debugName ?? `target${writeHandle}`;
          const tBytes = tW * tH * bytesPerPixel(tFmt);
          diag.beginPass(
            pass.name,
            tName,
            tFmt,
            tW,
            tH,
            tBytes,
            this.aliasedFromScratch[writeHandle],
            resolved?.source,
            attribution,
          );
        }
        try {
          for (const handle of pass.reads) {
            const texture =
              handle === compiled.outputHandle ? outputTarget : this.resolvedScratch[handle];
            if (texture) diag.read(texture.source);
          }
          runPass(pass);
        } finally {
          diag.endPass();
        }
      }
    } finally {
      if (scissor) {
        if (prevScissorBox) {
          scissor.gl.scissor(
            prevScissorBox[0]!,
            prevScissorBox[1]!,
            prevScissorBox[2]!,
            prevScissorBox[3]!,
          );
        }
        if (prevScissorTest) scissor.gl.enable(scissor.gl.SCISSOR_TEST);
        else scissor.gl.disable(scissor.gl.SCISSOR_TEST);
      }
      this.activeOutput = undefined;
    }
  }

  endFrame(): void {
    this.targets.endFrame();
    this.frame++;
    for (let i = this.viewPlans.length - 1; i >= 0; i--) {
      if (this.frame - this.viewPlans[i]!.usedAt > PLAN_KEEP_FRAMES) {
        this.viewPlans.splice(i, 1);
      }
    }
    for (let i = this.afterUiPlans.length - 1; i >= 0; i--) {
      if (this.frame - this.afterUiPlans[i]!.usedAt > PLAN_KEEP_FRAMES) {
        this.afterUiPlans.splice(i, 1);
      }
    }
  }

  releaseBorrowedTargets(): void {
    canvasGroupPipe(this.renderer)?.abort();
    this.targets.releaseAll();
  }

  dispose(): void {
    canvasGroupPipe(this.renderer)?.abort();
    canvasGroupPipe(this.renderer)?.setPool(undefined);
    this.lights?.dispose();
    this.post.dispose();
    if (typeof ENGINE_SPATIAL_AA === "undefined" || ENGINE_SPATIAL_AA) this.filter?.dispose();
    this.copy.destroy();
    this.pixels.destroy();
    this.targets.dispose();
    this.viewPlans.length = 0;
    this.afterUiPlans.length = 0;
    this._lastGraph = undefined;
  }

  private acquireViewPlan(view: View, out: ViewOutput): ViewPlan {
    const { source } = out.target;
    for (let i = 0; i < this.viewPlans.length; i++) {
      const plan = this.viewPlans[i]!;
      if (
        plan.targetSource === source &&
        plan.camera === view.camera &&
        plan.frameState.view.kind === view.kind &&
        plan.frameState.view.cameraWorld === view.cameraWorld &&
        plan.frameState.out.destination === out.destination
      ) {
        plan.usedAt = this.frame;
        return plan;
      }
    }
    const vp = out.viewport ?? view.viewport;
    const plan: ViewPlan = {
      targetSource: source,
      camera: view.camera,
      usedAt: this.frame,
      stagePool: [],
      passScratch: [],
      postPassPool: {},
      frameState: {
        view,
        out,
        pixelRatio: out.pixelRatio,
        viewportX: vp.x,
        viewportY: vp.y,
        width: vp.width,
        height: vp.height,
        time: 0,
        tier: this.tier,
        requestedAA: "off",
        missingShader: false,
        groups: undefined,
        grid: undefined,
        clear: out.clear,
        shownLayers: [],
        pixelLayers: [],
        sharpLayers: [],
        groupData: [],
        sharpGroupData: [],
        stages: [],
        readyStages: [],
      },
    };
    this.viewPlans.push(plan);
    return plan;
  }

  private compileViewGraph(
    plan: ViewPlan,
    profile: QualityRenderProfile,
    outFormat: TEXTURE_FORMATS,
    hasPost: boolean,
    deband: boolean,
    aa?: AAMode,
  ): RecordedView {
    const state = plan.frameState;
    const { world } = this.options.app;
    const features = this.options.features?.();
    const fullSpec = this.wholePixels(state.width, state.height, state.pixelRatio);
    const picFormat = hasPost ? profile.hdrFormat : (outFormat as "rgba8unorm" | "rgba16float");

    let colorTarget = 0;
    const compiled = buildRenderGraph((builder, outputTarget) => {
      const linearSpatial = state.view.kind === "3d" && state.readyStages.length > 0;
      // Dither exactly where the encoded spatial image first narrows to eight bits.
      const floatDisplay = linearSpatial && this.options.halfFloat;
      const ditherAt = !deband
        ? undefined
        : !linearSpatial
          ? "camera"
          : aa && floatDisplay
            ? "aa"
            : "post";
      const display =
        (typeof ENGINE_SPATIAL_AA === "undefined" || ENGINE_SPATIAL_AA) && aa
          ? builder.createTexture("display", {
              ...fullSpec,
              // Preserve sub-byte gradients until the last dither on capable hardware.
              format: floatDisplay ? "rgba16float" : "rgba8unorm",
              scaleMode: "linear",
            })
          : outputTarget;
      let spatialPass: RenderPassSpec | undefined;
      let published: SpatialTarget | undefined;
      colorTarget = hasPost
        ? builder.createTexture("picture", (passes) => {
            // Only a surviving writer besides the spatial producer needs a
            // writable copy. Readers can sample the resolved world at its own scale.
            const writable =
              !spatialPass ||
              passes.some((pass) => pass !== spatialPass && pass.writes.includes(colorTarget));
            const external = linearSpatial && !writable;
            if (external) {
              published = {
                publish: (texture) => {
                  this.resolvedScratch[colorTarget] = texture;
                },
              };
            }
            return {
              ...(external && state.out.worldWidth && state.out.worldHeight
                ? { width: state.out.worldWidth, height: state.out.worldHeight, resolution: 1 }
                : fullSpec),
              format: profile.hdrFormat,
              encoding: linearSpatial ? "linear" : "srgb",
              external,
              scaleMode: "linear",
              antialias: writable && this.options.antialias,
            };
          })
        : display;

      const featureCtx: FeatureRecordContext = {
        get view() {
          return plan.frameState.view;
        },
        world,
        get tier() {
          return plan.frameState.tier;
        },
        colorTarget,
        outputTarget,
        get pixelRatio() {
          return plan.frameState.pixelRatio;
        },
        get width() {
          return plan.frameState.width;
        },
        get height() {
          return plan.frameState.height;
        },
      };

      const emitFeatures = (hook: RenderPassHook) => {
        if (!features) return;
        for (let i = 0; i < features.length; i++) {
          const f = features[i]!;
          if (f.hook === hook && f.isActive(state.view, world, state.tier)) {
            f.record(builder, featureCtx);
          }
        }
      };

      emitFeatures("beforeWorld");

      const recordGroupTarget = (
        targetHandle: number,
        targetFormat: "rgba8unorm" | "rgba16float",
        isMainPassTarget: boolean,
        useGrid: boolean,
        useSharp: boolean,
      ) => {
        const readView = (s: ViewFrameState) => (useGrid ? s.grid!.view : requireView2D(s.view));
        const readOriginX = (s: ViewFrameState) =>
          useGrid ? s.grid!.view.viewport.x : s.viewportX;
        const readOriginY = (s: ViewFrameState) =>
          useGrid ? s.grid!.view.viewport.y : s.viewportY;
        const readLayers = (s: ViewFrameState) =>
          useGrid ? s.pixelLayers : useSharp ? s.sharpLayers : s.shownLayers;
        const readGroupData = (s: ViewFrameState, gi: number) =>
          useSharp ? s.sharpGroupData[gi]! : s.groupData[gi]!;
        const readSize = (s: ViewFrameState) => {
          const sz = this.measureSizeScratch;
          if (useGrid) {
            sz.width = s.grid!.view.viewport.width;
            sz.height = s.grid!.view.viewport.height;
            sz.pixelRatio = 1;
          } else {
            sz.width = s.width;
            sz.height = s.height;
            sz.pixelRatio = s.pixelRatio;
          }
          return sz;
        };

        const preservesIncoming =
          isMainPassTarget && !hasPost && state.clear === undefined && !useGrid;

        if (!state.groups) {
          builder.declarePass({
            name: useGrid ? "worldPixels" : useSharp ? "worldSharp" : "world",
            reads: preservesIncoming || useSharp ? [targetHandle] : [],
            writes: [targetHandle],
            execute: (ctx) => {
              const s = plan.frameState;
              const clear = useSharp
                ? undefined
                : isMainPassTarget && !hasPost
                  ? s.clear
                  : (s.clear ?? clearColor(s.view.clearColor));
              this.drawLayers(
                readView(s),
                readLayers(s),
                ctx.texture<Texture>(targetHandle),
                clear,
                readOriginX(s),
                readOriginY(s),
              );
            },
          });
          if (!useSharp) emitFeatures("afterOpaque");
          return;
        }

        let opaqueEmitted = false;
        const groupCount = state.groups.length;
        for (let gi = 0; gi < groupCount; gi++) {
          const group = state.groups[gi]!;
          const gd = readGroupData(state, gi);
          const first = gi === 0 && isMainPassTarget && !useSharp;
          if (gd.layers.length === 0 && !first) continue;

          if (first || !group.lit) {
            const readsExisting = (first && preservesIncoming) || !first;
            builder.declarePass({
              name: `worldGroup${gi}`,
              reads: readsExisting ? [targetHandle] : [],
              writes: [targetHandle],
              execute: (ctx) => {
                const s = plan.frameState;
                const clear = first
                  ? hasPost || useGrid
                    ? (s.clear ?? clearColor(s.view.clearColor))
                    : s.clear
                  : undefined;
                this.drawLayers(
                  readView(s),
                  readGroupData(s, gi).layers,
                  ctx.texture<Texture>(targetHandle),
                  clear,
                  readOriginX(s),
                  readOriginY(s),
                );
              },
            });
            if (!useSharp && !opaqueEmitted) {
              opaqueEmitted = true;
              emitFeatures("afterOpaque");
            }
            if (group.lit && this.lights) {
              this.recordLightPasses(
                builder,
                plan,
                targetHandle,
                gi,
                gd.info,
                readView,
                readOriginX,
                readOriginY,
                readGroupData,
                readSize,
              );
            }
            continue;
          }

          // Isolated lit group: render into transient `layer`, light it, then copy over `targetHandle`.
          const layerSpec = useGrid
            ? {
                width: state.grid!.view.viewport.width,
                height: state.grid!.view.viewport.height,
                resolution: 1,
                format: targetFormat,
                scaleMode: "linear" as const,
              }
            : {
                width: fullSpec.width,
                height: fullSpec.height,
                resolution: fullSpec.resolution,
                format: targetFormat,
                scaleMode: "linear" as const,
              };
          const layerHandle = builder.createTexture(`layer${gi}`, layerSpec);
          builder.declarePass({
            name: `layerDraw${gi}`,
            reads: [],
            writes: [layerHandle],
            execute: (ctx) => {
              const s = plan.frameState;
              this.drawLayers(
                readView(s),
                readGroupData(s, gi).layers,
                ctx.texture<Texture>(layerHandle),
                [0, 0, 0, 0],
                readOriginX(s),
                readOriginY(s),
              );
            },
          });
          if (this.lights) {
            this.recordLightPasses(
              builder,
              plan,
              layerHandle,
              gi,
              gd.info,
              readView,
              readOriginX,
              readOriginY,
              readGroupData,
              readSize,
            );
          }
          builder.declarePass({
            name: `layerCopy${gi}`,
            reads: [layerHandle, targetHandle],
            writes: [targetHandle],
            execute: (ctx) => {
              this.copy.draw(
                this.renderer,
                { uTexture: ctx.texture<Texture>(layerHandle).source },
                ctx.texture<Texture>(targetHandle),
              );
            },
          });
        }
        if (!useSharp && !opaqueEmitted) {
          emitFeatures("afterOpaque");
        }
      };

      if (state.view.kind === "3d") {
        const { drawSpatial } = this.options;
        if (!drawSpatial)
          throw new Error(`[render-pixi] camera ${state.view.camera} requires graphics3D()`);
        spatialPass = {
          name: "world3D",
          reads: [],
          writes: [colorTarget],
          execute: (ctx) => {
            const { view, out } = plan.frameState;
            if (view.kind !== "3d") throw new Error("[render-pixi] mismatched spatial view plan");
            const target = published ?? ctx.texture<Texture>(colorTarget);
            drawSpatial(view, out, target, linearSpatial, state.post!, ditherAt === "camera");
          },
        };
        builder.declarePass(spatialPass);
        emitFeatures("afterOpaque");
      } else if (!state.grid) {
        recordGroupTarget(colorTarget, picFormat, true, false, false);
      } else {
        const pixelsFormat = hasPost
          ? profile.hdrFormat
          : ((outFormat === "rgba16float" ? "rgba16float" : "rgba8unorm") as
              "rgba8unorm" | "rgba16float");
        const pixelsHandle = builder.createTexture("pixels", {
          width: state.grid.view.viewport.width,
          height: state.grid.view.viewport.height,
          resolution: 1,
          format: pixelsFormat,
          scaleMode: "linear",
        });
        recordGroupTarget(pixelsHandle, pixelsFormat, true, true, false);
        builder.declarePass({
          name: "pixelUpscale",
          reads:
            !hasPost && state.clear === undefined ? [pixelsHandle, colorTarget] : [pixelsHandle],
          writes: [colorTarget],
          execute: (ctx) => {
            const s = plan.frameState;
            this.pixels.draw(
              this.renderer,
              s.grid!,
              ctx.texture<Texture>(pixelsHandle),
              ctx.texture<Texture>(colorTarget),
            );
          },
        });
        if (state.sharpLayers.length > 0) {
          recordGroupTarget(colorTarget, picFormat, false, false, true);
        }
      }

      emitFeatures("afterWorld");
      emitFeatures("beforePost");

      if (hasPost) {
        const readyCount = state.readyStages.length;
        if (readyCount === 0) {
          builder.declarePass({
            name: "postFallbackCopy",
            reads: [colorTarget],
            writes: [display],
            execute: (ctx) => {
              const s = plan.frameState;
              this.post.run(
                this.renderer,
                s.readyStages,
                ctx.texture<Texture>(colorTarget),
                ctx.texture<Texture>(display),
                this.fillPostView(s),
                false,
                s.view.kind === "2d",
              );
            },
          });
        } else {
          let fromHandle = colorTarget;
          const picPxW = Math.max(1, Math.round(state.width * state.pixelRatio));
          const picPxH = Math.max(1, Math.round(state.height * state.pixelRatio));
          for (let k = 0; k < readyCount; k++) {
            const stage = state.readyStages[k]!;
            const isFinal = k === readyCount - 1;
            const scale = linearSpatial && stage.reader?.kind === "shader" ? stage.reader.scale : 1;
            const toHandle = isFinal
              ? display
              : builder.createTexture(`post${k}`, {
                  ...(linearSpatial
                    ? {
                        width: Math.max(1, Math.floor((state.out.worldWidth ?? picPxW) * scale)),
                        height: Math.max(1, Math.floor((state.out.worldHeight ?? picPxH) * scale)),
                        resolution: 1,
                      }
                    : fullSpec),
                  format: profile.hdrFormat,
                  encoding: linearSpatial ? "linear" : "srgb",
                  scaleMode: "linear",
                });
            const cs = stageColorSpace(profile.linearHdr, k, readyCount, linearSpatial);
            const stageFrom = fromHandle;
            const stageIndex = k;
            const stageDither = isFinal && (linearSpatial ? ditherAt === "post" : profile.dither);

            if (stage.reader?.kind === "bloom") {
              const count = this.post.bloom.planLevels(
                picPxW,
                picPxH,
                state.tier,
                this.bloomLevelsScratch,
              );
              const bloomHandles: number[] = [];
              for (let b = 0; b < count; b++) {
                const lv = this.bloomLevelsScratch[b]!;
                bloomHandles.push(
                  builder.createTexture(`bloom${b}`, {
                    width: lv.width,
                    height: lv.height,
                    resolution: 1,
                    format: lv.format,
                    scaleMode: "linear",
                  }),
                );
              }
              const firstBloom = bloomHandles[0]!;
              const bloomInputMode: BloomInputMode =
                cs === "ldr" ? 0 : cs === "hdr-in" || cs === "hdr-io" ? 1 : 2;
              builder.declarePass({
                name: `bloomPrefilter${stageIndex}`,
                reads: [stageFrom],
                writes: [firstBloom],
                execute: (ctx) => {
                  const s = plan.frameState;
                  const settings = s.readyStages[stageIndex]!.reader as PostPass<"bloom">;
                  this.post.bloom.runPrefilter(
                    this.renderer,
                    ctx.texture<Texture>(stageFrom),
                    ctx.texture<Texture>(firstBloom),
                    settings,
                    bloomInputMode,
                  );
                },
              });
              for (let b = 1; b < count; b++) {
                const prevH = bloomHandles[b - 1]!;
                const currH = bloomHandles[b]!;
                builder.declarePass({
                  name: `bloomDown${stageIndex}_${b}`,
                  reads: [prevH],
                  writes: [currH],
                  execute: (ctx) => {
                    this.post.bloom.runDown(
                      this.renderer,
                      ctx.texture<Texture>(prevH),
                      ctx.texture<Texture>(currH),
                    );
                  },
                });
              }
              for (let b = count - 1; b > 0; b--) {
                const srcH = bloomHandles[b]!;
                const dstH = bloomHandles[b - 1]!;
                builder.declarePass({
                  name: `bloomUp${stageIndex}_${b}`,
                  reads: [srcH, dstH],
                  writes: [dstH],
                  execute: (ctx) => {
                    const s = plan.frameState;
                    const settings = s.readyStages[stageIndex]!.reader as PostPass<"bloom">;
                    this.post.bloom.runUp(
                      this.renderer,
                      ctx.texture<Texture>(srcH),
                      ctx.texture<Texture>(dstH),
                      settings,
                    );
                  },
                });
              }
              builder.declarePass({
                name: `postStage${stageIndex}`,
                reads: [stageFrom, firstBloom],
                writes: [toHandle],
                execute: (ctx) => {
                  const s = plan.frameState;
                  this.post.runStage(
                    this.renderer,
                    s.readyStages[stageIndex]!,
                    ctx.texture<Texture>(stageFrom),
                    ctx.texture<Texture>(toHandle),
                    ctx.texture<Texture>(firstBloom),
                    this.fillPostView(s),
                    cs,
                    stageDither,
                  );
                },
              });
            } else {
              builder.declarePass({
                name: `postStage${stageIndex}`,
                reads: [stageFrom],
                writes: [toHandle],
                execute: (ctx) => {
                  const s = plan.frameState;
                  this.post.runStage(
                    this.renderer,
                    s.readyStages[stageIndex]!,
                    ctx.texture<Texture>(stageFrom),
                    ctx.texture<Texture>(toHandle),
                    undefined,
                    this.fillPostView(s),
                    cs,
                    stageDither,
                  );
                },
              });
            }
            fromHandle = toHandle;
          }
        }
      }

      if ((typeof ENGINE_SPATIAL_AA === "undefined" || ENGINE_SPATIAL_AA) && aa)
        this.filter!.record(
          builder,
          aa,
          fullSpec,
          display,
          outputTarget,
          ditherAt === "aa",
          state.tier,
        );
      emitFeatures("afterPost");
    });
    return { tokens: this.tokensScratch.slice(), compiled, colorTarget, frameState: state };
  }

  private recordLightPasses(
    builder: RenderGraphBuilder,
    plan: ViewPlan,
    targetHandle: number,
    groupIndex: number,
    info: LightBufferInfo,
    readView: (s: ViewFrameState) => View2D,
    readOriginX: (s: ViewFrameState) => number,
    readOriginY: (s: ViewFrameState) => number,
    readGroupData: (s: ViewFrameState, gi: number) => GroupFrameData,
    readSize: (s: ViewFrameState) => {
      readonly width: number;
      readonly height: number;
      readonly pixelRatio: number;
    },
  ): void {
    const lights = this.lights!;
    let normalHandle: number | undefined;
    if (info.useNormals) {
      normalHandle = builder.createTexture(`normal${groupIndex}`, {
        width: info.width,
        height: info.height,
        resolution: 1,
        format: "rgba8unorm",
        scaleMode: "linear",
      });
      const nH = normalHandle;
      builder.declarePass({
        name: `normalPass${groupIndex}`,
        reads: [],
        writes: [nH],
        execute: (ctx) => {
          const s = plan.frameState;
          const v = readView(s);
          const sz = readSize(s);
          const gd = readGroupData(s, groupIndex);
          gd.normalsDrawn = lights.drawNormals(
            this.renderer,
            gd.layers,
            ctx.texture<Texture>(nH),
            this.viewMatrix(v, readOriginX(s), readOriginY(s)),
            gd.info.width,
            gd.info.height,
            sz.width,
            sz.height,
          );
        },
      });
    }
    const lightHandle = builder.createTexture(`light${groupIndex}`, {
      width: info.width,
      height: info.height,
      resolution: 1,
      format: info.lightFormat,
      scaleMode: "linear",
    });
    const nH = normalHandle;
    builder.declarePass({
      name: `lightDraw${groupIndex}`,
      reads: nH !== undefined ? [nH] : [],
      writes: [lightHandle],
      execute: (ctx) => {
        const s = plan.frameState;
        const v = readView(s);
        const sz = readSize(s);
        const gd = readGroupData(s, groupIndex);
        lights.drawLights(
          this.renderer,
          s.groups![groupIndex]!,
          ctx.texture<Texture>(lightHandle),
          nH !== undefined && gd.normalsDrawn ? ctx.texture<Texture>(nH) : undefined,
          this.viewMatrix(v, readOriginX(s), readOriginY(s)),
          gd.info.width,
          gd.info.height,
          sz.width,
          sz.height,
          s.tier,
        );
      },
    });
    builder.declarePass({
      name: `lightComposite${groupIndex}`,
      reads: [lightHandle, targetHandle],
      writes: [targetHandle],
      execute: (ctx) => {
        const s = plan.frameState;
        lights.compositeLights(
          this.renderer,
          s.groups![groupIndex]!,
          ctx.texture<Texture>(lightHandle),
          ctx.texture<Texture>(targetHandle),
          s.tier,
        );
      },
    });
  }

  /** What a view with post effects is drawn into first. */
  private picture(tier: QualityTier, antialias: boolean, kind: "2d" | "3d" = "2d"): Texture {
    return this.targets.get("picture", {
      width: 1,
      height: 1,
      resolution: 1,
      format: (kind === "3d" && this.options.spatialProfile
        ? this.options.spatialProfile(tier)
        : qualityRenderProfile(tier, this.options.halfFloat, kind)
      ).hdrFormat,
      antialias,
    });
  }

  private wholePixels(width: number, height: number, resolution: number) {
    const whole = (v: number) => Math.max(1, Math.round(v * resolution)) / resolution;
    return { width: whole(width), height: whole(height), resolution };
  }

  private drawLayers(
    view: View2D,
    layers: readonly number[],
    target: Texture,
    clear: Rgba | undefined,
    originX = view.viewport.x,
    originY = view.viewport.y,
  ): void {
    const { containers, world } = this.options;
    for (let i = 0; i < containers.length; i++) {
      const container = containers[i]!;
      if (container.parent === world) container.visible = layers.includes(i);
    }
    this.renderer.render({
      container: world,
      target,
      transform: this.viewMatrix(view, originX, originY),
      clear: clear !== undefined,
      ...(clear ? { clearColor: clear } : {}),
    });
  }

  private fillPostView(s: ViewFrameState) {
    const pv = this.postViewScratch;
    pv.width = s.width;
    pv.height = s.height;
    pv.pixelRatio = s.pixelRatio;
    pv.time = s.time;
    pv.tier = s.tier;
    pv.camera = s.view.camera;
    pv.cameraWorld = s.view.cameraWorld;
    return pv;
  }

  /** World to viewport pixels: a render target starts at its own top-left corner. */
  private viewMatrix(
    { matrix: m, viewport }: View2D,
    originX = viewport.x,
    originY = viewport.y,
  ): Matrix {
    return this.matrix.set(m.a, m.b, m.c, m.d, m.tx - originX, m.ty - originY);
  }
}
