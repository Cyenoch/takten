import { PlatformError, type PlatformApi } from "@takten/platform";
import { Effect } from "effect";
import { unzlibSync } from "fflate/browser";

/** The key in `PublishedAssets.files` of an image's ASTC form. */
export const compressedPath = (path: string): string => `${path}.astc`;

/**
 * Offers the ASTC forms that a build made of `images`. Only in the entry of games that have any, because of fflate.
 * Bundled into games: no Bun APIs here.
 */
export function withCompressedTextures<P extends PlatformApi>(
  platform: P,
  images: readonly string[],
): P {
  const compressed = new Set(images);
  const found: Required<Pick<PlatformApi, "compressedTexture">> = {
    compressedTexture(path) {
      if (!compressed.has(path)) return undefined;
      return platform.fetchBytes(compressedPath(path)).pipe(
        Effect.flatMap((bytes) =>
          Effect.try({
            try: () => unzlibSync(bytes) as Uint8Array<ArrayBuffer>,
            catch: (cause) =>
              new PlatformError({
                detail: `[assets] cannot decompress ${compressedPath(path)}: ${String(cause)}`,
                cause,
              }),
          }),
        ),
      );
    },
  };
  return Object.assign(Object.create(platform) as P, found);
}
