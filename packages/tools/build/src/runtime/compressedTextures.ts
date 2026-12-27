import {
  materialTextureKind,
  readMaterialTextureHeader,
  type MaterialTextureKind,
} from "@takten/assets";
import { PlatformError, type PlatformApi } from "@takten/platform";
import { Effect } from "effect";
import { unzlibSync } from "fflate/browser";

/** The key in `PublishedAssets.files` of an image's ASTC form. */
export const compressedPath = (path: string): string => `${path}.astc`;

function unpackMaterial(bytes: Uint8Array, kind: MaterialTextureKind): Uint8Array<ArrayBuffer> {
  const { byteLength } = readMaterialTextureHeader(bytes, kind);
  // Inflate directly into the upload buffer. One spare byte makes excess output detectable.
  const result = new Uint8Array(8 + byteLength + 1);
  result.set(bytes.subarray(0, 8));
  const data = unzlibSync(bytes.subarray(8), { out: result.subarray(8) });
  if (data.length !== byteLength) throw new Error("invalid RGBA8 material texture payload");
  return result.subarray(0, 8 + byteLength);
}

/**
 * The build imports this wrapper only for games with material textures or ASTC variants.
 * Bundled into games: no Bun APIs here.
 */
export function withCompressedTextures<P extends PlatformApi>(
  platform: P,
  images: readonly string[],
): P {
  const compressed = new Set(images);
  const unpack = (path: string, kind?: MaterialTextureKind) =>
    platform.fetchBytes(path).pipe(
      Effect.flatMap((bytes) =>
        Effect.try({
          try: () => (kind ? unpackMaterial(bytes, kind) : unzlibSync(bytes)),
          catch: (cause) =>
            new PlatformError({
              detail: `[assets] cannot decompress ${path}: ${String(cause)}`,
              cause,
            }),
        }),
      ),
    );
  const found: Required<Pick<PlatformApi, "compressedTexture" | "fetchBytes">> = {
    fetchBytes(path) {
      const kind = compressed.has(path) && materialTextureKind(path);
      return kind ? unpack(path, kind) : platform.fetchBytes(path);
    },
    compressedTexture(path) {
      if (!compressed.has(path) || materialTextureKind(path)) return undefined;
      return unpack(compressedPath(path));
    },
  };
  return Object.assign(Object.create(platform) as P, found);
}
