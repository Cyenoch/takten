import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  writeSync,
  type BigIntStats,
} from "node:fs";
import { opendir } from "node:fs/promises";
import { join, posix, resolve, win32 } from "node:path";
import { LeaseError, tryAcquireLease } from "@takten/tools-host/lease";
import { Effect, Schema, Scope } from "effect";

const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = fsConstants.O_NONBLOCK ?? 0;
const O_CLOEXEC = (fsConstants as Record<string, number>).O_CLOEXEC ?? 0;
const READ_FILE_FLAGS = fsConstants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC;
const CREATE_TMP_FLAGS =
  fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW | O_CLOEXEC;

export type PinnedDirErrorReason =
  | "InvalidPath"
  | "Missing"
  | "AlreadyExists"
  | "Symlink"
  | "NotDirectory"
  | "PermissionDenied"
  | "UntrustedPermissions"
  | "EscapedBoundary"
  | "IoError";

export class PinnedDirError extends Schema.TaggedError<PinnedDirError>()("PinnedDirError", {
  path: Schema.String,
  reason: Schema.Literals([
    "InvalidPath",
    "Missing",
    "AlreadyExists",
    "Symlink",
    "NotDirectory",
    "PermissionDenied",
    "UntrustedPermissions",
    "EscapedBoundary",
    "IoError",
  ]),
  problem: Schema.String,
}) {
  override get message(): string {
    return `pinned directory error (${this.reason}) at ${this.path}: ${this.problem}`;
  }
}

export type RegularFileReadResult =
  | { readonly status: "ok"; readonly text: string }
  | { readonly status: "missing" }
  | { readonly status: "unsafe"; readonly problem: string }
  | { readonly status: "too_large"; readonly problem: string }
  | {
      readonly status: "io_error";
      readonly problem: string;
      readonly permissionDenied?: boolean;
      readonly directoryChanged?: boolean;
    };

export interface PinnedDirStream {
  readonly next: Effect.Effect<string | null, PinnedDirError>;
}

export interface PinnedDir {
  readonly path: string;
  readonly dev: bigint;
  readonly ino: bigint;
  isClosed(): boolean;
  close(): void;
  verifyAlive(): boolean;
  entryKind(name: string): "missing" | "symlink" | "dir" | "file" | "other";
  openStreamScoped(): Effect.Effect<PinnedDirStream, PinnedDirError, Scope.Scope>;
  tryOpenSubdirScoped(name: string): Effect.Effect<PinnedDir | null, PinnedDirError, Scope.Scope>;
  readRegularFileBoundedSync(name: string, maxBytes: number): RegularFileReadResult;
  writeAtomicRegularFileSync(targetName: string, bytes: Uint8Array, mode?: number): void;
  acquireLockScoped(
    lockFileName: string,
    timeoutMs: number,
  ): Effect.Effect<void, LeaseError, Scope.Scope>;
}

export function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function isSingleSegment(
  name: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (
    name.length === 0 ||
    name === "." ||
    name === ".." ||
    name.includes("/") ||
    name.includes("\0")
  ) {
    return false;
  }
  if (platform === "win32") {
    return !name.includes("\\") && !name.includes(":");
  }
  return true;
}

function errnoCodeOf(err: unknown): string | undefined {
  return err !== null && typeof err === "object" ? (err as NodeJS.ErrnoException).code : undefined;
}

function mapErrnoToReason(code: string | undefined): PinnedDirErrorReason {
  switch (code) {
    case "ENOENT":
      return "Missing";
    case "ENOTDIR":
      return "NotDirectory";
    case "ELOOP":
      return "Symlink";
    case "EACCES":
    case "EPERM":
      return "PermissionDenied";
    case "EINVAL":
    case "ENAMETOOLONG":
      return "InvalidPath";
    case "EEXIST":
      return "AlreadyExists";
    default:
      return "IoError";
  }
}

function toPinnedError(
  targetPath: string,
  err: unknown,
  fallbackReason?: PinnedDirErrorReason,
): PinnedDirError {
  if (err instanceof PinnedDirError) return err;
  return new PinnedDirError({
    path: targetPath,
    reason: fallbackReason ?? mapErrnoToReason(errnoCodeOf(err)),
    problem: err instanceof Error ? err.message : String(err),
  });
}

function safeCloseFd(fd: number): void {
  if (fd < 0) return;
  try {
    closeSync(fd);
  } catch {
    // Already closed.
  }
}

function writeAllSync(fd: number, bytes: Uint8Array): void {
  let offset = 0;
  while (offset < bytes.byteLength) {
    const written = writeSync(fd, bytes, offset, bytes.byteLength - offset);
    if (written <= 0) throw new Error("short write");
    offset += written;
  }
}

const sleepWallClockInterruptible = (ms: number): Effect.Effect<void> =>
  Effect.callback<void>((resume) => {
    const timer = setTimeout(() => resume(Effect.void), ms);
    return Effect.sync(() => clearTimeout(timer));
  });

/** Translates macOS's three immutable system root symlinks (`/tmp`, `/var`, `/etc`) into `/private/...`. */
function withoutMacRootLinks(segments: readonly string[]): string[] {
  const [first, ...rest] = segments;
  if (
    process.platform !== "darwin" ||
    first === undefined ||
    (first !== "tmp" && first !== "var" && first !== "etc")
  ) {
    return [...segments];
  }
  try {
    const link = lstatSync(`/${first}`).isSymbolicLink() ? readlinkSync(`/${first}`) : undefined;
    if (link === `private/${first}` || link === `/private/${first}`) {
      return ["private", first, ...rest];
    }
  } catch {
    // Keep original segments if root probe fails.
  }
  return [...segments];
}

export function splitPathSegmentsForPlatform(
  absPath: string,
  platform: NodeJS.Platform = process.platform,
): { readonly root: string; readonly segments: string[] } {
  if (platform === "win32") {
    const parsed = win32.parse(absPath);
    const rawSegments = absPath
      .slice(parsed.root.length)
      .split(/[\\/]+/)
      .filter((s) => s.length > 0);
    return { root: parsed.root, segments: rawSegments };
  }
  const parsed = posix.parse(absPath);
  const rawSegments = absPath
    .slice(parsed.root.length)
    .split(/\/+/)
    .filter((s) => s.length > 0);
  return {
    root: parsed.root,
    segments: platform === "darwin" ? withoutMacRootLinks(rawSegments) : rawSegments,
  };
}

function normalizeForStrictWalk(absPath: string): string {
  if (process.platform === "win32") return win32.resolve(absPath);
  const { root, segments } = splitPathSegmentsForPlatform(posix.resolve(absPath), process.platform);
  return posix.join(root, ...segments);
}

function isRelativeInsideOrEqual(
  base: string,
  candidate: string,
  platform = process.platform,
): boolean {
  const rel =
    platform === "win32" ? win32.relative(base, candidate) : posix.relative(base, candidate);
  const abs = platform === "win32" ? win32.isAbsolute(rel) : posix.isAbsolute(rel);
  const parentPrefix = platform === "win32" ? "..\\" : "../";
  return rel === "" || (rel !== ".." && !rel.startsWith(parentPrefix) && !abs);
}

function verifyDirEntryStat(targetPath: string, st: BigIntStats | undefined): BigIntStats {
  if (st === undefined) {
    throw new PinnedDirError({
      path: targetPath,
      reason: "Missing",
      problem: "directory does not exist",
    });
  }
  if (st.isSymbolicLink()) {
    throw new PinnedDirError({
      path: targetPath,
      reason: "Symlink",
      problem: `symbolic link not allowed: ${targetPath}`,
    });
  }
  if (!st.isDirectory()) {
    throw new PinnedDirError({
      path: targetPath,
      reason: "NotDirectory",
      problem: `not a directory: ${targetPath}`,
    });
  }
  return st;
}

class SafePinnedDir implements PinnedDir {
  private closed = false;

  constructor(
    readonly path: string,
    readonly dev: bigint,
    readonly ino: bigint,
  ) {}

  isClosed(): boolean {
    return this.closed;
  }

  close(): void {
    this.closed = true;
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new PinnedDirError({
        path: this.path,
        reason: "IoError",
        problem: "pinned directory is closed",
      });
    }
  }

  private assertSingleChildName(name: string): void {
    if (!isSingleSegment(name, process.platform) || hasControlChar(name)) {
      throw new PinnedDirError({
        path: join(this.path, name),
        reason: "InvalidPath",
        problem: `invalid entry name: ${name}`,
      });
    }
  }

  verifyAlive(): boolean {
    this.assertOpen();
    let st: BigIntStats | undefined;
    try {
      st = lstatSync(this.path, { bigint: true, throwIfNoEntry: false });
    } catch (err) {
      throw toPinnedError(this.path, err, "IoError");
    }
    if (st === undefined || st.isSymbolicLink() || !st.isDirectory()) {
      return false;
    }
    return st.dev === this.dev && st.ino === this.ino;
  }

  entryKind(name: string): "missing" | "symlink" | "dir" | "file" | "other" {
    this.assertOpen();
    this.assertSingleChildName(name);
    if (!this.verifyAlive()) {
      throw new PinnedDirError({
        path: this.path,
        reason: "Missing",
        problem: "pinned directory is no longer live",
      });
    }
    const childPath = join(this.path, name);
    let st: BigIntStats | undefined;
    try {
      st = lstatSync(childPath, { bigint: true, throwIfNoEntry: false });
    } catch (err) {
      const code = errnoCodeOf(err);
      throw toPinnedError(
        childPath,
        err,
        code === "EACCES" || code === "EPERM" ? "PermissionDenied" : "IoError",
      );
    }
    if (st === undefined) return "missing";
    if (st.isSymbolicLink()) return "symlink";
    if (st.isDirectory()) return "dir";
    if (st.isFile()) return "file";
    return "other";
  }

  openStreamScoped(): Effect.Effect<PinnedDirStream, PinnedDirError, Scope.Scope> {
    return Effect.acquireRelease(
      Effect.tryPromise({
        try: () => {
          this.assertOpen();
          if (!this.verifyAlive()) {
            throw new PinnedDirError({
              path: this.path,
              reason: "Missing",
              problem: "pinned directory is no longer live",
            });
          }
          return opendir(this.path);
        },
        catch: (err) => toPinnedError(this.path, err),
      }),
      (dirHandle) => Effect.promise(() => dirHandle.close()).pipe(Effect.ignore),
    ).pipe(
      Effect.map((dirHandle): PinnedDirStream => ({
        next: Effect.tryPromise({
          try: async () => {
            this.assertOpen();
            if (!this.verifyAlive()) {
              throw new PinnedDirError({
                path: this.path,
                reason: "Missing",
                problem: "pinned directory changed during enumeration",
              });
            }
            const entry = await dirHandle.read();
            return entry === null ? null : entry.name;
          },
          catch: (err) => toPinnedError(this.path, err),
        }),
      })),
    );
  }

  tryOpenSubdirScoped(name: string): Effect.Effect<PinnedDir | null, PinnedDirError, Scope.Scope> {
    return Effect.acquireRelease(
      Effect.try({
        try: (): PinnedDir | null => {
          this.assertOpen();
          this.assertSingleChildName(name);
          if (!this.verifyAlive()) return null;
          const childPath = join(this.path, name);
          let st: BigIntStats | undefined;
          try {
            st = lstatSync(childPath, { bigint: true, throwIfNoEntry: false });
          } catch (err) {
            const code = errnoCodeOf(err);
            if (
              code === "ENOENT" ||
              code === "ENOTDIR" ||
              code === "ELOOP" ||
              code === "EACCES" ||
              code === "EPERM"
            ) {
              return null;
            }
            throw toPinnedError(childPath, err, "IoError");
          }
          if (st === undefined || st.isSymbolicLink() || !st.isDirectory()) {
            return null;
          }
          if (!this.verifyAlive()) return null;
          return new SafePinnedDir(childPath, st.dev, st.ino);
        },
        catch: (err) => toPinnedError(join(this.path, name), err),
      }),
      (child) => Effect.sync(() => child?.close()),
    );
  }

  readRegularFileBoundedSync(name: string, maxBytes: number): RegularFileReadResult {
    this.assertOpen();
    this.assertSingleChildName(name);
    if (!this.verifyAlive()) {
      return {
        status: "io_error",
        problem: "parent directory changed",
        directoryChanged: true,
      };
    }

    const filePath = join(this.path, name);
    let preStat: BigIntStats | undefined;
    try {
      preStat = lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
    } catch (err) {
      const code = errnoCodeOf(err);
      return {
        status: "io_error",
        problem: err instanceof Error ? err.message : String(err),
        ...(code === "EACCES" || code === "EPERM" ? { permissionDenied: true } : {}),
      };
    }
    if (preStat === undefined) return { status: "missing" };
    if (preStat.isSymbolicLink()) {
      return { status: "unsafe", problem: `${name} cannot be a symbolic link` };
    }
    if (!preStat.isFile()) {
      return { status: "unsafe", problem: `${name} is not a regular file` };
    }

    let fd = -1;
    try {
      fd = openSync(filePath, READ_FILE_FLAGS);
    } catch (err) {
      const code = errnoCodeOf(err);
      if (code === "ENOENT") return { status: "missing" };
      if (code === "ELOOP") {
        return { status: "unsafe", problem: `${name} cannot be a symbolic link` };
      }
      if (code === "EISDIR" || code === "ENXIO") {
        return { status: "unsafe", problem: `${name} is not a regular file` };
      }
      return {
        status: "io_error",
        problem: err instanceof Error ? err.message : String(err),
        ...(code === "EACCES" || code === "EPERM" ? { permissionDenied: true } : {}),
      };
    }

    try {
      const st = fstatSync(fd, { bigint: true });
      if (!st.isFile()) {
        return { status: "unsafe", problem: `${name} is not a regular file` };
      }
      if (st.size > BigInt(maxBytes)) {
        return { status: "too_large", problem: `${name} exceeds maximum ${maxBytes} bytes` };
      }
      const chunks: Buffer[] = [];
      let total = 0;
      const buf = Buffer.allocUnsafe(Math.min(Math.max(Number(st.size), 1), 65_536));
      while (true) {
        const toRead = Math.min(buf.length, maxBytes + 1 - total);
        if (toRead <= 0) break;
        const n = readSync(fd, buf, 0, toRead, null);
        if (n <= 0) break;
        chunks.push(Buffer.from(buf.subarray(0, n)));
        total += n;
        if (total > maxBytes) {
          return { status: "too_large", problem: `${name} exceeds maximum ${maxBytes} bytes` };
        }
      }
      return { status: "ok", text: Buffer.concat(chunks, total).toString("utf8") };
    } catch (err) {
      return {
        status: "io_error",
        problem: err instanceof Error ? err.message : String(err),
      };
    } finally {
      safeCloseFd(fd);
    }
  }

  writeAtomicRegularFileSync(targetName: string, bytes: Uint8Array, mode = 0o600): void {
    this.assertOpen();
    this.assertSingleChildName(targetName);
    if (!this.verifyAlive()) {
      throw new PinnedDirError({
        path: this.path,
        reason: "Missing",
        problem: "pinned directory is no longer live",
      });
    }

    const targetPath = join(this.path, targetName);
    let existing: ReturnType<typeof lstatSync>;
    try {
      existing = lstatSync(targetPath, { bigint: true, throwIfNoEntry: false });
    } catch (err) {
      throw toPinnedError(targetPath, err);
    }
    if (existing !== undefined) {
      if (existing.isSymbolicLink()) {
        throw new PinnedDirError({
          path: targetPath,
          reason: "Symlink",
          problem: `${targetName} cannot be a symbolic link`,
        });
      }
      if (!existing.isFile()) {
        throw new PinnedDirError({
          path: targetPath,
          reason: "InvalidPath",
          problem: `${targetName} is not a regular file`,
        });
      }
    }

    const tmpPath = join(
      this.path,
      `.${targetName}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`,
    );
    let fd = -1;
    try {
      fd = openSync(tmpPath, CREATE_TMP_FLAGS, mode);
      writeAllSync(fd, bytes);
      if (process.platform !== "win32") {
        fchmodSync(fd, mode);
      }
      fsyncSync(fd);
      closeSync(fd);
      fd = -1;
      renameSync(tmpPath, targetPath);
    } catch (err) {
      safeCloseFd(fd);
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // Best-effort staging cleanup.
      }
      throw toPinnedError(targetPath, err, "IoError");
    }
  }

  acquireLockScoped(
    lockFileName: string,
    timeoutMs: number,
  ): Effect.Effect<void, LeaseError, Scope.Scope> {
    const lockPath = join(this.path, lockFileName);
    const checkParentReady = () => {
      this.assertOpen();
      if (!isSingleSegment(lockFileName, process.platform) || hasControlChar(lockFileName)) {
        throw new LeaseError({
          path: lockPath,
          problem: `invalid lock file name: ${lockFileName}`,
        });
      }
      if (!this.verifyAlive()) {
        throw new LeaseError({
          path: lockPath,
          problem: "pinned parent directory is no longer live",
        });
      }
    };
    return Effect.gen(function* () {
      yield* Effect.try({
        try: checkParentReady,
        catch: (defect) =>
          defect instanceof LeaseError
            ? defect
            : new LeaseError({
                path: lockPath,
                problem: defect instanceof Error ? defect.message : String(defect),
              }),
      });

      const scope = yield* Effect.scope;
      const deadline = Date.now() + timeoutMs;
      let delayMs = 2;

      while (true) {
        const acquired = yield* Effect.uninterruptible(
          Effect.gen(function* () {
            const lease = yield* tryAcquireLease(lockPath, { create: true });
            if (lease === undefined) return false;
            yield* Scope.addFinalizer(scope, lease.release);
            return true;
          }),
        );
        if (acquired) return;
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          return yield* new LeaseError({
            path: lockPath,
            problem: `timed out after ${timeoutMs} ms waiting for exclusive lease`,
          });
        }
        yield* sleepWallClockInterruptible(Math.min(delayMs, remaining));
        delayMs = Math.min(20, delayMs * 2);
      }
    }).pipe(
      Effect.catchDefect((defect) =>
        defect instanceof PinnedDirError
          ? Effect.fail(new LeaseError({ path: lockPath, problem: defect.problem }))
          : Effect.die(defect),
      ),
    );
  }
}

export interface OpenAnchoredDirectoryOptions {
  readonly mode: "strict-ancestors" | "canonical-target";
  readonly rejectLeafSymlink?: boolean;
  readonly createFromPath?: string;
  readonly createMode?: number;
  readonly verifyPrivateFromPath?: string;
  readonly boundaryRoot?: string;
  readonly onBeforeStep?: (stepIndex: number, segment: string, parentPath: string) => void;
}

export function openAnchoredDirectorySync(
  targetPath: string,
  options: OpenAnchoredDirectoryOptions,
): PinnedDir {
  if (targetPath.trim().length === 0 || hasControlChar(targetPath)) {
    throw new PinnedDirError({
      path: targetPath,
      reason: "InvalidPath",
      problem: "directory path must be non-empty without control characters",
    });
  }

  const lexicalResolved = resolve(targetPath);
  if (options.rejectLeafSymlink) {
    let leafInfo: ReturnType<typeof lstatSync>;
    try {
      leafInfo = lstatSync(lexicalResolved, { throwIfNoEntry: false });
    } catch (err) {
      throw toPinnedError(targetPath, err);
    }
    if (leafInfo?.isSymbolicLink()) {
      throw new PinnedDirError({
        path: targetPath,
        reason: "Symlink",
        problem: "target directory cannot be a symbolic link",
      });
    }
  }

  let effectiveTarget: string;
  let expectedStat: { readonly dev: bigint; readonly ino: bigint } | undefined;
  if (options.mode === "canonical-target") {
    try {
      effectiveTarget = realpathSync(lexicalResolved);
      const canonicalInfo = verifyDirEntryStat(
        targetPath,
        lstatSync(effectiveTarget, { bigint: true, throwIfNoEntry: false }),
      );
      expectedStat = { dev: canonicalInfo.dev, ino: canonicalInfo.ino };
    } catch (err) {
      throw toPinnedError(targetPath, err);
    }
  } else {
    effectiveTarget = normalizeForStrictWalk(lexicalResolved);
  }

  if (options.boundaryRoot !== undefined) {
    if (options.boundaryRoot.trim().length === 0 || hasControlChar(options.boundaryRoot)) {
      throw new PinnedDirError({
        path: options.boundaryRoot,
        reason: "InvalidPath",
        problem: "boundaryRoot must be non-empty without control characters",
      });
    }
    const resolvedBoundary = resolve(options.boundaryRoot);
    let normalizedBoundary: string;
    try {
      const boundaryLink = lstatSync(resolvedBoundary, { throwIfNoEntry: false });
      if (boundaryLink?.isSymbolicLink()) {
        throw new PinnedDirError({
          path: options.boundaryRoot,
          reason: "Symlink",
          problem: `boundary root cannot be a symbolic link: ${resolvedBoundary}`,
        });
      }
      normalizedBoundary =
        options.mode === "canonical-target"
          ? realpathSync(resolvedBoundary)
          : normalizeForStrictWalk(resolvedBoundary);
    } catch (err) {
      if (err instanceof PinnedDirError) throw err;
      throw toPinnedError(options.boundaryRoot, err);
    }
    if (!isRelativeInsideOrEqual(normalizedBoundary, effectiveTarget)) {
      throw new PinnedDirError({
        path: targetPath,
        reason: "EscapedBoundary",
        problem: `path ${targetPath} escapes boundary ${options.boundaryRoot}`,
      });
    }
  }

  const normalizedCreateFrom =
    options.createFromPath !== undefined
      ? normalizeForStrictWalk(options.createFromPath)
      : undefined;
  const normalizedPrivateFrom =
    options.verifyPrivateFromPath !== undefined
      ? normalizeForStrictWalk(options.verifyPrivateFromPath)
      : undefined;

  const { root, segments } = splitPathSegmentsForPlatform(effectiveTarget, process.platform);
  for (const seg of segments) {
    if (!isSingleSegment(seg, process.platform)) {
      throw new PinnedDirError({
        path: targetPath,
        reason: "InvalidPath",
        problem: `invalid path segment: ${seg}`,
      });
    }
  }

  let currentPath = root;
  let leafStat: BigIntStats | undefined;

  try {
    for (let index = 0; index < segments.length; index++) {
      const seg = segments[index]!;
      options.onBeforeStep?.(index, seg, currentPath);
      currentPath =
        process.platform === "win32" ? win32.join(currentPath, seg) : posix.join(currentPath, seg);
      const allowCreate =
        normalizedCreateFrom !== undefined &&
        isRelativeInsideOrEqual(normalizedCreateFrom, currentPath);
      const mustVerifyPrivate =
        normalizedPrivateFrom !== undefined &&
        isRelativeInsideOrEqual(normalizedPrivateFrom, currentPath);

      let st = lstatSync(currentPath, { bigint: true, throwIfNoEntry: false });
      if (st === undefined) {
        if (!allowCreate) {
          throw new PinnedDirError({
            path: currentPath,
            reason: "Missing",
            problem: "directory does not exist",
          });
        }
        try {
          mkdirSync(currentPath, { mode: options.createMode ?? 0o700 });
        } catch (err) {
          if (errnoCodeOf(err) !== "EEXIST") throw err;
        }
        st = lstatSync(currentPath, { bigint: true, throwIfNoEntry: false });
      }

      const dirStat = verifyDirEntryStat(currentPath, st);
      if (mustVerifyPrivate && process.platform !== "win32") {
        if (typeof process.geteuid === "function" && Number(dirStat.uid) !== process.geteuid()) {
          throw new PinnedDirError({
            path: currentPath,
            reason: "UntrustedPermissions",
            problem: `directory ${currentPath} is not owned by the current user`,
          });
        }
        if ((Number(dirStat.mode) & 0o022) !== 0) {
          throw new PinnedDirError({
            path: currentPath,
            reason: "UntrustedPermissions",
            problem: `directory ${currentPath} has unsafe group/world write permissions`,
          });
        }
      }
      leafStat = dirStat;
    }

    if (leafStat === undefined) {
      leafStat = verifyDirEntryStat(root, lstatSync(root, { bigint: true, throwIfNoEntry: false }));
    }
  } catch (err) {
    throw toPinnedError(currentPath, err);
  }

  if (
    expectedStat !== undefined &&
    (leafStat.dev !== expectedStat.dev || leafStat.ino !== expectedStat.ino)
  ) {
    throw new PinnedDirError({
      path: targetPath,
      reason: "EscapedBoundary",
      problem: "target directory object changed during path walk",
    });
  }

  return new SafePinnedDir(effectiveTarget, leafStat.dev, leafStat.ino);
}

export const openAnchoredDirectoryScoped = (
  targetPath: string,
  options: OpenAnchoredDirectoryOptions,
): Effect.Effect<PinnedDir, PinnedDirError, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.try({
      try: () => openAnchoredDirectorySync(targetPath, options),
      catch: (err) => toPinnedError(targetPath, err, "IoError"),
    }),
    (dir) => Effect.sync(() => dir.close()),
  );
