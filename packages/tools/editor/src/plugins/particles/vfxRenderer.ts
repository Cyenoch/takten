import {
  VisualEffects,
  registeredVfxSources,
  visualEffectsPlugin,
  type VfxShader,
  type VfxTrace,
  type VfxSubject,
  type VfxDoc,
  type VfxInspection,
} from "@takten/animation/vfx";
import { spatialEffects } from "@takten/animation/vfx/spatial";
import { compileMaterial, materialSources } from "@takten/build/materials";
import { Assets, assetsPlugin } from "@takten/assets";
import { runtimeDefaults, type GameStart } from "@takten/build/runtime";
import { Camera3D, cameraPlugin } from "@takten/camera";
import {
  buildApp,
  createApp,
  FRAME_ORDER,
  type AnyAppBuilder,
  type AppOptions,
} from "@takten/core";
import { graphics3D, Light3D } from "@takten/graphics3d";
import { particlesPlugin, type ParticleEffectsInput } from "@takten/particles";
import { Platform, type PlatformApi } from "@takten/platform";
import {
  FrameSubmissions,
  Render,
  summarizeRenderDiagnostic,
  view2D,
  type QualityTier,
} from "@takten/render";
import { pixiParticles, pixiRender } from "@takten/render-pixi";
import { spritePlugin } from "@takten/sprite";
import {
  addTransform3D,
  Transform3D,
  refreshTransform3D,
  transformPlugin,
} from "@takten/transform";
import { Effect, type Scope } from "effect";
import { PerspectiveCamera } from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";

import { runEditorPromise } from "../../client/runtime";
import type { VfxFrame } from "../../vfxInspection";

export function frameCoverage(
  requested: readonly string[],
  sample: VfxFrame["sample"],
  backend: VfxFrame["cost"]["backend"],
  subject: VfxSubject | undefined,
  contributions: Readonly<Record<string, true | string>> | undefined,
) {
  const layers: string[] = [];
  const omitted: Record<string, string> = Object.create(null);
  for (const id of requested) {
    const status =
      contributions && Object.hasOwn(contributions, id) ? contributions[id] : undefined;
    const cost = sample.costs.find((item) => item.id === id);
    if (status === true) layers.push(id);
    else if (subject?.contributions.includes(id))
      omitted[id] = status ?? "subject did not report this contribution";
    else if (!cost) omitted[id] = "not selected by the " + backend + " profile";
    else if (!cost.admitted && (cost.dropped || !cost.requested) && cost.reason)
      omitted[id] = cost.reason;
    else omitted[id] = status ?? "no active copies at this time";
  }
  return { layers, omitted };
}

export type VfxCamera = NonNullable<import("../../vfxInspection").VfxRequest["camera"]>;
export interface StageOptions {
  readonly game?: {
    configure(
      options: AppOptions,
      start: GameStart,
    ): Effect.Effect<AnyAppBuilder, unknown, Platform | Scope.Scope>;
  };
  readonly tables?: boolean;
  readonly navigation3D?: GameStart["navigation3D"];
  readonly camera?: VfxCamera;
  readonly transparent?: boolean;
  readonly target?: "webgl2" | "webgpu";
}
export const createVfxStage = Effect.fn("Vfx.stage")(function* (
  platform: PlatformApi,
  surface: HTMLCanvasElement,
  space: VfxDoc["space"],
  file: string,
  particleEffects: ParticleEffectsInput | undefined,
  subject: VfxSubject | undefined,
  options: StageOptions = {},
) {
  const context = surface.getContext("2d");
  if (!context) throw new Error("Canvas 2D unavailable");
  const spatial = space === "spatial";
  const configured = options.game?.configure
    ? yield* options.game
        .configure(
          {
            defaultPlugins: runtimeDefaults(undefined, options.tables ? {} : undefined)
              .defaultPlugins,
          },
          options.navigation3D ? { navigation3D: options.navigation3D } : {},
        )
        .pipe(Effect.provideService(Platform, platform))
    : undefined;
  const error = configured?.checkCapabilities();
  if (error) return yield* Effect.fail(error);
  const sources = configured && registeredVfxSources(configured);
  const builder = createApp({ maxEntities: 16, presentationEntities: 256 })
    .use(transformPlugin)
    .use(assetsPlugin)
    .use(spritePlugin);
  if (spatial) builder.use(cameraPlugin).use(graphics3D({ storage: "presentation" }));
  if (subject?.stage) for (const plugin of subject.stage.plugins) builder.use(plugin);
  const camera = new PerspectiveCamera(43, 1, 0.01, 1000);
  let framing: VfxCamera = options.camera ?? { position: [0, 6, 8], target: [0, 0, 0], fov: 43 };
  if ("fov" in framing) camera.fov = framing.fov;
  camera.position.set(...framing.position);
  const orbit = spatial ? new OrbitControls(camera, surface) : undefined;
  if (orbit) yield* Effect.addFinalizer(() => Effect.sync(() => orbit.dispose()));
  if (orbit) {
    orbit.target.set(...framing.target);
    orbit.update();
    orbit.saveState();
  }
  const previewBuilder = builder
    .use(
      pixiRender({
        ...(subject?.stage && { layers: subject.stage.layers }),
        transparent: !!options.transparent,
        ...(options.target === "webgpu" ? { backend: "webgpu", particleCompute: spatial } : {}),
      }),
    )
    .use(particlesPlugin({ platform, ...(particleEffects && { effects: particleEffects }) }))
    .use(pixiParticles())
    .use(visualEffectsPlugin({ platform, sources, ...(spatial && { spatial: spatialEffects }) }));
  const clearColor = 0x171923;
  if (!spatial && !subject?.stage)
    previewBuilder.presentationFrame(
      "editor.vfx.camera",
      (app) => () => {
        const render = app.get(Render);
        const { width, height } = render.size;
        if (width <= 0 || height <= 0) return;
        const viewport = { x: 0, y: 0, width, height };
        render.setViews([view2D({ x: 0, y: 0, zoom: 1, rotation: 0, viewport, clearColor })]);
      },
      FRAME_ORDER.views + 0.5,
    );
  const app = yield* buildApp(previewBuilder).pipe(Effect.provideService(Platform, platform));
  const render = app.get(Render);
  // The preparation pass and the live frame collect the same camera entity.
  let updateCamera: (() => void) | undefined;
  if (orbit) {
    const world = app.presentation;
    const eye = world.spawn();
    addTransform3D(world, eye);
    world.add(eye, Camera3D, { near: camera.near, far: camera.far, clearColor });
    updateCamera = () => {
      const { width, height } = render.size;
      if (width <= 0 || height <= 0) return;
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
      const { position: p, quaternion: q } = camera;
      world.set(eye, Transform3D, { x: p.x, y: p.y, z: p.z, qx: q.x, qy: q.y, qz: q.z, qw: q.w });
      world.set(
        eye,
        Camera3D,
        "orthographicHeight" in framing
          ? { projection: "orthographic", height: framing.orthographicHeight }
          : { projection: "perspective", fovY: (camera.fov * Math.PI) / 180 },
      );
      refreshTransform3D(world, eye);
    };
    const light = world.spawn();
    addTransform3D(world, light);
    world.add(light, Light3D, { kind: "ambient", intensity: 2.5 });
  }
  const releaseStats = render.collectStats();
  yield* Effect.addFinalizer(() => Effect.sync(releaseStats));
  const draw = subject?.mount(app);
  const materials = new WeakMap<VfxInspection, ReadonlyMap<string, VfxShader>>();
  const canvas = platform.getCanvas();
  const effects = app.get(VisualEffects);
  let cpuMs = 0;
  return {
    orbit,
    app,
    platform,
    canvas,

    render,
    camera,
    get framing() {
      return framing;
    },
    setFraming(next: VfxCamera | undefined) {
      if (!orbit) return;
      orbit.enabled = !next;
      if (!next) {
        orbit.reset();
        framing = {
          position: camera.position.toArray(),
          target: orbit.target.toArray(),
          fov: camera.fov,
        };
        return;
      }
      framing = next;
      camera.position.set(...next.position);
      orbit.target.set(...next.target);
      orbit.update();
    },
    subject,
    async prepare(
      doc: VfxDoc,
      seed: number,
      quality: QualityTier,
      signal: AbortSignal,
      trace: VfxTrace = {},
    ) {
      const shaders = new Map<string, VfxShader>();
      const inputs = materialSources(doc, file);
      let next = inputs.next();
      while (!next.done) {
        const text = await runEditorPromise(platform.fetchText(next.value), signal);
        next = inputs.next(JSON.parse(text));
      }
      for (const source of next.value) {
        const bytes = await crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode(source.identity),
        );
        const hash = Array.from(new Uint8Array(bytes), (x) => x.toString(16).padStart(2, "0")).join(
          "",
        );
        const unit = compileMaterial(source, file, hash);
        for (const shader of unit.surface ? [unit, unit.surface] : [unit]) {
          const { name, fragment, wgsl, uniforms, spatial, sourceHash, sourceFile } = shader;
          const common = { name, fragment, wgsl, uniforms, bindings: source.bindings };
          shaders.set(
            name,
            spatial
              ? {
                  ...common,
                  spatial,
                  sourceHash,
                  sourceFile,
                  lighting: shader.lighting!,
                  channels: shader.channels,
                  reads: shader.reads!,
                }
              : { ...common, requiresMap: shader.builtins.map },
          );
        }
      }
      signal.throwIfAborted();
      render.setQuality(quality);
      const handle = await runEditorPromise(effects.prepare(doc, file), signal);
      signal.throwIfAborted();
      const preview = effects.trace(
        handle,
        (parameters) => ({ seed, ...subject?.stage?.options(parameters) }),
        trace,
      );
      try {
        if (draw && (shaders.size || subject?.stage)) {
          updateCamera?.();
          draw(preview.current, new Set(), shaders);
          await runEditorPromise(app.get(Assets).whenLoaded(), signal);
          await runEditorPromise(render.prepare(), signal);
          signal.throwIfAborted();
        }
        materials.set(preview, shaders);
        return preview;
      } catch (error) {
        preview.cancel();
        throw error;
      }
    },
    draw(preview: VfxInspection, time: number, muted: ReadonlySet<string>, measure = true) {
      const start = performance.now();
      preview.sample(time, muted);
      updateCamera?.();
      const contributions = draw?.(preview.current, muted, materials.get(preview)!);
      const submissions = measure ? new FrameSubmissions(app.presentation) : undefined;
      if (submissions) render.requestFrameDiagnostic(submissions);
      app.frame(0);
      cpuMs = performance.now() - start;
      if (!submissions) return undefined;
      const layers = preview.contributions(submissions);
      return contributions ? { ...contributions, ...layers } : layers;
    },
    evidence(): VfxFrame["cost"] {
      const diagnostic = render.consumeFrameDiagnostic();
      const shared = diagnostic && summarizeRenderDiagnostic(diagnostic);
      return {
        cpuMs,
        stats: { ...render.stats },
        backend: render.backend,
        deviceGeneration: render.deviceGeneration,
        quality: render.quality,
        gpuMs: shared?.totalGpuMs ?? null,
        overdraw: null,
        ...(shared &&
          diagnostic && {
            shared,
            spatial: diagnostic.spatial,
            planar: diagnostic.planar,
            passes: diagnostic.passes,
          }),
      };
    },
    // Copy only completed samples, synchronously while the WebGL drawing buffer is valid.
    present() {
      if (render.backend !== (options.target ?? "webgl2"))
        throw new Error(
          "Requested " + (options.target ?? "webgl2") + ", available backend: " + render.backend,
        );
      if (!render.displayedViews.length || render.displayedViews[0] !== render.views[0])
        return false;
      if (surface.width !== canvas.width) surface.width = canvas.width;
      if (surface.height !== canvas.height) surface.height = canvas.height;
      context.globalCompositeOperation = "copy";
      context.drawImage(canvas, 0, 0);
      return true;
    },
  };
});
