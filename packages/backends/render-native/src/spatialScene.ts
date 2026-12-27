import {
  PreparationFailure,
  prepared,
  prepareScoped,
  type AssetsApi,
  type LoaderBinding,
  type Preparation,
} from "@takten/assets";
import type { App, WorldRef } from "@takten/core";
import type { EntityId, World } from "@takten/ecs";
import { Model3D, SpatialMaterials, sampleDrawable3D } from "@takten/graphics3d";
import { affine3D } from "@takten/math";
import { PlatformError, type PlatformApi } from "@takten/platform";
import type { NativeHostHandle } from "@takten/platform/native";
import {
  trackRenderTimeline,
  viewRefOf,
  type CutawayFocus,
  type ModelSurfaceOptions,
  type RenderProof,
  type ShaderDef,
  type SpatialPick,
  type SurfaceProgram,
  type Uniforms,
  type VariantRequest,
  type View3D,
  type ViewRef,
} from "@takten/render";
import { Effect } from "effect";

import type { CameraOutput, NativeRender } from "./backend";
import type { NativeBatchBuffer } from "./batch";
import { bindSpatialWorlds, samplePose } from "./spatialActors";
import { NativeCutaways } from "./spatialCutaway";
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
import { SurfaceSources } from "./spatialSurface";
import { TerrainMeshes } from "./spatialTerrain";
import { Visibility } from "./spatialVisibility";

export function makeNativeScene(
  app: App,
  assets: AssetsApi,
  platform: PlatformApi,
  host: NativeHostHandle,
  programs?: readonly NativeSurfaceProgram[],
) {
  const failure = (cause: unknown) =>
    new PlatformError({
      detail: "[render-native] spatial initialization failed: " + String(cause),
      cause,
    });
  return Effect.gen(function* () {
    const gpu = yield* Effect.acquireRelease(
      Effect.sync(() => new NativeSpatialGpu(host.bindings, host.ptr)),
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
  private readonly cutaways: NativeCutaways;
  private readonly particles: SpatialParticles;
  private readonly worlds: ReturnType<typeof bindSpatialWorlds>;
  private readonly lamps: Lamp[] = [];
  private readonly palettes = new Map<Float32Array, number>();
  private current: () => boolean;
  private disposed = false;
  private render!: NativeRender;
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
    this.current = trackRenderTimeline(app);
    this.materials = new SpatialMaterials(app);
    this.terrain = new TerrainMeshes(app, gpu);
    this.cutaways = new NativeCutaways(app);
    this.particles = new SpatialParticles(app, gpu, primitives);
    this.worlds = bindSpatialWorlds(this);
  }

  model(handle: number) {
    return this.models.get(handle)?.descriptor;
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

  private checkTimeline() {
    if (this.current()) return;
    this.current = trackRenderTimeline(this.app);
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
    const instance = pose && scene.createInstance();
    try {
      instance?.sample(pose);
      return this.surfaces.capture(
        world,
        entity,
        scene,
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
          variants.some((v) => v.kind !== "model" || !v.passes.length || v.passes.includes("pick"))
        ) {
          return yield* new PreparationFailure({
            subject,
            reason: "capability",
            detail: "Native preparation requires model color or shadow passes",
          });
        }
        const source = yield* this.assets.prefetch({
          id: subject,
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
          proofs.push({ ...variant, backend: "webgpu", deviceGeneration, tier });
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
    this.particles.prepare();
  }

  private sync(render: NativeRender, alpha: number) {
    this.checkTimeline();
    this.render = render;
    this.alpha = alpha;
    this.frame++;
    this.lamps.length = 0;
    for (const state of this.worlds) state.update(render, this.lamps);
    this.terrain.releaseUnused(this.frame);
  }

  beginFrame(render: NativeRender, alpha: number, realDt: number) {
    this.sync(render, alpha);
    this.cutaways.advance(realDt);
    this.particles.update(render, this.lamps);
  }

  beginBatch(held?: ReadonlyMap<number, unknown>) {
    this.palettes.clear();
    this.drawn = 0;
    for (const state of this.worlds) state.beginBatch(held);
  }

  endBatch() {
    for (const state of this.worlds) state.endBatch();
  }

  drawView(
    batch: NativeBatchBuffer,
    view: View3D,
    x: number,
    y: number,
    width: number,
    height: number,
    output?: CameraOutput,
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
    const { lighting, shadow } = viewLighting(
      this.app,
      projection,
      this.lamps,
      this.render.quality,
      (handle, input) => {
        const texture = this.render.spatialTexture(handle);
        return output && !output.canSample(texture, input) ? 0 : texture;
      },
    );
    this.gpu.beginView(batch, view, lighting, x, y, width, height, output?.target.clearAlpha);
    try {
      for (const state of this.worlds) state.draw(ref, projection, shadow, cuts);
      this.drawn += this.particles.draw(this.render, projection, this.draws, this.alpha);
      this.draws.submit(this.gpu, this.palettes, output?.canSample);
    } finally {
      this.draws.reset();
      this.gpu.endView();
    }
  }

  presented() {
    for (const state of this.worlds) state.presented();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    for (const state of this.worlds) state.clear();
    this.particles.dispose();
    this.draws.reset();
    this.lamps.length = 0;
    this.surfaces.clear();
    this.terrain.releaseUnused();
    this.materials.dispose();
    this.palettes.clear();
  }
}
