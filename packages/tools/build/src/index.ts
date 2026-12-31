import type { AnyToolPlugin } from "@takten/tools-host";
export type { PreparationSets } from "./sceneCompiler";
export { boxMip } from "./nativeMipmaps";
export { openModelGeometry } from "./modelGeometry";
export { isProjectInput, listProjectFiles } from "./projectFiles";
export { startScreenModuleCandidates } from "./startScreen";
export {
  isSpriteManifest,
  spriteManifest,
  currentSprites,
  spriteBundleLimit,
  readSpriteGeneration,
} from "./spriteGeneration";
export { decodeDeviceTrace } from "./runtime/deviceProtocol";
export { validateSpatialBake } from "./reviewedEffects";
export { fixedOccurrences3D, type FixedOccurrence3D } from "@takten/physics3d/authoring";

import { assetsServicePlugin } from "./assets";
import { auditChecks, auditServicePlugin } from "./audit";
import { buildServicePlugin } from "./build";
import { buildChecks } from "./checks";
import { builtinImporters } from "./importers";

/** Adds `AssetsServiceKey`, `BuildServiceKey`, and `AuditServiceKey` with the steps and checks every project has. */
export const buildTools: readonly AnyToolPlugin[] = [
  assetsServicePlugin,
  buildServicePlugin,
  auditServicePlugin,
  builtinImporters,
  buildChecks,
  auditChecks,
];

export { exportAdminApi } from "./adminExport";
export {
  compileIconPath,
  compileVectorPath,
  type CompileVectorPathOptions,
  type PixiPathVerification,
  type ToolCompiledIconPath,
  type ToolCompiledVectorPath,
} from "./vectorPathCompile";
export {
  AssetsServiceKey,
  assetsServicePlugin,
  looseAssets,
  scanAssets,
  scenesInSubpackages,
  type Asset,
  type AssetBuild,
  type AssetChange,
  type AssetContext,
  type AssetImporter,
  type AssetsService,
  type AssetsServiceShape,
  type AssetTarget,
  type CombinedAssets,
  type CombineStep,
  type ImportedFile,
  type RemoteFile,
} from "./assets";
export {
  auditChecks,
  auditTargets,
  AuditServiceKey,
  auditServicePlugin,
  type AuditCheck,
  type AuditInput,
  type AuditRunOptions,
  type AuditService,
  type AuditServiceShape,
  type SelectableAuditTarget,
  type UnusedAssetRule,
} from "./audit";
export {
  evaluateBudgetSizes,
  formatBreakdown,
  formatBytes,
  formatPackages,
  formatPackageSize,
  NEAR_MAIN_LIMIT_PERCENT,
  packageSizes,
  sizeProblems,
  subpackageNameOf,
  TOP_CONTRIBUTORS_LIMIT,
  topContributors,
  totalBytes,
  webPackageSizes,
  webSizeProblems,
  type BudgetDiagnostic,
  type BudgetSizeRow,
  type OutputFile,
  type Package,
  type PackageSize,
  type RemoteBudget,
  type WebPackageSize,
} from "./budget";
export type { ScriptEvidence } from "./bundle";
export {
  artifactKindOf,
  buildFeatureChecks,
  buildFeaturePlan,
  buildTargetBudgetReport,
  computeSimulationFingerprint,
  detectDuplicateWasm,
  inspectMediaArtifacts,
  LOW_TIER_MAX_TEXTURE_EDGE,
  pageTargetFiles,
  toAuditTarget,
  verifyPageCursor,
  type ArtifactAudioMeta,
  type ArtifactCost,
  type AssetIssueCode,
  type AuditReport,
  type AuditTarget,
  type DiagnosticIssue,
  type FeatureCheck,
  type FeaturePlan,
  type IncompleteTarget,
  type PagedFilesOk,
  type PagedFilesResult,
  type PagedFilesStale,
  type TargetBudgetReport,
  type TargetBudgetSize,
} from "./targetAudit";
export {
  BuildServiceKey,
  buildServicePlugin,
  formatOwnedReasonEn,
  type BuildCheck,
  type BuildOutput,
  type BuildReport,
  type BuildService,
  type BuildServiceShape,
  type CheckResult,
  type GeneratedModule,
  type ImportStepOptions,
  type ModuleContext,
  type OwnedFileInfo,
  type RecordImport,
  type ServerBuildOptions,
  type ServerBuildReport,
  type StageOptions,
  type StagedBuild,
  type TypeChangeInput,
} from "./build";
export {
  inspectRoomContainerClosure,
  isReservedContainerTemplatePath,
  prepareStagedBundleArtifacts,
  renderRoomContainerCompose,
  renderRoomContainerDockerfile,
  renderRoomContainerDockerignore,
  renderRoomContainerRuntimeDoc,
  ROOM_CONTAINER_BASE_IMAGE,
  ROOM_CONTAINER_DEFAULTS,
  ROOM_CONTAINER_TEMPLATES,
  validateContainerRelativePath,
  validateServerDelivery,
  verifyRoomContainerClosure,
  type InspectedRoomContainerClosure,
  type RoomContainerManifest,
  type RoomContainerManifestFile,
  type RoomContainerReport,
  type RoomContainerTemplateInput,
  type ServerDelivery,
  type StagedBundleArtifact,
} from "./roomContainer";
export {
  buildChecks,
  clientRpcGate,
  findDirectClientRpcReferences,
  serverLeakCheck,
} from "./checks";
export {
  bundleCloudflareWorker,
  checkCloudflareLimits,
  CLOUDFLARE_MAX_STATIC_FILE_BYTES,
  CLOUDFLARE_ROUTE_DEFAULTS,
  CLOUDFLARE_STATIC_FILE_COUNT_LIMITS,
  CLOUDFLARE_WORKER_COMPRESSED_LIMITS,
  cloudflareHeaders,
  cloudflareWranglerConfig,
  packageCloudflare,
  resolveCloudflareMode,
  sanitizeWorkerName,
  workerWasmImports,
  type BundledCloudflareWorker,
  type CloudflareLimitCheckInput,
  type CloudflareManifest,
  type CloudflareMode,
  type CloudflarePlan,
  type CloudflareWranglerRouteOptions,
  type PackageCloudflareOptions,
  type PackagedCloudflare,
} from "./cloudflare";
export {
  ensureUtf8TextCodecGlobal,
  prependUtf8Prelude,
  PureUtf8TextDecoder,
  PureUtf8TextEncoder,
  shiftSourceMapMappings,
  stripUtf8Prelude,
  UTF8_PRELUDE_END,
  UTF8_PRELUDE_START,
} from "./utf8Prelude";
export { getMiniGameUtf8Prelude, parseMiniGameAppid } from "./miniGame";
export {
  compileProjectMigrations,
  MigrationDiscoveryError,
  MigrationSqlForbiddenError,
  MigrationSqlSyntaxError,
  scanAndSplitSqlMigration,
  type CompiledMigrationEntry,
  type CompiledProjectMigrations,
  type MigrationDialect,
  type MigrationManifestEntry,
  type MigrationScanMeta,
} from "./migrations";
export {
  compileProjectShaders,
  compileShaderFile,
  compileShaderSource,
  compilePlanarShaderSource,
  compileSpatialShaderSource,
  computePackedParamLayout,
  computeStd140Layout,
  discoverProjectShaders,
  isManagedShaderFile,
  mapGeneratedShaderLine,
  MAX_SHADER_UNIFORM_VECTORS,
  MAX_UNIFORM_BLOCK_SIZE,
  ShaderCompileError,
  ShaderDiscoveryError,
  shaderSourceRoots,
  type CompiledProjectShaders,
  type CompiledShader,
  type CompileProjectShadersOptions,
  type GeneratedChunk,
  type MappedShaderLocation,
  type PackedParamLayout,
  type ShaderBuiltinUsage,
  type Std140FieldLayout,
  type Std140Layout,
} from "./shaders";
export { builtinImporters } from "./importers";
export type {
  GeneratedDocuments,
  GeneratorInput,
  TypeGenInput,
  TypeGenTarget,
} from "./projectTypes";
export { detectStaleTypes, type TypesFreshnessResult } from "./typesFreshness";
export { formatRemote, remoteFolder } from "./remoteFolder";
export { isRemoteFile, remoteName } from "./runtime/remoteFiles";
export type { FinishedCode, GeneratedFile } from "./generatedFiles";
export { hashCode, type HashedCode } from "./codeHash";
export { bundledPreloads, playedByCode } from "./references";
export { runContentHash, type RunContent } from "./content";
export { toolsEffect } from "./engineResolver";
export {
  bundleCode,
  compileNativeAot,
  forbidBrowserModulesPlugin,
  gameEntry,
  type Bundle,
  type BundleOptions,
  type BundleTarget,
  type RendererModules,
  type NativeAotCompileOptions,
  type NativeAotCompileResult,
} from "./bundle";
export {
  adHocSignMacApp,
  macosInfoPlist,
  NATIVE_HOST_LIB_ENV,
  NATIVE_SDL3_LIB_ENV,
  nativeExecutableName,
  nativeHostLibraryName,
  packageNative,
  parseOtoolDylibDeps,
  resolveNativeHostLibrary,
  resolveSdl3RuntimeLibrary,
  sanitizeNativeName,
  sdl3LibraryName,
  type NativeBuildManifest,
  type NativeLibraryManifestEntry,
  type NativePackageOptions,
} from "./native";
export { buildDevPage, type DevBuild } from "./devPage";
export { devRenderer } from "./renderChoice";
export {
  assetRoutes,
  parseLoopbackOrigin,
  registerAssetRoutes,
  startDevServer,
  type DevServerHandle,
  type DevServerOptions,
} from "./devServer";
export {
  authorizeRoomDevAction,
  decodeRoomDevPeerReport,
  isLoopbackHostname,
  PeerActiveStatusSchema,
  PeerConnectingStatusSchema,
  PeerLabelSchema,
  PeerStatusSchema,
  PeerTerminalStatusSchema,
  ROOM_DEV_CONTROLLER_HEADER,
  ROOM_DEV_OBSERVER_HEADER,
  ROOM_DEV_ROUTE_BASE,
  RoomDevActionRequestSchema,
  RoomDevController,
  RoomDevPeerReportSchema,
  RoomDevReconnectRequestSchema,
  RoomDevStatusSchema,
  sanitizeRoomDevReason,
  validateRoomDevLaunch,
  type PeerLabel,
  type PeerStatus,
  type RoomDevAction,
  type RoomDevActionAuthorization,
  type RoomDevDisconnectResult,
  type RoomDevMeta,
  type RoomDevPeerReport,
  type RoomDevReportResult,
  type RoomDevRole,
  type RoomDevStatus,
  type ValidateRoomDevLaunchOptions,
} from "./roomDev";
export {
  LOCALE_DATA,
  compileProjectI18n,
  createMessagesDataKind,
  localeDataPath,
  localesInProject,
  localesInSubpackages,
  managedLocaleFiles,
  validateProjectSceneMessages,
  type CompiledProjectI18n,
  type OverriddenMessageEntry,
} from "./i18n";
export {
  assertNoTargetOverlayLeak,
  checkTargetOverlayLeaks,
  OVERLAY_HELPER_MARKERS,
} from "./overlayGate";
export {
  OVERRIDES_PLUGIN_USE,
  resolveAllTargetOverrides,
  resolveAssetsForTarget,
  validateTargetOverrides,
  type OverridesConfig,
  type ResolvedTargetOverrides,
} from "./overrides";
export { overridesPlugin } from "./plugins/overrides";
export {
  generateSubpackagesModule,
  resolveCodeSubpackages,
  SUBPACKAGES_PLUGIN_USE,
  type ResolvedCodeSubpackages,
  type SubpackagesConfig,
} from "./subpackages";
export { subpackagesPlugin } from "./plugins/subpackages";
export {
  TABLE_DATA,
  compileProjectTables,
  createTableDataKinds,
  finalizeProjectTablesAssets,
  formatTableProblem,
  loadTablesDatabase,
  loadTablesSchema,
  tableDataPath,
  tablesInSubpackages,
  type CompileProjectTablesOptions,
  type CompiledProjectTables,
  type LoadedTablesSchema,
  type TableProblem,
} from "./tables";
export {
  assertEngineCurrent,
  EngineRestartRequired,
  assertSameImports,
  authoringFile,
  editorAuthoringSource,
  loadAuthoring,
  withOneAuthoring,
  withOneAuthoringEffect,
  type KnownAuthoring,
  type LoadedAuthoring,
} from "./authoring";
export {
  discoverComponentFiles,
  parseComponentExports,
  registerDiscoveredComponents,
  type DiscoveredComponentExport,
  type DiscoveredComponentFile,
  type DiscoveredComponentRuntimeEntry,
} from "./componentDiscovery";
export {
  PlayedGame,
  type CapturedShot,
  type PlayOptions,
  type ShotOptions,
  type UiClickTarget,
  type WaitUntilOptions,
} from "./playedGame";
export {
  gameplayBudgets,
  gameplayIdentity,
  qualifyGameplay,
  type GameplayEvidence,
} from "./gameplayBudget";
export { openPlayHost } from "./playHost";
export {
  captureBuildInputs,
  compilerInputRevision,
  projectInputRevision,
  savedBuildInputs,
  type BuildInputSelection,
  type SnapshotReceipt,
  type ProjectSnapshot,
} from "./snapshot";
export { installedInputHashes } from "./snapshotDependencies";
export {
  capturedCameras,
  collectDisplayedFrame,
  type DisplayedFrame,
} from "./runtime/capturedCameras";
export type {
  KeyPlayEvent,
  LogLine,
  PlayAnswer,
  PlayCalls,
  PlayInput,
  PlayState,
  PointerPlayEvent,
} from "./runtime/play";
export type { EntityQuery, SeenEntity } from "./runtime/seeEntities";
export {
  HotReplayError,
  hotReplay,
  type HotReplayDiagnostics,
  type HotReplayOptions,
  type HotReplayResult,
} from "./runtime/hotReload";
export {
  captureScreenshot,
  takeScreenshot,
  type CapturedCheckpoint,
  type CaptureScreenshotOptions,
  type ScreenshotResult,
} from "./screenshot";
export {
  defineScreenshotScenario,
  isScreenshotScenarioPath,
  loadScreenshotScenario,
  resolveScreenshotOutPath,
  type ScreenshotScenario,
} from "./screenshotScript";
export {
  bakeNavigationHeadless,
  looseFiles,
  openLandingSearch,
  openReplay,
  replayHeadless,
  runHeadless,
  syncTestHeadless,
  type HeadlessRun,
} from "./headless";
export type { LandingContact, LandingTrace } from "./runtime/landing";
export { inspectNavigationMap, type NavigationEvidence } from "./runtime/inspectNavigation3d";
export type { BuildServices, DevServerServices } from "./services";
export {
  inspectionQuery,
  inspectionLimits,
  inspectionPage,
  inspectionPageFields,
  navigationInspectionQuery,
  type NavigationInspectionQuery,
  physicsInspectionQuery,
  motionLayersInspection,
  type PhysicsInspectionQuery,
  type InspectionQuery,
  type PlaybackResult,
} from "./runtime/inspectionQuery";
export {
  transformTsxAutoReactive,
  tsxAutoReactivePlugin,
  type ProjectUiSourceTransformPluginOptions,
  type TsxAutoReactiveOptions,
  type TsxAutoReactiveResult,
} from "./tsxAutoReactiveTransform";
