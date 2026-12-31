import type { AssetsApi } from "@takten/assets";
import { Camera3D, spatialViewsForPreparation } from "@takten/camera";
import { Time, type App } from "@takten/core";
import { NULL_ENTITY, type EntityId, type World } from "@takten/ecs";
import {
  defaultResidency,
  LightProbeView3D,
  SpatialMaterials,
  type ResidencyPolicy,
} from "@takten/graphics3d";
import { logger } from "@takten/log";
import { affine3D } from "@takten/math";
import { Particles } from "@takten/particles";
import type { ParticlePreparation3D } from "@takten/particles/spatial";
import {
  Render,
  RenderTarget2D,
  readShaderParamsInto,
  PostShader,
  shaderParamSize,
  SpatialLightingCapture,
  DepthOfField,
  postChain,
  postEffects,
  qualityLevel,
  isSpatialDisplayPass,
  spatialCameraPost,
  spatialExposure,
  spatialQualityDiagnostic,
  trackRenderTimeline,
  view3D,
  worldOfCamera,
} from "@takten/render";
import type {
  RenderVariant,
  ViewRef,
  ResolutionPolicy,
  ModelSurfaceOptions,
  PhysicalResourceLedger,
  QualityTier,
  SpatialPick,
  SurfaceProgram,
  TargetView,
  View,
  View3D,
  ViewCost,
  RenderSize,
  RenderFrameDiagnostic,
  SpatialCameraPost,
} from "@takten/render";
import {
  Container,
  RenderTexture,
  Sprite,
  Texture,
  type Renderer,
  type TextureSource,
} from "pixi.js";
import {
  Box3,
  Vector3,
  WebGLRenderer,
  WebGLRenderTarget,
  Mesh,
  type Material,
  DirectionalLight,
  OrthographicCamera,
  PerspectiveCamera,
  Scene,
} from "three";

import type { PixiPlatform, PixiRenderOptions } from "../backend";
import type { Compositor, SpatialTarget, ViewOutput } from "../compositor";
import { canUseSpatialDisplay, postPassReady } from "../post";
import { graphAttachmentBytes } from "../pool";
import type { FrameCounter } from "../stats";
import { activeDiagnostic } from "../diagnostics";
import { checkTargetOrder } from "../targetOrder";
import type { SpatialDevice, ViewColor } from "./device";
import {
  instantiateModel,
  modelDescriptor,
  modelInstance,
  registerModels,
  type ModelInstance,
} from "./models";
import type { ModelSource } from "./modelLoader";
import { prepareIds, SpatialPicker } from "./pick";
import { Cutaways } from "./cutaway";
import { prepareSpatialCamera } from "./depth";
import { surfaceWgsl } from "./programs";
import { SpatialScene, validateModelSlot, type SceneOutput } from "./scene";
import { defaultSurface, Surfaces } from "./materials";
import { associatedRole } from "../astc";
import { ViewMaterials, ViewSurfaceCapture } from "./viewMaterials";
import { Decals } from "./decals";
import { inspectLightingPixel } from "./lightingPixel";
import { setLightingView } from "./lightingView";
import { Atmosphere } from "./atmosphere";
import { ViewLights } from "./lights";
import { ShadowCache } from "./casterCache";
import { minimumShadowTile } from "./shadowAtlas";
import { ViewResolution, worldRatio } from "./resolution";
import { registerLuts } from "./luts";
import { environmentImage } from "./environmentLoader";
import { reflectionSettings } from "./reflections";
import { indirectSettings } from "./indirect";

declare const ENGINE_SPATIAL_AA: boolean | undefined;
declare const ENGINE_WEBGPU: boolean | undefined;
declare const ENGINE_RENDER_DEBUG: boolean | undefined;
declare const ENGINE_SPATIAL_SSR: boolean | undefined;
declare const ENGINE_SPATIAL_SSIL: boolean | undefined;

export type SpatialOverlay = (
  scene: Scene,
  camera: PerspectiveCamera | OrthographicCamera,
) => void | (() => void);

interface Generation {
  debug?: "loading" | Error | import("./debugViews").DebugFactory;
  readonly layer: Container;
  readonly picture: Sprite;
  readonly renderer: Renderer;
  readonly device: SpatialDevice;
  readonly ledger?: PhysicalResourceLedger;
  readonly scene: SpatialScene;
  readonly picker: SpatialPicker | undefined;
}

interface Output extends SceneOutput {
  frozen?: Pick<ViewCost, "hdr" | "samples">;
}

const warmupSize = 4;

const matches = (a: View3D, b: View3D) =>
  a.camera === b.camera && a.cameraWorld === b.cameraWorld && a.seat === b.seat;

/** GPU error scopes belong to the shared device. Pop before yielding to unrelated work. */
async function validatePass(gpu: GPUDevice | undefined, submit: () => void | Promise<unknown>) {
  if (!gpu) {
    await submit();
    return;
  }
  gpu.pushErrorScope("validation");
  let work;
  let validation;
  try {
    work = submit();
  } finally {
    validation = gpu.popErrorScope();
  }
  const [failure] = await Promise.all([validation, work]);
  if (failure) throw new Error(failure.message);
}

/** Three wraps the function in a larger shader. Check the original module while its line numbers are intact. */
async function checkSurfaceModule(gpu: GPUDevice, shader: SurfaceProgram) {
  const code = surfaceWgsl(shader);
  const module = gpu.createShaderModule({ code, label: shader.sourceFile });
  const info = await module.getCompilationInfo();
  const error = info.messages.find((message) => message.type === "error");
  if (!error) return;
  const line = code.split("\n")[error.lineNum - 1];
  const sourceLine = line && /\/\/ takten:(\d+.*)/.exec(line)?.[1];
  const location = sourceLine ? `:${sourceLine}` : ` (generated line ${error.lineNum})`;
  throw new Error(`WebGPU ${shader.sourceFile}${location}: ${error.message}`);
}

/** One application owns the model bindings. A replacement device owns fresh pictures and reads. */
export class SpatialFrame {
  readonly environmentImage = environmentImage;
  private readonly policy: ResidencyPolicy;
  private readonly luts: ReturnType<typeof registerLuts>;
  private seconds = 0;
  private readonly resolutions: { ref: ViewRef; controller: ViewResolution }[] = [];

  resolution(ref: ViewRef, policy?: ResolutionPolicy) {
    const world = ref.world === "game" ? this.app.world : this.app.presentation;
    if (ref.destination !== undefined || !world.isAlive(ref.entity))
      throw new Error("[render-pixi] resolution requires a live screen camera, got " + ref.entity);
    const index = this.resolutions.findIndex(
      (slot) =>
        slot.ref.world === ref.world &&
        slot.ref.entity === ref.entity &&
        slot.ref.seat === ref.seat,
    );
    if (!policy) {
      if (index >= 0) this.resolutions.splice(index, 1);
      return;
    }
    const entry = { ref: { ...ref }, controller: new ViewResolution({ ...policy }) };
    if (index >= 0) this.resolutions[index] = entry;
    else this.resolutions.push(entry);
  }

  private controller(view: View3D) {
    const tag = worldOfCamera(view, this.app.world) === this.app.world ? "game" : "presentation";
    return this.resolutions.find(
      ({ ref }) => ref.world === tag && ref.entity === view.camera && ref.seat === (view.seat ?? 0),
    )?.controller;
  }

  scaled(view: View3D, out: ViewOutput, tier: QualityTier): ViewOutput {
    const { width, height } = out.viewport ?? view.viewport;
    const limit = this.generation?.device.caps?.().maxTextureSize ?? Infinity;
    const ratio = worldRatio(width, height, out.pixelRatio, limit, tier, this.controller(view));
    return {
      ...out,
      worldWidth: Math.max(1, Math.floor(width * ratio)),
      worldHeight: Math.max(1, Math.floor(height * ratio)),
    };
  }
  private measuring = false;
  readonly materials: SpatialMaterials;
  private inspection?: import("@takten/render").DeblockInspection;
  inspectDeblocking(inspection?: import("@takten/render").DeblockInspection) {
    const gain = inspection?.gain ?? 8;
    if (!Number.isFinite(gain) || gain < 0)
      throw new Error("Deblocking gain must be finite and nonnegative");
    this.inspection = inspection && { mode: inspection.mode, gain };
    if (this.generation) this.generation.device.deblockInspection = this.inspection;
  }
  readonly cutaways: Cutaways;
  private completedStep: number | undefined;
  private prepared: SpatialScene | undefined;
  private preparation?: { scene: SpatialScene };
  private timeline: () => boolean;
  private readonly work: NonNullable<RenderFrameDiagnostic["spatial"]>["views"][number][] = [];
  private readonly viewCostList: ViewCost[] = [];
  private readonly models: ReturnType<typeof registerModels>;
  private readonly outputs: Output[] = [];
  private generation: Generation | undefined;
  overlay: SpatialOverlay | undefined;
  readonly inspectors = new Set<SpatialOverlay>();

  constructor(
    private readonly app: App,
    private readonly assets: AssetsApi,
    private readonly platform: PixiPlatform,
    private readonly textureOf: (handle: number) => Texture | undefined,
    private readonly visible: (entity: EntityId, of?: "presentation") => boolean,
    private readonly options: Pick<
      PixiRenderOptions,
      | "residency"
      | "contactShadows"
      | "ssr"
      | "ssil"
      | "spatialPicking"
      | "autoExposure"
      | "colorGrade"
      | "deband"
    >,
    private readonly shaderOf?: (handle: number) => import("@takten/render").ShaderDef | undefined,
  ) {
    this.policy = { ...defaultResidency, ...options.residency };
    for (const [name, value] of Object.entries(this.policy)) {
      const minimum = name === "maxLoads" || name === "uploadBytesPerFrame" ? 1 : 0;
      if (!Number.isSafeInteger(value) || value < minimum)
        throw new Error("[render-pixi] residency." + name + " must be an integer >= " + minimum);
    }
    this.materials = new SpatialMaterials(app);
    this.cutaways = new Cutaways(app);
    // The registry can already have readers waiting while the device is opening.
    this.models = registerModels(
      assets,
      platform,
      app,
      this.policy,
      "pending",
      this.prepareReplacementModel,
    );
    this.luts = registerLuts(assets, platform);
    this.timeline = trackRenderTimeline(app);
  }

  connect(
    renderer: Renderer,
    device: SpatialDevice,
    ledger?: PhysicalResourceLedger,
    astc: import("../astc").AstcSupport = false,
  ) {
    device.deblockInspection = this.inspection;
    this.models.budget.connect(device.backend, astc);
    // Pixi applies blend modes to children. Replace every pixel, including transparent ones.
    const layer = new Container();
    const picture = layer.addChild(new Sprite());
    picture.blendMode = "none";
    this.generation = {
      renderer,
      device,
      ledger,
      layer,
      picture,
      scene: new SpatialScene(
        this.app,
        this.assets,
        device,
        this.textureOf,
        this.visible,
        this.materials,
        ledger,
        this.policy,
        this.cutaways,
        this.options.contactShadows,
      ),
      picker:
        this.options.spatialPicking === false
          ? undefined
          : new SpatialPicker(this.app, device, () => this.timeline()),
    };
  }

  backfillResources(): void {
    this.generation?.device.backfillResources?.();
    this.generation?.scene.backfillResources();
  }

  model(handle: number) {
    return modelDescriptor(this.assets, handle);
  }

  modelSurface(world: World, entity: EntityId, options: ModelSurfaceOptions) {
    if (!this.generation) throw new Error("[render-pixi] no active spatial scene");
    return this.generation.scene.modelSurface(world, entity, options);
  }

  measure() {
    if (!this.generation) return;
    const scene = this.generation.scene.measure();
    const costs = this.generation.device.textureCosts?.();
    return {
      ...scene,
      ...costs,
      caps: this.generation.device.caps?.(),
      modelResidency: {
        ...this.models.budget.measure(),
        upload: this.generation.scene.modelUploads(),
      },
      textureBytes: scene.textureBytes + (costs?.textureBytes ?? 0),
      mipBytes: scene.mipBytes + (costs?.mipBytes ?? 0),
      targetBytes: scene.targetBytes + this.generation.device.targetBytes(),
      views: this.work.slice(),
    };
  }

  viewCosts(): readonly ViewCost[] {
    return this.viewCostList.slice();
  }

  record(
    view: View3D,
    target: number | undefined,
    counter: FrameCounter,
    // A refreshed view also uses the compositor's transient attachments.
    draw?: () => ReturnType<Compositor["draw"]>,
    pixelRatio = 1,
    viewport = view.viewport,
    out?: ViewOutput,
  ) {
    const beforePasses = counter.passCount;
    const before = counter.drawCount;
    const beforeTriangles = counter.triangleCount;
    const beforeIndirect = counter.indirectDrawCount;
    const scene = this.generation!.scene;
    const instances = scene.instanceCount;
    const { device } = this.generation!;
    const captures = device.captures;
    const physicalWidth = out?.worldWidth ?? Math.max(1, Math.round(viewport.width * pixelRatio));
    const physicalHeight =
      out?.worldHeight ?? Math.max(1, Math.round(viewport.height * pixelRatio));
    const resolution = target === undefined ? this.controller(view) : undefined;
    const session = activeDiagnostic(this.generation!.renderer);
    const request = session?.lighting;
    const world = worldOfCamera(view, this.app.world) === this.app.world ? "game" : "presentation";
    const capture =
      draw && request
        ? new SpatialLightingCapture(view, target, physicalWidth, physicalHeight, request, world)
        : undefined;
    const beforeCompiles = capture ? counter.compilationCount : 0;
    let plan: ReturnType<Compositor["draw"]> | undefined;
    const surfaces = draw && session ? new ViewSurfaceCapture() : undefined;
    scene.lighting = capture;
    scene.surfacesCapture = surfaces;
    this.measuring = true;
    try {
      plan = draw?.();
    } finally {
      scene.lighting = undefined;
      scene.surfacesCapture = undefined;
      this.measuring = false;
    }
    if (capture) capture.cost.compilations = counter.compilationCount - beforeCompiles;
    const indirectDraws = counter.indirectDrawCount - beforeIndirect;
    const viewDraws = counter.drawCount - before;
    const viewInstances = scene.instanceCount - instances;
    const viewCaptures = device.captures - captures;
    const triangles = indirectDraws ? undefined : counter.triangleCount - beforeTriangles;
    const skipped =
      draw && device.skippedSceneInputs.length ? device.skippedSceneInputs.slice() : undefined;
    const key = this.outputs.find((k) => k.destination === target && matches(k.view, view));
    const targetInfo = key ? device.viewTargetInfo?.(key) : undefined;
    const samples = targetInfo?.samples ?? key?.frozen?.samples ?? 1;
    const state = plan?.frameState;
    const lut = state?.post?.color?.lut;
    const quality =
      session && state && targetInfo
        ? spatialQualityDiagnostic(this.app.world, view, {
            tier: state.tier,
            samples,
            hdr: targetInfo.hdr,
            requestedAA: state.requestedAA,
            depth: !skipped?.includes("dof"),
            lutReady: !lut || !!this.textureOf(lut),
            skips: state.missingShader ? { shader: "loading" } : undefined,
          })
        : undefined;
    const batches = draw ? scene.batchStats() : [];
    this.work.push({
      ...(quality && { quality }),
      batches,
      ...(draw && { selection: scene.selection, particleRuns: scene.particleVisibility() }),
      ...(capture && { lighting: capture.report }),
      ...(surfaces && {
        surfaces: surfaces.report.snapshot(),
        // The weighted resolve reads two attachments outside the scene's mesh callbacks.
        peakSamplers: Math.max(surfaces.peakSamplers, targetInfo?.targets?.wboit ? 2 : 0),
      }),
      ...(targetInfo?.targets && { targetBytes: targetInfo.targets }),
      ...(draw && targetInfo?.occlusion && { occlusion: targetInfo.occlusion }),
      camera: view.camera,
      seat: view.seat ?? 0,
      world,
      ...(target !== undefined && { target }),
      refreshed: !!draw,
      instances: viewInstances,
      ...(indirectDraws
        ? { indirectDraws }
        : {
            estimatedParticleCoveragePx: draw ? scene.particleCoverage(view) : 0,
            triangles: triangles!,
          }),
      captures: viewCaptures,
      captureBytes: targetInfo?.captureBytes,
      ...(skipped && { skippedSceneInputs: skipped }),
      draws: viewDraws,
    });
    if (capture?.pixel && session && key)
      session.inspectLighting = () =>
        inspectLightingPixel(
          capture,
          scene,
          device,
          view,
          target,
          key,
          this.timeline,
          this.app.world,
        );
    this.viewCostList.push({
      batches,
      view: {
        world,
        entity: view.camera,
        seat: view.seat ?? 0,
        ...(target !== undefined ? { destination: target } : {}),
      },
      hdr: targetInfo?.hdr ?? key?.frozen?.hdr ?? false,
      physicalWidth,
      physicalHeight,
      ...(resolution && {
        resolution: {
          mode: resolution.policy.mode,
          scale: resolution.scale,
          ...(resolution.policy.mode === "adaptive" && { timing: "cpu-render" as const }),
        },
      }),
      samples,
      passes: counter.passCount - beforePasses,
      draws: viewDraws,
      instances: viewInstances,
      ...(triangles !== undefined ? { triangles } : {}),
      resolves: draw ? (targetInfo?.resolves ?? 0) : 0,
      opaqueCopies: viewCaptures,
      intermediateBytes: (targetInfo?.bytes ?? 0) + graphAttachmentBytes(plan?.compiled),
      depthBytes: targetInfo?.depthBytes ?? 0,
      resolveBytes: targetInfo?.resolveBytes ?? 0,
      multisampleBytes: targetInfo?.multisampleBytes ?? 0,
      reasons:
        out?.samples && out.samples > samples
          ? [...(skipped ?? []), "samplesReduced"]
          : (skipped ?? []),
    });
  }

  discard() {
    this.generation?.picker?.discard();
    this.releasePrepared();
  }

  private releasePrepared() {
    this.prepared?.dispose();
    this.prepared = undefined;
  }

  complete() {
    this.generation?.scene.endFrame();
    this.generation?.picker?.commit();
    this.completedStep = this.app.stepIndex;
  }

  get timelineCurrent() {
    return this.timeline();
  }

  get canCapture() {
    return (
      this.completedStep === this.app.stepIndex &&
      this.timeline() &&
      this.generation?.scene.complete
    );
  }

  /** Invalidate pending reads before reusing any camera output on a new timeline. */
  resetTimelineIfChanged() {
    if (this.timeline()) return false;
    this.invalidate();
    this.timeline = trackRenderTimeline(this.app);
    return true;
  }

  get pending() {
    return this.generation?.debug === "loading" || (this.generation?.scene.pending ?? false);
  }

  pendingView(view: View3D) {
    return this.generation?.scene.pendingView(view);
  }

  get available() {
    return this.generation?.device.available === true;
  }

  variantPlan(variant: RenderVariant, tier: QualityTier) {
    const generation = this.generation!;
    if (variant.passes.includes("pick") && !generation.picker)
      throw new Error("Spatial picking is disabled");
    const samples = Math.max(1, generation.device.sampleCount(variant.samples, tier));
    if (variant.samples !== undefined && samples !== variant.samples)
      throw new Error("Cannot prepare " + variant.samples + " samples at " + tier);
    if (variant.kind === "particle") {
      const particles = this.app.tryGet(Particles);
      if (!particles) throw new Error("Particles service unavailable");
      const space = variant.space ?? "world";
      const recipe = particles.prepareEffect3D(variant.path, space);
      if (
        variant.programRevision !== undefined &&
        recipe.programRevision !== variant.programRevision
      )
        throw new Error("Registered particle program differs from the selected revision");
      return {
        roots: recipe.roots,
        samples,
        particle: {
          execution: "cpu" as const,
          space,
          outputs: recipe.outputs,
          programRevision: recipe.programRevision,
        },
        prepare: (
          _handles: readonly number[],
          current: () => boolean,
          pin: (release: () => void) => void,
          gpu?: GPUDevice,
        ) => this.prepareParticles(variant, recipe, tier, current, pin, gpu),
      };
    }
    const roots = [{ asset: "model3d", path: variant.path }];
    let material;
    if (variant.kind === "material") {
      const { slot, shading, alphaMode, alphaCutoff, side, texture, detail, layers, program } =
        variant;
      for (const path of [texture, detail, layers])
        if (path) roots.push({ asset: "texture", path });
      material = {
        slot,
        shading: shading ?? defaultSurface.kind,
        alphaMode,
        alphaCutoff: alphaCutoff ?? defaultSurface.alphaCutoff,
        side: side ?? defaultSurface.side,
        texture,
        detail,
        layers,
        programRevision: program?.sourceHash,
      };
    }
    return {
      roots,
      samples,
      material,
      prepare: (
        handles: readonly number[],
        current: () => boolean,
        pin: (release: () => void) => void,
        gpu?: GPUDevice,
      ) =>
        this.prepareModel(
          variant,
          modelInstance(this.assets, handles[0]!, variant.scene ?? ""),
          tier,
          current,
          pin,
          gpu,
        ),
    };
  }

  private replacementDevice() {
    const generation = this.generation;
    if (!generation?.device.available)
      throw new Error("[render-pixi] cannot stage a replacement without an active graphics device");
    const { device, renderer } = generation;
    const three = device.renderer;
    const render = this.app.get(Render);
    const { deviceGeneration, quality } = render;
    const timeline = trackRenderTimeline(this.app);
    const current = () =>
      timeline() &&
      this.generation === generation &&
      render.deviceGeneration === deviceGeneration &&
      render.quality === quality &&
      device.available &&
      device.renderer === three;
    const gpu = "gpu" in renderer ? renderer.gpu.device : undefined;
    return { device, gpu, current, quality };
  }

  private readonly prepareReplacementModel = () => {
    const { current, gpu, quality } = this.replacementDevice();
    return {
      current,
      prepare: async (source: ModelSource, valid: () => boolean) => {
        for (const scene of source.descriptor.scenes) {
          if (!valid()) return;
          const model = instantiateModel(source, scene, valid);
          // Auxiliary scenes can carry only markers or skeleton roots. They have
          // no draw to stage. An explicitly requested variant must still draw.
          if (!model.root.getObjectByProperty("isMesh", true)) {
            model.dispose();
            continue;
          }
          await this.prepareModel(
            { kind: "model", passes: ["color"] },
            model,
            quality,
            valid,
            undefined,
            gpu,
          );
        }
      },
    };
  };

  readonly prepareReplacementTexture = (previous: Texture) => {
    const { device, gpu, current } = this.replacementDevice();
    return {
      current,
      prepare: async (next: Texture) => {
        await validatePass(gpu, () => device.prepareMaterialReplacement(previous, next));
        if (gpu) await gpu.queue.onSubmittedWorkDone();
      },
    };
  };

  /** A replacement can finish loading on a different device than the one that requested it. */
  readonly validateMaterialTexture = (source: TextureSource) => {
    const device = this.generation?.device;
    if (!device?.available)
      throw new Error(
        `[render-pixi] ${source.label}: cannot replace material texture without an active graphics device`,
      );
    device.validateMaterialTexture(source);
  };

  readIds(view: View3D, destination?: number) {
    const picker = this.generation?.picker;
    if (!picker) throw new Error("[render-pixi] spatial picking is unavailable");
    return picker.readIds(view, destination);
  }

  pick(view: View3D, x: number, y: number): Promise<SpatialPick> {
    return (
      this.generation?.picker?.pick(view, x, y) ??
      Promise.resolve({
        kind: "unavailable",
        reason: this.generation ? "spatial picking disabled" : "no active graphics device",
      })
    );
  }

  invalidate() {
    for (const key of this.outputs) {
      key.frozen = undefined;
      key.modelUses = undefined;
      if (this.options.autoExposure) this.generation?.device.resetExposure(key);
    }
    this.preparation = undefined;
    this.releasePrepared();
    this.completedStep = undefined;
    this.generation?.picker?.invalidate();
  }

  restore() {
    this.invalidate();
    this.generation?.scene.invalidateShadows();
    this.generation?.device.restore();
  }

  reads(view: View3D): Iterable<number> {
    return this.generation?.scene.reads(view) ?? [];
  }

  materialReader(view: View3D, handle: number) {
    return this.generation?.scene.materialReader(view, handle);
  }

  failedTarget(destination: number) {
    this.generation?.picker?.invalidateTarget(destination);
    for (const key of this.outputs) {
      if (key.destination !== destination) continue;
      key.frozen = undefined;
      key.modelUses = undefined;
      this.generation?.device.release(key);
    }
  }

  refresh(texture: Texture) {
    this.generation?.device.refresh(texture);
    this.generation?.picker?.commit();
  }

  begin(
    alpha: number,
    seconds: number,
    quality: QualityTier,
    views: readonly View[],
    targets: readonly TargetView[],
    writes: readonly TargetView[] = targets,
  ) {
    const generation = this.generation;
    if (!generation) return;
    const { device, scene, picker } = generation;
    // A live frame takes back the startup scene. Reloads use a private scene.
    if (this.preparation?.scene === scene) this.preparation = undefined;
    this.completedStep = undefined;
    this.work.length = 0;
    this.viewCostList.length = 0;
    this.seconds = seconds;
    for (let i = this.resolutions.length - 1; i >= 0; i--) {
      const { ref, controller } = this.resolutions[i]!;
      const world = ref.world === "game" ? this.app.world : this.app.presentation;
      if (!world.isAlive(ref.entity)) this.resolutions.splice(i, 1);
      else controller.advance();
    }
    device.beginFrame(seconds, quality);
    const render = this.app.get(Render);
    const { width, height } = render.size;
    const active = views.filter(
      (view): view is View3D =>
        view.kind === "3d" &&
        width > 0 &&
        height > 0 &&
        view.viewport.width > 0 &&
        view.viewport.height > 0,
    );
    for (const { view } of writes) if (view.kind === "3d") active.push(view);
    if (
      this.generation?.debug &&
      !active.some((view) => view.debugView && view.debugView !== "none")
    )
      device.releaseDebugViews?.();
    this.cutaways.advance(seconds);
    // Only a scheduled write or a picture still published on this texture owns an output.
    const scheduled = targets.filter(
      (target) => writes.includes(target) || render.displayedTarget(target.texture),
    );
    picker?.retain(views, scheduled);
    for (let i = this.outputs.length - 1; i >= 0; i--) {
      const key = this.outputs[i]!;
      if (key.destination === undefined) {
        const screen = views.find((v): v is View3D => v.kind === "3d" && matches(key.view, v));
        if (screen) {
          key.state = active.includes(screen) ? "drawing" : "collapsed";
          continue;
        }
        const world = worldOfCamera(key.view, this.app.world);
        const { camera } = key.view;
        if (
          !active.length &&
          world.isActive(camera) &&
          world.has(camera, Camera3D) &&
          !world.getField(camera, Camera3D, "active")
        ) {
          if (key.state !== "paused") device.release(key);
          key.state = "paused";
          continue;
        }
      } else {
        const target = scheduled.find(
          (t) => t.texture === key.destination && t.view.kind === "3d" && matches(key.view, t.view),
        );
        if (target && writes.includes(target)) {
          key.state = "drawing";
          continue;
        }
        const displayed = target && render.displayedTarget(key.destination);
        if (target && displayed?.kind === "3d" && matches(key.view, displayed)) {
          key.view = displayed;
          key.state = target.everyFrames === 0 ? "frozen" : "periodic";
          // Pixi owns the published texture. Picking holds a separate immutable sample.
          if (key.state === "frozen") key.frozen ??= device.release(key, "frozen");
          continue;
        }
      }
      device.release(key);
      this.outputs.splice(i, 1);
    }
    scene.beginFrame(alpha, active, "current", this.outputs);
  }

  private prepareSlot(
    variant: Extract<RenderVariant, { kind: "material" }>,
    model: NonNullable<ReturnType<typeof modelInstance>>,
    surfaces: Surfaces,
  ) {
    const { slot, program, shading, alphaMode, side, alphaCutoff } = variant;
    const texture = (path?: string) => (path ? this.assets.declare("texture", path) : 0);
    const data = {
      ...defaultSurface,
      slot,
      alphaMode,
      kind: shading ?? defaultSurface.kind,
      side: side ?? defaultSurface.side,
      alphaCutoff: alphaCutoff ?? defaultSurface.alphaCutoff,
      texture: texture(variant.texture),
    };
    const surface = program
      ? surfaces.program(
          {
            shader: program,
            values: {
              time: 0,
              map: data.texture,
              detail: texture(variant.detail),
              layers: texture(variant.layers),
              uniforms: variant.uniforms ?? {},
            },
          },
          "mesh",
          data.color,
          data.opacity,
          data.blend,
          data.sourceAlpha,
          data,
          true,
        )
      : surfaces.surface(data);
    let found = false;
    model.root.traverse((mesh) => {
      if (!(mesh instanceof Mesh)) return;
      const replace = (original: Material) => {
        if (model.slot(original) !== slot) return original;
        validateModelSlot(mesh, surface, slot, variant.id);
        found = true;
        return surface.material;
      };
      mesh.material = Array.isArray(mesh.material)
        ? mesh.material.map(replace)
        : replace(mesh.material);
    });
    if (!found) throw new Error("Missing model material slot " + slot);
    surfaces.beginView();
    if (!surfaces.bind(surface)) throw new Error("Unresolved material inputs for slot " + slot);
    return surface;
  }

  /** Use the loader's shared materials, textures and geometry without entering a live World. */
  private async prepareModel(
    variant:
      | Extract<RenderVariant, { kind: "material" }>
      | Pick<
          Extract<RenderVariant, { kind: "model" }>,
          "kind" | "passes" | "projection" | "samples"
        >,
    model: ModelInstance | undefined,
    tier: QualityTier,
    current: () => boolean,
    pin: ((release: () => void) => void) | undefined,
    gpu?: GPUDevice,
  ) {
    const generation = this.generation;
    if (!generation || !model) {
      model?.dispose();
      throw new Error("No current model or device");
    }
    const { device } = generation;
    const { renderer } = device;
    const scene = new Scene();
    const camera =
      variant.projection === "orthographic"
        ? new OrthographicCamera()
        : new PerspectiveCamera(60, 1);
    prepareSpatialCamera(camera, renderer);
    const check = () => {
      if (
        !current() ||
        this.generation !== generation ||
        device.renderer !== renderer ||
        !model.current()
      )
        throw new Error("Preparation invalidated");
    };
    let sun: DirectionalLight | undefined;
    let atmosphere: Atmosphere | undefined;
    let atlas: ShadowCache | undefined;
    const surfaces = new ViewMaterials();
    let materials: Surfaces | undefined;
    let releasePick: (() => void) | undefined;
    const readers: (() => void)[] = [];
    const releaseMaterials = () => {
      releasePick?.();
      for (const release of readers) release();
      atlas?.dispose();
      sun?.dispose();
      surfaces.dispose();
      materials?.dispose();
      // Three releases the WebGPU pipeline when the last render object is disposed.
      model.dispose();
      scene.dispose();
    };
    let retained = false;
    try {
      check();
      scene.add(model.root);
      model.root.userData = { world: this.app.world, entity: NULL_ENTITY, modelInstance: model };
      const box = new Box3().setFromObject(model.root);
      if (box.isEmpty()) throw new Error("Selected scene has no drawable surface");
      const center = box.getCenter(new Vector3());
      const radius = Math.max(0.01, box.getSize(new Vector3()).length());
      camera.position.copy(center);
      camera.position.z += radius * 2;
      if (camera instanceof OrthographicCamera) {
        camera.left = camera.bottom = -radius;
        camera.right = camera.top = radius;
      }
      camera.near = radius / 10;
      camera.far = radius * 4;
      camera.updateProjectionMatrix();
      camera.updateMatrixWorld();
      if (variant.passes.includes("shadow")) {
        sun = new DirectionalLight();
        sun.position.copy(camera.position);
        sun.target.position.copy(center);
        const shadow = sun.shadow.camera;
        shadow.left = shadow.bottom = -radius;
        shadow.top = shadow.right = radius;
        shadow.near = camera.near;
        shadow.far = camera.far;
        shadow.updateProjectionMatrix();
        scene.add(sun, sun.target);
        model.root.traverse((part) => {
          if (part instanceof Mesh) part.castShadow = part.receiveShadow = true;
        });
      }
      device.setQuality(tier);
      await generation.scene.stageRequired(model, check);
      check();
      const surface =
        variant.kind === "material"
          ? this.prepareSlot(
              variant,
              model,
              (materials = new Surfaces(device, this.textureOf, generation.ledger)),
            )
          : undefined;
      const program = surface && "program" in surface ? surface.program : undefined;
      if (pin && surface) {
        const inputs =
          "program" in surface
            ? [surface.map, surface.detail, surface.layers]
            : [surface.material.map];
        for (const input of inputs) {
          const release = input && device.retainCoverage(input);
          if (release) readers.push(release);
        }
      }
      if (program && gpu) {
        await validatePass(gpu, () => checkSurfaceModule(gpu, program.shader));
        check();
      }
      // Apply the display profile even for imported slots. The loader's raw
      // material omits tier shading, managed masks and the shared glass pass.
      const { x, y, z } = camera.position;
      const view = view3D({
        viewport: { x: 0, y: 0, width: warmupSize, height: warmupSize },
        pose: { ...affine3D.identity(), m03: x, m13: y, m23: z },
        projection:
          camera instanceof OrthographicCamera
            ? { kind: "orthographic", near: camera.near, far: camera.far, height: radius * 2 }
            : { kind: "perspective", near: camera.near, far: camera.far, fovY: Math.PI / 3 },
        clearColor: 0,
      });
      const draws = [{ root: model.root, layer: 0, surface }];
      const lights = sun && new ViewLights();
      if (sun && lights) {
        // Compile and draw the same atlas shaders as a displayed view. A model
        // recipe needs just one minimum-size tile for its temporary projection.
        lights.beginView(camera);
        lights.addDirectional(
          sun,
          true,
          true,
          {
            camera,
            quality: tier,
            strength: 1,
            range: undefined,
            setupDirectionalShadow: device.setupDirectionalShadow,
          },
          0,
          0,
          NULL_ENTITY,
        );
        lights.admitLocal(tier, 1, "auto", true, minimumShadowTile);
        atlas = new ShadowCache(generation.ledger);
        setLightingView(scene, {
          sun,
          camera,
          mode: "auto",
          quality: tier,
          probes: new LightProbeView3D(),
          shadows: atlas,
        });
        atmosphere = new Atmosphere(lights.cascades, device.createAtmosphere);
        atmosphere.bind(scene, view, undefined, 0);
      }
      surfaces.apply(
        draws,
        view,
        undefined,
        new Decals(),
        camera.projectionMatrix,
        warmupSize,
        warmupSize,
        () => undefined,
        (mesh) => mesh.layers.test(camera.layers),
        device,
        scene,
        Number(!!sun),
      );
      if (lights && atlas)
        atlas.select(
          lights.projections,
          lights.layout,
          draws,
          camera,
          warmupSize,
          warmupSize,
          false,
        );
      if (sun) program?.bindShadow?.(camera, warmupSize, warmupSize);
      releasePick = await this.submitVariant(
        variant,
        generation,
        scene,
        camera,
        tier,
        {
          programs: program && [
            { ...program, material: surfaces.programMaterial(program.material) },
          ],
          transmissive: surfaces.transmissive,
        },
        current,
        gpu,
      );
      check();
      surfaces.restore();
      if (pin) {
        pin(releaseMaterials);
        retained = true;
      }
    } finally {
      atmosphere?.clear(scene);
      setLightingView(scene, undefined);
      // Return the temporary atlas pages now. The shadow passes own the prepared
      // depth materials and stay alive until the consumer closes its scope.
      atlas?.begin();
      atlas?.end();
      camera.dispose();
      if (!retained) releaseMaterials();
    }
  }

  private async prepareParticles(
    variant: Extract<RenderVariant, { kind: "particle" }>,
    recipe: ParticlePreparation3D,
    tier: QualityTier,
    current: () => boolean,
    pin: (release: () => void) => void,
    gpu?: GPUDevice,
  ) {
    const generation = this.generation!;
    const { device } = generation;
    const bindings = recipe.sample();
    const scene = new SpatialScene(
      this.app,
      this.assets,
      device,
      this.textureOf,
      this.visible,
      undefined,
      generation.ledger,
      this.policy,
      undefined,
      undefined,
      bindings,
    );
    const view = view3D({
      viewport: { x: 0, y: 0, width: warmupSize, height: warmupSize },
      pose: { ...affine3D.identity(), m23: 4 },
      projection:
        variant.projection === "orthographic"
          ? { kind: "orthographic", near: 0.1, far: 10, height: 4 }
          : { kind: "perspective", near: 0.1, far: 10, fovY: Math.PI / 3 },
      clearColor: 0,
    });
    let retained = false;
    try {
      device.setQuality(tier);
      scene.beginFrame(1, [view]);
      const previous = device.renderer.shadowMap.enabled;
      let draw;
      try {
        draw = scene.prepareView(view);
      } finally {
        device.renderer.shadowMap.enabled = previous;
      }
      if (
        scene.particleVisibility().some((batch) => batch.culled + batch.dropped === batch.admitted)
      )
        throw new Error("Particle outputs have no visible rows in the preparation view");
      await this.submitVariant(
        variant,
        generation,
        draw.scene,
        draw.camera,
        tier,
        {
          programs: draw.programs,
          softParticles: draw.softParticles,
          weighted: draw.weighted,
        },
        current,
        gpu,
      );
      if (!current()) throw new Error("Particle preparation invalidated");
      pin(() => scene.dispose());
      retained = true;
    } finally {
      if (!retained) scene.dispose();
    }
  }

  private async submitVariant(
    variant: Pick<RenderVariant, "passes" | "samples">,
    generation: Generation,
    scene: Scene,
    camera: PerspectiveCamera | OrthographicCamera,
    tier: QualityTier,
    inputs: Pick<ViewColor, "programs" | "softParticles" | "weighted" | "transmissive">,
    current: () => boolean,
    gpu?: GPUDevice,
  ) {
    const { device } = generation;
    const { renderer } = device;
    const key = {};
    const active = () =>
      current() && this.generation === generation && device.renderer === renderer;
    const submit = (work: () => void | Promise<unknown>) =>
      validatePass(gpu, () => {
        if (!active()) throw new Error("Preparation invalidated");
        const previous = renderer.shadowMap.enabled;
        try {
          renderer.shadowMap.enabled = variant.passes.includes("shadow");
          return work();
        } finally {
          renderer.shadowMap.enabled = previous;
        }
      });
    let releasePick: (() => void) | undefined;
    try {
      await submit(() =>
        device.compile(scene, camera, key, warmupSize, tier, false, active, variant.samples),
      );
      await submit(() => {
        const picture = device.draw(scene, camera, key, warmupSize, warmupSize, {
          ...inputs,
          pass: "variant",
          samples: variant.samples,
          quality: tier,
          clearColor: 0,
          clearAlpha: 0,
          exposure: 1,
          toneMapping: "linear",
        });
        if (variant.passes.includes("color")) this.prepareComposite(generation.renderer, picture);
        if (variant.passes.includes("pick"))
          prepareIds(device, scene, camera, this.app.world, (release) => {
            releasePick = release;
          });
      });
      if (gpu) await gpu.queue.onSubmittedWorkDone();
      else if (renderer instanceof WebGLRenderer) {
        // A dependent read orders completion after the last upload, resolve and pick.
        const target = new WebGLRenderTarget(1, 1);
        try {
          device.enter();
          let read;
          try {
            renderer.setRenderTarget(target);
            renderer.clear();
            read = renderer.readRenderTargetPixelsAsync(target, 0, 0, 1, 1, new Uint8Array(4));
          } finally {
            device.leave();
          }
          await read;
        } finally {
          target.dispose();
        }
      }
      if (!active()) throw new Error("Preparation invalidated");
      return releasePick;
    } catch (error) {
      releasePick?.();
      throw error;
    } finally {
      device.release(key);
    }
  }

  /** Prime the same Pixi overwrite batch on a private target with the canvas format. */
  private prepareComposite(renderer: Renderer, picture: Texture) {
    const { format, antialias } = renderer.view.texture.source;
    // Pixi GL keeps the last target across resetState(). The next shader bind
    // reads its color attachments even before a new render pass starts.
    const gl = renderer.name === "webgl" ? renderer.renderTarget : undefined;
    const previous = gl?.renderTarget
      ? gl.getBindState()
      : { target: renderer.view.texture, clear: false };
    const target = RenderTexture.create({
      width: warmupSize,
      height: warmupSize,
      format,
      antialias,
    });
    const layer = new Container();
    // Split views fill their rectangle before overwriting it with the spatial
    // picture. On WebGL the first batch uses the flash shader, the next plain.
    const fill = layer.addChild(new Sprite(Texture.WHITE));
    fill.setSize(warmupSize, warmupSize);
    layer.addChild(new Sprite(picture)).blendMode = "none";
    try {
      renderer.render({
        container: layer,
        target,
        clear: true,
        clearColor: [0, 0, 0, renderer.background.alpha],
      });
      // A second view can reopen this target. On tile-based GPUs Pixi uses a
      // separate pipeline to restore the discarded multisample attachment.
      if (antialias && renderer.name === "webgpu")
        renderer.render({ container: layer, target, clear: false });
    } finally {
      try {
        gl?.bind(previous);
      } finally {
        layer.destroy({ children: true });
        target.destroy(true);
      }
    }
  }

  private preparationTarget(view: View3D, destination?: number): TargetView | undefined {
    if (destination === undefined) return;
    // A caller can prepare a newly authored target before the camera frame publishes it.
    const world = worldOfCamera(view, this.app.world);
    if (world.has(view.camera, RenderTarget2D)) {
      const target = world.get(view.camera, RenderTarget2D);
      if (target.texture === destination) return { ...target, view };
    }
    return this.app
      .get(Render)
      .targetViews.find(
        (target) =>
          target.texture === destination && target.view.kind === "3d" && matches(view, target.view),
      );
  }

  async prepare(
    size: RenderSize,
    quality: QualityTier,
    signal: AbortSignal,
    progress: (n: number) => void,
    gpu: GPUDevice | undefined,
    phase: "startup" | "current",
    prepareAA?: (view: View3D, destination: number | undefined, samples: number) => Promise<void>,
    selected?: { view: View3D; destination?: number },
  ) {
    const generation = this.generation;
    if (!generation || !generation.device.available) return;
    const { device } = generation;
    const renderer = device.renderer;
    const started = performance.now();
    const materials = selected && new Set<import("three").Material>();
    const programs =
      selected && renderer instanceof WebGLRenderer ? renderer.info.programs?.length : undefined;
    const views = selected
      ? [{ ...selected, target: this.preparationTarget(selected.view, selected.destination) }]
      : spatialViewsForPreparation(this.app, size);
    if (!views.length) {
      this.preparation = undefined;
      this.releasePrepared();
      progress(1);
      return;
    }
    // A reload must not replace the last displayed scene while shaders are still compiling.
    const scene =
      this.completedStep === undefined
        ? generation.scene
        : new SpatialScene(
            this.app,
            this.assets,
            device,
            this.textureOf,
            this.visible,
            this.materials,
            undefined,
            this.policy,
            this.cutaways,
            this.options.contactShadows,
          );
    const request = { scene };
    this.preparation = request;
    const current = () =>
      request === this.preparation &&
      !signal.aborted &&
      generation === this.generation &&
      device.available &&
      device.renderer === renderer;
    try {
      if (scene !== generation.scene) scene.inheritDeviceState(generation.scene);
      device.prepareViews(quality);
      const active = views.map(({ view }) => view);
      scene.beginFrame(1, active, phase);
      while (scene.pending) {
        await scene.stagePending(current);
        if (!current()) return;
        // Resolve additions and removals against the live world before compilation.
        scene.beginFrame(1, active, phase);
      }
      checkTargetOrder(
        views.flatMap(({ target }) => target ?? []),
        (view) => (view.kind === "3d" ? scene.reads(view) : []),
        (view, handle) => (view.kind === "3d" ? scene.materialReader(view, handle) : undefined),
      );
      const checked = new Set<string>();
      const ready = postPassReady((handle) => this.assets.status(handle).state === "loaded");
      let completed = 0;
      for (const { view, destination, target: named } of views) {
        if (!current()) return;
        const key = { view, destination };
        let pass = "world3D";
        // Both initialized r188 backends collect the render list synchronously.
        // Give the live frame its roots back before awaiting the driver's work.
        const submitView = (
          submit: (draw: ReturnType<SpatialScene["prepareView"]>) => void | Promise<unknown>,
        ) =>
          validatePass(gpu, () => {
            const draw = scene.prepareView(view, destination);
            scene.useVisibleRoots();
            try {
              return submit(draw);
            } finally {
              scene.restoreRoots();
            }
          });
        const owner = worldOfCamera(view, this.app.world);
        const passes = postChain(owner, view.camera, quality).filter(ready);
        const potential = postEffects(owner, view.camera).filter(
          (pass) => pass.minQuality <= qualityLevel(quality) && ready(pass),
        );
        const linearOutput = passes.some(isSpatialDisplayPass);
        const bloom = potential.find((pass) => pass.kind === "bloom");
        const color = potential.find((pass) => pass.kind === "color");
        const lens =
          owner.has(view.camera, DepthOfField) &&
          owner.getField(view.camera, DepthOfField, "minQuality") <= qualityLevel(quality);
        // Include a second Bloom level so both resampling passes compile.
        const extent = bloom ? 32 : warmupSize;
        const hdr = device.profile(quality).linearHdr;
        const post = spatialCameraPost(owner, view, quality, extent, hdr, passes);
        const abort = () => device.release(key);
        signal.addEventListener("abort", abort, { once: true });
        try {
          if (gpu) {
            await validatePass(gpu, () => {
              const checks = [];
              for (const { shader } of scene.prepareView(view, destination).programs) {
                if (checked.has(shader.sourceHash)) continue;
                checked.add(shader.sourceHash);
                checks.push(checkSurfaceModule(gpu, shader));
              }
              return Promise.all(checks);
            });
            if (!current()) return;
          }
          await submitView((prepared) => {
            if (materials)
              prepared.scene.traverse((node) => {
                if (!(node instanceof Mesh)) return;
                if (Array.isArray(node.material))
                  for (const part of node.material) materials.add(part);
                else materials.add(node.material);
              });
            const detach = device.bindSky(
              prepared.scene,
              prepared.camera,
              view.viewport.width,
              view.viewport.height,
            );
            try {
              return device.compile(
                prepared.scene,
                prepared.camera,
                key,
                extent,
                quality,
                linearOutput,
                current,
                named?.samples,
              );
            } finally {
              detach?.();
            }
          });
          if (!current()) return;
          progress(++completed / (views.length * 2));
          if (!current()) return;
          if (scene.hasPlanars) {
            pass = "planar reflection";
            await validatePass(gpu, () => device.drawPlanars(scene, view, key, extent, extent));
            if (!current()) return;
          }
          pass = "world3D resolve";
          await submitView((draw) => {
            // An opening shot can enable a lens after preparation or switch from
            // orthographic projection. Prime the same kernel with an identity disc.
            const { near, far } = view.projection;
            const dof =
              post.dof ??
              (lens
                ? { near, far, focusDistance: near, cocScale: 0, maxBlurRadius: 0 }
                : undefined);
            device.draw(draw.scene, draw.camera, key, extent, extent, {
              samples: named?.samples,
              entries: this.sceneEntries(view, device, post),
              meter: this.exposure(view, destination, quality),
              grade: this.grade(view, destination),
              deband: this.deband(view, destination),
              post: {
                ...post,
                dof,
                bloom: post.bloom ?? (bloom && (hdr || bloom.threshold < 1) ? bloom : undefined),
                // Authored curves run in this resolve, even when no display adjustment follows.
                color: draw.toneMapping === "linear" ? color : post.color,
              },
              clearColor: view.clearColor,
              clearAlpha: 0,
              exposure: spatialExposure(
                view,
                post.color,
                draw.exposure,
                draw.toneMapping !== "linear",
              ),
              toneMapping: draw.toneMapping,
              linearOutput,
              prepareLinearOutput: !!gpu && !linearOutput && potential.some(canUseSpatialDisplay),
              programs: draw.programs,
              planes: draw.planes,
              occlusionDraws: draw.occlusionDraws,
              softParticles: draw.softParticles,
              weighted: draw.weighted,
              scattering: draw.scattering,
              terrainContact: draw.terrainContact,
              silhouettes: draw.silhouettes,
              stencil: draw.stencil,
              ink: draw.ink,
              transmissive: draw.transmissive,
              surface: draw.surface,
              edgeShadows: draw.edgeShadows,
              outlines: draw.outlines,
              quality,
              reflections: this.reflections(view, destination, quality),
              indirect: this.indirect(view, destination, quality),
            });
          });
          if (!current()) return;
          if ((typeof ENGINE_SPATIAL_AA === "undefined" || ENGINE_SPATIAL_AA) && prepareAA) {
            pass = "display antialiasing";
            const target = device.viewTargetInfo?.(key);
            if (target) await prepareAA(view, destination, target.samples);
            if (!current()) return;
          }
          if (generation.picker) {
            pass = "selection";
            await submitView((draw) => {
              prepareIds(device, draw.scene, draw.camera, this.app.world);
            });
            if (!current()) return;
          }
          progress(++completed / (views.length * 2));
        } catch (cause) {
          if (!current()) return;
          const backend = gpu ? "webgpu" : "webgl2";
          logger("render-pixi").error("{backend} camera {camera} {pass}: {cause}", {
            backend,
            camera: view.camera,
            pass,
            cause,
          });
          throw new Error(`camera ${view.camera} ${pass}: ${String(cause)}`, { cause });
        } finally {
          signal.removeEventListener("abort", abort);
          if (!signal.aborted) device.release(key);
        }
      }
      // Three drops a pipeline with its last material or render object. Let the
      // live scene acquire the warmed programs before retiring their temporary owners.
      if (scene !== generation.scene && current()) {
        scene.releasePreparedShadows();
        this.releasePrepared();
        this.prepared = scene;
      }
      if (materials && current())
        return {
          durationMs: performance.now() - started,
          materials: materials.size,
          ...(programs !== undefined &&
            renderer instanceof WebGLRenderer && {
              programs: Math.max(0, (renderer.info.programs?.length ?? 0) - programs),
            }),
        };
      return;
    } finally {
      if (this.preparation === request) this.preparation = undefined;
      if (scene !== generation.scene && scene !== this.prepared) scene.dispose();
    }
  }

  private sceneEntries(view: View3D, device: SpatialDevice, post?: SpatialCameraPost) {
    if (!post?.scene) return;
    const world = worldOfCamera(view, this.app.world);
    const result: import("./optics").SceneEntry[] = [];
    for (const pass of post.scene) {
      const shader = this.shaderOf?.(pass.shader);
      if (!shader) continue;
      const owner = pass.owner ?? view.camera;
      if (shader.post?.stage !== "scene")
        throw new Error(
          `[render-pixi] camera ${view.camera}, PostShader ${owner}: ${shader.name} requires // @post scene`,
        );
      const map = pass.map ? this.textureOf(pass.map) : undefined;
      if (shader.requiresMap && !map) {
        if (pass.map) continue;
        throw new Error(
          `[render-pixi] camera ${view.camera}: ${shader.name} requires PostShader.map`,
        );
      }
      let values = this.materials.postInputs(world, owner);
      if (!values) {
        values = new Float32Array(shaderParamSize(shader));
        readShaderParamsInto(world, owner, PostShader, shader, values);
      }
      const role = map && shader.requiresMap ? associatedRole(map.source) : undefined;
      result.push({
        shader,
        values,
        scale: pass.scale,
        time: this.app.world.resource(Time).elapsed,
        map: map && role ? device.sample(map, role) : undefined,
        associateMap: role === "color",
      });
    }
    return result.length ? result : undefined;
  }

  private exposure(view: View3D, destination: number | undefined, quality: QualityTier) {
    const option = this.options.autoExposure;
    if (!option || quality !== "high") return;
    const selected = typeof option === "function" ? option(view, destination) : option;
    if (!selected) return;
    const { minEv, maxEv, speedUp, speedDown } = selected;
    if (!(minEv >= -16 && minEv <= maxEv && maxEv <= 16))
      throw new Error(
        `[render-pixi] camera ${view.camera}: autoExposure requires -16 <= minEv <= maxEv <= 16`,
      );
    if (!(speedUp >= 0 && speedDown >= 0 && Number.isFinite(speedUp + speedDown)))
      throw new Error(
        `[render-pixi] camera ${view.camera}: autoExposure.speedUp and speedDown must be finite and nonnegative`,
      );
    return selected;
  }

  readonly deband = (view: View3D, destination?: number) => {
    const setting = this.options.deband;
    return typeof setting === "function" ? setting(view, destination) : setting;
  };

  private grade(view: View3D, destination: number | undefined) {
    const option = this.options.colorGrade;
    const selected = typeof option === "function" ? option(view, destination) : option;
    if (!selected || selected.intensity === 0) return;
    const { lut, intensity } = selected;
    if (!(intensity > 0 && intensity <= 1))
      throw new Error(
        `[render-pixi] camera ${view.camera}: colorGrade.intensity must be in [0, 1]`,
      );
    const texture = this.luts.get(lut);
    return texture ? { texture, intensity } : undefined;
  }

  private indirect(
    view: View3D,
    destination: number | undefined,
    quality: QualityTier,
    inspect = false,
  ) {
    if (
      quality === "high" &&
      (typeof ENGINE_SPATIAL_SSIL === "undefined" || ENGINE_SPATIAL_SSIL || ENGINE_RENDER_DEBUG)
    ) {
      const settings = indirectSettings(this.options.ssil, view, destination);
      return settings ?? (inspect ? indirectSettings({}, view) : undefined);
    }
    return undefined;
  }

  private reflections(
    view: View3D,
    destination: number | undefined,
    quality = this.app.get(Render).quality,
  ) {
    if (
      (typeof ENGINE_SPATIAL_SSR === "undefined" || ENGINE_SPATIAL_SSR) &&
      this.options.ssr &&
      quality === "high"
    )
      return reflectionSettings(this.options.ssr, view, destination);
    return undefined;
  }

  readonly draw = (
    view: View3D,
    out: ViewOutput,
    target: SpatialTarget,
    linearOutput = false,
    post?: SpatialCameraPost,
    deband = true,
  ) => {
    if (!this.generation)
      throw new Error(`[render-pixi] camera ${view.camera}: spatial device unavailable`);
    const generation = this.generation;
    const { renderer, scene, device, picker, layer, picture } = generation;
    const { destination } = out;
    let key = this.outputs.find((k) => k.destination === destination && matches(k.view, view));
    if (!key) {
      key = { view, destination, state: "drawing" };
      this.outputs.push(key);
    }
    key.frozen = undefined;
    const vp = out.viewport ?? view.viewport;
    const width = out.worldWidth ?? Math.max(1, Math.round(vp.width * out.pixelRatio));
    const height = out.worldHeight ?? Math.max(1, Math.round(vp.height * out.pixelRatio));
    const resolution = destination === undefined ? this.controller(view) : undefined;
    const measure =
      !out.capture &&
      resolution &&
      resolution.samples(
        this.app.executionPhase,
        !!this.platform.lifecycle?.hidden,
        typeof document === "undefined" || document.hasFocus(),
      );
    const start = measure ? this.platform.clock.now() : 0;
    let debug: import("./debugViews").DebugFactory | undefined;
    if (
      (typeof ENGINE_RENDER_DEBUG === "undefined" || ENGINE_RENDER_DEBUG) &&
      view.debugView &&
      view.debugView !== "none"
    ) {
      if (!generation.debug) {
        generation.debug = "loading";
        const backend =
          (typeof ENGINE_WEBGPU === "undefined" || ENGINE_WEBGPU) && device.backend === "webgpu"
            ? import("./debugGPU")
            : import("./debugGL");
        void backend.then(
          ({ createDebugViews }) => {
            generation.debug = createDebugViews;
          },
          (cause) => {
            generation.debug = new Error("Cannot load render debug views", { cause });
          },
        );
      } else if (generation.debug instanceof Error) throw generation.debug;
      else if (generation.debug !== "loading") debug = generation.debug;
    }
    const previous = scene.lighting;
    if (debug && view.debugView === "lightClusters" && !previous)
      scene.lighting = new SpatialLightingCapture(view, destination, width, height, {});
    let prepared: ReturnType<SpatialScene["prepareView"]>;
    try {
      if (!out.capture && scene.hasPlanars) device.drawPlanars(scene, view, key, width, height);
      prepared = scene.prepareView(view, destination, width, height, key, out.capture);
    } finally {
      scene.lighting = previous;
    }
    const reflections = out.capture
      ? undefined
      : (this.reflections(view, destination) ??
        (debug &&
        view.debugView === "ssr" &&
        (typeof ENGINE_SPATIAL_SSR === "undefined" || ENGINE_SPATIAL_SSR)
          ? reflectionSettings({}, view, destination)
          : undefined));
    const meter = this.exposure(view, destination, this.app.get(Render).quality);
    const indirect = out.capture
      ? undefined
      : this.indirect(
          view,
          destination,
          this.app.get(Render).quality,
          !!debug && view.debugView === "ssil",
        );
    const grade = this.grade(view, destination);
    const seconds = this.seconds;
    const restore = this.measuring ? scene.observeFallbacks() : undefined;
    const screen = destination === undefined && !out.capture;
    // Editor helpers belong to the displayed color pass. They must never enter
    // the depth and normal data shared with lighting, reflections and screenshots.
    const roots =
      screen && (this.overlay || this.inspectors.size)
        ? prepared.scene.children.slice()
        : undefined;
    const detach = screen ? this.overlay?.(prepared.scene, prepared.camera) : undefined;
    const cleanup = screen && this.inspectors.size ? new Array<() => void>() : undefined;
    let release =
      cleanup || restore || detach
        ? () => {
            try {
              if (cleanup) for (const remove of cleanup.reverse()) remove();
            } finally {
              restore?.();
              detach?.();
            }
          }
        : undefined;
    try {
      // Inspectors and overlays edit the complete graph.
      if (!roots) scene.useVisibleRoots();
      if (cleanup) {
        for (const inspect of this.inspectors) {
          const remove = inspect(prepared.scene, prepared.camera);
          if (remove) cleanup.push(remove);
        }
      }
      picture.texture = device.draw(prepared.scene, prepared.camera, key!, width, height, {
        samples: out.samples,
        view,
        frame: prepared.frame,
        debug,
        pass: out.capture ? "screenshot" : detach || cleanup?.length ? "overlay" : "display",
        clearColor: view.clearColor,
        clearAlpha: out.clear?.[3] ?? 1,
        exposure: spatialExposure(
          view,
          post?.color,
          prepared.exposure,
          prepared.toneMapping !== "linear",
        ),
        toneMapping: prepared.toneMapping,
        post,
        entries: this.sceneEntries(view, device, post),
        meter,
        grade,
        seconds,
        deband,
        linearOutput,
        programs: prepared.programs,
        planes: prepared.planes,
        occlusionDraws: prepared.occlusionDraws,
        surfaces: scene.surfacesCapture,
        softParticles: prepared.softParticles,
        weighted: prepared.weighted,
        scattering: prepared.scattering,
        terrainContact: prepared.terrainContact,
        silhouettes: prepared.silhouettes,
        stencil: prepared.stencil,
        ink: prepared.ink,
        transmissive: prepared.transmissive,
        surface: prepared.surface,
        edgeShadows: prepared.edgeShadows,
        outlines: prepared.outlines,
        reflections,
        indirect,
        roots,
      });
      try {
        // Overlays belong only to the world draw, never to picking.
        const close = release;
        release = undefined;
        close?.();
        if ("publish" in target) target.publish(picture.texture);
        else {
          picture.setSize(vp.width, vp.height);
          renderer.render({ container: layer, target, clear: false });
        }
      } finally {
        picture.texture = Texture.EMPTY;
      }
      if (measure) resolution.complete(this.platform.clock.now() - start);
      if (!out.capture) {
        key.modelUses = prepared.modelUses;
        picker?.stage(
          { ...view, viewport: { ...vp } },
          prepared.scene,
          prepared.camera,
          width,
          height,
          destination,
        );
      }
    } finally {
      if (!roots) scene.restoreRoots();
      release?.();
    }
  };

  disconnect() {
    this.preparation = undefined;
    this.releasePrepared();
    this.completedStep = undefined;
    const generation = this.generation;
    this.generation = undefined;
    if (!generation) return;
    this.models.budget.disconnect();
    this.outputs.length = 0;
    this.cutaways.resetFade();
    this.materials.invalidateWriters();
    generation.picker?.dispose();
    generation.layer.destroy({ children: true });
    generation.scene.dispose();
    return generation.device.dispose();
  }

  failRecovery(error: Error) {
    this.models.budget.failRecovery(error);
  }

  dispose() {
    this.inspectors.clear();
    const closing = this.disconnect();
    this.materials.dispose();
    this.models.release();
    this.luts.release();
    return closing;
  }
}
