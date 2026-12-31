import type { AssetsApi } from "@takten/assets";
import { Effect } from "effect";
import { Data3DTexture, LinearFilter } from "three";
import type { PixiPlatform } from "../backend";

export function registerLuts(assets: AssetsApi, platform: PixiPlatform) {
  return assets.setLoader<Data3DTexture>("lut3d", {
    load: Effect.fnUntraced(function* (path: string) {
      if (platform.prepareAsset) yield* platform.prepareAsset(path);
      const data = yield* platform.fetchBytes(path);
      const size = Math.round(Math.cbrt(data.byteLength / 4));
      if (size < 16 || size > 32 || 4 * size ** 3 !== data.byteLength)
        return yield* Effect.fail(
          new Error(
            `[render-pixi] ${path}: expected a packed 16–32 RGBA8 cube from @takten/media/luts`,
          ),
        );
      const texture = new Data3DTexture(data, size, size, size);
      texture.magFilter = texture.minFilter = LinearFilter;
      texture.needsUpdate = true;
      return texture;
    }),
    unload: (texture) => texture.dispose(),
    byteSize: (texture) => texture.width ** 3 * 4,
    fileChanged() {},
    inUse: () => false,
  });
}
