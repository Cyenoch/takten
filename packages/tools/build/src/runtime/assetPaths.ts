import {
  isAddress,
  parseTexturePath,
  regionPath,
  validateTextureRegion,
  type TextureRegion,
} from "@takten/assets";
import {
  downloadError,
  FontError,
  PlatformError,
  WasmError,
  type PlatformApi,
} from "@takten/platform";
import { Effect } from "effect";

import type { RemoteFiles } from "./remoteFiles";
import {
  activateSubpackageModule,
  configureCodeSubpackages,
  registerSubpackageModule,
} from "./subpackages";

export type CodeSubpackageLoaders = Readonly<Record<string, () => Promise<unknown>>>;

/** Both the host instantiation and the backend binding can fail during startup. */
export function locateWasmError(
  error: WasmError,
  target: string,
  subpackage: string | undefined,
  path = error.path,
) {
  if (subpackage === undefined || error.location) return error;
  return new WasmError({
    path,
    detail: error.detail,
    location: { target, subpackage },
    cause: error,
  });
}

/** Only development servers can resolve new generations without rebuilding the file map. */
export function siblingSource(path: string): string | undefined {
  return /^(.+)\.parts\/[a-f0-9]+\/[\w-]+\.[\w-]+$/.exec(path)?.[1];
}

/** Logical paths (relative to the assets folder) to where the build put them. */
export interface PublishedAssets {
  /** The asset server verifies sibling membership against the source import on every request. */
  readonly loose?: boolean;
  readonly files: Readonly<Record<string, string>>;
  /** Images that are part of a bigger one. `page` is a key of `files`. */
  readonly regions: Readonly<Record<string, TextureRegion & { readonly page: string }>>;
  /** Keys of `files` to the subpackage they are in. The rest is in the main package. */
  readonly subpackages?: Readonly<Record<string, string>>;
  /** Imported module keys whose local package is acquired on first use. */
  readonly packagedWasm?: readonly string[];
  /** Names of local code subpackages (including pure code subpackages with no loose assets). */
  readonly codeSubpackages?: readonly string[];
  /** Zlib-compressed material textures and images with an ASTC variant at `compressedPath(key)`. */
  readonly compressed?: readonly string[];
  /** Subpackages that are not part of a mini game's package. Their `files` are names on the server. */
  readonly remote?: RemoteFiles;
}

/**
 * Lets a game load `"hero.png"` on every target, whatever the build made of the file. Full URLs pass through.
 * Files of a subpackage fail until it is loaded, also where they would be there: otherwise a game that forgets
 * to load it would only break on a phone.
 * Bundled into games: no Bun APIs here.
 */
export function withAssetPaths<P extends PlatformApi>(
  platform: P,
  { files, regions, subpackages = {}, packagedWasm, codeSubpackages = [], loose }: PublishedAssets,
  codeLoaders?: CodeSubpackageLoaders,
): P {
  const published = new Map(Object.entries(files));
  const packed = new Map(
    Object.entries(regions).map(([path, region]) => {
      validateTextureRegion(region, path);
      return [path, region] as const;
    }),
  );
  const packages = new Map(Object.entries(subpackages));
  const modules = new Set(packagedWasm);
  const wasmSubpackage = (path: string) => (modules.has(path) ? packages.get(path) : undefined);
  const codeNames = new Set([...codeSubpackages, ...Object.keys(codeLoaders ?? {})]);
  if (codeNames.size > 0) configureCodeSubpackages([...codeNames]);
  const names = new Set([...packages.values(), ...codeNames]);
  const loaded = new Set<string>();
  /** `file` is a key of `files`, and `path` is what the game asked for. */
  const assertLoaded = (file: string, path: string) => {
    const name = packages.get(file);
    if (name === undefined || loaded.has(name)) return;
    throw new Error(
      `[assets] "${path}" is in the subpackage "${name}"; await platform.loadSubpackage("${name}") first`,
    );
  };
  const locate = (path: string): string => {
    if (isAddress(path)) return path;
    const file = published.get(path);
    if (file !== undefined) {
      assertLoaded(path, path);
      return file;
    }
    if (loose) {
      const source = siblingSource(path);
      const owner = source && published.get(source);
      if (source && owner) {
        assertLoaded(source, path);
        return owner + path.slice(source.length);
      }
    }
    throw new Error(
      packed.has(path)
        ? `[assets] "${path}" is packed into an atlas, so only textures can use it; exclude it from the atlas to load the file itself`
        : `[assets] "${path}" is not in the project's assets folder`,
    );
  };
  const locateFile = (path: string): Effect.Effect<string, PlatformError> =>
    Effect.try({
      try: () => locate(path),
      catch: (cause) =>
        new PlatformError({
          detail: cause instanceof Error ? cause.message : String(cause),
          cause,
        }),
    });
  const located: Pick<
    PlatformApi,
    | "loadImage"
    | "loadFont"
    | "fetchBytes"
    | "fetchText"
    | "loadWasm"
    | "wasmSubpackage"
    | "createAudioStream"
    | "loadSubpackage"
    | "prepareAsset"
  > & { texturePath(path: string): string } = {
    prepareAsset(path) {
      const owner = packages.get(path);
      return owner && !loaded.has(owner) ? located.loadSubpackage(owner) : Effect.void;
    },
    loadImage: (path) => Effect.flatMap(locateFile(path), (file) => platform.loadImage(file)),
    loadFont: (path, ...options) =>
      Effect.try({
        try: () => locate(path),
        catch: (cause) =>
          new FontError({
            path,
            detail: cause instanceof Error ? cause.message : String(cause),
            cause,
          }),
      }).pipe(Effect.flatMap((file) => platform.loadFont(file, ...options))),
    fetchBytes: (path) => Effect.flatMap(locateFile(path), (file) => platform.fetchBytes(file)),
    fetchText: (path) => Effect.flatMap(locateFile(path), (file) => platform.fetchText(file)),
    ...(modules.size > 0 && { wasmSubpackage }),
    loadWasm: Effect.fn("Assets.loadWasm")(function* (path, imports) {
      const owner = wasmSubpackage(path);
      if (owner !== undefined && !loaded.has(owner)) yield* located.loadSubpackage(owner);
      const file = yield* Effect.try({
        try: () => locate(path),
        catch: (cause) =>
          new WasmError({
            path,
            detail: cause instanceof Error ? cause.message : String(cause),
            cause,
          }),
      });
      const instance = platform.loadWasm(file, imports);
      if (owner === undefined) return yield* instance;
      return yield* instance.pipe(
        Effect.mapError((error) =>
          error._tag === "WasmError" ? locateWasmError(error, platform.name, owner, path) : error,
        ),
      );
    }),
    loadSubpackage: (name, onProgress) => {
      if (!names.has(name)) {
        return Effect.die(new Error(`[assets] takten.json has no subpackage "${name}"`));
      }
      const loadCode = codeLoaders?.[name];
      return platform.loadSubpackage(name, onProgress).pipe(
        Effect.flatMap(() =>
          loadCode
            ? Effect.tryPromise({
                try: async () => {
                  const mod = await loadCode();
                  registerSubpackageModule(name, mod);
                },
                catch: (cause) =>
                  downloadError(
                    "server",
                    `[subpackages] failed to load code subpackage "${name}": ${cause instanceof Error ? cause.message : String(cause)}`,
                    { cause },
                  ),
              })
            : Effect.void,
        ),
        Effect.tap(() =>
          Effect.try({
            try: () => {
              if (codeNames.has(name)) activateSubpackageModule(name);
              loaded.add(name);
            },
            catch: (cause) =>
              downloadError("server", cause instanceof Error ? cause.message : String(cause), {
                cause,
              }),
          }),
        ),
      );
    },
    createAudioStream: () =>
      new Proxy(platform.createAudioStream(), {
        get(stream, key) {
          const value: unknown = Reflect.get(stream, key, stream);
          return typeof value === "function" ? value.bind(stream) : value;
        },
        set: (stream, key, value) =>
          Reflect.set(stream, key, key === "src" ? locate(value as string) : value, stream),
      }),
    texturePath(path) {
      const { url, region } = parseTexturePath(path);
      const at = packed.get(url);
      if (!at) return path;
      assertLoaded(at.page, url);
      const trimmed =
        at.trimX !== undefined
          ? {
              trimX: at.trimX,
              trimY: at.trimY!,
              origWidth: at.origWidth!,
              origHeight: at.origHeight!,
            }
          : undefined;
      if (!region) return regionPath(at.page, at.x, at.y, at.width, at.height, trimmed);
      if (!trimmed) {
        // Past its edge lie the pixels of another image.
        if (region.x + region.width > at.width || region.y + region.height > at.height) {
          throw new Error(`the region lies outside the ${at.width}x${at.height} image`);
        }
        return regionPath(at.page, at.x + region.x, at.y + region.y, region.width, region.height);
      }
      if (
        region.x + region.width > trimmed.origWidth ||
        region.y + region.height > trimmed.origHeight
      ) {
        throw new Error(
          `the region lies outside the ${trimmed.origWidth}x${trimmed.origHeight} image`,
        );
      }
      const ix0 = Math.max(region.x, trimmed.trimX);
      const iy0 = Math.max(region.y, trimmed.trimY);
      const ix1 = Math.min(region.x + region.width, trimmed.trimX + at.width);
      const iy1 = Math.min(region.y + region.height, trimmed.trimY + at.height);
      if (ix1 <= ix0 || iy1 <= iy0) {
        throw new Error(
          `[assets] sub-region "${path}" falls inside the trimmed transparent margin of "${url}"`,
        );
      }
      const px = at.x + (ix0 - trimmed.trimX);
      const py = at.y + (iy0 - trimmed.trimY);
      const pw = ix1 - ix0;
      const ph = iy1 - iy0;
      const subTrim =
        pw === region.width && ph === region.height && ix0 === region.x && iy0 === region.y
          ? undefined
          : {
              trimX: ix0 - region.x,
              trimY: iy0 - region.y,
              origWidth: region.width,
              origHeight: region.height,
            };
      return regionPath(at.page, px, py, pw, ph, subTrim);
    },
  };
  return Object.assign(Object.create(platform) as P, located);
}
