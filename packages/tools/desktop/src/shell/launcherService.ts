import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { logger } from "@takten/log";
import { renameAtomic, type RenameResult } from "@takten/tools-host";
import { Context, Effect, Exit, Layer, Result, Schema, Scope } from "effect";

import type * as CliNewProjectModule from "../../../cli/src/newProject";
import {
  NewProjectFolderName,
  type LauncherProjectView,
  type LauncherRequest,
  type PickDirectoryPurpose,
} from "../launcherProtocol";
import {
  inspectProjectHealth,
  LauncherStateError,
  normalizeShellState,
  rebindProjectDirectory,
  removeRecentProject,
  revokeTrustedProject,
  setProjectAlias,
  setProjectTags,
  togglePinProject,
  upsertLauncherProject,
  type MutateLauncherStateOptions,
  type ShellState,
} from "./launcherState";
import { Native } from "./native";
import {
  isSingleSegment,
  openAnchoredDirectoryScoped,
  openAnchoredDirectorySync,
  PinnedDirError,
  type PinnedDir,
} from "./pinnedDir";
import {
  readSafeProjectMetadata,
  readSafeProjectMetadataFromPinnedDir,
  scanPinnedWorkspaceDirectory,
  type SafeProjectMetadata,
  type ScanWorkspaceOptions,
} from "./projectScanner";
import { resolveCliNewProjectEntry, resolveProjectDirectory } from "./state";

export type OpenProjectOutcome = "opened" | "focused" | "cancelled";

export const LauncherErrorCode = Schema.Literals([
  "InvalidName",
  "InvalidTemplate",
  "InvalidDirectory",
  "UnapprovedDirectory",
  "ProjectNotFound",
  "ProjectMissing",
  "MissingTaktenConfig",
  "InvalidProjectMetadata",
  "TargetNotEmpty",
  "CreateFailed",
  "ScanFailed",
  "RevealFailed",
  "StatePersistenceFailed",
]);
export type LauncherErrorCode = typeof LauncherErrorCode.Type;

export class LauncherProjectError extends Schema.TaggedError<LauncherProjectError>()(
  "LauncherProjectError",
  {
    code: LauncherErrorCode,
    message: Schema.String,
    publishedPath: Schema.optionalKey(Schema.String),
    preservedOnDisk: Schema.optionalKey(Schema.Boolean),
    underlyingProblem: Schema.optionalKey(Schema.String),
  },
) {}

export interface ProjectTemplateEntry {
  readonly relativePath: string;
  readonly content: Uint8Array;
}

export interface CliProjectCreator {
  readonly templates: readonly string[];
  readonly readProjectTemplate: (
    projectName: string,
    template: string,
  ) => Promise<readonly ProjectTemplateEntry[]>;
}

export interface LauncherShellBridge {
  readonly getState: () => Effect.Effect<ShellState, LauncherStateError>;
  readonly updateState: (
    delta: (diskState: ShellState) => ShellState,
    options?: Pick<MutateLauncherStateOptions, "beforeCommit" | "onCommitted">,
  ) => Effect.Effect<ShellState, LauncherStateError>;
  readonly isProjectOpen: (canonicalDir: string) => boolean;
  readonly openProjectWindow: (canonicalDir: string) => Effect.Effect<OpenProjectOutcome>;
  readonly terminateUntrustedProject: (canonicalDir: string) => Effect.Effect<void>;
}

export interface LauncherListResult {
  readonly projects: readonly LauncherProjectView[];
  readonly templates: readonly string[];
}

export interface LauncherPickResult {
  readonly directory: string | null;
}

export interface LauncherScanResult {
  readonly scannedRoot: string | null;
  readonly discoveredCount: number;
  readonly addedCount: number;
  readonly truncated: boolean;
  readonly projects: readonly LauncherProjectView[];
}

export interface LauncherCreateResult {
  readonly createdDir: string | null;
  readonly openOutcome: OpenProjectOutcome | "not_requested";
  readonly projects: readonly LauncherProjectView[];
}

export interface LauncherImportResult {
  readonly importedDir: string | null;
  readonly projects: readonly LauncherProjectView[];
}

export interface LauncherOpenResult {
  readonly outcome: OpenProjectOutcome;
  readonly projects: readonly LauncherProjectView[];
}

export interface LauncherRebindResult {
  readonly reboundDir: string | null;
  readonly projects: readonly LauncherProjectView[];
}

export interface LauncherMutationResult {
  readonly projects: readonly LauncherProjectView[];
}

export type LauncherRpcResponse =
  | LauncherListResult
  | LauncherPickResult
  | LauncherScanResult
  | LauncherCreateResult
  | LauncherImportResult
  | LauncherOpenResult
  | LauncherRebindResult
  | LauncherMutationResult;

export interface LauncherServiceShape {
  listProjects(): Effect.Effect<LauncherListResult, LauncherProjectError>;
  pickDirectory(
    purpose?: PickDirectoryPurpose,
  ): Effect.Effect<LauncherPickResult, LauncherProjectError>;
  scanDirectory(options?: {
    readonly directory?: string | undefined;
    readonly fromWebview?: boolean | undefined;
    readonly scanOptions?: ScanWorkspaceOptions | undefined;
  }): Effect.Effect<LauncherScanResult, LauncherProjectError>;
  createProject(options: {
    readonly parentDir?: string | undefined;
    readonly name: string;
    readonly template?: string | undefined;
    readonly openAfterCreate?: boolean | undefined;
    readonly fromWebview?: boolean | undefined;
  }): Effect.Effect<LauncherCreateResult, LauncherProjectError>;
  importProject(options?: {
    readonly directory?: string | undefined;
    readonly fromWebview?: boolean | undefined;
  }): Effect.Effect<LauncherImportResult, LauncherProjectError>;
  openProject(
    canonicalDir: string,
    options?: { readonly fromWebview?: boolean | undefined },
  ): Effect.Effect<LauncherOpenResult, LauncherProjectError>;
  togglePin(canonicalDir: string): Effect.Effect<LauncherMutationResult, LauncherProjectError>;
  setTags(
    canonicalDir: string,
    tags: readonly string[],
  ): Effect.Effect<LauncherMutationResult, LauncherProjectError>;
  setAlias(
    canonicalDir: string,
    alias: string | null,
  ): Effect.Effect<LauncherMutationResult, LauncherProjectError>;
  revokeTrust(canonicalDir: string): Effect.Effect<LauncherMutationResult, LauncherProjectError>;
  removeFromList(canonicalDir: string): Effect.Effect<LauncherMutationResult, LauncherProjectError>;
  rebindMissingProject(options: {
    readonly canonicalDir: string;
    readonly newDirectory?: string | undefined;
    readonly fromWebview?: boolean | undefined;
  }): Effect.Effect<LauncherRebindResult, LauncherProjectError>;
  revealInFolder(canonicalDir: string): Effect.Effect<LauncherMutationResult, LauncherProjectError>;
  /** Executes a Schema-decoded `LauncherRequest` originating from the untrusted Launcher webview. */
  handleWebviewRequest(
    request: LauncherRequest,
  ): Effect.Effect<LauncherRpcResponse, LauncherProjectError>;
}

export class LauncherService extends Context.Service<LauncherService, LauncherServiceShape>()(
  "@takten/desktop/LauncherService",
) {}

const log = logger("desktop");
const decodeFolderName = Schema.decodeUnknownResult(NewProjectFolderName);
const DIRECTORY_GRANT_TTL_MS = 10 * 60_000;
const MAX_ACTIVE_DIRECTORY_GRANTS = 16;
const MAX_TEMPLATE_FILE_BYTES = 16 * 1024 * 1024;
const MAX_TEMPLATE_ENTRIES = 1_000;

interface DirectoryGrant {
  readonly canonicalDir: string;
  readonly purpose: PickDirectoryPurpose;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly expiresAt: number;
}

export function formatCompactPath(fullPath: string, userHome: string = homedir()): string {
  if (userHome.length > 1) {
    if (fullPath === userHome) return "~";
    if (fullPath.startsWith(`${userHome}/`)) {
      return `~${fullPath.slice(userHome.length)}`;
    }
    if (fullPath.startsWith(`${userHome}\\`)) {
      return `~${fullPath.slice(userHome.length)}`;
    }
  }
  return fullPath;
}

function hasRegisteredProject(state: ShellState, canonicalDir: string): boolean {
  const normalized = normalizeShellState(state);
  return (
    normalized.projects.some((item) => item.canonicalDir === canonicalDir) ||
    normalized.recentProjects.includes(canonicalDir)
  );
}

function buildProjectViews(
  state: ShellState,
  isProjectOpen: (canonicalDir: string) => boolean,
  userHome: string,
): readonly LauncherProjectView[] {
  const normalized = normalizeShellState(state);
  const trustedSet = new Set(normalized.trustedProjects);

  return normalized.projects.map((entry): LauncherProjectView => {
    const probedMeta = readSafeProjectMetadata(entry.canonicalDir);
    const hasProbeIoError = probedMeta.status === "invalid_config" && probedMeta.ioError === true;
    let health: LauncherProjectView["health"] = "ok";
    let inspectIoProblem: string | undefined;
    if (!hasProbeIoError) {
      try {
        health = inspectProjectHealth(entry.canonicalDir);
      } catch (err) {
        health = "ok";
        inspectIoProblem = formatPinnedOrKernelProblem(err);
      }
    }
    const meta: SafeProjectMetadata =
      inspectIoProblem !== undefined
        ? {
            status: "invalid_config",
            name: entry.name ?? (basename(entry.canonicalDir) || entry.canonicalDir),
            problem: inspectIoProblem,
            ioError: true,
          }
        : health === "ok" || hasProbeIoError
          ? probedMeta
          : { status: "missing_config" };

    const resolvedName =
      meta.status === "ok"
        ? meta.name
        : (entry.name ?? (basename(entry.canonicalDir) || entry.canonicalDir));

    return {
      canonicalDir: entry.canonicalDir,
      displayPath: formatCompactPath(entry.canonicalDir, userHome),
      name: resolvedName,
      alias: entry.alias,
      pinned: entry.pinned,
      tags: [...entry.tags],
      lastOpenedAt: entry.lastOpenedAt,
      source: entry.source,
      trusted: trustedSet.has(entry.canonicalDir),
      open: isProjectOpen(entry.canonicalDir),
      health,
      metadataStatus: meta.status === "invalid_config" ? "invalid" : "ok",
      ...(meta.status === "invalid_config" && { metadataProblem: meta.problem }),
    };
  });
}

function mapStateError(error: LauncherStateError): LauncherProjectError {
  return new LauncherProjectError({
    code: "StatePersistenceFailed",
    message: `Failed to read or write desktop state: ${error.problem}`,
    underlyingProblem: error.problem,
  });
}

function formatPinnedOrKernelProblem(err: unknown): string {
  if (err instanceof PinnedDirError) return err.problem;
  if (err instanceof Error) return err.message;
  return String(err);
}

function isNonBenignPinnedProbeError(err: unknown): boolean {
  if (err instanceof PinnedDirError) {
    return err.reason === "IoError";
  }
  return true;
}

function mapDirectoryProbeIoError(
  purpose: PickDirectoryPurpose,
  detail: string,
): LauncherProjectError {
  const code: LauncherErrorCode =
    purpose === "scan" ? "ScanFailed" : purpose === "create" ? "CreateFailed" : "InvalidDirectory";
  return new LauncherProjectError({
    code,
    message: `I/O error checking selected directory: ${detail}`,
    underlyingProblem: detail,
  });
}

function validateImportableProjectMetadata(
  meta: SafeProjectMetadata,
  fallbackDirPath: string,
  action: "import" | "rebind",
): Effect.Effect<string, LauncherProjectError> {
  if (meta.status === "missing_directory") {
    return Effect.fail(
      new LauncherProjectError({
        code: "InvalidDirectory",
        message: `Selected folder no longer exists or changed during ${action}`,
      }),
    );
  }
  if (meta.status === "missing_config") {
    return Effect.fail(
      new LauncherProjectError({
        code: "MissingTaktenConfig",
        message: "Selected folder does not contain a valid takten.json",
      }),
    );
  }
  if (meta.status === "invalid_config") {
    if (meta.ioError) {
      return Effect.fail(
        new LauncherProjectError({
          code: "InvalidProjectMetadata",
          message: `I/O error reading metadata while ${action === "import" ? "importing" : "rebinding"} project: ${meta.problem}`,
          underlyingProblem: meta.problem,
        }),
      );
    }
    if (meta.unsafeTarget) {
      return Effect.fail(
        new LauncherProjectError({
          code: "InvalidProjectMetadata",
          message: `Refused to ${action}: ${meta.problem}`,
          underlyingProblem: meta.problem,
        }),
      );
    }
    return Effect.succeed(meta.name || basename(fallbackDirPath));
  }
  return Effect.succeed(meta.name);
}

function verifyLiveAnchoredPathIdentitySync(
  expectedPath: string,
  expectedDev: bigint,
  expectedIno: bigint,
): boolean {
  let livePinned: PinnedDir | undefined;
  try {
    livePinned = openAnchoredDirectorySync(expectedPath, {
      mode: "strict-ancestors",
      rejectLeafSymlink: true,
    });
    return livePinned.dev === expectedDev && livePinned.ino === expectedIno;
  } catch (err) {
    if (isNonBenignPinnedProbeError(err)) {
      throw err;
    }
    return false;
  } finally {
    livePinned?.close();
  }
}

function assertPinnedDirStillLiveSync(
  dir: PinnedDir,
  ioErrorCode: LauncherErrorCode,
  useUnapprovedOnMissing: boolean,
  actionLabel: string,
): void {
  let alive = false;
  try {
    alive = dir.verifyAlive() && verifyLiveAnchoredPathIdentitySync(dir.path, dir.dev, dir.ino);
  } catch (err) {
    const detail = formatPinnedOrKernelProblem(err);
    throw new LauncherProjectError({
      code: ioErrorCode,
      message: `I/O error verifying directory before ${actionLabel}: ${detail}`,
      underlyingProblem: detail,
    });
  }
  if (!alive) {
    throw new LauncherProjectError({
      code: useUnapprovedOnMissing ? "UnapprovedDirectory" : "InvalidDirectory",
      message: `Target path or an ancestor directory was moved or renamed during ${actionLabel}`,
    });
  }
}

const TEMPLATE_CREATE_FLAGS =
  fsConstants.O_WRONLY |
  fsConstants.O_CREAT |
  fsConstants.O_EXCL |
  (fsConstants.O_NOFOLLOW ?? 0) |
  ((fsConstants as Record<string, number>).O_CLOEXEC ?? 0);

function writeTemplateFilesSync(destRootDir: string, files: readonly ProjectTemplateEntry[]): void {
  if (files.length > MAX_TEMPLATE_ENTRIES) {
    throw new Error(`template exceeds maximum ${MAX_TEMPLATE_ENTRIES} entries`);
  }

  for (const file of files) {
    if (file.content.byteLength > MAX_TEMPLATE_FILE_BYTES) {
      throw new Error(
        `template file ${file.relativePath} exceeds ${MAX_TEMPLATE_FILE_BYTES} bytes`,
      );
    }
    const rel = file.relativePath;
    if (
      rel.length === 0 ||
      rel.startsWith("/") ||
      rel.endsWith("/") ||
      rel.includes("\\") ||
      rel.includes("\0")
    ) {
      throw new Error(`invalid template relative path: ${rel}`);
    }
    const parts = rel.split("/");
    if (parts.some((seg) => !isSingleSegment(seg, "win32") || !isSingleSegment(seg, "linux"))) {
      throw new Error(`invalid segment in template relative path: ${rel}`);
    }

    let currentDir = destRootDir;
    for (const seg of parts.slice(0, -1)) {
      currentDir = join(currentDir, seg);
      mkdirSync(currentDir, { recursive: true, mode: 0o755 });
    }

    const leafPath = join(currentDir, parts.at(-1)!);
    const fd = openSync(leafPath, TEMPLATE_CREATE_FLAGS, 0o644);
    try {
      let offset = 0;
      while (offset < file.content.byteLength) {
        const n = writeSync(fd, file.content, offset, file.content.byteLength - offset);
        if (n <= 0) throw new Error(`short write for template file ${rel}`);
        offset += n;
      }
    } finally {
      closeSync(fd);
    }
  }
}

let cachedCliCreatorPromise: Promise<CliProjectCreator> | null = null;

function loadDefaultCliCreator(): Effect.Effect<CliProjectCreator, LauncherProjectError> {
  return Effect.tryPromise({
    try: () => {
      if (cachedCliCreatorPromise === null) {
        const entry = resolveCliNewProjectEntry(import.meta.url, {
          envOverride: process.env.TAKTEN_CLI_NEW_PROJECT,
        });
        const specifier = pathToFileURL(entry).href;
        cachedCliCreatorPromise = (import(specifier) as Promise<typeof CliNewProjectModule>).then(
          (mod) => ({
            templates: [...mod.TEMPLATES],
            readProjectTemplate: mod.readProjectTemplate,
          }),
        );
      }
      return cachedCliCreatorPromise;
    },
    catch: (error) => {
      cachedCliCreatorPromise = null;
      return new LauncherProjectError({
        code: "CreateFailed",
        message: `Failed to load project template module: ${error instanceof Error ? error.message : String(error)}`,
      });
    },
  });
}

export type ExclusivePublishFn = (fromPath: string, toPath: string) => RenameResult;

export interface MakeLauncherServiceOptions {
  readonly bridge: LauncherShellBridge;
  /** Optional private Launcher state directory for staging new projects on the same filesystem. */
  readonly stateDir?: string | null | undefined;
  readonly cliCreator?: CliProjectCreator | undefined;
  readonly defaultScanOptions?: ScanWorkspaceOptions | undefined;
  readonly userHome?: string | undefined;
  /** Optional hook run after staging `createProject` and right before exclusive publish (for TOCTOU tests). */
  readonly beforeCommitCreate?: ((targetDir: string) => Promise<void> | void) | undefined;
  /** Optional override for exclusive atomic directory publish (used to test `unsupported` failure path without fallback). */
  readonly exclusivePublish?: ExclusivePublishFn | undefined;
}

export function makeLauncherServiceLayer(
  options: MakeLauncherServiceOptions,
): Layer.Layer<LauncherService, never, Native> {
  return Layer.effect(
    LauncherService,
    Effect.gen(function* () {
      const native = yield* Native;
      const { bridge } = options;
      const userHome = options.userHome ?? homedir();
      const directoryGrants = new Map<string, DirectoryGrant>();
      let lastPickedFolder: string | undefined;

      const grantKeyOf = (purpose: PickDirectoryPurpose, dir: string): string =>
        `${purpose}\0${dir}`;

      const pruneExpiredGrants = (now: number) => {
        for (const [key, grant] of directoryGrants) {
          if (now > grant.expiresAt) {
            directoryGrants.delete(key);
          }
        }
      };

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          directoryGrants.clear();
        }),
      );

      const issueDirectoryGrant = (purpose: PickDirectoryPurpose, pinned: PinnedDir) => {
        const now = Date.now();
        const key = grantKeyOf(purpose, pinned.path);
        pruneExpiredGrants(now);
        directoryGrants.delete(key);
        while (directoryGrants.size >= MAX_ACTIVE_DIRECTORY_GRANTS) {
          const oldestKey = directoryGrants.keys().next().value;
          if (oldestKey === undefined) break;
          directoryGrants.delete(oldestKey);
        }
        directoryGrants.set(key, {
          canonicalDir: pinned.path,
          purpose,
          dev: pinned.dev,
          ino: pinned.ino,
          expiresAt: now + DIRECTORY_GRANT_TTL_MS,
        });
      };

      const consumeDirectoryGrant = (
        purpose: PickDirectoryPurpose,
        rawDir: string,
      ): DirectoryGrant | null => {
        const now = Date.now();
        const key = grantKeyOf(purpose, rawDir);
        const grant = directoryGrants.get(key);
        directoryGrants.delete(key);
        pruneExpiredGrants(now);
        if (grant === undefined || now > grant.expiresAt || grant.canonicalDir !== rawDir) {
          return null;
        }
        return grant;
      };

      const getCliCreator: Effect.Effect<CliProjectCreator, LauncherProjectError> =
        options.cliCreator !== undefined
          ? Effect.succeed(options.cliCreator)
          : loadDefaultCliCreator();

      const readFreshViews = (): Effect.Effect<
        readonly LauncherProjectView[],
        LauncherProjectError
      > =>
        bridge.getState().pipe(
          Effect.mapError(mapStateError),
          Effect.map((current) => buildProjectViews(current, bridge.isProjectOpen, userHome)),
        );

      const runUpdateStateLocked = (
        delta: (diskState: ShellState) => ShellState,
        beforeCommit?: (nextState: ShellState) => void | Promise<void>,
        onCommitted?: (committedState: ShellState) => void,
      ): Effect.Effect<ShellState, LauncherProjectError> =>
        Effect.gen(function* () {
          let beforeCommitDomainError: LauncherProjectError | null = null;
          const wrappedOptions:
            Pick<MutateLauncherStateOptions, "beforeCommit" | "onCommitted"> | undefined =
            beforeCommit === undefined && onCommitted === undefined
              ? undefined
              : {
                  ...(beforeCommit !== undefined && {
                    beforeCommit: (nextState: ShellState) => {
                      try {
                        const maybeAsync = beforeCommit(nextState);
                        if (maybeAsync instanceof Promise) {
                          return maybeAsync.catch((err) => {
                            if (err instanceof LauncherProjectError) {
                              beforeCommitDomainError = err;
                            }
                            throw err;
                          });
                        }
                        return maybeAsync;
                      } catch (err) {
                        if (err instanceof LauncherProjectError) {
                          beforeCommitDomainError = err;
                        }
                        throw err;
                      }
                    },
                  }),
                  ...(onCommitted !== undefined && { onCommitted }),
                };
          return yield* bridge
            .updateState(delta, wrappedOptions)
            .pipe(
              Effect.mapError((stateErr) => beforeCommitDomainError ?? mapStateError(stateErr)),
            );
        });

      const mutateState = (
        delta: (diskState: ShellState) => ShellState,
        beforeCommit?: (nextState: ShellState) => void | Promise<void>,
        onCommitted?: (committedState: ShellState) => void,
      ): Effect.Effect<readonly LauncherProjectView[], LauncherProjectError> =>
        runUpdateStateLocked(delta, beforeCommit, onCommitted).pipe(
          Effect.map((next) => buildProjectViews(next, bridge.isProjectOpen, userHome)),
        );

      const requireRegistered = (
        canonicalDir: string,
      ): Effect.Effect<ShellState, LauncherProjectError> =>
        bridge.getState().pipe(
          Effect.mapError(mapStateError),
          Effect.flatMap((current) =>
            hasRegisteredProject(current, canonicalDir)
              ? Effect.succeed(current)
              : Effect.fail(
                  new LauncherProjectError({
                    code: "ProjectNotFound",
                    message: "Project is not in the list",
                  }),
                ),
          ),
        );

      /**
       * Acquires a `Scope`-managed, kernel-pinned `PinnedDir` (`dirfd` + `(dev, ino)`):
       * - when `fromWebview` supplies a path, consumes the single-use `PinnedDir` grant BEFORE any filesystem probe,
       *   then verifies the pinned inode is still alive AND still matches the anchored path's `(dev, ino)` (rejecting
       *   any replacement directory swapped into the same path after `PickDirectory`);
       * - when `supplied` is omitted, opens the native chooser and pins the chosen directory immediately.
       */
      const acquireAuthorizedPinnedDirectory = Effect.fnUntraced(function* (
        purpose: PickDirectoryPurpose,
        supplied: string | undefined,
        fromWebview: boolean | undefined,
        startingFolder?: string | undefined,
      ): Effect.fn.Return<PinnedDir | null, LauncherProjectError, Scope.Scope> {
        if (supplied === undefined) {
          const picked = yield* native.chooseDirectory(
            startingFolder ?? lastPickedFolder ?? userHome,
          );
          if (picked === null) return null;
          const pinned = yield* openAnchoredDirectoryScoped(picked, {
            mode: "canonical-target",
          }).pipe(
            Effect.mapError((err) =>
              err.reason === "IoError"
                ? mapDirectoryProbeIoError(purpose, err.problem)
                : new LauncherProjectError({
                    code: "InvalidDirectory",
                    message: "Selected path is not an accessible real folder",
                  }),
            ),
          );
          lastPickedFolder = dirname(pinned.path);
          return pinned;
        }

        if (fromWebview) {
          const grant = consumeDirectoryGrant(purpose, supplied);
          if (grant === null) {
            return yield* new LauncherProjectError({
              code: "UnapprovedDirectory",
              message:
                "Please re-select the folder for this action using the system directory picker",
            });
          }
          const pinned = yield* openAnchoredDirectoryScoped(grant.canonicalDir, {
            mode: "strict-ancestors",
            rejectLeafSymlink: true,
          }).pipe(
            Effect.mapError((err) =>
              err.reason === "IoError"
                ? mapDirectoryProbeIoError(purpose, err.problem)
                : new LauncherProjectError({
                    code: "UnapprovedDirectory",
                    message:
                      "Please re-select the folder for this action using the system directory picker",
                  }),
            ),
          );
          if (pinned.dev !== grant.dev || pinned.ino !== grant.ino) {
            return yield* new LauncherProjectError({
              code: "UnapprovedDirectory",
              message:
                "Please re-select the folder for this action using the system directory picker",
            });
          }
          lastPickedFolder = dirname(pinned.path);
          return pinned;
        }

        const directPinned = yield* openAnchoredDirectoryScoped(supplied, {
          mode: "strict-ancestors",
          rejectLeafSymlink: true,
        }).pipe(
          Effect.mapError((err) =>
            err.reason === "IoError"
              ? mapDirectoryProbeIoError(purpose, err.problem)
              : new LauncherProjectError({
                  code: "InvalidDirectory",
                  message: "Specified folder does not exist or contains a symlink",
                }),
          ),
        );
        lastPickedFolder = dirname(directPinned.path);
        return directPinned;
      });

      const listProjects = Effect.fn("LauncherService.listProjects")(function* () {
        const creator = yield* getCliCreator.pipe(
          Effect.catch(() =>
            Effect.succeed<CliProjectCreator>({
              templates: ["blank"],
              readProjectTemplate: () => Promise.reject(new Error("unavailable")),
            }),
          ),
        );
        const projects = yield* readFreshViews();
        return {
          projects,
          templates: creator.templates,
        };
      });

      const pickDirectory = Effect.fn("LauncherService.pickDirectory")(function* (
        purpose: PickDirectoryPurpose = "create",
      ) {
        const picked = yield* native.chooseDirectory(lastPickedFolder ?? userHome);
        if (picked === null) return { directory: null };

        return yield* Effect.try({
          try: () => {
            const pinned = openAnchoredDirectorySync(picked, { mode: "canonical-target" });
            try {
              lastPickedFolder = dirname(pinned.path);
              issueDirectoryGrant(purpose, pinned);
              return { directory: pinned.path };
            } finally {
              pinned.close();
            }
          },
          catch: (err) =>
            isNonBenignPinnedProbeError(err)
              ? mapDirectoryProbeIoError(purpose, formatPinnedOrKernelProblem(err))
              : new LauncherProjectError({
                  code: "InvalidDirectory",
                  message: "Selected path is not an accessible real folder",
                }),
        });
      });

      const scanDirectory = Effect.fn("LauncherService.scanDirectory")(function* (input?: {
        readonly directory?: string | undefined;
        readonly fromWebview?: boolean | undefined;
        readonly scanOptions?: ScanWorkspaceOptions | undefined;
      }) {
        return yield* Effect.scoped(
          Effect.gen(function* () {
            const targetPinned = yield* acquireAuthorizedPinnedDirectory(
              "scan",
              input?.directory,
              input?.fromWebview,
            );
            if (targetPinned === null) {
              return {
                scannedRoot: null,
                discoveredCount: 0,
                addedCount: 0,
                truncated: false,
                projects: yield* readFreshViews(),
              };
            }

            const scanResult = yield* scanPinnedWorkspaceDirectory(
              targetPinned,
              input?.scanOptions ?? options.defaultScanOptions,
            ).pipe(
              Effect.mapError(
                (err) =>
                  new LauncherProjectError({
                    code: "ScanFailed",
                    message: `Failed to scan directory: ${err.problem}`,
                    underlyingProblem: err.problem,
                  }),
              ),
            );

            let addedCount = 0;
            const projects = yield* mutateState(
              (disk) => {
                addedCount = 0;
                const normalized = normalizeShellState(disk);
                const known = new Set(normalized.projects.map((p) => p.canonicalDir));
                let next = normalized;
                for (const item of [...scanResult.projects].reverse()) {
                  if (!known.has(item.canonicalDir)) addedCount++;
                  next = upsertLauncherProject(next, {
                    canonicalDir: item.canonicalDir,
                    name: item.name,
                    source: "scanned",
                  });
                }
                return next;
              },
              () =>
                assertPinnedDirStillLiveSync(
                  targetPinned,
                  "ScanFailed",
                  Boolean(input?.fromWebview && input.directory !== undefined),
                  "scan",
                ),
            );

            return {
              scannedRoot: scanResult.scannedRoot,
              discoveredCount: scanResult.projects.length,
              addedCount,
              truncated: scanResult.truncated,
              projects,
            };
          }),
        );
      });

      const createProject = Effect.fn("LauncherService.createProject")(function* (input: {
        readonly parentDir?: string | undefined;
        readonly name: string;
        readonly template?: string | undefined;
        readonly openAfterCreate?: boolean | undefined;
        readonly fromWebview?: boolean | undefined;
      }) {
        const trimmedName = input.name.trim();
        const validName = decodeFolderName(trimmedName);
        if (Result.isFailure(validName)) {
          return yield* new LauncherProjectError({
            code: "InvalidName",
            message:
              "Invalid project name: use a valid folder name without path separators or control characters",
          });
        }

        const creator = yield* getCliCreator;
        const chosenTemplate = input.template ?? creator.templates[0] ?? "blank";
        if (!creator.templates.includes(chosenTemplate)) {
          return yield* new LauncherProjectError({
            code: "InvalidTemplate",
            message: `Unknown project template "${chosenTemplate}" (available: ${creator.templates.join(", ")})`,
          });
        }

        return yield* Effect.scoped(
          Effect.gen(function* () {
            const parentPinned = yield* acquireAuthorizedPinnedDirectory(
              "create",
              input.parentDir,
              input.fromWebview,
            );
            if (parentPinned === null) {
              return {
                createdDir: null,
                openOutcome: "not_requested" as const,
                projects: yield* readFreshViews(),
              };
            }

            const folderName = validName.success;
            const targetDisplayPath = join(parentPinned.path, folderName);

            const preCheck = yield* Effect.try({
              try: () => parentPinned.entryKind(folderName),
              catch: (err) =>
                new LauncherProjectError({
                  code: "CreateFailed",
                  message: `Failed to inspect target directory: ${err instanceof Error ? err.message : String(err)}`,
                }),
            });
            if (preCheck !== "missing") {
              return yield* new LauncherProjectError({
                code: "TargetNotEmpty",
                message: "A file or folder with that name already exists at the target location",
              });
            }

            const templateFiles = yield* Effect.tryPromise({
              try: () => creator.readProjectTemplate(folderName, chosenTemplate),
              catch: (error) =>
                new LauncherProjectError({
                  code: "CreateFailed",
                  message: `Failed to read project template: ${error instanceof Error ? error.message : String(error)}`,
                }),
            });

            const runHex = randomBytes(16).toString("hex");
            const stageContainerPath = yield* Effect.try({
              try: (): string => {
                const configuredStateDir = options.stateDir ?? null;
                if (configuredStateDir !== null) {
                  const stateDirPinned = openAnchoredDirectorySync(configuredStateDir, {
                    mode: "strict-ancestors",
                    rejectLeafSymlink: true,
                    createFromPath: configuredStateDir,
                    createMode: 0o700,
                    verifyPrivateFromPath: configuredStateDir,
                  });
                  try {
                    if (stateDirPinned.dev === parentPinned.dev) {
                      const stagingRoot = join(stateDirPinned.path, "staging");
                      mkdirSync(stagingRoot, { recursive: true, mode: 0o700 });
                      const container = join(stagingRoot, runHex);
                      mkdirSync(container, { mode: 0o700 });
                      return container;
                    }
                  } finally {
                    stateDirPinned.close();
                  }
                }
                const fallbackContainer = join(parentPinned.path, `.takten-stage-${runHex}`);
                mkdirSync(fallbackContainer, { mode: 0o700 });
                return fallbackContainer;
              },
              catch: (err) =>
                new LauncherProjectError({
                  code:
                    err instanceof PinnedDirError && err.reason === "UntrustedPermissions"
                      ? "InvalidDirectory"
                      : "CreateFailed",
                  message: `Failed to create isolated staging container: ${err instanceof PinnedDirError ? err.problem : err instanceof Error ? err.message : String(err)}`,
                }),
            });

            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                try {
                  rmSync(stageContainerPath, { recursive: true, force: true });
                } catch {
                  // Best-effort staging cleanup.
                }
              }),
            );

            const stagedPayloadPath = join(stageContainerPath, "payload");
            yield* Effect.try({
              try: () => {
                mkdirSync(stagedPayloadPath, { mode: 0o700 });
                writeTemplateFilesSync(stagedPayloadPath, templateFiles);
              },
              catch: (err) =>
                new LauncherProjectError({
                  code: "CreateFailed",
                  message: `Failed to write project template files: ${err instanceof Error ? err.message : String(err)}`,
                }),
            });

            const stagedMeta = readSafeProjectMetadata(stagedPayloadPath);
            if (stagedMeta.status !== "ok") {
              const stagedProblem =
                stagedMeta.status === "invalid_config" ? stagedMeta.problem : undefined;
              return yield* new LauncherProjectError({
                code:
                  stagedMeta.status === "missing_directory" ? "InvalidDirectory" : "CreateFailed",
                message:
                  stagedMeta.status === "missing_directory"
                    ? "Private staging directory was moved or renamed during creation; publish aborted"
                    : stagedProblem !== undefined
                      ? `Generated project template validation failed: ${stagedProblem}`
                      : "Generated project template is missing a valid takten.json",
                ...(stagedProblem !== undefined && { underlyingProblem: stagedProblem }),
              });
            }
            const stagedProjectName = stagedMeta.name;

            if (options.beforeCommitCreate !== undefined) {
              yield* Effect.tryPromise({
                try: () => Promise.resolve(options.beforeCommitCreate!(targetDisplayPath)),
                catch: (error) =>
                  new LauncherProjectError({
                    code: "CreateFailed",
                    message: error instanceof Error ? error.message : String(error),
                  }),
              });
            }

            const publishFn: ExclusivePublishFn =
              options.exclusivePublish ?? ((from, to) => renameAtomic(from, to, "new"));

            let published = false;
            let stateCommitted = false;
            let loggedPreservedWarning = false;
            let canonicalCreated = targetDisplayPath;

            const logPreservedPublishedDirectorySync = (underlyingProblem: string) => {
              if (!published || stateCommitted || loggedPreservedWarning) return;
              loggedPreservedWarning = true;
              log.warn(
                "CreateProject failed after publishing {publishedPath}; preserving published directory intact on disk: {underlyingProblem}",
                {
                  publishedPath: canonicalCreated,
                  preservedOnDisk: true,
                  underlyingProblem,
                },
              );
            };

            let projects = yield* Effect.uninterruptibleMask((restore) =>
              restore(
                mutateState(
                  (disk) =>
                    upsertLauncherProject(disk, {
                      canonicalDir: canonicalCreated,
                      name: stagedProjectName,
                      source: "created",
                      touchRecent: true,
                    }),
                  () => {
                    assertPinnedDirStillLiveSync(
                      parentPinned,
                      "CreateFailed",
                      Boolean(input.fromWebview && input.parentDir !== undefined),
                      "creation",
                    );

                    const stageStat = lstatSync(stagedPayloadPath, { throwIfNoEntry: false });
                    if (
                      stageStat === undefined ||
                      stageStat.isSymbolicLink() ||
                      !stageStat.isDirectory()
                    ) {
                      throw new LauncherProjectError({
                        code: "InvalidDirectory",
                        message:
                          "Private staging directory was moved or renamed during creation; publish aborted",
                      });
                    }

                    if (parentPinned.entryKind(folderName) !== "missing") {
                      throw new LauncherProjectError({
                        code: "TargetNotEmpty",
                        message:
                          "A file or folder with that name already exists at the target location",
                      });
                    }

                    const committed = publishFn(stagedPayloadPath, targetDisplayPath);
                    if (committed.status === "exists") {
                      throw new LauncherProjectError({
                        code: "TargetNotEmpty",
                        message:
                          "A file or folder with that name already exists at the target location",
                      });
                    }
                    if (committed.status === "unsupported") {
                      throw new LauncherProjectError({
                        code: "CreateFailed",
                        message: `Current filesystem does not support exclusive atomic directory publish: ${committed.reason}`,
                      });
                    }
                    if (committed.status !== "done") {
                      throw new LauncherProjectError({
                        code: "CreateFailed",
                        message: `Exclusive atomic publish of new project directory failed (errno ${committed.errno})`,
                      });
                    }

                    published = true;
                    if (process.platform !== "win32") {
                      chmodSync(targetDisplayPath, 0o755);
                    }
                    canonicalCreated = realpathSync(targetDisplayPath);

                    const committedMeta = readSafeProjectMetadata(canonicalCreated);
                    if (committedMeta.status !== "ok") {
                      const committedProblem =
                        committedMeta.status === "invalid_config"
                          ? committedMeta.problem
                          : undefined;
                      throw new LauncherProjectError({
                        code: "CreateFailed",
                        message:
                          committedProblem !== undefined
                            ? `New project metadata validation failed: ${committedProblem}`
                            : "New project is missing a valid takten.json",
                        ...(committedProblem !== undefined && {
                          underlyingProblem: committedProblem,
                        }),
                      });
                    }
                  },
                  () => {
                    stateCommitted = true;
                  },
                ),
              ).pipe(
                Effect.mapError((err) => {
                  if (!published || stateCommitted) return err;
                  logPreservedPublishedDirectorySync(err.message);
                  return new LauncherProjectError({
                    code: err.code,
                    message: `${err.message} (project directory preserved intact on disk: ${canonicalCreated})`,
                    publishedPath: canonicalCreated,
                    preservedOnDisk: true,
                    underlyingProblem: err.message,
                  });
                }),
                Effect.onExit((exit) =>
                  Effect.sync(() => {
                    if (!Exit.isSuccess(exit)) {
                      logPreservedPublishedDirectorySync(
                        "CreateProject exited before state.json commit completed",
                      );
                    }
                  }),
                ),
              ),
            );

            let openOutcome: OpenProjectOutcome | "not_requested" = "not_requested";
            if (input.openAfterCreate !== false) {
              openOutcome = yield* bridge.openProjectWindow(canonicalCreated);
              projects = yield* readFreshViews();
            }

            return {
              createdDir: canonicalCreated,
              openOutcome,
              projects,
            };
          }),
        );
      });

      const importProject = Effect.fn("LauncherService.importProject")(function* (input?: {
        readonly directory?: string | undefined;
        readonly fromWebview?: boolean | undefined;
      }) {
        return yield* Effect.scoped(
          Effect.gen(function* () {
            const chosenPinned = yield* acquireAuthorizedPinnedDirectory(
              "import",
              input?.directory,
              input?.fromWebview,
            );
            if (chosenPinned === null) {
              return { importedDir: null, projects: yield* readFreshViews() };
            }

            const cfgKind = yield* Effect.try({
              try: () => chosenPinned.entryKind("takten.json"),
              catch: (err) => {
                const detail = formatPinnedOrKernelProblem(err);
                return new LauncherProjectError({
                  code:
                    err instanceof PinnedDirError && err.reason === "EscapedBoundary"
                      ? "InvalidDirectory"
                      : "InvalidProjectMetadata",
                  message: `Failed to inspect takten.json: ${detail}`,
                  underlyingProblem: detail,
                });
              },
            });
            if (cfgKind === "symlink") {
              return yield* new LauncherProjectError({
                code: "InvalidProjectMetadata",
                message: "Refused to import: takten.json cannot be a symlink",
              });
            }
            if (cfgKind !== "file") {
              return yield* new LauncherProjectError({
                code: "MissingTaktenConfig",
                message: "Selected folder does not contain a valid takten.json",
              });
            }

            const meta = readSafeProjectMetadataFromPinnedDir(chosenPinned);
            if (meta.status === "missing_directory") {
              return yield* new LauncherProjectError({
                code: input?.fromWebview ? "UnapprovedDirectory" : "InvalidDirectory",
                message: "Selected folder no longer exists or changed during import",
              });
            }
            const canonicalChosen = chosenPinned.path;
            const projectName = yield* validateImportableProjectMetadata(
              meta,
              canonicalChosen,
              "import",
            );

            const projects = yield* mutateState(
              (disk) =>
                upsertLauncherProject(disk, {
                  canonicalDir: canonicalChosen,
                  name: projectName,
                  source: "imported",
                  touchRecent: true,
                }),
              () =>
                assertPinnedDirStillLiveSync(
                  chosenPinned,
                  "InvalidProjectMetadata",
                  Boolean(input?.fromWebview && input.directory !== undefined),
                  "import",
                ),
            );

            return {
              importedDir: canonicalChosen,
              projects,
            };
          }),
        );
      });

      const openProject = Effect.fn("LauncherService.openProject")(function* (
        canonicalDir: string,
        openOpts?: { readonly fromWebview?: boolean | undefined },
      ) {
        if (openOpts?.fromWebview) {
          yield* requireRegistered(canonicalDir);
        }

        const resolved = yield* Effect.scoped(
          Effect.gen(function* () {
            const pinnedProject = yield* openAnchoredDirectoryScoped(canonicalDir, {
              mode: "canonical-target",
            }).pipe(
              Effect.mapError((err) =>
                err.reason === "IoError"
                  ? new LauncherProjectError({
                      code: "InvalidProjectMetadata",
                      message: `I/O error resolving directory while opening project: ${err.problem}`,
                      underlyingProblem: err.problem,
                    })
                  : new LauncherProjectError({
                      code: "ProjectMissing",
                      message:
                        "Project directory does not exist; locate it again or remove it from the list",
                    }),
              ),
            );

            const cfgKind = yield* Effect.try({
              try: () => pinnedProject.entryKind("takten.json"),
              catch: (err) => {
                const detail = formatPinnedOrKernelProblem(err);
                if (isNonBenignPinnedProbeError(err)) {
                  return new LauncherProjectError({
                    code: "InvalidProjectMetadata",
                    message: `I/O error checking takten.json while opening project: ${detail}`,
                    underlyingProblem: detail,
                  });
                }
                return new LauncherProjectError({
                  code: "MissingTaktenConfig",
                  message:
                    "Project directory is missing a valid takten.json; locate it again or inspect the file",
                });
              },
            });
            if (cfgKind !== "file") {
              return yield* new LauncherProjectError({
                code: "MissingTaktenConfig",
                message:
                  "Project directory is missing a valid takten.json; locate it again or inspect the file",
              });
            }

            const openMeta = readSafeProjectMetadataFromPinnedDir(pinnedProject);
            if (openMeta.status === "invalid_config" && openMeta.ioError) {
              return yield* new LauncherProjectError({
                code: "InvalidProjectMetadata",
                message: `I/O error reading metadata while opening project: ${openMeta.problem}`,
                underlyingProblem: openMeta.problem,
              });
            }
            if (openMeta.status === "missing_directory") {
              return yield* new LauncherProjectError({
                code: "ProjectMissing",
                message:
                  "Project directory does not exist; locate it again or remove it from the list",
              });
            }
            if (
              openMeta.status === "missing_config" ||
              (openMeta.status === "invalid_config" && openMeta.unsafeTarget)
            ) {
              return yield* new LauncherProjectError({
                code: "MissingTaktenConfig",
                message:
                  "Project directory is missing a valid takten.json; locate it again or inspect the file",
              });
            }

            return pinnedProject.path;
          }),
        );

        const outcome = yield* bridge.openProjectWindow(resolved);
        return { outcome, projects: yield* readFreshViews() };
      });

      const togglePin = Effect.fn("LauncherService.togglePin")(function* (canonicalDir: string) {
        yield* requireRegistered(canonicalDir);
        const projects = yield* mutateState((disk) => togglePinProject(disk, canonicalDir));
        return { projects };
      });

      const setTags = Effect.fn("LauncherService.setTags")(function* (
        canonicalDir: string,
        tags: readonly string[],
      ) {
        yield* requireRegistered(canonicalDir);
        const projects = yield* mutateState((disk) => setProjectTags(disk, canonicalDir, tags));
        return { projects };
      });

      const setAlias = Effect.fn("LauncherService.setAlias")(function* (
        canonicalDir: string,
        alias: string | null,
      ) {
        yield* requireRegistered(canonicalDir);
        const projects = yield* mutateState((disk) => setProjectAlias(disk, canonicalDir, alias));
        return { projects };
      });

      /**
       * Revokes trust in strict order without pre-scanning unrelated project directories:
       * 1. Atomically revoke `canonicalDir` in persisted `ShellState` under OS `flock`;
       * 2. Transition any active/starting session to `stopping` and await full service process exit;
       * 3. Return updated project views.
       */
      const revokeTrust = Effect.fn("LauncherService.revokeTrust")(function* (
        canonicalDir: string,
      ) {
        let knownProject = false;
        yield* bridge
          .updateState((disk) => {
            const normalized = normalizeShellState(disk);
            knownProject =
              hasRegisteredProject(normalized, canonicalDir) ||
              normalized.trustedProjects.includes(canonicalDir);
            return knownProject ? revokeTrustedProject(normalized, canonicalDir) : normalized;
          })
          .pipe(Effect.mapError(mapStateError));

        if (!knownProject && !bridge.isProjectOpen(canonicalDir)) {
          return yield* new LauncherProjectError({
            code: "ProjectNotFound",
            message: "Project is not in the list",
          });
        }

        yield* bridge.terminateUntrustedProject(canonicalDir);
        return { projects: yield* readFreshViews() };
      });

      const removeFromList = Effect.fn("LauncherService.removeFromList")(function* (
        canonicalDir: string,
      ) {
        yield* requireRegistered(canonicalDir);
        const projects = yield* mutateState((disk) => removeRecentProject(disk, canonicalDir));
        return { projects };
      });

      const rebindMissingProject = Effect.fn("LauncherService.rebindMissingProject")(
        function* (input: {
          readonly canonicalDir: string;
          readonly newDirectory?: string | undefined;
          readonly fromWebview?: boolean | undefined;
        }) {
          yield* requireRegistered(input.canonicalDir);
          const parentHint = dirname(input.canonicalDir);
          let startingDir: string | undefined;
          if (input.newDirectory === undefined) {
            try {
              startingDir =
                existsSync(parentHint) &&
                statSync(parentHint, { throwIfNoEntry: false })?.isDirectory()
                  ? parentHint
                  : undefined;
            } catch {
              startingDir = undefined;
            }
          }

          return yield* Effect.scoped(
            Effect.gen(function* () {
              const chosenPinned = yield* acquireAuthorizedPinnedDirectory(
                "rebind",
                input.newDirectory,
                input.fromWebview,
                startingDir,
              );
              if (chosenPinned === null) {
                return { reboundDir: null, projects: yield* readFreshViews() };
              }

              const cfgKind = yield* Effect.try({
                try: () => chosenPinned.entryKind("takten.json"),
                catch: (err) => {
                  const detail = formatPinnedOrKernelProblem(err);
                  return new LauncherProjectError({
                    code:
                      err instanceof PinnedDirError && err.reason === "EscapedBoundary"
                        ? "InvalidDirectory"
                        : "InvalidProjectMetadata",
                    message: `Failed to inspect takten.json: ${detail}`,
                    underlyingProblem: detail,
                  });
                },
              });
              if (cfgKind === "symlink") {
                return yield* new LauncherProjectError({
                  code: "InvalidProjectMetadata",
                  message: "Refused to rebind: takten.json cannot be a symlink",
                });
              }
              if (cfgKind !== "file") {
                return yield* new LauncherProjectError({
                  code: "MissingTaktenConfig",
                  message: "Selected folder does not contain a valid takten.json",
                });
              }

              const meta = readSafeProjectMetadataFromPinnedDir(chosenPinned);
              if (meta.status === "missing_directory") {
                return yield* new LauncherProjectError({
                  code: input.fromWebview ? "UnapprovedDirectory" : "InvalidDirectory",
                  message: "Selected folder no longer exists or changed during rebind",
                });
              }
              const canonicalChosen = chosenPinned.path;
              const nextName = yield* validateImportableProjectMetadata(
                meta,
                canonicalChosen,
                "rebind",
              );

              yield* runUpdateStateLocked(
                (disk) =>
                  rebindProjectDirectory(disk, input.canonicalDir, canonicalChosen, nextName),
                () =>
                  assertPinnedDirStillLiveSync(
                    chosenPinned,
                    "InvalidProjectMetadata",
                    Boolean(input.fromWebview && input.newDirectory !== undefined),
                    "rebind",
                  ),
              );

              if (canonicalChosen !== input.canonicalDir) {
                yield* bridge.terminateUntrustedProject(input.canonicalDir);
              }

              return { reboundDir: canonicalChosen, projects: yield* readFreshViews() };
            }),
          );
        },
      );

      const revealInFolder = Effect.fn("LauncherService.revealInFolder")(function* (
        canonicalDir: string,
      ) {
        yield* requireRegistered(canonicalDir);
        const resolved = yield* Effect.try({
          try: () => resolveProjectDirectory(canonicalDir),
          catch: (err) => {
            const detail = formatPinnedOrKernelProblem(err);
            return new LauncherProjectError({
              code: "RevealFailed",
              message: `I/O error locating project directory: ${detail}`,
              underlyingProblem: detail,
            });
          },
        });
        if (resolved === null || resolved !== canonicalDir) {
          return yield* new LauncherProjectError({
            code: "ProjectMissing",
            message: "Project directory does not exist or changed; cannot reveal in folder",
          });
        }
        yield* native.revealInFolder(resolved).pipe(
          Effect.mapError(
            (err) =>
              new LauncherProjectError({
                code: "RevealFailed",
                message: `Failed to open folder: ${err.problem}`,
                underlyingProblem: err.problem,
              }),
          ),
        );
        return { projects: yield* readFreshViews() };
      });

      const handleWebviewRequest = Effect.fn("LauncherService.handleWebviewRequest")(function* (
        request: LauncherRequest,
      ): Effect.fn.Return<LauncherRpcResponse, LauncherProjectError> {
        switch (request._tag) {
          case "ListProjects":
            return yield* listProjects();
          case "PickDirectory":
            return yield* pickDirectory(request.purpose);
          case "ScanDirectory":
            return yield* scanDirectory({
              directory: request.directory,
              fromWebview: true,
            });
          case "CreateProject":
            return yield* createProject({
              parentDir: request.parentDir,
              name: request.name,
              template: request.template,
              openAfterCreate: request.openAfterCreate,
              fromWebview: true,
            });
          case "ImportProject":
            return yield* importProject({
              directory: request.directory,
              fromWebview: true,
            });
          case "OpenProject":
            return yield* openProject(request.canonicalDir, { fromWebview: true });
          case "TogglePin":
            return yield* togglePin(request.canonicalDir);
          case "SetTags":
            return yield* setTags(request.canonicalDir, request.tags);
          case "SetAlias":
            return yield* setAlias(request.canonicalDir, request.alias);
          case "RevokeTrust":
            return yield* revokeTrust(request.canonicalDir);
          case "RemoveFromList":
            return yield* removeFromList(request.canonicalDir);
          case "RebindMissingProject":
            return yield* rebindMissingProject({
              canonicalDir: request.canonicalDir,
              newDirectory: request.newDirectory,
              fromWebview: true,
            });
          case "RevealInFolder":
            return yield* revealInFolder(request.canonicalDir);
        }
      });

      return LauncherService.of({
        listProjects,
        pickDirectory,
        scanDirectory,
        createProject,
        importProject,
        openProject,
        togglePin,
        setTags,
        setAlias,
        revokeTrust,
        removeFromList,
        rebindMissingProject,
        revealInFolder,
        handleWebviewRequest,
      });
    }),
  );
}
