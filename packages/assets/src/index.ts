import type { Plugin } from "@takten/core";
import { listenScoped, Platform, type RetrySignals } from "@takten/platform";
import { Context, Effect, Layer, Option } from "effect";

import { createAssets, type AssetRegistry, type AssetsApi } from "./registry";

export class Assets extends Context.Service<Assets, AssetsApi>()("@takten/assets/Assets") {}

/** Resolves an asset path or a registered texture sequence from authored data. */
export function resolveFileAsset(
  assets: AssetsApi,
  kind: string,
  path: string,
  deferred = false,
): number {
  return kind === "sequence" ? assets.sequence(path) : assets.byPath(kind, path, deferred);
}

export const assetsLayer: Layer.Layer<Assets> = Layer.effect(
  Assets,
  Effect.gen(function* () {
    const registry = yield* createAssets;
    const platform = yield* Effect.serviceOption(Platform);
    if (Option.isSome(platform)) {
      registry.setSignals(platform.value);
    }
    return registry;
  }),
);

export const assetsPlugin: Plugin<never, never, Assets> = {
  name: "assets",
  build(b) {
    // Handles are content hashes and sequences never change, so there is nothing to roll back.
    b.provide(Assets, {
      backend: "registry",
      capabilities: { deterministic: true, rollback: true },
      layer: assetsLayer,
    });
    b.presentationFrame("assets", (app) => {
      const registry = app.get(Assets) as AssetRegistry;
      return ({ realDt }) => registry.advance(realDt);
    });
  },
};

/**
 * Files that are tried again do not wait out their pause once the player is back or online, and are not tried in the
 * background: `.use(connectionPlugin(signals))`. (`assetsPlugin` connects `Platform` automatically when present.)
 */
export const connectionPlugin = (signals: RetrySignals): Plugin => ({
  name: "assets-connection",
  requires: ["assets"],
  build: (b) => b.startup((app) => (app.get(Assets) as AssetRegistry).setSignals(signals)),
});

/** The part of `platform.lifecycle` that warns about memory. */
export interface MemoryWarnings {
  onMemoryPressure(listener: (level: "low" | "critical") => void): () => void;
}

/** Seconds that an asset was not used for. What the last frame used always stays. */
const UNUSED_FOR = { low: 30, critical: 0 } as const;

/** Frees assets that nothing uses when the host runs out of memory: `.use(memoryPlugin(platform.lifecycle))`. */
export const memoryPlugin = (lifecycle: MemoryWarnings): Plugin => ({
  name: "assets-memory",
  requires: ["assets"],
  build: (b) => {
    b.layer(
      Layer.effectDiscard(
        Effect.gen(function* () {
          const assets = yield* Assets;
          yield* listenScoped(lifecycle.onMemoryPressure, (level) =>
            assets.releaseUnused(UNUSED_FOR[level]),
          );
        }),
      ),
    );
  },
});

export {
  canBeNamed,
  canBeRenamed,
  isAddress,
  splitReference,
  type AssetReference,
} from "./assetPath";
export {
  createDataAssets,
  type DataAssets,
  type DataAssetsOptions,
  type DataFiles,
} from "./dataAssets";
export { DataError, DataReader, type DataPath } from "./dataReader";
export { astcBlocks, packAstc, readAstc, type AstcImage, type AstcLevel } from "./astc";
export { imageSize, type ImageSize } from "./imageSize";
export { MODEL_MESHOPT, modelBuffers3D, modelInput3D } from "./modelBuffers";
export { MODEL_MATERIAL_TEXTURES, modelColorTexture } from "./modelMaterials";
export {
  MODEL_SELECTOR_BYTES,
  modelParts3D,
  modelPrimitive3D,
  readModelPartRanges3D,
  type ModelPart3D,
  readModelDescriptor3D,
  validateModelSelection3D,
  type ModelDescriptor3D,
  type ModelSelection3D,
} from "./model3d";
export { fitsOutfitBatch3D, outfitFlags3D, prepareOutfit3D, selectOutfit3D } from "./outfit";
export {
  AssetLoadError,
  AssetCapacityError,
  prepareScoped,
  prepared,
  PreparationFailure,
  type AssetGroup,
  type AssetGroupReplacement,
  type AssetDemand,
  compareAssetDemand,
  type Prepared,
  type Preparation,
  type PreparationState,
  NO_ASSET,
  NoLoaderError,
  createAssets,
  type AssetLoader,
  type AssetPath,
  type AssetPathMap,
  type AssetRegistry,
  type AssetReplacement,
  type AssetReplacementMap,
  type AssetStatus,
  type AssetsApi,
  type FailedAssetItem,
  type LoadFailure,
  type LoaderBinding,
  type MissingAsset,
} from "./registry";
export {
  decodeEnvironment,
  environmentFormat,
  readEnvironmentHeader,
  type EnvironmentFormat,
} from "./environment";
export {
  materialTextureKind,
  type MaterialTextureKind,
  parseTexturePath,
  readMaterialTextureHeader,
  readMaterialTexture,
  regionPath,
  validateTextureRegion,
  type RegionPath,
  type TexturePath,
  type TextureRegion,
  type TextureRegionTrim,
} from "./texturePath";
