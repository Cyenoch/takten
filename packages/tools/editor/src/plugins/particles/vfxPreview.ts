import {
  VisualEffects,
  visualEffectsPlugin,
  vfxDuration,
  type VfxDoc,
  type VfxCost,
  type VfxPreview,
} from "@takten/animation/vfx";
import { spatialEffects } from "@takten/animation/vfx/spatial";
import { assetsPlugin } from "@takten/assets";
import { cameraPlugin } from "@takten/camera";
import { buildApp, createApp, FRAME_ORDER } from "@takten/core";
import { graphics3D, Light3D } from "@takten/graphics3d";
import { affine3D } from "@takten/math";
import { particlesPlugin } from "@takten/particles";
import { Platform } from "@takten/platform";
import { Render, view2D, view3D, type QualityTier } from "@takten/render";
import { pixiParticles, pixiRender } from "@takten/render-pixi";
import { spritePlugin } from "@takten/sprite";
import { addTransform3D, transformPlugin } from "@takten/transform";
import { Effect } from "effect";
import { PerspectiveCamera } from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";

import {
  closeEditorScope,
  createPlatform,
  openScopedEditor,
  runEditorPromise,
  Store,
  type EditorService,
} from "../../client/api";
import { EditModels } from "../../client/viewport/editModels";
import { CURVE_SUFFIX, EFFECT_SUFFIX, GRADIENT_SUFFIX } from "./model";

export interface Playback {
  time: number;
  playing: boolean;
  loop: boolean;
  seed: number;
  quality: QualityTier;
  muted: ReadonlySet<string>;
  solo: string | null;
  status: { kind: "loading" } | { kind: "ready" } | { kind: "error"; message: string };
  displayed: number | null;
  costs: readonly VfxCost[];
}

export class Transport extends Store<Playback> {
  constructor() {
    super({
      time: 0,
      playing: false,
      loop: true,
      seed: 1,
      quality: "high",
      muted: new Set(),
      solo: null,
      status: { kind: "loading" },
      displayed: null,
      costs: [],
    });
  }
  readonly get = () => this.state.time;
  seek(time: number, duration: number) {
    this.set({ time: Math.max(0, Math.min(time, duration)), playing: false });
  }
  toggle(duration: number) {
    this.set({
      playing: !this.state.playing,
      time: this.state.time >= duration ? 0 : this.state.time,
    });
  }
  fail(error: unknown) {
    this.set({
      playing: false,
      status: { kind: "error", message: error instanceof Error ? error.message : String(error) },
    });
  }
}

/** Recreate the asset registry only for changes to its file inputs. Composition edits reuse its renderer. */
export function watchPreviewSources(editor: EditorService, refresh: () => void) {
  let previous = editor.connection.state;
  return editor.connection.subscribe(() => {
    const next = editor.connection.state;
    const before = previous;
    previous = next;
    if (next.assets !== before.assets) return refresh();
    if (next.data === before.data) return;
    for (const file of new Set([...before.data.keys(), ...next.data.keys()])) {
      if (
        before.data.get(file) !== next.data.get(file) &&
        [EFFECT_SUFFIX, CURVE_SUFFIX, GRADIENT_SUFFIX, ".voxel"].some((s) => file.endsWith(s))
      )
        return refresh();
    }
  });
}

export function openStage(
  editor: EditorService,
  container: HTMLElement,
  surface: HTMLCanvasElement,
  space: VfxDoc["space"],
  signal: AbortSignal,
) {
  return openScopedEditor(
    (scope) =>
      Effect.gen(function* () {
        const context = surface.getContext("2d");
        if (!context) throw new Error("Canvas 2D unavailable");
        const spatial = space === "spatial";
        const models = spatial ? new EditModels(editor, () => {}) : undefined;
        if (models) yield* Effect.addFinalizer(() => Effect.sync(() => models.dispose()));
        const { assets, data } = editor.connection.state;
        const files: Record<string, string> = Object.create(null);
        if (!spatial)
          for (const [file, content] of data) {
            const path = editor.assetPathOf(file);
            if (
              path &&
              [EFFECT_SUFFIX, CURVE_SUFFIX, GRADIENT_SUFFIX].some((s) => path.endsWith(s))
            )
              files[path] = JSON.stringify(content);
          }
        const platform = yield* createPlatform(container, assets, editor.project.generatedFiles, {
          dataFiles: () => files,
          ...(models && { models }),
        });
        const builder = createApp({ maxEntities: 16, presentationEntities: 129 })
          .use(transformPlugin)
          .use(assetsPlugin)
          .use(spritePlugin);
        if (spatial) builder.use(cameraPlugin).use(graphics3D({ storage: "presentation" }));
        const camera = new PerspectiveCamera(43, 1, 0.01, 1000);
        camera.position.set(0, 6, 8);
        const orbit = spatial ? new OrbitControls(camera, surface) : undefined;
        if (orbit) yield* Effect.addFinalizer(() => Effect.sync(() => orbit.dispose()));
        const { particleEffects } = editor.project;
        const previewBuilder = builder
          .use(pixiRender())
          .use(particlesPlugin({ platform, ...(particleEffects && { effects: particleEffects }) }))
          .use(pixiParticles())
          .use(visualEffectsPlugin({ platform, ...(spatial && { spatial: spatialEffects }) }));
        previewBuilder.presentationFrame(
          "editor.vfx.camera",
          (app) => () => {
            const render = app.get(Render);
            const { width, height } = render.size;
            if (width <= 0 || height <= 0) return;
            const viewport = { x: 0, y: 0, width, height };
            const clearColor = 0x171923;
            if (!orbit) {
              render.setViews([view2D({ x: 0, y: 0, zoom: 1, rotation: 0, viewport, clearColor })]);
              return;
            }
            camera.aspect = width / height;
            camera.updateProjectionMatrix();
            const { position: p, quaternion: q } = camera;
            const pose = affine3D.fromTRS(affine3D.identity(), {
              x: p.x,
              y: p.y,
              z: p.z,
              qx: q.x,
              qy: q.y,
              qz: q.z,
              qw: q.w,
              scaleX: 1,
              scaleY: 1,
              scaleZ: 1,
            });
            render.setViews([
              view3D({
                pose,
                viewport,
                clearColor,
                projection: {
                  kind: "perspective",
                  near: camera.near,
                  far: camera.far,
                  fovY: (camera.fov * Math.PI) / 180,
                },
              }),
            ]);
          },
          FRAME_ORDER.views + 0.5,
        );
        const app = yield* buildApp(previewBuilder).pipe(Effect.provideService(Platform, platform));
        if (orbit) {
          const world = app.presentation;
          const light = world.spawn();
          addTransform3D(world, light);
          world.add(light, Light3D, { kind: "ambient", intensity: 2.5 });
        }
        const { width, height, devicePixelRatio } = platform.getViewport();
        const render = app.get(Render);
        render.resize(width, height, devicePixelRatio);
        const canvas = platform.getCanvas();
        const effects = app.get(VisualEffects);
        let generation = 0;
        return {
          orbit,
          app,
          platform,
          canvas,
          async prepare(doc: VfxDoc, seed: number, quality: QualityTier, signal: AbortSignal) {
            const handle = await runEditorPromise(
              effects.prepare(doc, "preview-" + ++generation + ".vfx.json"),
              signal,
            );
            signal.throwIfAborted();
            render.setQuality(quality);
            return effects.preview(handle, { seed, layer: 0 });
          },
          // Copy only completed samples, synchronously while the WebGL drawing buffer is valid.
          present() {
            if (!render.displayedViews.length || render.displayedViews[0] !== render.views[0])
              return false;
            if (surface.width !== canvas.width) surface.width = canvas.width;
            if (surface.height !== canvas.height) surface.height = canvas.height;
            context.drawImage(canvas, 0, 0);
            return true;
          },
          dispose: () => closeEditorScope(scope),
        };
      }),
    signal,
  );
}

export type Stage = Awaited<ReturnType<typeof openStage>>;

/** Coalesce scrubs and camera changes. Only a sampled and drawn frame advances the displayed time. */
export function display(
  stage: Pick<Stage, "app" | "platform" | "orbit" | "present"> & { canvas: EventTarget },
  preview: VfxPreview,
  doc: VfxDoc,
  clock: Transport,
  signal: AbortSignal,
) {
  const duration = vfxDuration(doc);
  let frame: number | undefined;
  let last = 0;
  let sampled = -1;
  let previous: Playback | undefined;
  let mask: ReadonlySet<string>;
  const ready = { kind: "ready" } as const;
  const loading = { kind: "loading" } as const;
  function schedule() {
    if (frame === undefined && !signal.aborted) frame = requestAnimationFrame(draw);
  }
  function sample(time: number) {
    preview.sample(time, mask);
    stage.app.frame(0);
    sampled = time;
  }
  function draw(now: number) {
    frame = undefined;
    const { time, playing, loop, solo, muted } = clock.state;
    let next = Math.min(time, duration);
    if (playing && previous?.playing && previous.status.kind === "ready" && duration > 0) {
      next += Math.max(0, now - last) / 1000;
      if (next >= duration) next = loop ? next % duration : duration;
    }
    if (previous?.solo !== solo || previous.muted !== muted) {
      mask =
        solo && doc.layers.some((layer) => layer.id === solo)
          ? new Set(doc.layers.filter((layer) => layer.id !== solo).map((layer) => layer.id))
          : muted;
    }
    try {
      // A controlled particle sample takes effect at app.frame. Leave the visible frame intact
      // between batches and read the newest seek target at the beginning of each one.
      if (doc.space === "planar") {
        const deadline = performance.now() + 5;
        let tick = sampled < 0 || next < sampled ? 0 : Math.floor(sampled * 60 + 1e-9) + 1;
        const batchEnd = tick + 12;
        while (tick / 60 < next) {
          sample(tick++ / 60);
          if (tick >= batchEnd || performance.now() >= deadline) {
            previous = undefined;
            clock.set({ time: next, status: loading });
            schedule();
            return;
          }
        }
      }
      sample(next);
      previous = undefined;
      if (!stage.present()) {
        // A lost context or zero-sized viewport has no frame to publish. Wait for a redraw
        // event or a new request, without advancing playback by the time spent waiting.
        clock.set({ time: next, status: loading });
        previous = clock.state;
        return;
      }
      last = now;
      clock.set({
        time: next,
        playing: playing && next < duration,
        displayed: next,
        costs: preview.costs,
        status: ready,
      });
      previous = clock.state;
      if (previous.playing) schedule();
    } catch (error) {
      stop();
      clock.fail(error);
    }
  }
  const unsubscribe = clock.subscribe(() => {
    const { time, playing, solo, muted } = clock.state;
    if (
      previous &&
      (time !== previous.time ||
        playing !== previous.playing ||
        solo !== previous.solo ||
        muted !== previous.muted)
    )
      schedule();
  });
  stage.orbit?.addEventListener("change", schedule);
  stage.canvas.addEventListener("webglcontextrestored", schedule);
  const stopResize = stage.platform.onResize(schedule);
  function stop() {
    if (frame !== undefined) cancelAnimationFrame(frame);
    stage.orbit?.removeEventListener("change", schedule);
    stage.canvas.removeEventListener("webglcontextrestored", schedule);
    stopResize();
    unsubscribe();
    preview.cancel();
    signal.removeEventListener("abort", stop);
  }
  signal.addEventListener("abort", stop, { once: true });
  schedule();
}
