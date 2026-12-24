import type { AssetsApi } from "@takten/assets";
import { spatialViewsForPreparation } from "@takten/camera";
import type { App } from "@takten/core";
import type { EntityId, World } from "@takten/ecs";
import { defaultResidency, type ResidencyPolicy } from "@takten/graphics3d";
import { logger } from "@takten/log";
import { trackRenderTimeline } from "@takten/render";
import type {
  ModelSurfaceOptions,
  PhysicalResourceLedger,
  QualityTier,
  SpatialPick,
  SpatialShader,
  TargetView,
  View,
  View3D,
  ViewCost,
  RenderSize,
  RenderFrameDiagnostic,
} from "@takten/render";
import { Container, Sprite, Texture, type Renderer } from "pixi.js";
import type { OrthographicCamera, PerspectiveCamera, Scene } from "three";

import type { PixiPlatform } from "../backend";
import type { ViewOutput } from "../compositor";
import type { FrameCounter } from "../stats";
import { checkTargetOrder } from "../targetOrder";
import type { SpatialDevice } from "./device";
import { modelDescriptor, registerModels } from "./models";
import { prepareIds, SpatialPicker } from "./pick";
import { SpatialMaterials } from "./programs";
import { SpatialScene } from "./scene";

export type SpatialOverlay = (
  scene: Scene,
  camera: PerspectiveCamera | OrthographicCamera,
) => void | (() => void);

interface Generation {
  readonly layer: Container;
  readonly picture: Sprite;
  readonly renderer: Renderer;
  readonly device: SpatialDevice;
  readonly scene: SpatialScene;
  readonly picker: SpatialPicker;
}

interface Output {
  readonly destination: number | undefined;
  readonly view: View3D;
}

const matches = (a: View3D, b: View3D) =>
  a.camera === b.camera && a.cameraWorld === b.cameraWorld && (a.seat ?? 0) === (b.seat ?? 0);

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
async function checkSurfaceModule(gpu: GPUDevice, shader: SpatialShader) {
  const code = shader.wgsl!;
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
  private readonly policy: ResidencyPolicy;
  private measuring = false;
  readonly materials: SpatialMaterials;
  private completedStep: number | undefined;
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
    platform: PixiPlatform,
    private readonly textureOf: (handle: number) => Texture | undefined,
    private readonly visible: (entity: EntityId, of?: "presentation") => boolean,
    residency?: Partial<ResidencyPolicy>,
  ) {
    this.policy = { ...defaultResidency, ...residency };
    for (const [name, value] of Object.entries(this.policy)) {
      const minimum = name === "maxLoads" || name === "uploadBytesPerFrame" ? 1 : 0;
      if (!Number.isSafeInteger(value) || value < minimum)
        throw new Error("[render-pixi] residency." + name + " must be an integer >= " + minimum);
    }
    this.materials = new SpatialMaterials(app);
    this.models = registerModels(assets, platform, app, this.policy.maxLoads);
    this.timeline = trackRenderTimeline(app);
  }

  connect(renderer: Renderer, device: SpatialDevice, ledger?: PhysicalResourceLedger) {
    // Pixi applies blend modes to children. Replace every pixel, including transparent ones.
    const layer = new Container();
    const picture = layer.addChild(new Sprite());
    picture.blendMode = "none";
    this.generation = {
      renderer,
      device,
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
      ),
      picker: new SpatialPicker(this.app, device, () => this.timeline()),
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
    return {
      ...scene,
      ...this.generation.device.textureCosts?.(),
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
    draw?: () => void,
    pixelRatio = 1,
    viewport = view.viewport,
  ) {
    const beforePasses = counter.passCount;
    const before = counter.drawCount;
    const beforeTriangles = counter.triangleCount;
    const beforeIndirect = counter.indirectDrawCount;
    const scene = this.generation!.scene;
    const instances = scene.instanceCount;
    const { device } = this.generation!;
    const captures = device.captures;
    this.measuring = true;
    try {
      draw?.();
    } finally {
      this.measuring = false;
    }
    const indirectDraws = counter.indirectDrawCount - beforeIndirect;
    const viewDraws = counter.drawCount - before;
    const viewInstances = scene.instanceCount - instances;
    const viewCaptures = device.captures - captures;
    const triangles = indirectDraws ? undefined : counter.triangleCount - beforeTriangles;
    const skipped =
      draw && device.skippedSceneInputs.length ? device.skippedSceneInputs.slice() : undefined;
    const batches = draw ? scene.batchStats() : [];
    this.work.push({
      batches,
      camera: view.camera,
      world: view.cameraWorld ? "presentation" : "game",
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
      ...(skipped && { skippedSceneInputs: skipped }),
      draws: viewDraws,
    });
    const key = this.outputs.find((k) => k.destination === target && matches(k.view, view));
    const targetInfo = key ? device.viewTargetInfo?.(key) : undefined;
    const physicalWidth = Math.max(1, Math.round(viewport.width * pixelRatio));
    const physicalHeight = Math.max(1, Math.round(viewport.height * pixelRatio));
    const samples = targetInfo?.samples ?? 1;
    this.viewCostList.push({
      batches,
      view: {
        world: view.cameraWorld ? "presentation" : "game",
        entity: view.camera,
        seat: view.seat ?? 0,
        ...(target !== undefined ? { destination: target } : {}),
      },
      hdr: targetInfo?.hdr ?? false,
      physicalWidth,
      physicalHeight,
      samples,
      passes: counter.passCount - beforePasses,
      draws: viewDraws,
      instances: viewInstances,
      ...(triangles !== undefined ? { triangles } : {}),
      resolves: draw && samples > 1 ? 1 : 0,
      opaqueCopies: viewCaptures,
      intermediateBytes: targetInfo?.bytes ?? 0,
      depthBytes: targetInfo?.depthBytes ?? 0,
      resolveBytes: targetInfo?.resolveBytes ?? 0,
      multisampleBytes: targetInfo?.multisampleBytes ?? 0,
      reasons: skipped ?? [],
    });
  }

  discard() {
    this.generation?.picker.discard();
  }

  complete() {
    this.generation?.picker.commit();
    this.completedStep = this.app.stepIndex;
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
    return this.generation?.scene.pending ?? false;
  }

  pendingView(view: View3D) {
    return this.generation?.scene.pendingView(view);
  }

  get available() {
    return this.generation?.device.available === true;
  }

  pick(view: View3D, x: number, y: number): Promise<SpatialPick> {
    return (
      this.generation?.picker.pick(view, x, y) ??
      Promise.resolve({ kind: "unavailable", reason: "no active graphics device" })
    );
  }

  invalidate() {
    this.completedStep = undefined;
    this.generation?.picker.invalidate();
  }

  restore() {
    this.invalidate();
    this.generation?.device.restore();
  }

  reads(view: View3D): Iterable<number> {
    return this.generation?.scene.reads(view) ?? [];
  }

  materialReader(view: View3D, handle: number) {
    return this.generation?.scene.materialReader(view, handle);
  }

  failedTarget(destination: number) {
    this.generation?.picker.invalidateTarget(destination);
    for (const key of this.outputs)
      if (key.destination === destination) this.generation?.device.release(key);
  }

  refresh(texture: Texture) {
    this.generation?.device.refresh(texture);
    this.generation?.picker.commit();
  }

  begin(
    alpha: number,
    seconds: number,
    quality: QualityTier,
    views: readonly View[],
    targets: readonly TargetView[],
  ) {
    const generation = this.generation;
    if (!generation) return;
    const { device, scene, picker } = generation;
    this.completedStep = undefined;
    this.work.length = 0;
    this.viewCostList.length = 0;
    device.beginFrame(seconds, quality);
    const active = views.filter((view) => view.kind === "3d");
    for (const { view } of targets) if (view.kind === "3d") active.push(view);
    scene.beginFrame(alpha, active);
    picker.retain(active);
    for (let i = this.outputs.length - 1; i >= 0; i--) {
      const key = this.outputs[i]!;
      const retained =
        key.destination === undefined
          ? views.some((v) => v.kind === "3d" && matches(key.view, v))
          : targets.some(
              (t) =>
                t.texture === key.destination && t.view.kind === "3d" && matches(key.view, t.view),
            );
      if (!retained) {
        device.release(key);
        this.outputs.splice(i, 1);
      }
    }
  }

  async prepare(
    size: RenderSize,
    quality: QualityTier,
    signal: AbortSignal,
    progress: (n: number) => void,
    gpu: GPUDevice | undefined,
  ) {
    const generation = this.generation;
    if (!generation || !generation.device.available) return;
    const { device } = generation;
    const renderer = device.renderer;
    const current = () =>
      !signal.aborted &&
      generation === this.generation &&
      device.available &&
      device.renderer === renderer;
    const views = spatialViewsForPreparation(this.app, size);
    if (!views.length) {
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
          );
    try {
      device.beginFrame(0, quality);
      scene.beginFrame(1);
      checkTargetOrder(
        views.flatMap(({ target }) => target ?? []),
        (view) => (view.kind === "3d" ? scene.reads(view) : []),
        (view, handle) => (view.kind === "3d" ? scene.materialReader(view, handle) : undefined),
      );
      const checked = new Set<string>();
      let completed = 0;
      for (const { view, destination } of views) {
        if (!current()) return;
        const key = { view, destination };
        let pass = "world3D";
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
          await validatePass(gpu, () => {
            const prepared = scene.prepareView(view, destination);
            device.enter();
            try {
              if (
                "extensions" in renderer &&
                !renderer.extensions.has("KHR_parallel_shader_compile")
              ) {
                renderer.compile(prepared.scene, prepared.camera);
                return;
              }
              return renderer.compileAsync(prepared.scene, prepared.camera);
            } finally {
              device.leave();
            }
          });
          if (!current()) return;
          progress(++completed / (views.length * 2));
          if (!current()) return;
          pass = "world3D resolve";
          await validatePass(gpu, () => {
            const draw = scene.prepareView(view, destination);
            device.draw(draw.scene, draw.camera, key, 4, 4, {
              clearColor: view.clearColor,
              clearAlpha: 0,
              exposure: draw.exposure,
              filmic: draw.filmic,
              programs: draw.programs,
            });
          });
          if (!current()) return;
          pass = "selection";
          await validatePass(gpu, () => {
            const draw = scene.prepareView(view, destination);
            prepareIds(device, draw.scene, draw.camera, this.app.world);
          });
          if (!current()) return;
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
          device.release(key);
        }
      }
    } finally {
      if (scene !== generation.scene) scene.dispose();
    }
  }

  readonly draw = (view: View3D, out: ViewOutput, target: Texture) => {
    if (!this.generation)
      throw new Error(`[render-pixi] camera ${view.camera}: spatial device unavailable`);
    const { renderer, scene, device, picker, layer, picture } = this.generation;
    const { destination } = out;
    let key = this.outputs.find((k) => k.destination === destination && matches(k.view, view));
    if (!key) {
      key = { view, destination };
      this.outputs.push(key);
    }
    const vp = out.viewport ?? view.viewport;
    const width = Math.max(1, Math.round(vp.width * out.pixelRatio));
    const height = Math.max(1, Math.round(vp.height * out.pixelRatio));
    const prepared = scene.prepareView(view, destination);
    const restore = this.measuring ? scene.observeFallbacks() : undefined;
    const screen = destination === undefined && !out.capture;
    const detach = screen ? this.overlay?.(prepared.scene, prepared.camera) : undefined;
    const cleanup = screen && this.inspectors.size ? new Array<() => void>() : undefined;
    try {
      if (cleanup) {
        for (const inspect of this.inspectors) {
          const remove = inspect(prepared.scene, prepared.camera);
          if (remove) cleanup.push(remove);
        }
      }
      picture.texture = device.draw(prepared.scene, prepared.camera, key, width, height, {
        view,
        clearColor: view.clearColor,
        clearAlpha: out.clear?.[3] ?? 1,
        exposure: prepared.exposure,
        filmic: prepared.filmic,
        programs: prepared.programs,
      });
    } finally {
      try {
        if (cleanup) for (const remove of cleanup.reverse()) remove();
      } finally {
        restore?.();
        detach?.();
      }
    }
    picture.setSize(vp.width, vp.height);
    try {
      renderer.render({ container: layer, target, clear: false });
    } finally {
      picture.texture = Texture.EMPTY;
    }
    if (!out.capture)
      picker.stage(
        { ...view, viewport: { ...vp } },
        prepared.scene,
        prepared.camera,
        width,
        height,
        destination,
      );
  };

  disconnect() {
    this.completedStep = undefined;
    const generation = this.generation;
    this.generation = undefined;
    if (!generation) return;
    this.outputs.length = 0;
    generation.picker.dispose();
    generation.layer.destroy({ children: true });
    generation.scene.dispose();
    return generation.device.dispose();
  }

  dispose() {
    this.inspectors.clear();
    const closing = this.disconnect();
    this.models.release();
    return closing;
  }
}
