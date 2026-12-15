import { basename } from "node:path";
import { parseJsonc } from "@takten/tools-host";
import { Cause, Effect, Exit, Schema, Scope } from "effect";

import { MAX_PROJECT_NAME_LENGTH } from "./launcherState";
import {
  openAnchoredDirectoryScoped,
  openAnchoredDirectorySync,
  PinnedDirError,
  type PinnedDir,
  type PinnedDirStream,
} from "./pinnedDir";

export const MAX_TAKTEN_CONFIG_BYTES = 64 * 1024;
export const DEFAULT_SCAN_MAX_DEPTH = 4;
export const DEFAULT_SCAN_MAX_ENTRIES = 2_500;
export const DEFAULT_SCAN_MAX_PROJECTS = 250;

const IGNORED_DIRECTORY_NAMES = new Set([
  ".git",
  ".hg",
  ".svn",
  ".takten",
  ".turbo",
  ".next",
  ".cache",
  "node_modules",
  "dist",
  "build",
  "out",
  "coverage",
  "target",
  "vendor",
]);

export function isIgnoredScanDirectory(entryName: string): boolean {
  if (entryName.length === 0 || entryName === "." || entryName === "..") return true;
  if (entryName.startsWith(".")) return true;
  return IGNORED_DIRECTORY_NAMES.has(entryName.toLowerCase());
}

export type SafeProjectMetadata =
  | { readonly status: "ok"; readonly name: string }
  | { readonly status: "missing_directory" }
  | { readonly status: "missing_config" }
  | {
      readonly status: "invalid_config";
      readonly name: string;
      readonly problem: string;
      readonly unsafeTarget?: boolean;
      readonly ioError?: boolean;
      readonly ioStage?: "identity" | "manifest";
    };

function sanitizeDisplayName(raw: string, fallback: string): string {
  let cleaned = "";
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) continue;
    cleaned += raw[i];
  }
  const trimmed = cleaned.trim().slice(0, MAX_PROJECT_NAME_LENGTH);
  return trimmed.length > 0 ? trimmed : fallback;
}

export interface ReadSafeMetadataOptions {
  readonly maxBytes?: number | undefined;
  readonly requiredRoot?: string | undefined;
}

/**
 * Inspects `takten.json` directly inside an already-open kernel-pinned `PinnedDir` (`openat(dir.fd, "takten.json", O_RDONLY | O_NOFOLLOW | O_NONBLOCK)` + `fstat`).
 * Zero string path lookups, zero symlink following, zero blocking on FIFOs, and zero code execution.
 */
export function readSafeProjectMetadataFromPinnedDir(
  dir: PinnedDir,
  maxBytes = MAX_TAKTEN_CONFIG_BYTES,
): SafeProjectMetadata {
  const fallbackName = basename(dir.path) || dir.path;
  try {
    if (!dir.verifyAlive()) {
      return { status: "missing_directory" };
    }
  } catch (err) {
    return {
      status: "invalid_config",
      name: fallbackName,
      problem:
        err instanceof PinnedDirError
          ? err.problem
          : err instanceof Error
            ? err.message
            : String(err),
      ioError: true,
      ioStage: "identity",
    };
  }

  let fileRead: ReturnType<PinnedDir["readRegularFileBoundedSync"]>;
  try {
    fileRead = dir.readRegularFileBoundedSync("takten.json", maxBytes);
  } catch (err) {
    return {
      status: "invalid_config",
      name: fallbackName,
      problem:
        err instanceof PinnedDirError
          ? err.problem
          : err instanceof Error
            ? err.message
            : String(err),
      ioError: true,
      ioStage: "manifest",
    };
  }

  if (fileRead.status === "missing") {
    return { status: "missing_config" };
  }
  if (fileRead.status === "io_error" && fileRead.directoryChanged) {
    return { status: "missing_directory" };
  }
  if (fileRead.status === "unsafe") {
    return {
      status: "invalid_config",
      name: fallbackName,
      problem: fileRead.problem,
      unsafeTarget: true,
    };
  }
  if (fileRead.status === "too_large") {
    return {
      status: "invalid_config",
      name: fallbackName,
      problem: fileRead.problem,
    };
  }
  if (fileRead.status === "io_error") {
    return {
      status: "invalid_config",
      name: fallbackName,
      problem: fileRead.problem,
      ...(fileRead.permissionDenied !== true && { ioError: true, ioStage: "manifest" as const }),
    };
  }

  let parsed: unknown;
  try {
    parsed = parseJsonc(fileRead.text);
  } catch (error) {
    return {
      status: "invalid_config",
      name: fallbackName,
      problem: `invalid JSON in takten.json: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {
      status: "invalid_config",
      name: fallbackName,
      problem: "takten.json root must be a JSON object",
    };
  }

  const rawName = (parsed as { readonly name?: unknown }).name;
  if (typeof rawName !== "string" || rawName.trim().length === 0) {
    return {
      status: "invalid_config",
      name: fallbackName,
      problem: 'takten.json must define a non-empty string "name"',
    };
  }

  return {
    status: "ok",
    name: sanitizeDisplayName(rawName, fallbackName),
  };
}

/**
 * Non-blocking, `dirfd`-anchored check for whether `<canonicalProjectDir>/takten.json` is a regular file.
 */
export function hasSafeRegularTaktenConfig(canonicalProjectDir: string): boolean {
  let pinned: PinnedDir | undefined;
  try {
    pinned = openAnchoredDirectorySync(canonicalProjectDir, {
      mode: "strict-ancestors",
      rejectLeafSymlink: true,
    });
    return pinned.entryKind("takten.json") === "file";
  } catch (err) {
    if (!(err instanceof PinnedDirError) || err.reason === "IoError") {
      throw err;
    }
    return false;
  } finally {
    pinned?.close();
  }
}

/**
 * Safely inspects `<canonicalProjectDir>/takten.json` by anchoring the directory chain from `/`
 * without following symlinks and reading `"takten.json"` relative to the pinned `dirfd`.
 */
export function readSafeProjectMetadata(
  canonicalProjectDir: string,
  maxBytesOrOptions: number | ReadSafeMetadataOptions = MAX_TAKTEN_CONFIG_BYTES,
): SafeProjectMetadata {
  const maxBytes =
    typeof maxBytesOrOptions === "number"
      ? maxBytesOrOptions
      : (maxBytesOrOptions.maxBytes ?? MAX_TAKTEN_CONFIG_BYTES);
  const requiredRoot =
    typeof maxBytesOrOptions === "number" ? undefined : maxBytesOrOptions.requiredRoot;
  const fallbackName = basename(canonicalProjectDir) || canonicalProjectDir;

  let pinned: PinnedDir | undefined;
  try {
    pinned = openAnchoredDirectorySync(canonicalProjectDir, {
      mode: "strict-ancestors",
      rejectLeafSymlink: true,
      ...(requiredRoot !== undefined && { boundaryRoot: requiredRoot }),
    });
    return readSafeProjectMetadataFromPinnedDir(pinned, maxBytes);
  } catch (err) {
    if (err instanceof PinnedDirError) {
      if (err.reason === "EscapedBoundary") {
        return {
          status: "invalid_config",
          name: fallbackName,
          problem: "project directory escapes allowed workspace root",
          unsafeTarget: true,
        };
      }
      if (err.reason === "Symlink") {
        return {
          status: "invalid_config",
          name: fallbackName,
          problem: err.problem,
          unsafeTarget: true,
        };
      }
      if (err.reason === "IoError") {
        return {
          status: "invalid_config",
          name: fallbackName,
          problem: err.problem,
          ioError: true,
          ioStage: "identity",
        };
      }
    }
    return { status: "missing_directory" };
  } finally {
    pinned?.close();
  }
}

export class WorkspaceScanError extends Schema.TaggedError<WorkspaceScanError>()(
  "WorkspaceScanError",
  {
    rootDir: Schema.String,
    problem: Schema.String,
  },
) {
  override get message(): string {
    return `workspace scan failed for ${this.rootDir}: ${this.problem}`;
  }
}

export interface DiscoveredProject {
  readonly canonicalDir: string;
  readonly name: string;
  readonly metadataStatus: "ok" | "invalid";
  readonly metadataProblem?: string;
}

export type ScanTruncationReason = "none" | "max_entries" | "max_projects";

export interface WorkspaceScanResult {
  readonly scannedRoot: string;
  readonly projects: readonly DiscoveredProject[];
  readonly entriesVisited: number;
  readonly truncated: boolean;
  readonly truncationReason: ScanTruncationReason;
}

export interface ScanWorkspaceOptions {
  readonly maxDepth?: number | undefined;
  readonly maxEntries?: number | undefined;
  readonly maxProjects?: number | undefined;
  readonly maxConfigBytes?: number | undefined;
  /** Optional Effect hook run per visited directory entry (used to test mid-scan Fiber interruption). */
  readonly onVisitEntry?: Effect.Effect<void> | undefined;
}

type ScannedDirInspection =
  | { readonly kind: "project"; readonly project: DiscoveredProject }
  | { readonly kind: "none" }
  | {
      readonly kind: "io_error";
      readonly stage: "identity" | "manifest";
      readonly problem: string;
    };

function inspectScannedDirProject(dir: PinnedDir, maxConfigBytes: number): ScannedDirInspection {
  const meta = readSafeProjectMetadataFromPinnedDir(dir, maxConfigBytes);
  if (meta.status === "missing_directory" || meta.status === "missing_config") {
    return { kind: "none" };
  }
  if (meta.status === "invalid_config") {
    if (meta.unsafeTarget) return { kind: "none" };
    if (meta.ioError) {
      return {
        kind: "io_error",
        stage: meta.ioStage ?? "manifest",
        problem: meta.problem,
      };
    }
    return {
      kind: "project",
      project: {
        canonicalDir: dir.path,
        name: meta.name,
        metadataStatus: "invalid",
        metadataProblem: meta.problem,
      },
    };
  }
  return {
    kind: "project",
    project: {
      canonicalDir: dir.path,
      name: meta.name,
      metadataStatus: "ok",
    },
  };
}

interface ScanFrame {
  readonly scope: Scope.Closeable;
  readonly dir: PinnedDir;
  readonly stream: PinnedDirStream;
  readonly depth: number;
}

/**
 * Traverses an already-open kernel-pinned `rootPinned` directory using `dirfd`-relative `openat` (`O_DIRECTORY | O_NOFOLLOW`)
 * and `Effect.acquireRelease` child `Scope`s:
 * - queued/active frames hold open `PinnedDir` descriptors, NEVER re-resolving mutable path strings;
 * - every descriptor and `fdopendir` cursor is registered in `Effect.Scope`, so `Fiber.interrupt` releases 100% of handles.
 */
export const scanPinnedWorkspaceDirectory = Effect.fn("scanPinnedWorkspaceDirectory")(function* (
  rootPinned: PinnedDir,
  options: ScanWorkspaceOptions = {},
): Effect.fn.Return<WorkspaceScanResult, WorkspaceScanError, Scope.Scope> {
  const rootAlive = yield* Effect.try({
    try: () => rootPinned.verifyAlive(),
    catch: (err) =>
      new WorkspaceScanError({
        rootDir: rootPinned.path,
        problem: `directory identity probe failed at ${rootPinned.path}: ${
          err instanceof PinnedDirError
            ? err.problem
            : err instanceof Error
              ? err.message
              : String(err)
        }`,
      }),
  });
  if (!rootAlive) {
    return yield* new WorkspaceScanError({
      rootDir: rootPinned.path,
      problem: "pinned workspace root directory is no longer valid",
    });
  }

  const maxDepth = Math.max(0, options.maxDepth ?? DEFAULT_SCAN_MAX_DEPTH);
  const maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_SCAN_MAX_ENTRIES);
  const maxProjects = Math.max(1, options.maxProjects ?? DEFAULT_SCAN_MAX_PROJECTS);
  const maxConfigBytes = options.maxConfigBytes ?? MAX_TAKTEN_CONFIG_BYTES;

  const rootInspection = inspectScannedDirProject(rootPinned, maxConfigBytes);
  if (rootInspection.kind === "io_error") {
    const label =
      rootInspection.stage === "identity" ? "directory identity probe" : "project manifest I/O";
    return yield* new WorkspaceScanError({
      rootDir: rootPinned.path,
      problem: `${label} failed at ${rootPinned.path}: ${rootInspection.problem}`,
    });
  }
  if (rootInspection.kind === "project") {
    return {
      scannedRoot: rootPinned.path,
      projects: [rootInspection.project],
      entriesVisited: 1,
      truncated: false,
      truncationReason: "none",
    };
  }

  if (maxDepth === 0) {
    return {
      scannedRoot: rootPinned.path,
      projects: [],
      entriesVisited: 0,
      truncated: false,
      truncationReason: "none",
    };
  }

  const scanScope = yield* Effect.scope;
  const visitedInodes = new Set<string>([`${rootPinned.dev}:${rootPinned.ino}`]);
  const projects: DiscoveredProject[] = [];
  let entriesVisited = 0;
  let truncationReason: ScanTruncationReason = "none";

  const rootFrameScope = yield* Scope.fork(scanScope);
  const rootStream = yield* rootPinned.openStreamScoped().pipe(
    Scope.provide(rootFrameScope),
    Effect.mapError(
      (err) => new WorkspaceScanError({ rootDir: rootPinned.path, problem: err.problem }),
    ),
  );

  const stack: ScanFrame[] = [
    {
      scope: rootFrameScope,
      dir: rootPinned,
      stream: rootStream,
      depth: 0,
    },
  ];

  const closeAllOpenFrames = Effect.fnUntraced(function* () {
    while (stack.length > 0) {
      const remaining = stack.pop()!;
      yield* Scope.close(remaining.scope, Exit.void);
    }
  });

  while (stack.length > 0) {
    const top = stack[stack.length - 1]!;
    const nextEntryExit = yield* Effect.exit(top.stream.next);
    if (Exit.isFailure(nextEntryExit)) {
      stack.pop();
      yield* Scope.close(top.scope, nextEntryExit);
      yield* closeAllOpenFrames();
      if (Cause.hasInterruptsOnly(nextEntryExit.cause)) {
        return yield* Effect.interrupt;
      }
      const squashed = Cause.squash(nextEntryExit.cause);
      const problem =
        squashed instanceof PinnedDirError
          ? squashed.problem
          : squashed instanceof Error
            ? squashed.message
            : String(squashed);
      return yield* new WorkspaceScanError({
        rootDir: rootPinned.path,
        problem: `directory enumeration failed at ${top.dir.path}: ${problem}`,
      });
    }
    if (nextEntryExit.value === null) {
      stack.pop();
      yield* Scope.close(top.scope, Exit.void);
      continue;
    }

    const entryName = nextEntryExit.value;
    entriesVisited++;
    if (options.onVisitEntry !== undefined) {
      yield* options.onVisitEntry;
    } else if (entriesVisited % 64 === 0) {
      yield* Effect.yieldNow;
    }

    if (entriesVisited > maxEntries) {
      truncationReason = "max_entries";
      break;
    }

    if (isIgnoredScanDirectory(entryName)) continue;

    const childScope = yield* Scope.fork(scanScope);
    const childDirExit = yield* Effect.exit(
      Scope.provide(top.dir.tryOpenSubdirScoped(entryName), childScope),
    );
    if (Exit.isFailure(childDirExit)) {
      yield* Scope.close(childScope, childDirExit);
      yield* closeAllOpenFrames();
      if (Cause.hasInterruptsOnly(childDirExit.cause)) {
        return yield* Effect.interrupt;
      }
      const squashed = Cause.squash(childDirExit.cause);
      const targetPath =
        squashed instanceof PinnedDirError ? squashed.path : `${top.dir.path}/${entryName}`;
      const problem =
        squashed instanceof PinnedDirError
          ? squashed.problem
          : squashed instanceof Error
            ? squashed.message
            : String(squashed);
      return yield* new WorkspaceScanError({
        rootDir: rootPinned.path,
        problem: `subdirectory open failed at ${targetPath}: ${problem}`,
      });
    }
    const childDir = childDirExit.value;
    if (childDir === null) {
      yield* Scope.close(childScope, Exit.void);
      continue;
    }

    const inodeKey = `${childDir.dev}:${childDir.ino}`;
    if (visitedInodes.has(inodeKey)) {
      yield* Scope.close(childScope, Exit.void);
      continue;
    }
    visitedInodes.add(inodeKey);

    const childInspection = inspectScannedDirProject(childDir, maxConfigBytes);
    if (childInspection.kind === "io_error") {
      yield* Scope.close(childScope, Exit.void);
      yield* closeAllOpenFrames();
      const label =
        childInspection.stage === "identity" ? "directory identity probe" : "project manifest I/O";
      return yield* new WorkspaceScanError({
        rootDir: rootPinned.path,
        problem: `${label} failed at ${childDir.path}: ${childInspection.problem}`,
      });
    }
    if (childInspection.kind === "project") {
      projects.push(childInspection.project);
      yield* Scope.close(childScope, Exit.void);
      if (projects.length >= maxProjects) {
        truncationReason = "max_projects";
        break;
      }
      continue;
    }

    if (top.depth + 1 < maxDepth) {
      const childStreamExit = yield* Effect.exit(
        Scope.provide(childDir.openStreamScoped(), childScope),
      );
      if (Exit.isSuccess(childStreamExit)) {
        stack.push({
          scope: childScope,
          dir: childDir,
          stream: childStreamExit.value,
          depth: top.depth + 1,
        });
        continue;
      }
      yield* Scope.close(childScope, childStreamExit);
      if (Cause.hasInterruptsOnly(childStreamExit.cause)) {
        yield* closeAllOpenFrames();
        return yield* Effect.interrupt;
      }
      const squashed = Cause.squash(childStreamExit.cause);
      const code = (squashed as NodeJS.ErrnoException)?.code;
      const isBenignSubdirSkip =
        (squashed instanceof PinnedDirError &&
          (squashed.reason === "Missing" || squashed.reason === "PermissionDenied")) ||
        code === "ENOENT" ||
        code === "EACCES" ||
        code === "EPERM";
      if (!isBenignSubdirSkip) {
        yield* closeAllOpenFrames();
        const problem =
          squashed instanceof PinnedDirError
            ? squashed.problem
            : squashed instanceof Error
              ? squashed.message
              : String(squashed);
        return yield* new WorkspaceScanError({
          rootDir: rootPinned.path,
          problem: `subdirectory stream open failed at ${childDir.path}: ${problem}`,
        });
      }
      continue;
    }

    yield* Scope.close(childScope, Exit.void);
  }

  // Close any remaining active frame scopes cleanly on normal truncation exit (interruption is handled by `scanScope`).
  yield* closeAllOpenFrames();

  projects.sort((a, b) =>
    a.canonicalDir < b.canonicalDir ? -1 : a.canonicalDir > b.canonicalDir ? 1 : 0,
  );

  return {
    scannedRoot: rootPinned.path,
    projects,
    entriesVisited: Math.min(entriesVisited, maxEntries),
    truncated: truncationReason !== "none",
    truncationReason,
  };
}, Effect.scoped);

/**
 * Anchors `rootDir` into a `Scope`-managed `PinnedDir` (`dirfd`) and traverses it strictly via relative `openat` descriptors.
 */
export const scanWorkspaceDirectory = Effect.fn("scanWorkspaceDirectory")(function* (
  rootDir: string,
  options: ScanWorkspaceOptions = {},
): Effect.fn.Return<WorkspaceScanResult, WorkspaceScanError, Scope.Scope> {
  if (rootDir.trim().length === 0 || rootDir.includes("\0")) {
    return yield* new WorkspaceScanError({
      rootDir,
      problem: "directory path must be non-empty without NUL",
    });
  }

  const rootPinned = yield* openAnchoredDirectoryScoped(rootDir, {
    mode: "canonical-target",
  }).pipe(
    Effect.mapError(
      (err) =>
        new WorkspaceScanError({
          rootDir,
          problem: err.problem,
        }),
    ),
  );

  return yield* scanPinnedWorkspaceDirectory(rootPinned, options);
}, Effect.scoped);
