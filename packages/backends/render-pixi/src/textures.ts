import {
  environmentFormat,
  materialTextureKind,
  parseTexturePath,
  readMaterialTexture,
  type AssetLoader,
} from "@takten/assets";
import { PlatformError, type DownloadError, type PlatformApi as Platform } from "@takten/platform";
import { isCanvasTexturePath, isTargetPath } from "@takten/render";
import { Deferred, Effect, FiberMap, type Scope } from "effect";
import {
  BufferImageSource,
  ImageSource,
  Rectangle,
  RenderTexture,
  Texture,
  type ImageResource,
  type TextureSource,
} from "pixi.js";

import { astcFile, astcSource, spatialAstc, type AstcSupport } from "./astc";
import type { SpatialFrame } from "./three/frame";

export type TextureFilter = "linear" | "nearest";
/** The upload API receives a pixel source, independently of which sprite requested the image. */
export const textureUploadOwners = new WeakMap<object, { owner: string; id: number }>();
type ImageAlphaMode = "premultiply-alpha-on-upload" | "no-premultiply-alpha";

interface LoadedImage {
  readonly source: TextureSource;
  /** Of the image; a compressed one can be in a larger texture. */
  readonly width: number;
  readonly height: number;
}

type TextureLoadError = DownloadError | PlatformError | Error;

/** An image on the GPU, for as long as one of its regions is there or on the way. */
interface SharedImage {
  readonly url: string;
  readonly deferred: Deferred.Deferred<LoadedImage, TextureLoadError>;
  source: TextureSource | undefined;
  users: number;
}

/**
 * WebKit copies an image element into a WebGPU texture with its colours mixed up. Pixi 8.23.0 means to copy a canvas
 * instead, but still passes the element. WebGL2 ignores UNPACK_PREMULTIPLY_ALPHA_WEBGL for bitmaps,
 * so a fallback needs the bitmap decoded with the texture's alpha mode.
 */
export const loadTextureImage = Effect.fn("Render.loadTextureImage")(function* (
  platform: Pick<Platform, "loadImage">,
  url: string,
  alphaMode: ImageAlphaMode,
  webGPU: boolean,
) {
  const loaded = yield* platform.loadImage(url);
  const image = loaded.source;
  if (!webGPU || typeof HTMLImageElement === "undefined" || !(image instanceof HTMLImageElement))
    return loaded;
  const source = yield* Effect.tryPromise({
    try: () =>
      createImageBitmap(image, {
        premultiplyAlpha: alphaMode === "premultiply-alpha-on-upload" ? "premultiply" : "none",
      }),
    catch: (cause) =>
      new PlatformError({
        detail: `[render-pixi] failed to decode image bitmap: ${cause instanceof Error ? cause.message : String(cause)}`,
        cause,
      }),
  });
  return { ...loaded, source };
});

function splitTextureAlphaQuery(url: string): {
  readonly fetchUrl: string;
  readonly cacheKey: string;
  readonly alphaMode: ImageAlphaMode;
} {
  const qIndex = url.indexOf("?");
  if (qIndex < 0) {
    return { fetchUrl: url, cacheKey: url, alphaMode: "premultiply-alpha-on-upload" };
  }
  const base = url.slice(0, qIndex);
  const query = url.slice(qIndex + 1);
  const params = new URLSearchParams(query);
  const mode = params.get("alphaMode");
  if (mode !== "no-premultiply-alpha") {
    return { fetchUrl: url, cacheKey: url, alphaMode: "premultiply-alpha-on-upload" };
  }
  params.delete("alphaMode");
  const rest = params.toString();
  const fetchUrl = rest ? `${base}?${rest}` : base;
  return {
    fetchUrl,
    cacheKey:
      materialTextureKind(fetchUrl) || environmentFormat(fetchUrl)
        ? fetchUrl
        : `${fetchUrl}?alphaMode=no-premultiply-alpha`,
    alphaMode: "no-premultiply-alpha",
  };
}

/**
 * Regions of one image share its GPU texture, so sprites of a sheet batch together. They are freed together, because a
 * region alone frees nothing. What a camera draws into has no file to load again and stays.
 */
export const createTextureLoader = (
  platform: Pick<Platform, "loadImage" | "fetchBytes" | "texturePath" | "compressedTexture">,
  scaleMode: TextureFilter,
  readsAstc: () => AstcSupport,
  /** Whether the game asked for WebGPU. */
  webGPU: boolean,
  spatial?: Pick<
    SpatialFrame,
    "environmentImage" | "validateMaterialTexture" | "prepareReplacementTexture"
  >,
): Effect.Effect<AssetLoader<Texture, TextureLoadError>, never, Scope.Scope> =>
  Effect.gen(function* () {
    const images = new Map<string, SharedImage>();
    const imageOf = new WeakMap<Texture, SharedImage>();
    const imageFibers = yield* FiberMap.make<SharedImage>();
    const runImage = yield* FiberMap.runtime(imageFibers)<never>();

    const loadSource = (
      fetchUrl: string,
      alphaMode: ImageAlphaMode,
    ): Effect.Effect<LoadedImage, TextureLoadError> =>
      Effect.gen(function* () {
        if (environmentFormat(fetchUrl)) {
          if (!spatial)
            return yield* Effect.fail(new Error(fetchUrl + ": HDR panoramas require graphics3D()"));
          return yield* spatial.environmentImage(fetchUrl, yield* platform.fetchBytes(fetchUrl));
        }
        const kind = materialTextureKind(fetchUrl);
        if (kind) {
          const bytes = yield* platform.fetchBytes(fetchUrl);
          const { width, height, layers, data } = yield* Effect.try({
            try: () => readMaterialTexture(bytes, kind),
            catch: (cause) => new Error(`[render-pixi] ${fetchUrl}: ${String(cause)}`, { cause }),
          });
          const source = new BufferImageSource({
            label: fetchUrl,
            resource: data,
            width,
            height,
            format: kind === "layers" ? "rgba8unorm" : "rgba8unorm-srgb",
            viewDimension: kind === "layers" ? "2d-array" : "2d",
            arrayLayerCount: layers,
            scaleMode,
            alphaMode: "no-premultiply-alpha",
          });
          return { source, width, height };
        }
        const support = readsAstc();
        const compressed = support ? platform.compressedTexture?.(fetchUrl) : undefined;
        if (compressed) {
          const bytes = yield* compressed;
          const image = yield* Effect.try({
            try: () => astcFile(bytes, fetchUrl, support),
            catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
          });
          if (image) return astcSource(image, fetchUrl, scaleMode);
        }
        const { source: resource } = yield* loadTextureImage(platform, fetchUrl, alphaMode, webGPU);
        // Pixi's type leaves out ImageData, which no platform returns; mini-game images have the same shape.
        const source = new ImageSource({
          resource: resource as ImageResource,
          scaleMode,
          alphaMode,
        });
        return { source, width: source.width, height: source.height };
      });

    const join = (cacheKey: string, fetchUrl: string, alphaMode: ImageAlphaMode): SharedImage => {
      let image = images.get(cacheKey);
      if (!image) {
        const shared: SharedImage = {
          url: cacheKey,
          deferred: Deferred.makeUnsafe<LoadedImage, TextureLoadError>(),
          source: undefined,
          users: 0,
        };
        image = shared;
        images.set(cacheKey, shared);
        runImage(
          shared,
          loadSource(fetchUrl, alphaMode).pipe(
            Effect.tap((loaded) =>
              Effect.sync(() => {
                shared.source = loaded.source;
                const { resource, uid } = loaded.source;
                const owner = fetchUrl.split(/[?#]/, 1)[0]!;
                if (owner && !owner.includes(":") && owner.length <= 512) {
                  const pixels = Array.isArray(resource) ? resource : [resource];
                  for (const image of pixels)
                    if (image && typeof image === "object")
                      textureUploadOwners.set(image, { owner, id: uid });
                }
              }),
            ),
            Effect.onExit((exit) => Deferred.done(shared.deferred, exit)),
          ),
          { onlyIfMissing: true },
        );
      }
      image.users++;
      return image;
    };

    const leave = (image: SharedImage): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (--image.users > 0) return;
        // A file that changed has another image by now.
        if (images.get(image.url) === image) images.delete(image.url);
        yield* FiberMap.remove(imageFibers, image);
        const { source } = image;
        if (!source) return;
        // Not `destroy`: nodes that wait for their next use still point to it, and Pixi warns about each.
        source.unload();
        source.resource = null;
      });

    const leaveSync = (image: SharedImage): void => {
      if (--image.users > 0) return;
      if (images.get(image.url) === image) images.delete(image.url);
      const { source } = image;
      if (!source) return;
      source.unload();
      source.resource = null;
    };

    return {
      load: (path) =>
        Effect.gen(function* () {
          const { url, region } = parseTexturePath(platform.texturePath?.(path) ?? path);
          if (isTargetPath(url)) {
            if (region) return yield* Effect.fail(new Error("a render target has no regions"));
            // Its camera gives it the real size before drawing into it.
            return RenderTexture.create({ width: 1, height: 1, scaleMode, dynamic: true });
          }
          if (isCanvasTexturePath(url)) {
            return yield* Effect.fail(
              new Error("live canvas textures are created via createCanvasTexture(), not Assets"),
            );
          }
          const { fetchUrl, cacheKey, alphaMode } = splitTextureAlphaQuery(url);
          const image = join(cacheKey, fetchUrl, alphaMode);
          let kept = false;
          return yield* Deferred.await(image.deferred).pipe(
            Effect.flatMap(({ source, width, height }) => {
              if (
                region &&
                (region.x + region.width > width || region.y + region.height > height)
              ) {
                return Effect.fail(
                  new Error(`the region lies outside the ${width}x${height} image`),
                );
              }
              const { x, y, width: w, height: h } = region ?? { x: 0, y: 0, width, height };
              const texture =
                region?.origWidth !== undefined
                  ? new Texture({
                      source,
                      frame: new Rectangle(x, y, w, h),
                      orig: new Rectangle(0, 0, region.origWidth, region.origHeight),
                      trim: new Rectangle(region.trimX!, region.trimY!, w, h),
                    })
                  : new Texture({ source, frame: new Rectangle(x, y, w, h) });
              imageOf.set(texture, image);
              kept = true;
              return Effect.succeed(texture);
            }),
            Effect.ensuring(Effect.suspend(() => (kept ? Effect.void : leave(image)))),
          );
        }),
      stageReplacement: spatial?.prepareReplacementTexture,
      validateReplacement(_handle, { source }) {
        if (source instanceof BufferImageSource) spatial?.validateMaterialTexture(source);
      },
      unload(texture) {
        const image = imageOf.get(texture);
        texture.destroy(texture instanceof RenderTexture);
        if (image) leaveSync(image);
      },
      fileChanged(file) {
        const { fetchUrl, cacheKey } = splitTextureAlphaQuery(
          parseTexturePath(platform.texturePath?.(file) ?? file).url,
        );
        images.delete(fetchUrl);
        images.delete(cacheKey);
        images.delete(`${fetchUrl}?alphaMode=no-premultiply-alpha`);
      },
      inUse: (texture) => texture instanceof RenderTexture,
      shared: (texture) => texture.source,
      byteSize: ({ source }) =>
        spatialAstc.get(source)?.levels.reduce((sum, mip) => sum + mip.data.byteLength, 0) ??
        source.width *
          source.height *
          source.arrayLayerCount *
          (source.format === "rgba16float" ? 8 : 4),
    };
  });
