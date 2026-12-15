import { existsSync, lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { configFile } from "@takten/tools-host";
import { LeaseError } from "@takten/tools-host/lease";
import { Effect, Result, Schema, type Scope, Semaphore } from "effect";

import type { Frame } from "./native";
import {
  hasControlChar,
  isSingleSegment,
  openAnchoredDirectorySync,
  PinnedDirError,
  type PinnedDir,
} from "./pinnedDir";

export const MAX_RECENT_PROJECTS = 10;
export const MIN_WINDOW_WIDTH = 320;
export const MIN_WINDOW_HEIGHT = 240;
export const MAX_PROJECT_TAGS = 20;
export const MAX_TAG_LENGTH = 32;
export const MAX_ALIAS_LENGTH = 120;
export const MAX_PROJECT_NAME_LENGTH = 200;
export const MAX_STATE_FILE_BYTES = 8 * 1024 * 1024;
const STATE_LOCK_TIMEOUT_MS = 5_000;

const noNul = (label: string) =>
  Schema.makeFilter<string>((value) =>
    value.includes("\0") ? `${label} cannot contain NUL` : undefined,
  );

const noControlChars = (label: string) =>
  Schema.makeFilter<string>((value) =>
    hasControlChar(value) ? `${label} cannot contain control characters` : undefined,
  );

export const SavedFrame = Schema.Struct({
  x: Schema.Finite,
  y: Schema.Finite,
  width: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(MIN_WINDOW_WIDTH)),
  height: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(MIN_WINDOW_HEIGHT)),
});
export type SavedFrame = typeof SavedFrame.Type;

export const ProjectSource = Schema.Literals(["created", "imported", "scanned", "opened"]);
export type ProjectSource = typeof ProjectSource.Type;

export const ProjectTag = Schema.NonEmptyString.check(
  Schema.isMaxLength(MAX_TAG_LENGTH),
  noControlChars("tag"),
);
export type ProjectTag = typeof ProjectTag.Type;

export const LauncherProjectEntry = Schema.Struct({
  canonicalDir: Schema.NonEmptyString.check(Schema.isMaxLength(4096), noNul("canonicalDir")),
  name: Schema.optionalKey(
    Schema.NonEmptyString.check(
      Schema.isMaxLength(MAX_PROJECT_NAME_LENGTH),
      noControlChars("name"),
    ),
  ),
  alias: Schema.NullOr(
    Schema.NonEmptyString.check(Schema.isMaxLength(MAX_ALIAS_LENGTH), noControlChars("alias")),
  ),
  pinned: Schema.Boolean,
  tags: Schema.Array(ProjectTag).check(Schema.isMaxLength(MAX_PROJECT_TAGS)),
  lastOpenedAt: Schema.NullOr(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  source: ProjectSource,
});
export type LauncherProjectEntry = typeof LauncherProjectEntry.Type;

export const ShellState = Schema.Struct({
  trustedProjects: Schema.Array(
    Schema.NonEmptyString.check(Schema.isMaxLength(4096), noNul("trustedProject")),
  ),
  recentProjects: Schema.Array(
    Schema.NonEmptyString.check(Schema.isMaxLength(4096), noNul("recentProject")),
  ),
  windowFrames: Schema.Record(Schema.String, SavedFrame),
  projects: Schema.Array(LauncherProjectEntry).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([] as readonly LauncherProjectEntry[])),
  ),
  launcherFrame: Schema.optionalKey(SavedFrame),
});
export type ShellState = typeof ShellState.Type;

export const EMPTY_SHELL_STATE: ShellState = {
  trustedProjects: [],
  recentProjects: [],
  windowFrames: {},
  projects: [],
};

export const LauncherStateErrorReason = Schema.Literals([
  "InvalidPath",
  "UntrustedConfigDirectory",
  "ProjectDirectoryTarget",
  "LockFailed",
  "ReadFailed",
  "CorruptJson",
  "InvalidSchema",
  "AbortedBeforeCommit",
  "WriteFailed",
]);
export type LauncherStateErrorReason = typeof LauncherStateErrorReason.Type;

export class LauncherStateError extends Schema.TaggedError<LauncherStateError>()(
  "LauncherStateError",
  {
    stateFile: Schema.String,
    reason: LauncherStateErrorReason,
    problem: Schema.String,
  },
) {
  override get message(): string {
    return `launcher state error (${this.reason}) at ${this.stateFile}: ${this.problem}`;
  }
}

export interface StateStorageOptions {
  /** Trusted config directory root within which `stateFile` and its temporary files must stay. */
  readonly allowedConfigRoot?: string | undefined;
}

export interface MutateLauncherStateOptions extends StateStorageOptions {
  /**
   * Optional verification hook executed INSIDE the held `Semaphore` + OS `state.json.lock`
   * after reading/merging `diskState` and validating payload bounds, and IMMEDIATELY BEFORE
   * `writeAtomicRegularFileSync` commits the replacement file. Throwing aborts with zero writes.
   */
  readonly beforeCommit?: ((nextState: ShellState) => void | Promise<void>) | undefined;
  /**
   * Optional callback invoked synchronously inside the uninterruptible commit step immediately
   * after `writeAtomicRegularFileSync` succeeds on disk while still holding `state.json.lock`.
   */
  readonly onCommitted?: ((committedState: ShellState) => void) | undefined;
}

export type ProjectHealth = "ok" | "directory_missing" | "config_missing";

export interface MissingProjectInfo {
  readonly canonicalDir: string;
  readonly reason: Exclude<ProjectHealth, "ok">;
}

export interface ProjectDiskInspection {
  readonly directoryExists: boolean;
  readonly hasConfig: boolean;
}

const decodeShellStateStrict = Schema.decodeUnknownResult(ShellState, {
  onExcessProperty: "error",
});

function isInsideOrEqual(candidatePath: string, dirPath: string): boolean {
  const normCandidate = process.platform === "win32" ? candidatePath.toLowerCase() : candidatePath;
  const normDir = process.platform === "win32" ? dirPath.toLowerCase() : dirPath;
  if (normCandidate === normDir) return true;
  const prefix = normDir.endsWith(sep) ? normDir : `${normDir}${sep}`;
  return normCandidate.startsWith(prefix) || normCandidate.startsWith(`${normDir}/`);
}

function resolveExistingPrefix(targetPath: string): string {
  let current = resolve(targetPath);
  const tail: string[] = [];
  while (true) {
    if (existsSync(current)) {
      try {
        return join(realpathSync(current), ...tail.reverse());
      } catch {
        return resolve(targetPath);
      }
    }
    const parent = dirname(current);
    if (parent === current) return resolve(targetPath);
    tail.push(current.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
    current = parent;
  }
}

function assertNotInsideAnyProject(
  stateFile: string,
  resolvedState: string,
  state?: Pick<ShellState, "projects" | "recentProjects" | "trustedProjects">,
): void {
  const normalizedTarget = resolveExistingPrefix(resolvedState);

  let ancestor = dirname(normalizedTarget);
  while (true) {
    const marker = lstatSync(configFile(ancestor), { throwIfNoEntry: false });
    if (marker !== undefined) {
      throw new LauncherStateError({
        stateFile,
        reason: "ProjectDirectoryTarget",
        problem: `refusing to persist desktop state inside game project directory ${ancestor}`,
      });
    }
    const parent = dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }

  if (state !== undefined) {
    const knownDirs = new Set<string>([
      ...state.trustedProjects,
      ...state.recentProjects,
      ...state.projects.map((item) => item.canonicalDir),
    ]);
    for (const projectDir of knownDirs) {
      if (projectDir.length === 0) continue;
      const normalizedProject = resolveExistingPrefix(projectDir);
      if (
        isInsideOrEqual(normalizedTarget, projectDir) ||
        isInsideOrEqual(normalizedTarget, normalizedProject)
      ) {
        throw new LauncherStateError({
          stateFile,
          reason: "ProjectDirectoryTarget",
          problem: `refusing to persist desktop state inside registered project ${projectDir}`,
        });
      }
    }
  }
}

interface PinnedStateTarget {
  /** Open pinned parent directory descriptor, or `null` when reading a not-yet-created config directory. */
  readonly dir: PinnedDir | null;
  readonly fileName: string;
  readonly resolvedPath: string;
}

function mapPinnedErrorToStateError(
  stateFile: string,
  err: PinnedDirError,
  forWrite = false,
): LauncherStateError {
  if (
    err.reason === "Symlink" ||
    err.reason === "EscapedBoundary" ||
    err.reason === "UntrustedPermissions" ||
    err.reason === "NotDirectory"
  ) {
    return new LauncherStateError({
      stateFile,
      reason: "UntrustedConfigDirectory",
      problem: err.problem,
    });
  }
  if (err.reason === "InvalidPath") {
    return new LauncherStateError({
      stateFile,
      reason: "InvalidPath",
      problem: err.problem,
    });
  }
  return new LauncherStateError({
    stateFile,
    reason: forWrite ? "WriteFailed" : "ReadFailed",
    problem: err.problem,
  });
}

/**
 * Anchors the state file's parent directory from `/` segment-by-segment with `O_NOFOLLOW`,
 * rejecting ANY symlink in ANY upper ancestor, `allowedConfigRoot`, or child segment, and enforcing
 * private ownership (`(mode & 0o022) === 0`) on the config directory chain.
 */
function openPinnedStateTargetSync(
  stateFile: string,
  state?: Pick<ShellState, "projects" | "recentProjects" | "trustedProjects">,
  options?: StateStorageOptions & { readonly ensureParentDir?: boolean },
): PinnedStateTarget {
  if (stateFile.trim().length === 0 || hasControlChar(stateFile)) {
    throw new LauncherStateError({
      stateFile,
      reason: "InvalidPath",
      problem: "state file path must be a non-empty string without control characters",
    });
  }

  const resolvedState = resolve(stateFile);
  const parentDir = dirname(resolvedState);
  const fileName = basename(resolvedState);
  if (!isSingleSegment(fileName)) {
    throw new LauncherStateError({
      stateFile,
      reason: "InvalidPath",
      problem: "state file name must be a single path segment",
    });
  }

  assertNotInsideAnyProject(stateFile, resolvedState, state);

  const ensureParentDir = options?.ensureParentDir ?? false;
  const configRoot = options?.allowedConfigRoot ?? parentDir;

  try {
    const pinnedParent = openAnchoredDirectorySync(parentDir, {
      mode: "strict-ancestors",
      rejectLeafSymlink: true,
      ...(options?.allowedConfigRoot !== undefined && {
        boundaryRoot: options.allowedConfigRoot,
      }),
      ...(ensureParentDir && {
        createFromPath: configRoot,
        createMode: 0o700,
      }),
      verifyPrivateFromPath: configRoot,
    });

    let transferred = false;
    try {
      const entryKind = pinnedParent.entryKind(fileName);
      if (entryKind !== "missing" && entryKind !== "file") {
        throw new LauncherStateError({
          stateFile,
          reason: "InvalidPath",
          problem:
            entryKind === "symlink"
              ? "state file cannot be a symbolic link"
              : `state file target is not a regular file (${entryKind})`,
        });
      }

      const resolvedPath = join(pinnedParent.path, fileName);
      transferred = true;
      return {
        dir: pinnedParent,
        fileName,
        resolvedPath,
      };
    } finally {
      if (!transferred) {
        pinnedParent.close();
      }
    }
  } catch (err) {
    if (err instanceof LauncherStateError) throw err;
    if (err instanceof PinnedDirError) {
      if (!ensureParentDir && err.reason === "Missing") {
        return {
          dir: null,
          fileName,
          resolvedPath: resolvedState,
        };
      }
      throw mapPinnedErrorToStateError(stateFile, err, ensureParentDir);
    }
    throw new LauncherStateError({
      stateFile,
      reason: ensureParentDir ? "WriteFailed" : "ReadFailed",
      problem: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Verifies `stateFile` is a valid regular-file target inside `allowedConfigRoot` (with full ancestor chain
 * free of symlinks) and strictly outside every Takten game project directory.
 */
export function assertStateFileOutsideProjects(
  stateFile: string,
  state?: Pick<ShellState, "projects" | "recentProjects" | "trustedProjects">,
  options?: StateStorageOptions & { readonly ensureParentDir?: boolean },
): string {
  const target = openPinnedStateTargetSync(stateFile, state, options);
  try {
    return target.resolvedPath;
  } finally {
    target.dir?.close();
  }
}

export function normalizeTagList(tags: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || hasControlChar(trimmed)) continue;
    const bounded = trimmed.slice(0, MAX_TAG_LENGTH);
    if (seen.has(bounded)) continue;
    seen.add(bounded);
    out.push(bounded);
    if (out.length >= MAX_PROJECT_TAGS) break;
  }
  return out;
}

export function normalizeAlias(alias: string | null | undefined): string | null {
  if (alias === null || alias === undefined) return null;
  const trimmed = alias.trim();
  if (trimmed.length === 0 || hasControlChar(trimmed)) return null;
  return trimmed.slice(0, MAX_ALIAS_LENGTH);
}

function normalizeProjectName(name: string | undefined): string | undefined {
  if (name === undefined) return undefined;
  const trimmed = name.trim();
  if (trimmed.length === 0 || hasControlChar(trimmed)) return undefined;
  return trimmed.slice(0, MAX_PROJECT_NAME_LENGTH);
}

/**
 * Ensures `projects`, `recentProjects`, and `trustedProjects` remain mutually consistent:
 * deduplicates `projects` by `canonicalDir` and backfills entries for legacy `recentProjects`.
 */
export function normalizeShellState(state: ShellState): ShellState {
  const byDir = new Map<string, LauncherProjectEntry>();
  for (const entry of state.projects) {
    const existing = byDir.get(entry.canonicalDir);
    const normalizedName = normalizeProjectName(entry.name);
    const merged: LauncherProjectEntry =
      existing === undefined
        ? {
            canonicalDir: entry.canonicalDir,
            ...(normalizedName !== undefined && { name: normalizedName }),
            alias: normalizeAlias(entry.alias),
            pinned: entry.pinned,
            tags: normalizeTagList(entry.tags),
            lastOpenedAt: entry.lastOpenedAt,
            source: entry.source,
          }
        : {
            canonicalDir: entry.canonicalDir,
            ...((normalizedName ?? existing.name) !== undefined && {
              name: (normalizedName ?? existing.name)!,
            }),
            alias: normalizeAlias(entry.alias) ?? existing.alias,
            pinned: existing.pinned || entry.pinned,
            tags: normalizeTagList([...existing.tags, ...entry.tags]),
            lastOpenedAt:
              existing.lastOpenedAt !== null && entry.lastOpenedAt !== null
                ? Math.max(existing.lastOpenedAt, entry.lastOpenedAt)
                : (entry.lastOpenedAt ?? existing.lastOpenedAt),
            source: entry.source,
          };
    byDir.set(entry.canonicalDir, merged);
  }

  const dedupRecent: string[] = [];
  const seenRecent = new Set<string>();
  for (const dir of state.recentProjects) {
    if (seenRecent.has(dir)) continue;
    seenRecent.add(dir);
    dedupRecent.push(dir);
    if (!byDir.has(dir)) {
      byDir.set(dir, {
        canonicalDir: dir,
        alias: null,
        pinned: false,
        tags: [],
        lastOpenedAt: null,
        source: "opened",
      });
    }
  }

  const dedupTrusted = [...new Set(state.trustedProjects)];

  return {
    trustedProjects: dedupTrusted,
    recentProjects: dedupRecent.slice(0, MAX_RECENT_PROJECTS),
    windowFrames: state.windowFrames,
    projects: [...byDir.values()],
    ...(state.launcherFrame !== undefined && { launcherFrame: state.launcherFrame }),
  };
}

function readStateFromPinnedTargetSync(target: PinnedStateTarget): string | null {
  if (target.dir === null) return null;
  const res = target.dir.readRegularFileBoundedSync(target.fileName, MAX_STATE_FILE_BYTES);
  if (res.status === "missing") return null;
  if (res.status === "ok") return res.text;
  if (res.status === "unsafe") {
    throw new LauncherStateError({
      stateFile: target.resolvedPath,
      reason: "InvalidPath",
      problem: res.problem,
    });
  }
  throw new LauncherStateError({
    stateFile: target.resolvedPath,
    reason: "ReadFailed",
    problem: res.problem,
  });
}

export function readStateTextSafeSync(
  stateFile: string,
  options?: StateStorageOptions,
): string | null {
  const target = openPinnedStateTargetSync(stateFile, undefined, options);
  try {
    return readStateFromPinnedTargetSync(target);
  } finally {
    target.dir?.close();
  }
}

function decodeStrictStateFromText(stateFile: string, raw: string | null): ShellState {
  if (raw === null) return EMPTY_SHELL_STATE;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new LauncherStateError({
      stateFile,
      reason: "CorruptJson",
      problem: err instanceof Error ? err.message : String(err),
    });
  }

  const decoded = decodeShellStateStrict(parsed);
  if (Result.isFailure(decoded)) {
    throw new LauncherStateError({
      stateFile,
      reason: "InvalidSchema",
      problem: String(decoded.failure),
    });
  }
  return normalizeShellState(decoded.success);
}

/**
 * Serializes `state` and enforces the exact same `MAX_STATE_FILE_BYTES` ceiling enforced by `readLauncherState`,
 * guaranteeing write-side never persists a file that read-side would refuse.
 */
function serializeBoundedStatePayloadSync(stateFile: string, state: ShellState): Buffer {
  const payload = Buffer.from(`${JSON.stringify(state, null, 2)}\n`, "utf8");
  if (payload.byteLength > MAX_STATE_FILE_BYTES) {
    throw new LauncherStateError({
      stateFile,
      reason: "WriteFailed",
      problem: `serialized state (${payload.byteLength} bytes) exceeds ${MAX_STATE_FILE_BYTES} bytes`,
    });
  }
  return payload;
}

/** Strictly reads and validates Launcher + Shell state from the root-anchored trusted config directory. */
export const readLauncherState = Effect.fn("readLauncherState")(function* (
  stateFile: string,
  options?: StateStorageOptions,
): Effect.fn.Return<ShellState, LauncherStateError> {
  return yield* Effect.try({
    try: () => {
      const target = openPinnedStateTargetSync(stateFile, undefined, options);
      try {
        const raw = readStateFromPinnedTargetSync(target);
        return decodeStrictStateFromText(target.resolvedPath, raw);
      } finally {
        target.dir?.close();
      }
    },
    catch: (err) =>
      err instanceof LauncherStateError
        ? err
        : new LauncherStateError({
            stateFile,
            reason: "ReadFailed",
            problem: err instanceof Error ? err.message : String(err),
          }),
  });
});

/**
 * Exclusively stages a `0o600` temporary file inside the pinned parent `dirfd`, enforces `MAX_STATE_FILE_BYTES`,
 * flushes bytes (`fsyncSync`), and atomically replaces `stateFile` via `renameAtomicAt`.
 */
export function writeStateFileAtomicSync(
  stateFile: string,
  state: ShellState,
  options?: StateStorageOptions,
): void {
  const payload = serializeBoundedStatePayloadSync(stateFile, state);
  const target = openPinnedStateTargetSync(stateFile, state, {
    ...options,
    ensureParentDir: true,
  });
  try {
    if (target.dir === null) {
      throw new LauncherStateError({
        stateFile,
        reason: "WriteFailed",
        problem: "state parent directory could not be opened",
      });
    }
    target.dir.writeAtomicRegularFileSync(target.fileName, payload, 0o600);
  } catch (err) {
    if (err instanceof LauncherStateError) throw err;
    if (err instanceof PinnedDirError) {
      throw new LauncherStateError({
        stateFile,
        reason:
          err.reason === "Symlink" || err.reason === "InvalidPath" ? "InvalidPath" : "WriteFailed",
        problem: err.problem,
      });
    }
    throw new LauncherStateError({
      stateFile,
      reason: "WriteFailed",
      problem: err instanceof Error ? err.message : String(err),
    });
  } finally {
    target.dir?.close();
  }
}

/** Atomically validates and persists Launcher + Shell state outside all game project directories. */
export const writeLauncherState = Effect.fn("writeLauncherState")(function* (
  stateFile: string,
  state: ShellState,
  options?: StateStorageOptions,
): Effect.fn.Return<void, LauncherStateError> {
  const normalized = normalizeShellState(state);
  const validated = decodeShellStateStrict(normalized);
  if (Result.isFailure(validated)) {
    return yield* new LauncherStateError({
      stateFile,
      reason: "InvalidSchema",
      problem: String(validated.failure),
    });
  }

  yield* Effect.try({
    try: () => {
      writeStateFileAtomicSync(stateFile, validated.success, options);
    },
    catch: (err) =>
      err instanceof LauncherStateError
        ? err
        : new LauncherStateError({
            stateFile,
            reason: "WriteFailed",
            problem: err instanceof Error ? err.message : String(err),
          }),
  });
});

const inProcessStateLocks = new Map<string, Semaphore.Semaphore>();

function getInProcessLock(key: string): Semaphore.Semaphore {
  let sem = inProcessStateLocks.get(key);
  if (sem === undefined) {
    sem = Semaphore.makeUnsafe(1);
    inProcessStateLocks.set(key, sem);
  }
  return sem;
}

/**
 * Performs an exclusively locked read-modify-write delta update on `stateFile` inside a root-anchored `PinnedDir`:
 * - serializes in-process fibers via `Semaphore(1)` and cross-process OS instances via `flock`/`LockFileEx` (`acquireLockScoped`);
 * - re-reads the latest persisted `ShellState` from `dirfd` before applying `delta`, so updating frames/tags/pins
 *   in one OS process NEVER resurrects `trustedProjects` entries revoked concurrently by another OS process;
 * - enforces `MAX_STATE_FILE_BYTES` before committing.
 */
export const mutateLauncherStateLocked = Effect.fn("mutateLauncherStateLocked")(function* (
  stateFile: string,
  delta: (diskState: ShellState) => ShellState,
  options?: MutateLauncherStateOptions,
): Effect.fn.Return<ShellState, LauncherStateError, Scope.Scope> {
  const target = yield* Effect.acquireRelease(
    Effect.try({
      try: () =>
        openPinnedStateTargetSync(stateFile, undefined, {
          ...options,
          ensureParentDir: true,
        }),
      catch: (err) =>
        err instanceof LauncherStateError
          ? err
          : new LauncherStateError({
              stateFile,
              reason: "InvalidPath",
              problem: err instanceof Error ? err.message : String(err),
            }),
    }),
    (opened) => Effect.sync(() => opened.dir?.close()),
  );

  if (target.dir === null) {
    return yield* new LauncherStateError({
      stateFile,
      reason: "WriteFailed",
      problem: "state parent directory could not be opened",
    });
  }
  const pinnedDir = target.dir;
  const sem = getInProcessLock(`local:${pinnedDir.dev}:${pinnedDir.ino}:${target.fileName}`);

  return yield* sem.withPermits(1)(
    Effect.scoped(
      Effect.gen(function* () {
        yield* pinnedDir.acquireLockScoped(`${target.fileName}.lock`, STATE_LOCK_TIMEOUT_MS).pipe(
          Effect.mapError(
            (err) =>
              new LauncherStateError({
                stateFile: target.resolvedPath,
                reason: "LockFailed",
                problem: err.message,
              }),
          ),
        );

        const diskState = yield* Effect.try({
          try: () => {
            const raw = readStateFromPinnedTargetSync(target);
            return decodeStrictStateFromText(target.resolvedPath, raw);
          },
          catch: (err) =>
            err instanceof LauncherStateError
              ? err
              : new LauncherStateError({
                  stateFile: target.resolvedPath,
                  reason: "ReadFailed",
                  problem: err instanceof Error ? err.message : String(err),
                }),
        });

        const next = normalizeShellState(delta(diskState));
        const validated = decodeShellStateStrict(next);
        if (Result.isFailure(validated)) {
          return yield* new LauncherStateError({
            stateFile: target.resolvedPath,
            reason: "InvalidSchema",
            problem: String(validated.failure),
          });
        }

        const payload = yield* Effect.try({
          try: () => {
            assertNotInsideAnyProject(stateFile, target.resolvedPath, validated.success);
            return serializeBoundedStatePayloadSync(target.resolvedPath, validated.success);
          },
          catch: (err) =>
            err instanceof LauncherStateError
              ? err
              : new LauncherStateError({
                  stateFile: target.resolvedPath,
                  reason: "WriteFailed",
                  problem: err instanceof Error ? err.message : String(err),
                }),
        });

        // Once `state.json.lock` is held and `payload` is validated, execute `beforeCommit` ->
        // `writeAtomicRegularFileSync` -> `onCommitted` uninterruptibly so Fiber interruption cannot
        // split in-lock publish from state file replacement.
        yield* Effect.uninterruptible(
          Effect.gen(function* () {
            if (options?.beforeCommit !== undefined) {
              const maybeAsync = yield* Effect.try({
                try: () => options.beforeCommit!(validated.success),
                catch: (err) =>
                  err instanceof LauncherStateError
                    ? err
                    : new LauncherStateError({
                        stateFile: target.resolvedPath,
                        reason: "AbortedBeforeCommit",
                        problem: err instanceof Error ? err.message : String(err),
                      }),
              });
              if (maybeAsync instanceof Promise) {
                yield* Effect.tryPromise({
                  try: () => maybeAsync,
                  catch: (err) =>
                    err instanceof LauncherStateError
                      ? err
                      : new LauncherStateError({
                          stateFile: target.resolvedPath,
                          reason: "AbortedBeforeCommit",
                          problem: err instanceof Error ? err.message : String(err),
                        }),
                });
              }
            }

            yield* Effect.try({
              try: () => {
                pinnedDir.writeAtomicRegularFileSync(target.fileName, payload, 0o600);
                options?.onCommitted?.(validated.success);
              },
              catch: (err) =>
                err instanceof LauncherStateError
                  ? err
                  : err instanceof PinnedDirError
                    ? new LauncherStateError({
                        stateFile: target.resolvedPath,
                        reason:
                          err.reason === "Symlink" || err.reason === "InvalidPath"
                            ? "InvalidPath"
                            : "WriteFailed",
                        problem: err.problem,
                      })
                    : new LauncherStateError({
                        stateFile: target.resolvedPath,
                        reason: "WriteFailed",
                        problem: err instanceof Error ? err.message : String(err),
                      }),
            });
          }),
        );

        return validated.success;
      }),
    ).pipe(
      Effect.catchDefect((defect) =>
        defect instanceof LeaseError
          ? Effect.fail(
              new LauncherStateError({
                stateFile: target.resolvedPath,
                reason: "LockFailed",
                problem: defect.message,
              }),
            )
          : Effect.die(defect),
      ),
    ),
  );
}, Effect.scoped);

export interface UpsertLauncherProjectInput {
  readonly canonicalDir: string;
  readonly name?: string | undefined;
  readonly alias?: string | null | undefined;
  readonly pinned?: boolean | undefined;
  readonly tags?: readonly string[] | undefined;
  readonly lastOpenedAt?: number | null | undefined;
  readonly source?: ProjectSource | undefined;
  readonly touchRecent?: boolean | undefined;
}

export function upsertLauncherProject(
  state: ShellState,
  input: UpsertLauncherProjectInput,
): ShellState {
  const base = normalizeShellState(state);
  const existing = base.projects.find((item) => item.canonicalDir === input.canonicalDir);
  const nextName = normalizeProjectName(input.name) ?? existing?.name;
  const nextEntry: LauncherProjectEntry = {
    canonicalDir: input.canonicalDir,
    ...(nextName !== undefined && { name: nextName }),
    alias: input.alias !== undefined ? normalizeAlias(input.alias) : (existing?.alias ?? null),
    pinned: input.pinned ?? existing?.pinned ?? false,
    tags: input.tags !== undefined ? normalizeTagList(input.tags) : (existing?.tags ?? []),
    lastOpenedAt:
      input.lastOpenedAt !== undefined ? input.lastOpenedAt : (existing?.lastOpenedAt ?? null),
    source: existing?.source ?? input.source ?? "opened",
  };

  const nextProjects =
    existing === undefined
      ? [nextEntry, ...base.projects]
      : base.projects.map((item) => (item.canonicalDir === input.canonicalDir ? nextEntry : item));

  const nextRecent = input.touchRecent
    ? [
        input.canonicalDir,
        ...base.recentProjects.filter((item) => item !== input.canonicalDir),
      ].slice(0, MAX_RECENT_PROJECTS)
    : base.recentProjects;

  return {
    ...base,
    projects: nextProjects,
    recentProjects: nextRecent,
  };
}

function ensureKnownEntry(state: ShellState, canonicalDir: string): ShellState | null {
  const base = normalizeShellState(state);
  if (base.projects.some((item) => item.canonicalDir === canonicalDir)) return base;
  if (base.trustedProjects.includes(canonicalDir)) {
    return upsertLauncherProject(base, { canonicalDir, source: "opened" });
  }
  return null;
}

export function togglePinProject(state: ShellState, canonicalDir: string): ShellState {
  const base = ensureKnownEntry(state, canonicalDir);
  if (base === null) return state;
  return {
    ...base,
    projects: base.projects.map((item) =>
      item.canonicalDir === canonicalDir ? { ...item, pinned: !item.pinned } : item,
    ),
  };
}

export function setProjectTags(
  state: ShellState,
  canonicalDir: string,
  tags: readonly string[],
): ShellState {
  const base = ensureKnownEntry(state, canonicalDir);
  if (base === null) return state;
  const normalizedTags = normalizeTagList(tags);
  return {
    ...base,
    projects: base.projects.map((item) =>
      item.canonicalDir === canonicalDir ? { ...item, tags: normalizedTags } : item,
    ),
  };
}

export function setProjectAlias(
  state: ShellState,
  canonicalDir: string,
  alias: string | null | undefined,
): ShellState {
  const base = ensureKnownEntry(state, canonicalDir);
  if (base === null) return state;
  const normalizedAlias = normalizeAlias(alias);
  return {
    ...base,
    projects: base.projects.map((item) =>
      item.canonicalDir === canonicalDir ? { ...item, alias: normalizedAlias } : item,
    ),
  };
}

/** Removes a project from Launcher & recent lists ONLY; never deletes files on disk. */
export function removeRecentProject(state: ShellState, canonicalDir: string): ShellState {
  const base = normalizeShellState(state);
  return {
    ...base,
    recentProjects: base.recentProjects.filter((item) => item !== canonicalDir),
    projects: base.projects.filter((item) => item.canonicalDir !== canonicalDir),
  };
}

/** Revokes trust for `canonicalDir` so the next open must pass through the native trust prompt again. */
export function revokeTrustedProject(state: ShellState, canonicalDir: string): ShellState {
  const base = normalizeShellState(state);
  if (!base.trustedProjects.includes(canonicalDir)) return base;
  return {
    ...base,
    trustedProjects: base.trustedProjects.filter((item) => item !== canonicalDir),
  };
}

/**
 * Rebinds a missing project entry to a newly located canonical directory.
 * Preserves pin, alias, tags, and open history while deliberately requiring fresh trust
 * if `newCanonicalDir` was not already trusted.
 */
export function rebindProjectDirectory(
  state: ShellState,
  oldCanonicalDir: string,
  newCanonicalDir: string,
  nextName?: string | undefined,
): ShellState {
  const base = normalizeShellState(state);
  const oldEntry = base.projects.find((item) => item.canonicalDir === oldCanonicalDir);
  if (oldEntry === undefined && !base.recentProjects.includes(oldCanonicalDir)) return base;

  const targetExisting = base.projects.find((item) => item.canonicalDir === newCanonicalDir);
  const resolvedName = normalizeProjectName(nextName) ?? targetExisting?.name ?? oldEntry?.name;
  const reboundEntry: LauncherProjectEntry = {
    canonicalDir: newCanonicalDir,
    ...(resolvedName !== undefined && { name: resolvedName }),
    alias: targetExisting?.alias ?? oldEntry?.alias ?? null,
    pinned: Boolean(targetExisting?.pinned || oldEntry?.pinned),
    tags: normalizeTagList([...(oldEntry?.tags ?? []), ...(targetExisting?.tags ?? [])]),
    lastOpenedAt:
      oldEntry?.lastOpenedAt !== undefined && oldEntry.lastOpenedAt !== null
        ? targetExisting?.lastOpenedAt !== undefined && targetExisting.lastOpenedAt !== null
          ? Math.max(oldEntry.lastOpenedAt, targetExisting.lastOpenedAt)
          : oldEntry.lastOpenedAt
        : (targetExisting?.lastOpenedAt ?? null),
    source: targetExisting?.source ?? oldEntry?.source ?? "imported",
  };

  const nextProjects: LauncherProjectEntry[] = [];
  let inserted = false;
  for (const item of base.projects) {
    if (item.canonicalDir === oldCanonicalDir || item.canonicalDir === newCanonicalDir) {
      if (!inserted) {
        nextProjects.push(reboundEntry);
        inserted = true;
      }
      continue;
    }
    nextProjects.push(item);
  }
  if (!inserted) nextProjects.unshift(reboundEntry);

  const nextRecent = normalizeRecentAfterRebind(
    base.recentProjects,
    oldCanonicalDir,
    newCanonicalDir,
  );

  const nextFrames = { ...base.windowFrames };
  const oldFrame = nextFrames[oldCanonicalDir];
  if (oldFrame !== undefined) {
    delete nextFrames[oldCanonicalDir];
    if (nextFrames[newCanonicalDir] === undefined) {
      nextFrames[newCanonicalDir] = oldFrame;
    }
  }

  return {
    ...base,
    trustedProjects:
      oldCanonicalDir === newCanonicalDir
        ? base.trustedProjects
        : base.trustedProjects.filter((dir) => dir !== oldCanonicalDir),
    recentProjects: nextRecent,
    windowFrames: nextFrames,
    projects: nextProjects,
  };
}

function normalizeRecentAfterRebind(
  recent: readonly string[],
  oldDir: string,
  newDir: string,
): readonly string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of recent) {
    const mapped = item === oldDir ? newDir : item;
    if (seen.has(mapped)) continue;
    seen.add(mapped);
    out.push(mapped);
  }
  return out.slice(0, MAX_RECENT_PROJECTS);
}

export function withLauncherFrame(state: ShellState, frame: Frame): ShellState {
  if (
    typeof frame.x !== "number" ||
    typeof frame.y !== "number" ||
    !Number.isFinite(frame.x) ||
    !Number.isFinite(frame.y) ||
    !Number.isFinite(frame.width) ||
    !Number.isFinite(frame.height) ||
    frame.width < MIN_WINDOW_WIDTH ||
    frame.height < MIN_WINDOW_HEIGHT
  ) {
    return state;
  }
  return {
    ...state,
    launcherFrame: {
      x: Math.round(frame.x),
      y: Math.round(frame.y),
      width: Math.round(frame.width),
      height: Math.round(frame.height),
    },
  };
}

function defaultInspectProjectDir(dir: string): ProjectDiskInspection {
  if (dir.length === 0 || dir.includes("\0")) {
    return { directoryExists: false, hasConfig: false };
  }
  let pinned: PinnedDir | undefined;
  try {
    pinned = openAnchoredDirectorySync(dir, {
      mode: "strict-ancestors",
      rejectLeafSymlink: true,
    });
    return {
      directoryExists: true,
      hasConfig: pinned.entryKind("takten.json") === "file",
    };
  } catch (err) {
    if (!(err instanceof PinnedDirError) || err.reason === "IoError") {
      throw err;
    }
    return { directoryExists: false, hasConfig: false };
  } finally {
    pinned?.close();
  }
}

export function inspectProjectHealth(
  canonicalDir: string,
  inspect: (dir: string) => ProjectDiskInspection = defaultInspectProjectDir,
): ProjectHealth {
  const probe = inspect(canonicalDir);
  if (!probe.directoryExists) return "directory_missing";
  if (!probe.hasConfig) return "config_missing";
  return "ok";
}

/**
 * Batch-checks every registered project in `state` for directory existence and a regular-file `takten.json`
 * without executing or importing any project code or blocking on FIFOs.
 */
export function detectMissingProjects(
  state: ShellState,
  inspect: (dir: string) => ProjectDiskInspection = defaultInspectProjectDir,
): readonly MissingProjectInfo[] {
  const base = normalizeShellState(state);
  const missing: MissingProjectInfo[] = [];
  for (const project of base.projects) {
    const health = inspectProjectHealth(project.canonicalDir, inspect);
    if (health !== "ok") {
      missing.push({ canonicalDir: project.canonicalDir, reason: health });
    }
  }
  return missing;
}
