import type { AssetsApi } from "@takten/assets";
import { spatialViewsForPreparation } from "@takten/camera";
import type { App } from "@takten/core";
import type { EntityId } from "@takten/ecs";
import { logger } from "@takten/log";
import type {
  QualityTier,
  SpatialPick,
  TargetView,
  View,
  View3D,
  RenderSize,
  RenderFrameDiagnostic,
} from "@takten/render";
import { Container, Sprite, Texture, type Renderer } from "pixi.js";
import type { OrthographicCamera, PerspectiveCamera, Scene } from "three";

import type { PixiPlatform } from "../backend";
import type { ViewOutput } from "../compositor";
import type { FrameCounter } from "../stats";
import type { SpatialDevice } from "./device";
import { modelDescriptor, registerModels } from "./models";
import { prepareIds, SpatialPicker } from "./pick";
import { SpatialScene } from "./scene";
import { checkTargetOrder } from "./targets";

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

const matches = (a: View3D, b: View3D) => a.camera === b.camera && a.cameraWorld === b.cameraWorld;

/** A restore can reuse both the current step and every entity ID. */
function trackTimeline(app: App) {
  const epoch = app.timelineEpoch;
  const game = app.world.restoreCount;
  const presentation = app.hasPresentation ? app.presentation.restoreCount : undefined;
  return () =>
    epoch === app.timelineEpoch &&
    game === app.world.restoreCount &&
    presentation === (app.hasPresentation ? app.presentation.restoreCount : undefined);
}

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

/** One application owns the model bindings. A replacement device owns fresh pictures and reads. */
export class SpatialFrame {
  private completedStep: number | undefined;
  private timeline: () => boolean;
  private readonly work: NonNullable<RenderFrameDiagnostic["spatial"]>["views"][number][] = [];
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
  ) {
    this.models = registerModels(assets, platform, app);
    this.timeline = trackTimeline(app);
  }

  connect(renderer: Renderer, device: SpatialDevice) {
    // Pixi applies blend modes to children. Replace every pixel, including transparent ones.
    const layer = new Container();
    const picture = layer.addChild(new Sprite());
    picture.blendMode = "none";
    this.generation = {
      renderer,
      device,
      layer,
      picture,
      scene: new SpatialScene(this.app, this.assets, device, this.textureOf, this.visible),
      picker: new SpatialPicker(this.app, device, () => this.timeline()),
    };
  }

  model(handle: number) {
    return modelDescriptor(this.assets, handle);
  }

  measure() {
    if (!this.generation) return;
    const scene = this.generation.scene.measure();
    return {
      ...scene,
      targetBytes: scene.targetBytes + this.generation.device.targetBytes(),
      views: this.work.slice(),
    };
  }

  record(view: View3D, target: number | undefined, counter: FrameCounter, draw?: () => void) {
    const before = counter.drawCount;
    const beforeVertices = counter.vertexCount;
    const scene = this.generation!.scene;
    const instances = scene.instanceCount;
    draw?.();
    this.work.push({
      camera: view.camera,
      world: view.cameraWorld ? "presentation" : "game",
      ...(target !== undefined && { target }),
      refreshed: !!draw,
      instances: scene.instanceCount - instances,
      draws: counter.drawCount - before,
      triangles: (counter.vertexCount - beforeVertices) / 3,
    });
  }

  complete() {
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
    this.timeline = trackTimeline(this.app);
    return true;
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

  refresh(texture: Texture) {
    this.generation?.device.refresh(texture);
  }

  begin(
    alpha: number,
    seconds: number,
    quality: QualityTier,
    views: readonly View[],
    targets: readonly TargetView[],
    reads: (view: View) => Iterable<number>,
  ) {
    const generation = this.generation;
    if (!generation) return;
    const { device, scene, picker } = generation;
    this.completedStep = undefined;
    this.work.length = 0;
    device.beginFrame(seconds, quality);
    scene.beginFrame(alpha);
    checkTargetOrder(targets, reads);
    const active = views.filter((view) => view.kind === "3d");
    for (const { view } of targets) if (view.kind === "3d") active.push(view);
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
        : new SpatialScene(this.app, this.assets, device, this.textureOf, this.visible);
    try {
      device.beginFrame(0, quality);
      scene.beginFrame(1);
      let completed = 0;
      for (const { view, destination } of views) {
        if (!current()) return;
        const key = { view, destination };
        let pass = "world3D";
        try {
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
        clearColor: view.clearColor,
        clearAlpha: out.clear?.[3] ?? 1,
        exposure: prepared.exposure,
        filmic: prepared.filmic,
      });
    } finally {
      try {
        if (cleanup) for (const remove of cleanup.reverse()) remove();
      } finally {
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
      picker.publish(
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
