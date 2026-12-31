import {
  Assets,
  readModelDescriptor3D,
  type ModelDescriptor3D,
  imageSize,
  environmentFormat,
  readEnvironmentHeader,
  materialTextureKind,
  readMaterialTexture,
  parseTexturePath,
  type AssetLoader,
  type AssetsApi,
  type LoaderBinding,
} from "@takten/assets";
import type { Plugin } from "@takten/core";
import { listenScoped, PlatformError, type PlatformApi, type Viewport } from "@takten/platform";
import { Cache, Duration, Effect, Exit, Layer } from "effect";

import { isCanvasTextureHandle, isCanvasTexturePath } from "./canvasTexture";
import { registerRenderComponents } from "./components";
import {
  FRAME_ORDER,
  Render,
  RenderBase,
  trackRenderTimeline,
  type RenderSize,
  type SpatialRender,
  type TextureSize,
} from "./contract";
import { DEFAULT_LAYERS, type Layers } from "./layers";
import { loadShader } from "./shader";
import { emptyStats } from "./stats";
import { isTargetPath, type TargetView } from "./target";

export interface HeadlessRenderOptions {
  readonly layers?: Layers;
  /** Set an explicit surface independent of host resizes. */
  readonly size?: RenderSize;
  /**
   * Reads the size of every requested image and checks every shader, so that a missing or damaged file fails
   * as it would with a real renderer. Without it nothing is read: textures count as loaded, but only regions
   * have a size. A platform with a viewport also supplies the canvas size unless `size` is set.
   */
  readonly platform?: HeadlessFiles & Partial<Pick<PlatformApi, "getViewport" | "onResize">>;
}

type HeadlessFiles = Pick<PlatformApi, "fetchBytes" | "fetchText" | "texturePath">;

const makeSizeLoader = (
  files: HeadlessFiles | undefined,
): Effect.Effect<AssetLoader<TextureSize | undefined, unknown>> =>
  Effect.gen(function* () {
    const cache = files
      ? yield* Cache.makeWith(
          (url: string) =>
            files.fetchBytes(url).pipe(
              Effect.flatMap((bytes) =>
                Effect.try({
                  try: () => {
                    if (environmentFormat(url)) {
                      const { width, height } = readEnvironmentHeader(url, bytes);
                      return { width, height };
                    }
                    const kind = materialTextureKind(url);
                    if (!kind) return imageSize(bytes);
                    const { width, height } = readMaterialTexture(bytes, kind);
                    return { width, height };
                  },
                  catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
                }),
              ),
            ),
          {
            capacity: Infinity,
            // So that `Assets.retry` reads a failed file again.
            timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
          },
        )
      : undefined;
    return {
      load: (path) =>
        Effect.gen(function* () {
          const { url, region } = parseTexturePath(files?.texturePath?.(path) ?? path);
          if (isCanvasTexturePath(url)) {
            return yield* Effect.fail(
              new Error("live canvas textures are created via createCanvasTexture(), not Assets"),
            );
          }
          if (!cache || isTargetPath(url)) return region;
          const image = yield* Cache.get(cache, url);
          if (!region) return image;
          if (
            image &&
            (region.x + region.width > image.width || region.y + region.height > image.height)
          ) {
            return yield* Effect.fail(
              new Error(`the region lies outside the ${image.width}x${image.height} image`),
            );
          }
          return region;
        }),
      unload() {},
    };
  });

class HeadlessRender extends RenderBase {
  override readonly spatial: SpatialRender;
  private models: LoaderBinding<ModelDescriptor3D> | undefined;
  private textures: LoaderBinding<TextureSize | undefined> | undefined;
  private shaders: LoaderBinding<unknown> | undefined;

  constructor(
    layers: Layers,
    size: RenderSize,
    private readonly loader: AssetLoader<TextureSize | undefined, unknown>,
    graphics3D: boolean,
    maxPixelRatio: number,
  ) {
    super(layers, size, maxPixelRatio);
    this.spatial = graphics3D
      ? { kind: "inspection", model: (handle) => this.models?.get(handle) }
      : { kind: "disabled" };
  }

  bindAssets(assets: AssetsApi, platform: HeadlessFiles | undefined): void {
    if (this.spatial.kind === "inspection") {
      this.models = assets.setLoader("model3d", {
        load: (path) => {
          if (!platform)
            return Effect.fail(new Error(`[render/headless] no file provider for ${path}`));
          return platform.fetchText(path).pipe(
            Effect.flatMap((text) =>
              Effect.try({
                try: () => readModelDescriptor3D(path, JSON.parse(text)),
                catch: (cause) =>
                  new Error(`[render/headless] ${path}: ${String(cause)}`, { cause }),
              }),
            ),
          );
        },
        unload() {},
      });
    }
    this.textures = assets.setLoader("texture", this.loader);
    this.shaders = assets.setLoader("shader", {
      load: (path) =>
        platform ? loadShader(path, (url) => platform.fetchText(url)) : Effect.succeed(undefined),
      unload() {},
    });
  }

  disposeLoaders(): void {
    this.clearSamples();
    this.ledger.dispose();
    this.gpuTimings.dispose();
    this.models?.release();
    this.canvasTextures.disposeAll();
    this.textures?.release();
    this.shaders?.release();
    this.disposeFeatures();
  }

  timeline: () => boolean = () => true;
  protected override selectTargetView(target: TargetView) {
    return this.timeline() ? super.selectTargetView(target) : target.view;
  }

  syncFrame(dtSeconds: number, resetTargets: boolean): void {
    this.beginRenderFrameMetrics();
    if (resetTargets) this.targetSamples.clear();
    this.canvasTextures.syncFrame(dtSeconds * 1000, false);
    if (this.size.width > 0 && this.size.height > 0) {
      for (const target of this.targetViews) {
        const held = this.holdTarget(target);
        if (held) held.age++;
        else this.publishTarget(target);
      }
      this.publishCanvas();
    }
    if (this.consumeDiagnosticRequest()) {
      this.setFrameDiagnostic({
        backend: "none",
        tier: this.quality,
        deviceGeneration: this.deviceGeneration,
        gpuUnavailable: "unsupported",
        stats: emptyStats(),
        passes: [],
        batchBreaks: [],
        resources: this.renderResources(),
      });
    }
  }

  textureSize(handle: number): TextureSize | undefined {
    if (isCanvasTextureHandle(handle)) {
      return this.canvasTextures.sizeOf(handle);
    }
    const size = this.textures?.get(handle);
    return size && { width: size.width, height: size.height };
  }

  screenshot(): Effect.Effect<string, PlatformError> {
    return Effect.fail(
      new PlatformError({ detail: "[render/headless] draws nothing, so it has no screenshots" }),
    );
  }
}

/** Views, coordinate conversion and debug shapes without drawing: tests, CLI, servers. */
export function headlessRender(options: HeadlessRenderOptions = {}): Plugin<never, never, Render> {
  return {
    name: "render",
    build(b) {
      const graphics3D = b.has("graphics3D");
      registerRenderComponents(b);
      b.provide(Render, {
        backend: "headless",
        capabilities: {
          deterministic: true,
          rollback: true,
          presentationOnly: true,
          ...(graphics3D && { extra: { graphics3DInspection: true } }),
        },
        layer: Layer.effect(
          Render,
          Effect.gen(function* () {
            const loader = yield* makeSizeLoader(options.platform);
            const host = options.size ? undefined : options.platform;
            const viewport = host?.getViewport?.();
            const render = new HeadlessRender(
              options.layers ?? DEFAULT_LAYERS,
              viewport
                ? {
                    width: viewport.width,
                    height: viewport.height,
                    pixelRatio: viewport.devicePixelRatio,
                  }
                : (options.size ?? { width: 1280, height: 720, pixelRatio: 1 }),
              loader,
              graphics3D,
              viewport ? 2 : Infinity,
            );
            yield* Effect.addFinalizer(() => Effect.sync(() => render.disposeLoaders()));
            if (viewport && host?.onResize) {
              yield* listenScoped(host.onResize.bind(host), (v: Viewport) =>
                render.resize(v.width, v.height, v.devicePixelRatio),
              );
            }
            return render;
          }),
        ),
      });
      b.startup((app) => {
        const assets = app.tryGet(Assets);
        if (!assets) return;
        (app.get(Render) as HeadlessRender).bindAssets(assets, options.platform);
      });
      b.presentationFrame(
        "render.draw",
        (app) => {
          const render = app.get(Render) as HeadlessRender;
          const { debug } = render;
          render.timeline = trackRenderTimeline(app);
          return (frame) => {
            const resetTargets = !render.timeline();
            if (resetTargets) render.timeline = trackRenderTimeline(app);
            render.syncFrame(frame.realDt, resetTargets);
            debug.age(frame.realDt);
            debug.clear();
          };
        },
        FRAME_ORDER.draw,
      );
    },
  };
}
