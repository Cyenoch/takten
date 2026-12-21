export {
  makeLifecycleSnapshot,
  type CodeReferenceScanOptions,
  type ProjectDiskManifest,
} from "./references/constants";
export {
  collectConfigFileHashes,
  collectProjectDiskManifest,
  verifySnapshotAgainstDisk,
  type CollectManifestOptions,
  type VerifySnapshotDiskOptions,
} from "./references/manifest";
export {
  scanCodeReferencesInSnapshot,
  scanCodeReferencesInSnapshotEffect,
} from "./references/scanner";
export {
  canonicalizeFsPath,
  createTsconfigMatcher,
  diffConfigHashes,
  discoverDiskSnapshotTsconfigs,
  hashSourceText,
  isResolutionConfigFile,
  parseJsonc,
  resolveTsconfigExtendsTarget,
  resolveTsconfigReferenceTarget,
  toProjectRelativePath,
} from "./references/tsconfig";
