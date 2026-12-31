import {
  PreparationFailure,
  prepared,
  prepareScoped,
  type AssetsApi,
  type LoaderBinding,
  type Preparation,
} from "@takten/assets";
import type { App, WorldRef } from "@takten/core";
import type { ComponentSnapshot, EntityId, World } from "@takten/ecs";
import {
  compareDecals3D,
  type DecalProjection3D,
  IndoorSky3D,
  Interior3D,
  Model3D,
  prepareTerrainMaterial3D,
  SpatialMaterials,
  type TerrainSurface3D,
  sampleDrawable3D,
} from "@takten/graphics3d";
import { affine3D } from "@takten/math";
import { PlatformError, type PlatformApi } from "@takten/platform";
import type { NativeHostHandle } from "@takten/platform/native";
import {
  LightClusters,
  LightFrustum,
  effectLimits,
  sameViewRef,
  SpatialLightingCapture,
  SpatialSurfaceCapture,
  trackRenderTimeline,
  viewRefOf,
  type CutawayFocus,
  type ModelSurfaceOptions,
  type RenderProof,
  type RenderStats,
  type ShaderDef,
  type SpatialAAPolicy,
  type SpatialLightingRequest,
  type SpatialPick,
  type SurfaceProgram,
  type Uniforms,
  type VariantRequest,
  type View3D,
  type ViewRef,
} from "@takten/render";
import { currentSceneContext, presentationRevision } from "@takten/scene/runtime";
import { Effect } from "effect";

import type { CameraOutput, NativeRender } from "./backend";
import { CMD_KIND_HOLD_SPATIAL, CMD_STRIDE_WORDS, type NativeBatchBuffer } from "./batch";
import { bindSpatialWorlds, samplePose } from "./spatialActors";
import { NativeCutaways } from "./spatialCutaway";
import { SpatialDecals } from "./spatialDecals";
import { SpatialDiagnostics, type SpatialReport } from "./spatialDiagnostics";
import { SpatialDraws } from "./spatialDraws";
import { NativeSpatialGpu, type NativeSurfaceProgram } from "./spatialGpu";
import { viewLighting, type Lamp } from "./spatialLights";
import {
  loadNativePrimitives,
  registerNativeModels,
  type NativeModel,
  type NativePrimitives,
} from "./spatialModel";
import { SpatialParticles } from "./spatialParticles";
import { NativeCameraPost } from "./spatialPost";
import { SpatialProbes } from "./spatialProbes";
import { SurfaceSources } from "./spatialSurface";
import { TerrainMeshes } from "./spatialTerrain";
import { Visibility } from "./spatialVisibility";

export function makeNativeScene(
  app: App,
  assets: AssetsApi,
  platform: PlatformApi,
  host: NativeHostHandle,
  programs?: readonly NativeSurfaceProgram[],
  aa: SpatialAAPolicy = "off",
) {
  const failure = (cause: unknown) =>
    new PlatformError({
      detail: "[render-native] spatial initialization failed: " + String(cause),
      cause,
    });
  return Effect.gen(function* () {
    const gpu = yield* Effect.acquireRelease(
      Effect.sync(() => new NativeSpatialGpu(host.bindings, host.ptr, aa)),
      (device) => Effect.sync(() => device.dispose()),
    );
    yield* Effect.try({ try: () => gpu.prepare(programs), catch: failure });
    const primitives = yield* Effect.acquireRelease(
      loadNativePrimitives(platform, gpu).pipe(Effect.mapError(failure)),
      (value) => Effect.sync(() => value.dispose()),
    );
    const models = yield* Effect.acquireRelease(
      Effect.sync(() => registerNativeModels(assets, platform, gpu)),
      (loader) => Effect.sync(() => loader.release()),
    );
    return new NativeSpatialScene(app, assets, gpu, primitives, models);
  });
}

export class NativeSpatialScene {
  readonly kind = "rendered";
  readonly materials: SpatialMaterials;
  readonly terrain: TerrainMeshes;
  readonly surfaces = new SurfaceSources();
  readonly draws = new SpatialDraws();
  readonly projectors: DecalProjection3D[] = [];
  private readonly cutaways: NativeCutaways;
  private readonly particles: SpatialParticles;
  private readonly worlds: ReturnType<typeof bindSpatialWorlds>;
  private readonly lamps: Lamp[] = [];
  private readonly clusters = new LightClusters();
  private readonly lightFrustum = new LightFrustum();
  private readonly probes: SpatialProbes;
  private readonly post: NativeCameraPost;
  private readonly indoor?: ReturnType<IndoorSky3D["bind"]>;
  private readonly cameras: { ref: ViewRef; id: number; batch: number }[] = [];
  private batch = 0;
  private scenePasses = 0;
  private nextCamera = 1;
  private generation = 1;
  private readonly palettes = new Map<Float32Array, number>();
  private current: () => boolean;
  private disposed = false;
  private render!: NativeRender;
  private diagnostics?: SpatialDiagnostics;
  private framePrograms = 0;
  private terrainProgram?: SurfaceProgram;
  drawn = 0;
  frame = 0;
  alpha = 1;

  constructor(
    readonly app: App,
    private readonly assets: AssetsApi,
    private readonly gpu: NativeSpatialGpu,
    readonly primitives: NativePrimitives,
    readonly models: LoaderBinding<NativeModel>,
  ) {
    this.current = this.trackTimeline();
    this.materials = new SpatialMaterials(app);
    this.probes = new SpatialProbes(app, gpu);
    this.post = new NativeCameraPost(gpu);
    if (app.hasPresentation && app.presentationComponents.has(Interior3D.name)) {
      this.indoor = new IndoorSky3D().bind(app.presentation);
    } else if (app.components.has(Interior3D.name)) {
      this.indoor = new IndoorSky3D().bind(app.world);
    }
    this.terrain = new TerrainMeshes(app, gpu);
    this.cutaways = new NativeCutaways(app);
    this.particles = new SpatialParticles(app, gpu, primitives);
    this.worlds = bindSpatialWorlds(this);
  }

  model(handle: number) {
    return this.models.get(handle)?.descriptor;
  }

  terrainSurface(data: ComponentSnapshot<typeof TerrainSurface3D.schema>) {
    const { shader, values } = prepareTerrainMaterial3D(this.app, data);
    if (this.terrainProgram !== shader) {
      this.gpu.prepare([{ shader, modes: ["opaque"] }]);
      this.terrainProgram = shader;
    }
    return { slot: data.slot, shader, values };
  }

  bindUniforms<U extends Uniforms>(owner: WorldRef, shader: SurfaceProgram<U> | ShaderDef<U>) {
    const writer = this.materials.bind(owner, shader);
    try {
      if (shader.spatial) this.gpu.prepare([shader]);
      return writer;
    } catch (cause) {
      writer.release();
      throw cause;
    }
  }

  setCutaway(view: ViewRef, ...foci: (CutawayFocus | undefined)[]) {
    this.cutaways.set(view, ...foci);
  }

  async pick(): Promise<SpatialPick> {
    return { kind: "unavailable", reason: "The native pass has no entity ID attachment" };
  }

  // A scene may be re-entered without a rollback. A held target and its
  // shadow owner must expire together when the visit or display plan changes.
  trackTimeline() {
    const current = trackRenderTimeline(this.app);
    const scene = currentSceneContext(this.app);
    const revision = presentationRevision(this.app);
    return () =>
      current() &&
      scene === currentSceneContext(this.app) &&
      revision === presentationRevision(this.app);
  }

  private checkTimeline() {
    if (this.current()) return;
    this.current = this.trackTimeline();
    this.generation++;
    this.cameras.length = 0;
    this.surfaces.clear();
    for (const state of this.worlds) state.clear();
  }

  modelSurface(world: World, entity: EntityId, options: ModelSurfaceOptions) {
    this.checkTimeline();
    const label = "[render-native] entity " + entity + " Model3D";
    if (
      !this.worlds.some((state) => state.world === world) ||
      !world.isActive(entity) ||
      !world.has(entity, Model3D)
    )
      throw new Error(label + ": expected a live model in this app");
    const { alpha } = options;
    if (!(alpha >= 0 && alpha <= 1)) throw new Error(label + ": expected alpha in [0, 1]");
    const data = world.get(entity, Model3D);
    const source = data.skin || data.source;
    const model = this.models.get(source);
    if (!model) throw new Error(label + ": model " + source + " is not loaded");
    const scene = model.scene(data.scene);
    const transform =
      options.space === "local" ? affine3D.identity() : sampleDrawable3D(world, entity, alpha);
    if (!transform) throw new Error(label + ": unresolved socket attachment");
    const pose = samplePose(this.app, world, entity, alpha, model);
    const instance = pose || data.outfit ? scene.createInstance() : undefined;
    try {
      instance?.sample(pose, data.outfit);
      return this.surfaces.capture(
        world,
        entity,
        scene,
        data.outfit,
        instance?.parts ?? scene.parts,
        transform,
        options,
      );
    } finally {
      instance?.dispose();
    }
  }

  prepareVariants(
    render: NativeRender,
    request: VariantRequest,
    onProgress?: (fraction: number) => void,
  ): Preparation<readonly RenderProof[]> {
    const { variants } = request;
    const subject = variants.map((v) => v.id).join(", ") || "render";
    return prepareScoped(
      subject,
      Effect.gen({ self: this }, function* () {
        const { deviceGeneration, quality: tier } = render;
        if (
          !variants.length ||
          variants.some(
            (v) =>
              v.kind !== "model" ||
              !v.passes.length ||
              v.passes.includes("pick") ||
              (v.samples !== undefined && v.samples !== 1),
          )
        ) {
          return yield* new PreparationFailure({
            subject,
            reason: "capability",
            detail: "Native preparation requires single-sample model color or shadow passes",
          });
        }
        const source = yield* this.assets.prefetch({
          id: subject,
          priority: "preparation",
          revision: variants.map((v) => v.revision).join(", "),
          roots: variants.map((variant) => ({ asset: "model3d", path: variant.path })),
        });
        const state = source.inspect();
        if (state.kind === "invalidated")
          return yield* new PreparationFailure({
            subject,
            reason: "invalidated",
            detail: state.reason,
          });
        const proofs: RenderProof[] = [];
        for (const variant of variants) {
          const handle = state.evidence[proofs.length]!;
          yield* Effect.try({
            try: () => {
              const model = this.models.getReady(handle);
              if (!model) throw new Error("model is no longer ready");
              model.scene(variant.scene);
            },
            catch: (cause) =>
              new PreparationFailure({
                subject: variant.id,
                reason: "execution",
                detail: variant.path + ": " + String(cause),
                cause,
              }),
          });
          proofs.push({
            ...variant,
            projection: variant.projection ?? "perspective",
            samples: 1,
            backend: "webgpu",
            deviceGeneration,
            tier,
          });
          onProgress?.(proofs.length / variants.length);
        }
        return prepared(proofs, () => {
          if (
            this.disposed ||
            deviceGeneration !== render.deviceGeneration ||
            tier !== render.quality
          )
            return "device or quality changed";
          const check = source.inspect();
          return check.kind === "invalidated" ? check.reason : undefined;
        });
      }),
    );
  }

  prepare(render: NativeRender) {
    // The player publishes the initial pose before startup preparation. Build the
    // same placement and terrain caches now, before the first submitted frame.
    this.sync(render, 1);
    this.post.prepare(render);
    this.particles.prepare();
  }

  private sync(render: NativeRender, alpha: number) {
    this.checkTimeline();
    this.render = render;
    this.alpha = alpha;
    this.frame++;
    this.lamps.length = 0;
    this.projectors.length = 0;
    for (const state of this.worlds) state.update(render, this.lamps);
    this.projectors.sort(compareDecals3D);
    this.terrain.releaseUnused(this.frame);
  }

  beginFrame(
    render: NativeRender,
    alpha: number,
    realDt: number,
    measure: boolean,
    lighting?: SpatialLightingRequest,
  ) {
    this.framePrograms = this.gpu.programsCompiled;
    this.gpu.uploadedBytes = 0;
    this.sync(render, alpha);
    this.probes.beginFrame();
    this.cutaways.advance(realDt);
    const particleOutputs = this.particles.update(this.lamps, alpha, measure);
    this.diagnostics = measure ? new SpatialDiagnostics(lighting, particleOutputs) : undefined;
    return this.diagnostics;
  }

  beginBatch(batch: NativeBatchBuffer, held?: ReadonlyMap<number, unknown>) {
    this.scenePasses = 0;
    const diagnostics = this.diagnostics;
    this.batch++;
    if (diagnostics) {
      diagnostics.views.length = 0;
      diagnostics.held.length = 0;
    }
    if (held?.size) {
      for (const camera of this.cameras) {
        const { destination } = camera.ref;
        if (destination !== undefined && held.has(destination)) {
          camera.batch = this.batch;
          batch.spatialCommand(CMD_KIND_HOLD_SPATIAL, camera.id, this.generation);
          diagnostics?.held.push(camera.ref);
        }
      }
    }
    this.palettes.clear();
    this.drawn = 0;
    for (const state of this.worlds) state.beginBatch(held);
  }

  endBatch() {
    this.diagnostics = undefined;
    for (const state of this.worlds) state.endBatch();
    let retained = 0;
    for (const camera of this.cameras) {
      if (camera.batch === this.batch) this.cameras[retained++] = camera;
    }
    this.cameras.length = retained;
  }

  // A view may be rendered twice, including the null camera of a manually
  // supplied view. Each submission owns a distinct set of depth layers.
  private cameraId(ref: ViewRef) {
    for (const camera of this.cameras) {
      if (camera.batch !== this.batch && sameViewRef(camera.ref, ref)) {
        camera.batch = this.batch;
        return camera.id;
      }
    }
    const id = this.nextCamera++;
    this.cameras.push({ ref, id, batch: this.batch });
    return id;
  }

  drawView(
    batch: NativeBatchBuffer,
    view: View3D,
    x: number,
    y: number,
    width: number,
    height: number,
    output?: CameraOutput,
    elapsedTime = 0,
  ) {
    const projection = new Visibility(view, width, height);
    const ref = viewRefOf(
      view,
      {
        game: this.app.world,
        presentation: this.app.hasPresentation ? this.app.presentation : undefined,
      },
      output?.target.texture,
    );
    const cuts = this.cutaways.project(ref, projection, this.alpha);
    const diagnostics = this.diagnostics;
    const capture = diagnostics?.request
      ? new SpatialLightingCapture(
          view,
          ref.destination,
          width,
          height,
          diagnostics.request,
          ref.world,
        )
      : undefined;
    const start = capture ? performance.now() : 0;
    const { lighting, shadow, local } = viewLighting(
      this.app,
      projection,
      this.lamps,
      this.render.quality,
      (handle, input) => {
        const texture = this.render.spatialTexture(handle);
        return output && !output.canSample(texture, input) ? 0 : texture;
      },
      this.cameraId(ref),
      this.generation,
      this.clusters,
      this.lightFrustum,
      capture,
    );
    lighting.indoor = this.indoor?.(view, this.render.quality, this.alpha);
    if (capture) capture.cost.buildCpuMs = performance.now() - start;
    lighting.probes = this.probes.view(projection, this.render.quality, this.alpha, capture);
    const surfaces = diagnostics ? new SpatialSurfaceCapture() : undefined;
    const decals = this.projectors.length
      ? new SpatialDecals(batch, this.render, view, this.projectors, output, surfaces)
      : undefined;
    lighting.decals = decals;
    const first = batch.commandCount * CMD_STRIDE_WORDS;
    const before = batch.drawCalls;
    const drawnBefore = this.drawn;
    const indices = batch.spatialIndices;
    const programs = diagnostics?.views.length ? this.gpu.programsCompiled : this.framePrograms;
    this.post.resolve(this.render, batch, view, width, height, output, elapsedTime, !!diagnostics);
    const offset = this.gpu.beginView(
      batch,
      view,
      lighting,
      x,
      y,
      width,
      height,
      output?.target.clearAlpha,
      this.post.settings,
    );
    batch.countSpatial(this.post.extraPasses, 3 * this.post.extraPasses);
    let skippedSceneInputs: string[] | undefined;
    try {
      for (const state of this.worlds)
        state.draw(batch, ref, projection, local, shadow, cuts, decals);
      this.drawn += this.particles.draw(this.render, projection, this.draws);
      decals?.publish();
      const { captured, skipped } = this.draws.submit(
        this.gpu,
        this.palettes,
        this.scenePasses < effectLimits[this.render.quality].scenePasses,
        output?.canSample,
        surfaces,
      );
      if (captured) this.scenePasses++;
      skippedSceneInputs = skipped;
    } finally {
      this.draws.reset();
      this.gpu.endView();
    }
    if (capture) {
      const masks = (lighting.clusters?.words ?? 0) * 168 * 4;
      const header =
        lighting.clusters || lighting.indoor || lighting.probes || lighting.decals ? 32 : 0;
      capture.cost.tableBytes =
        lighting.lights.length * 64 +
        masks +
        header +
        (lighting.indoor?.byteLength ?? 0) +
        (lighting.probes?.rows.byteLength ?? 0);
      capture.cost.uploadBytes = capture.cost.tableBytes;
      capture.cost.compilations = this.gpu.programsCompiled - programs;
    }
    diagnostics?.views.push({
      ref,
      offset,
      first,
      end: batch.commandCount * CMD_STRIDE_WORDS,
      width,
      height,
      requestedSamples: output?.target.samples ?? 1,
      draws: batch.drawCalls - before,
      drawn: this.drawn - drawnBefore,
      triangles: (batch.spatialIndices - indices) / 3,
      quality: this.post.quality,
      postPasses: this.post.extraPasses,
      postBytes: this.post.bytes,
      surfaces: surfaces?.snapshot(),
      skippedSceneInputs,
      lighting,
      capture,
      // The next camera reuses both the indoor table and the selected volumes.
      receiver: capture?.pixel
        ? {
            view,
            indoor: lighting.indoor?.slice(),
            volumes: this.probes.selection.volumes.map((volume) => ({
              ...volume,
              matrix: { ...volume.matrix },
              inverse: { ...volume.inverse },
            })),
          }
        : undefined,
    });
  }

  measure(
    diagnostic: SpatialDiagnostics,
    batch: NativeBatchBuffer,
    stats: RenderStats,
    presented: boolean,
    targetBytes: number | undefined,
  ): SpatialReport {
    stats.programsCompiled = this.gpu.programsCompiled - this.framePrograms;
    stats.uploadBytes += this.gpu.uploadedBytes;
    return diagnostic.finish(this.render.host!, this.gpu, batch, stats, presented, targetBytes);
  }

  submitted(presented: boolean) {
    for (const state of this.worlds) state.submitted(presented);
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    for (const state of this.worlds) state.clear();
    this.particles.dispose();
    this.probes.dispose();
    this.draws.reset();
    this.lamps.length = 0;
    this.cameras.length = 0;
    this.surfaces.clear();
    this.terrain.releaseUnused();
    this.materials.dispose();
    this.palettes.clear();
  }
}
