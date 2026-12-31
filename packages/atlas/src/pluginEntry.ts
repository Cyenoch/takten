export * from "./index";
export type {
  AtlasFrameTrimOverride,
  DecodedRgbaImage,
  EncodeImageOptions,
  ImageBackend,
  PackedPageLayout,
  PackedRectPlacement,
  PackerOptions,
  PackInputRect,
  PackingStrategy,
} from "./types";
export {
  computeTrimBounds,
  packAtlases,
  type PackAtlasesOptions,
  type PackAtlasesResult,
  type PackAtlasesStats,
  type PackedAtlasPage,
  type PackOpaqueBoundsOptions,
  type PageUrlResolverHook,
  writeAtlasPages,
} from "./build";
export {
  AtlasDiskCache,
  atomicWrite,
  type CachedGroupEntryMeta,
  type CachedGroupHit,
  type CachedGroupPageMeta,
  type CachedGroupRecord,
  computeGroupCacheKey,
  hashBytesHex,
} from "./cache";
export {
  blitFrameWithExtrude,
  composePageRgba,
  type ComposePlacement,
  type CropRect,
  cropRgba,
  formatContentType,
  formatExtension,
  sharpImageBackend,
  type TrimmedImage,
  trimRgba,
} from "./compositor";
export { maxRectsPacker } from "./packer";
export {
  createAtlasPlugin,
  type AtlasPluginBaseOptions,
  type AtlasPluginOptions,
  type AtlasPluginPrePackedOptions,
  type AtlasPluginSelfPackOptions,
} from "./plugin";
export {
  type ResolvedAtlasEntry,
  type ResolvedAtlasInputFrame,
  scanAtlasConfig,
  type ScanAtlasOptions,
  type ScanAtlasResult,
  type SourceResolverHook,
} from "./scanner";
export {
  formatPropertyKey,
  generateAtlasTypes,
  type GenerateAtlasTypesOptions,
  syncAtlasTypesFile,
} from "./typegen";
export { planAtlasGroups, type AtlasUsage, type AtlasReplay } from "./plan";
