import { Context, Effect, Layer, Option, type Scope } from "effect";

import { CliRegistryService, type CliRegistryOptions, type CliRegistryShape } from "./effectCli";
import { PluginDependencyError, PluginHost, type PluginHostService } from "./effectPlugin";
import {
  ProjectServiceKey,
  type ProjectOpenOptions,
  type ProjectServiceError,
  type ProjectServiceShape,
} from "./effectProject";
import { ServerServiceKey, type ServerServiceShape } from "./effectServer";
import { LintServiceKey, type LintServiceShape } from "./lint";
import type { Project } from "./project";

/** Project service view bound to a `ToolHost`'s `PluginHost` so `open()` requires no extra context. */
export interface ToolHostProject extends Omit<ProjectServiceShape, "open"> {
  readonly open: (
    dir: string,
    options?: ProjectOpenOptions,
  ) => Effect.Effect<Project, ProjectServiceError>;
}

/**
 * Effect-native tools host combining the base host services (`cli`, `project`, `server`, `lint`)
 * and `PluginHost` under a shared `Scope`.
 */
export interface ToolHost {
  readonly host: PluginHostService;
  readonly cli: CliRegistryShape;
  readonly project: ToolHostProject;
  readonly server: ServerServiceShape;
  readonly lint: LintServiceShape;
  readonly scope: Scope.Scope;
  /** Returns an active service from `PluginHost` or the host base context, dying with a descriptive error if absent. */
  readonly service: <Id, S>(key: Context.Key<Id, S>) => Effect.Effect<S>;
  /** Looks up an active service from `PluginHost` or the host base context. */
  readonly serviceOption: <Id, S>(key: Context.Key<Id, S>) => Effect.Effect<Option.Option<S>>;
}

/**
 * Service key exposing the active `ToolHost` inside `PluginHost`'s base context so `definePlugin`
 * commands (CLI, editor, release, build) can `requires: [ToolHostKey]` and `yield* ToolHostKey`.
 */
export class ToolHostKey extends Context.Service<ToolHostKey, ToolHost>()(
  "@takten/tools-host/ToolHost",
) {}

/**
 * Composes the base tools host services (`CliRegistryService`, `ProjectServiceKey`, `ServerServiceKey`,
 * `ToolHostKey`) underneath `PluginHost.layer` so every loaded plugin sees them in `PluginHost`'s base context
 * and plugins tear down before host services on `Scope` close.
 */
export function createHostLayer(
  options?: CliRegistryOptions,
): Layer.Layer<
  | ToolHostKey
  | PluginHost
  | CliRegistryService
  | ProjectServiceKey
  | ServerServiceKey
  | LintServiceKey
> {
  return Layer.effectContext(
    Effect.gen(function* () {
      const scope = yield* Effect.scope;
      const baseCore = Layer.mergeAll(
        CliRegistryService.makeLayer(options),
        ProjectServiceKey.layer,
        ServerServiceKey.layer,
      );
      const base = Layer.provideMerge(LintServiceKey.layer, baseCore);
      const baseBuilt = yield* Layer.buildWithScope(base, scope);
      const cli = Context.get(baseBuilt, CliRegistryService);
      const rawProject = Context.get(baseBuilt, ProjectServiceKey);
      const server = Context.get(baseBuilt, ServerServiceKey);
      const rawLint = Context.get(baseBuilt, LintServiceKey);

      let pluginHostRef: PluginHostService | undefined;
      const requireHost = (): PluginHostService => {
        if (pluginHostRef === undefined) {
          throw new Error("[host] ToolHost accessed before PluginHost finished initializing");
        }
        return pluginHostRef;
      };

      const project: ToolHostProject = {
        ...rawProject,
        open: (dir, openOptions) =>
          Effect.suspend(() =>
            rawProject
              .open(dir, openOptions)
              .pipe(Effect.provideService(PluginHost, requireHost())),
          ),
      };

      const serviceOption = <Id, S>(key: Context.Key<Id, S>): Effect.Effect<Option.Option<S>> =>
        Effect.suspend(() => requireHost().getService(key));

      const service = <Id, S>(key: Context.Key<Id, S>): Effect.Effect<S> =>
        Effect.suspend(() => requireHost().getService(key)).pipe(
          Effect.flatMap((found) =>
            Option.isSome(found)
              ? Effect.succeed(found.value)
              : Effect.die(
                  new PluginDependencyError({
                    reason: "missing-service",
                    plugin: "host",
                    details: `service "${key.key}" is not provided by any loaded plugin or host service`,
                    message: `[host] required service "${key.key}" is not loaded`,
                  }),
                ),
          ),
        );

      const lint: LintServiceShape = {
        ...rawLint,
        run: (projectOrDir, runOptions) =>
          rawLint
            .run(projectOrDir, runOptions)
            .pipe(Effect.provideService(ProjectServiceKey, rawProject)),
      };

      const toolHost: ToolHost = {
        get host() {
          return requireHost();
        },
        cli,
        project,
        server,
        lint,
        scope,
        service,
        serviceOption,
      };

      const ambient = yield* Effect.context<never>();
      const hostInputContext = Context.merge(
        ambient,
        Context.add(baseBuilt, ToolHostKey, toolHost),
      );
      const hostBuilt = yield* Layer.buildWithScope(PluginHost.layer, scope).pipe(
        Effect.provideContext(hostInputContext),
      );
      pluginHostRef = Context.get(hostBuilt, PluginHost);

      return Context.merge(Context.add(baseBuilt, ToolHostKey, toolHost), hostBuilt);
    }),
  );
}

/**
 * Builds a `ToolHost` bound to the caller's `Scope` (inheriting any ambient services such as
 * `FileSystem` / `Path` into `PluginHost`'s base context).
 */
export function createHostEffect(
  options?: CliRegistryOptions,
): Effect.Effect<ToolHost, never, Scope.Scope> {
  return Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const built = yield* Layer.buildWithScope(createHostLayer(options), scope);
    return Context.get(built, ToolHostKey);
  });
}

export {
  appidFlag,
  cliExitCode,
  CliExitError,
  cliProblemsOf,
  CliRegistryService,
  CliUsageError,
  jsonFlag,
  optionalDirArg,
  parseJsonFlag,
  pathArg,
  portFlag,
  remoteUrlFlag,
  resolveCliProjectOverrides,
  wholeNumberFlag,
  type CliHelpOptions,
  type CliRegistryOptions,
  type CliRegistryShape,
  type CliRunOptions,
  type EngineSubcommand,
  type OptionalDirArgOptions,
  type PathArgOptions,
  type PortFlagOptions,
  type WholeNumberFlagOptions,
} from "./effectCli";
export {
  definePlugin,
  PluginConfigError,
  PluginDependencyError,
  PluginHost,
  PluginLoadError,
  type AnyServiceKey,
  type AnyToolPlugin,
  type FailedPluginInfo,
  type LoadedPluginSchemaEntry,
  type PluginConfigIssue,
  type PluginDependencyReason,
  type PluginHostError,
  type PluginHostService,
  type PluginReloadUpdate,
  type PluginSpec,
  type ToolPlugin,
} from "./effectPlugin";
export {
  bundleProjectModule,
  findInstalled,
  resolveThree,
  loadProjectPluginSpecs,
  pluginFile,
  ProjectLoadError,
  ProjectNotOpenError,
  ProjectPluginError,
  ProjectServiceKey,
  type ProjectOpenOptions,
  type ProjectPluginSchemaInfo,
  type ProjectServiceError,
  type ProjectServiceShape,
  type ProjectWatchListener,
} from "./effectProject";
export { DuplicateRegistrationError, ScopedRegistry } from "./effectRegistry";
export {
  acceptSocketUpgrade,
  assertPortFreeEffect,
  DEFAULT_MAX_QUEUED_WS_BYTES,
  DEFAULT_MAX_QUEUED_WS_MESSAGES,
  isValidWsSubprotocolToken,
  PortInUseError,
  ServerServiceKey,
  ServerStartError,
  WS_CLOSE_OUTBOX_OVERFLOW,
  type EffectListenOptions,
  type EffectRouteHandler,
  type EffectSocket,
  type EffectSocketHandler,
  type EffectSocketUpgrade,
  type ListeningServer,
  type ServerServiceShape,
} from "./effectServer";
export {
  ENGINE_FOLDERS,
  ENGINE_ROOT,
  enginePackageDir,
  enginePackageFolders,
  enginePackages,
  engineTypePackages,
  isEngineSource,
  toolPackageFolders,
} from "./enginePackages";
export { changedEngineSources } from "./engineSources";
export {
  formOf,
  type EnumOption,
  type FormDescriptor,
  type FormField,
  type FormFieldType,
  type LengthRange,
  type NumberRange,
} from "./formOf";
export { matchesAny } from "./globs";
export { buildLogProblem, formatBuildLog, importCode } from "./importCode";
export { parseJsonc } from "./jsonc";
export {
  acquireLeaseAtScoped,
  acquireLeaseScoped,
  LeaseError,
  tryAcquireLease,
  tryAcquireLeaseAt,
  tryAcquireLeaseScoped,
  type AcquireLeaseOptions,
  type Lease,
  type TryAcquireLeaseOptions,
} from "./lease";
export {
  checkProjectPath,
  classifyTreePath,
  createProjectEntryAtomic,
  createTrackedParentDirs,
  decodeUtf8LogicalText,
  decodeUtf8Verbatim,
  deleteProjectRegularFileAtomicAsync,
  encodeUtf8WithBom,
  formatFileIdentity,
  hashLogicalTextAsDiskBytes,
  hasUtf8Bom,
  isCaseInsensitiveRoot,
  MAX_CODE_FILE_BYTES,
  PathPolicyError,
  readRegularFileBytes,
  readRegularFileUtf8,
  readRegularFileWithMeta,
  RegularFileReadError,
  resolveEngineReadPath,
  sha256Hex,
  stripLeadingBomChar,
  TAKTEN_READONLY_ALLOWLIST,
  UTF8_BOM_BYTES,
  validateProjectPath,
  validateSubtreeForWrite,
  writeProjectRegularFileAtomic,
  writeProjectRegularFileAtomicAsync,
  type AtomicProjectCreateOutcome,
  type AtomicProjectWriteOutcome,
  type FileIdentity,
  type InvalidWriteTargetReason,
  type PathAccessMode,
  type PathPolicyReason,
  type ReadRegularFileOptions,
  type RegularFileReadMeta,
  type RegularFileReadReason,
  type ResolvedProjectPath,
  type TreeEntryVisibility,
  type ValidatedWriteSubtree,
  type WriteProjectRegularFileOptions,
} from "./pathPolicy";
export { vfxBakeStore } from "./vfxBake";
export { compareCodeUnit, hasControlChar, isPlainRecord } from "./pure";
export {
  documentProblem,
  formatProblem,
  ProblemError,
  problemFile,
  problemSchema,
  problemsOf,
  type Problem,
  type ProblemPlace,
} from "./problems";
export {
  configFile,
  DEFAULT_START_SCREEN_COLORS,
  DOUYIN_APPID_ENV,
  isMiniGameTarget,
  isServerTarget,
  loadProject,
  MINI_GAME_APPID_ENV,
  MINI_GAME_TARGETS,
  miniGameConfig,
  parseMiniGameAppid,
  PLATFORM_TARGETS,
  platformOf,
  REMOTE_URL_ENV,
  SERVER_TARGETS,
  START_LANGUAGES,
  TARGETS,
  WECHAT_APPID_ENV,
  WECHAT_TOURIST_APPID,
  type CustomServiceConfig,
  type CustomServiceProbe,
  type I18nConfig,
  type MiniGameConfig,
  type MiniGameTarget,
  type ParsedMiniGameAppid,
  type RustfsServiceConfig,
  type PlatformTarget,
  type PluginEntry,
  type PostgresServiceConfig,
  type Project,
  type ProjectConfig,
  projectConfigSchema,
  type ProjectOverrides,
  type RedisServiceConfig,
  type ServerConfig,
  type ServerTarget,
  type ServicesConfig,
  type StartTexts,
  type TablesConfig,
  type Target,
  type WechatConfig,
} from "./project";
export * from "./lint";
export * from "./services";
export {
  PublishCommitError,
  PublishOwnershipError,
  PublishPathError,
  PublishPruneError,
  PublishStageError,
  pruneReleases,
  publishOutput,
  publishRelease,
  readRelease,
  Release,
  verifyOutputDestination,
  verifyReleaseStream,
  type OwnershipMark,
  type PublishError,
  type PublishOptions,
  type PublishOutput,
  type PublishSteps,
  type ReleaseContent,
  type ReleaseStream,
  type ResolvedRelease,
} from "./publish";
export {
  AT_FDCWD,
  classifyRenameErrno,
  renameAtomic,
  renameAtomicAt,
  type RenameMode,
  type RenameResult,
} from "./renames";
export { spellingOnDisk } from "./spelling";
export { reserveStdout } from "./stdout";
export {
  atExit,
  temporaryFolder,
  temporaryFolderScoped,
  type TemporaryFolder,
  type TemporaryFolderOptions,
} from "./tempDir";
export {
  catchUpAfterActivity,
  isWatchIgnoredPath,
  mergeFileChanges,
  watchFolder,
  type ChangedPaths,
  type FileChange,
  type FileChangeKind,
  type WatchOptions,
  type WatchProblem,
} from "./watch";
export {
  acquireWatchFolder,
  makeCoalescingWatchQueue,
  watchFolderStream,
  WatchStreamError,
  type CoalescingWatchQueue,
  type WatchBatch,
  type WatchSubscription,
} from "./watchStream";
export {
  ContainedPathError,
  ContainedPathReason,
  ensureSafeEngineDir,
  ensureSafeEngineDirEffect,
  readContainedFileBytes,
  readContainedFileUtf8,
  resolveContainedFile,
  resolveContainedFileResult,
  resolveContainedServerEntry,
  writeEngineFileAtomic,
  writeEngineFileAtomicEffect,
  type ResolveContainedFileOptions,
  type ResolvedContainedFile,
  type WriteEngineFileAtomicOptions,
} from "./containedFs";
export {
  decodeStrictLoopbackJsonBody,
  DEFAULT_LOOPBACK_BODY_MAX_BYTES,
  DEFAULT_LOOPBACK_BODY_TIMEOUT_MS,
  hasValidLoopbackBearerToken,
  isSingleCleanHeaderValue,
  LOOPBACK_SANDBOX_CSP,
  LOOPBACK_SECURITY_HEADERS,
  loopbackBodyErrorResponse,
  loopbackSecurityHeaders,
  parseLoopbackHostHeader,
  readBoundedBodyBytes,
  readBoundedBodyText,
  refuseLoopbackBearer,
  refuseLoopbackOrigin,
  refuseLoopbackPost,
  refuseLoopbackWsUpgrade,
  refuseNonLoopbackHost,
  withLoopbackSecurityHeaders,
  type BearerTokenOptions,
  type LoopbackAuthContext,
  type LoopbackBodyError,
  type LoopbackBodyErrorReason,
  type LoopbackHostGuardOptions,
  type LoopbackSecurityHeadersOptions,
  type LoopbackWsAuthContext,
  type ReadBoundedBodyOptions,
} from "./loopbackHttp";
export { connectTcp, resolveHostAddresses } from "./connectTcp";
export { openWebView, type WebViewOptions } from "./webView";
export {
  hasWsAuthToken,
  refuseWsUpgrade,
  timingSafeTokenEqual,
  wsAuthProtocols,
  type WsUpgradeAuth,
} from "./wsAuth";
export {
  assertWritable,
  AtomicExchangeUnsupportedError,
  exchangeFile,
  FileChangedError,
  isRecoveryBackupFileName,
  makeRecoveryBackupName,
  RECOVERY_BACKUP_PREFIX,
  removeUnchanged,
  replaceFile,
  sweepStaleTempParts,
  UnverifiedRollbackError,
  writeFileAtomic,
  writeIfChanged,
  type Replaced,
  type ReplaceOptions,
  type WriteFileAtomicOptions,
  type WriteOutcome,
} from "./writeFile";
