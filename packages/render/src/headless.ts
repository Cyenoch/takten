import {
  Assets,
  imageSize,
  parseTexturePath,
  type AssetLoader,
  type AssetsApi,
  type LoaderBinding,
} from "@takten/assets";
import type { Plugin } from "@takten/core";
import { PlatformError, type PlatformApi } from "@takten/platform";
import { Cache, Duration, Effect, Exit, Layer } from "effect";

import { isCanvasTextureHandle, isCanvasTexturePath } from "./canvasTexture";
import { registerRenderComponents } from "./components";
import { FRAME_ORDER, Render, RenderBase, type RenderSize, type TextureSize } from "./contract";
import { DEFAULT_LAYERS, type Layers } from "./layers";
import { loadShader } from "./shader";
import { emptyStats } from "./stats";
import { isTargetPath } from "./target";

export interface HeadlessRenderOptions {
  readonly layers?: Layers;
  readonly size?: RenderSize;
  /**
   * Reads the size of every requested image and checks every shader, so that a missing or damaged file fails
   * as it would with a real renderer. Without it nothing is read: textures count as loaded, but only regions
   * have a size.
   */
  readonly platform?: HeadlessFiles;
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
                  try: () => imageSize(bytes),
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
  private textures: LoaderBinding<TextureSize | undefined> | undefined;
  private shaders: LoaderBinding<unknown> | undefined;

  constructor(
    layers: Layers,
    size: RenderSize,
    private readonly loader: AssetLoader<TextureSize | undefined, unknown>,
  ) {
    super(layers, size);
  }

  bindAssets(assets: AssetsApi, platform: HeadlessFiles | undefined): void {
    this.textures = assets.setLoader("texture", this.loader);
    this.shaders = assets.setLoader("shader", {
      load: (path) =>
        platform ? loadShader(path, (url) => platform.fetchText(url)) : Effect.succeed(undefined),
      unload() {},
    });
  }

  disposeLoaders(): void {
    this.canvasTextures.disposeAll();
    this.textures?.release();
    this.shaders?.release();
  }

  syncFrame(dtSeconds: number): void {
    this.canvasTextures.syncFrame(dtSeconds * 1000, false);
    if (this.consumeDiagnosticRequest()) {
      this.setFrameDiagnostic({
        backend: "none",
        tier: this.quality,
        stats: emptyStats(),
        passes: [],
        batchBreaks: [],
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
      registerRenderComponents(b);
      b.provide(Render, {
        backend: "headless",
        capabilities: { deterministic: true, rollback: true, presentationOnly: true },
        layer: Layer.effect(
          Render,
          Effect.gen(function* () {
            const loader = yield* makeSizeLoader(options.platform);
            const render = new HeadlessRender(
              options.layers ?? DEFAULT_LAYERS,
              options.size ?? { width: 1280, height: 720, pixelRatio: 1 },
              loader,
            );
            yield* Effect.addFinalizer(() => Effect.sync(() => render.disposeLoaders()));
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
          return (frame) => {
            render.syncFrame(frame.realDt);
            debug.age(frame.realDt);
            debug.clear();
          };
        },
        FRAME_ORDER.draw,
      );
    },
  };
}
