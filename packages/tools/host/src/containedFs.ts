import {
  closeSync,
  constants as fsConstants,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { lstat, mkdir, open, realpath, rename, unlink } from "node:fs/promises";
import { isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { Effect, Result, Schema } from "effect";

import { ProblemError } from "./problems";
import type { Target } from "./project";
import { hasControlChar } from "./pure";

const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;

export const ContainedPathReason = Schema.Literals([
  "empty-path",
  "control-char",
  "invalid-path",
  "outside-root",
  "symlink-path",
  "not-found",
  "not-a-file",
  "not-a-directory",
  "io-error",
]);
export type ContainedPathReason = (typeof ContainedPathReason)["Type"];

export class ContainedPathError extends Schema.TaggedError<ContainedPathError>()(
  "ContainedPathError",
  {
    reason: ContainedPathReason,
    target: Schema.String,
    details: Schema.String,
    message: Schema.String,
  },
) {}

export interface ResolvedContainedFile {
  /** Lexical path resolved inside `rootDir`. */
  readonly absPath: string;
  /** Canonical realpath verified to stay strictly inside `realpath(rootDir)`. */
  readonly realPath: string;
  /** Normalized POSIX relative path inside `rootDir`. */
  readonly relPath: string;
}

export interface ResolveContainedFileOptions {
  /**
   * When `false` (default), rejects any symbolic link along the relative path or target file.
   * When `true`, allows internal symlinks ONLY if `realpath` stays strictly inside `realpath(rootDir)`.
   */
  readonly allowSymlinks?: boolean;
  /** When `true`, converts `\` separators to `/` before validation. Default `false`. */
  readonly allowBackslash?: boolean;
  /** When `true`, rejects any `.`-prefixed path segment. Default `false`. */
  readonly rejectHidden?: boolean;
  /** When `true`, requires `realPath` to match exact on-disk case spelling of `relPath`. Default `false`. */
  readonly exactCase?: boolean;
  /** Optional field/context label included in error messages. */
  readonly field?: string;
}

export interface WriteEngineFileAtomicOptions {
  /** File mode applied via `open(..., O_CREAT | O_EXCL | O_NOFOLLOW, mode)`. Default `0o644`. */
  readonly mode?: number;
}

function errnoCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as NodeJS.ErrnoException).code)
    : undefined;
}

function isInsideRealDir(candidate: string, realRoot: string): boolean {
  const rel = relative(realRoot, candidate);
  return rel !== "" && rel !== "." && !rel.startsWith("..") && !isAbsolute(rel);
}

function makeContainedError(
  reason: ContainedPathReason,
  target: string,
  details: string,
  field?: string,
): ContainedPathError {
  const prefix = field ? `[host] ${field}: ` : "[host] ";
  return new ContainedPathError({
    reason,
    target,
    details,
    message: `${prefix}${details} (${target})`,
  });
}

/**
 * Resolves a project-relative regular file strictly inside `rootDir`, enforcing realpath
 * containment and (by default) rejecting symbolic links along the path.
 */
export function resolveContainedFileResult(
  rootDir: string,
  rawRelPath: string,
  options: ResolveContainedFileOptions = {},
): Result.Result<ResolvedContainedFile, ContainedPathError> {
  const {
    allowSymlinks = false,
    allowBackslash = false,
    rejectHidden = false,
    exactCase = false,
    field,
  } = options;

  if (rawRelPath.length === 0) {
    return Result.fail(makeContainedError("empty-path", rawRelPath, "path cannot be empty", field));
  }
  if (hasControlChar(rawRelPath)) {
    return Result.fail(
      makeContainedError(
        "control-char",
        rawRelPath,
        "path cannot contain control characters",
        field,
      ),
    );
  }
  if (!allowBackslash && rawRelPath.includes("\\")) {
    return Result.fail(
      makeContainedError("invalid-path", rawRelPath, 'path cannot contain "\\"', field),
    );
  }
  const normalizedInput = allowBackslash ? rawRelPath.replaceAll("\\", "/") : rawRelPath;
  if (posix.isAbsolute(normalizedInput) || WINDOWS_DRIVE_RE.test(normalizedInput)) {
    return Result.fail(
      makeContainedError("outside-root", rawRelPath, "path must be relative to the root", field),
    );
  }
  const relPath = posix.normalize(normalizedInput).replace(/\/+$/, "");
  if (relPath === "" || relPath === "." || relPath === ".." || relPath.startsWith("../")) {
    return Result.fail(
      makeContainedError("outside-root", rawRelPath, "path escapes root directory", field),
    );
  }
  const segments = relPath.split("/");
  if (rejectHidden && segments.some((segment) => segment.startsWith("."))) {
    return Result.fail(
      makeContainedError(
        "invalid-path",
        rawRelPath,
        'path cannot contain hidden segments starting with "."',
        field,
      ),
    );
  }

  let rootReal: string;
  try {
    rootReal = realpathSync(rootDir);
  } catch (error) {
    return Result.fail(
      makeContainedError(
        errnoCode(error) === "ENOENT" ? "not-found" : "io-error",
        rootDir,
        `cannot resolve root directory: ${error instanceof Error ? error.message : String(error)}`,
        field,
      ),
    );
  }

  const absPath = resolve(rootReal, ...segments);
  if (!isInsideRealDir(absPath, rootReal)) {
    return Result.fail(
      makeContainedError("outside-root", rawRelPath, "resolved path escapes root directory", field),
    );
  }

  if (!allowSymlinks) {
    let cursor = rootReal;
    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i]!;
      cursor = join(cursor, segment);
      let info;
      try {
        info = lstatSync(cursor);
      } catch (error) {
        const code = errnoCode(error);
        if (code === "ENOENT" || code === "ENOTDIR") {
          return Result.fail(
            makeContainedError("not-found", rawRelPath, "file does not exist", field),
          );
        }
        return Result.fail(
          makeContainedError(
            "io-error",
            rawRelPath,
            `cannot inspect path: ${error instanceof Error ? error.message : String(error)}`,
            field,
          ),
        );
      }
      if (info.isSymbolicLink()) {
        return Result.fail(
          makeContainedError(
            "symlink-path",
            rawRelPath,
            `refusing symbolic link at "${cursor}"`,
            field,
          ),
        );
      }
      if (i < segments.length - 1 && !info.isDirectory()) {
        return Result.fail(
          makeContainedError(
            "not-a-directory",
            rawRelPath,
            `parent segment "${cursor}" is not a directory`,
            field,
          ),
        );
      }
    }
  } else {
    try {
      lstatSync(absPath);
    } catch (error) {
      const code = errnoCode(error);
      if (code === "ENOENT" || code === "ENOTDIR") {
        return Result.fail(
          makeContainedError("not-found", rawRelPath, "file does not exist", field),
        );
      }
      return Result.fail(
        makeContainedError(
          "io-error",
          rawRelPath,
          `cannot inspect path: ${error instanceof Error ? error.message : String(error)}`,
          field,
        ),
      );
    }
  }

  let realPath: string;
  try {
    realPath = realpathSync(absPath);
  } catch (error) {
    const code = errnoCode(error);
    return Result.fail(
      makeContainedError(
        code === "ENOENT" || code === "ENOTDIR" ? "not-found" : "io-error",
        rawRelPath,
        `cannot resolve realpath: ${error instanceof Error ? error.message : String(error)}`,
        field,
      ),
    );
  }

  if (!isInsideRealDir(realPath, rootReal)) {
    return Result.fail(
      makeContainedError(
        "outside-root",
        rawRelPath,
        `resolved realpath "${realPath}" escapes root directory`,
        field,
      ),
    );
  }

  let targetStat;
  try {
    targetStat = statSync(realPath);
  } catch (error) {
    return Result.fail(
      makeContainedError(
        errnoCode(error) === "ENOENT" ? "not-found" : "io-error",
        rawRelPath,
        `cannot stat file: ${error instanceof Error ? error.message : String(error)}`,
        field,
      ),
    );
  }
  if (!targetStat.isFile()) {
    return Result.fail(
      makeContainedError("not-a-file", rawRelPath, "target path is not a regular file", field),
    );
  }

  if (exactCase) {
    const expectedExact = join(rootReal, ...segments);
    if (realPath !== expectedExact) {
      return Result.fail(
        makeContainedError(
          "invalid-path",
          rawRelPath,
          `on-disk case spelling "${realPath}" does not match "${expectedExact}"`,
          field,
        ),
      );
    }
  }

  return Result.succeed({ absPath, realPath, relPath });
}

/**
 * Resolves a project-relative regular file strictly inside `rootDir`, throwing `ContainedPathError`
 * on escape, symlink violation, missing file, or non-file target.
 */
export function resolveContainedFile(
  rootDir: string,
  relPath: string,
  options?: ResolveContainedFileOptions,
): ResolvedContainedFile {
  const result = resolveContainedFileResult(rootDir, relPath, options);
  if (Result.isFailure(result)) throw result.failure;
  return result.success;
}

/**
 * Reads a verified regular file via `openSync(path, O_RDONLY | O_NOFOLLOW)` so symlink swaps
 * between containment validation and read fail closed with `ELOOP`.
 */
export function readContainedFileBytes(realPath: string): Buffer {
  const fd = openSync(realPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Reads a verified UTF-8 regular file via `openSync(path, O_RDONLY | O_NOFOLLOW)`.
 */
export function readContainedFileUtf8(realPath: string): string {
  const fd = openSync(realPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

/**
 * Resolves and validates a configured `server.<field>` entry (`entry`, `workerEntry`, etc.)
 * strictly inside `project.root` via canonical realpath containment and `isFile()` checks,
 * throwing a structured `ProblemError` matching `@takten/build` conventions on failure.
 */
export function resolveContainedServerEntry(
  project: { readonly root: string },
  field: string,
  relEntry: string,
  target?: Target,
): string {
  const targetField = target !== undefined ? { target } : {};
  const res = resolveContainedFileResult(project.root, relEntry, {
    allowSymlinks: true,
    allowBackslash: true,
    field: `server.${field}`,
  });
  if (Result.isSuccess(res)) {
    return res.success.realPath;
  }
  const err = res.failure;
  if (err.reason === "not-found") {
    throw new ProblemError(`[build] server entry not found: ${relEntry}`, [
      {
        severity: "error",
        code: "project",
        ...targetField,
        file: relEntry,
        message: `server entry does not exist: ${relEntry}`,
      },
    ]);
  }
  if (err.reason === "outside-root" || err.reason === "symlink-path") {
    throw new ProblemError(`[build] server entry resolves outside project root: ${relEntry}`, [
      {
        severity: "error",
        code: "project",
        ...targetField,
        file: "takten.json",
        path: `/server/${field}`,
        message: `server.${field} resolves outside the project root`,
      },
    ]);
  }
  if (err.reason === "not-a-file") {
    throw new ProblemError(`[build] server entry is not a file: ${relEntry}`, [
      {
        severity: "error",
        code: "project",
        ...targetField,
        file: relEntry,
        message: `server.${field} must point to a file`,
      },
    ]);
  }
  throw new ProblemError(`[build] invalid server.${field} "${relEntry}": ${err.details}`, [
    {
      severity: "error",
      code: "project",
      ...targetField,
      file: "takten.json",
      path: `/server/${field}`,
      message: `server.${field} is invalid: ${err.details}`,
    },
  ]);
}

function validateEngineFileName(fileName: string): void {
  if (fileName.length === 0) {
    throw makeContainedError("empty-path", fileName, "engine file name cannot be empty");
  }
  if (hasControlChar(fileName)) {
    throw makeContainedError(
      "control-char",
      fileName,
      "engine file name cannot contain control characters",
    );
  }
  if (fileName === "." || fileName === ".." || fileName.includes("/") || fileName.includes("\\")) {
    throw makeContainedError(
      "invalid-path",
      fileName,
      "engine file name must be a single file name inside .takten",
    );
  }
}

async function verifyNonSymlinkDir(engineDir: string): Promise<void> {
  const info = await lstat(engineDir);
  if (info.isSymbolicLink()) {
    throw makeContainedError(
      "symlink-path",
      engineDir,
      `refusing to write into symlinked ".takten" directory`,
    );
  }
  if (!info.isDirectory()) {
    throw makeContainedError(
      "not-a-directory",
      engineDir,
      `".takten" exists and is not a directory`,
    );
  }
}

async function verifyNonSymlinkGitignore(gitignorePath: string): Promise<void> {
  const info = await lstat(gitignorePath);
  if (info.isSymbolicLink()) {
    throw makeContainedError(
      "symlink-path",
      gitignorePath,
      `refusing symlinked ".takten/.gitignore"`,
    );
  }
  if (!info.isFile()) {
    throw makeContainedError(
      "not-a-file",
      gitignorePath,
      `".takten/.gitignore" exists and is not a regular file`,
    );
  }
}

/**
 * Ensures `<realpath(projectRoot)>/.takten` exists as a non-symlink directory strictly inside
 * `projectRoot` and ensures `<realEngineDir>/.gitignore` is a non-symlink regular file
 * (tolerating an existing regular `.gitignore`, creating it exclusively with `O_NOFOLLOW` when
 * missing, and failing closed on any symlink).
 *
 * Returns the verified canonical realpath of `<projectRoot>/.takten`.
 */
export async function ensureSafeEngineDir(projectRoot: string): Promise<string> {
  let projectRealPath: string;
  try {
    projectRealPath = await realpath(projectRoot);
  } catch (error) {
    throw makeContainedError(
      errnoCode(error) === "ENOENT" ? "not-found" : "io-error",
      projectRoot,
      `cannot resolve project root: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const engineDir = join(projectRealPath, ".takten");
  try {
    await verifyNonSymlinkDir(engineDir);
  } catch (error) {
    if (error instanceof ContainedPathError) throw error;
    if (errnoCode(error) !== "ENOENT") {
      throw makeContainedError(
        "io-error",
        engineDir,
        `failed to inspect .takten directory: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    try {
      await mkdir(engineDir, { mode: 0o700 });
    } catch (mkdirError) {
      if (errnoCode(mkdirError) !== "EEXIST") {
        throw makeContainedError(
          "io-error",
          engineDir,
          `failed to create .takten directory: ${mkdirError instanceof Error ? mkdirError.message : String(mkdirError)}`,
        );
      }
      await verifyNonSymlinkDir(engineDir);
    }
  }

  let realEngineDir: string;
  try {
    realEngineDir = await realpath(engineDir);
  } catch (error) {
    throw makeContainedError(
      "io-error",
      engineDir,
      `failed to resolve .takten directory: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!realEngineDir.startsWith(`${projectRealPath}${sep}`)) {
    throw makeContainedError(
      "outside-root",
      engineDir,
      `resolved .takten directory "${realEngineDir}" escapes project root`,
    );
  }

  const gitignorePath = join(realEngineDir, ".gitignore");
  try {
    await verifyNonSymlinkGitignore(gitignorePath);
  } catch (error) {
    if (error instanceof ContainedPathError) throw error;
    if (errnoCode(error) !== "ENOENT") {
      throw makeContainedError(
        "io-error",
        gitignorePath,
        `failed to inspect .takten/.gitignore: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const flags =
      fsConstants.O_WRONLY |
      fsConstants.O_CREAT |
      fsConstants.O_EXCL |
      (fsConstants.O_NOFOLLOW ?? 0);
    let handle;
    try {
      handle = await open(gitignorePath, flags, 0o644);
    } catch (openError) {
      if (errnoCode(openError) === "EEXIST") {
        await verifyNonSymlinkGitignore(gitignorePath);
        return realEngineDir;
      }
      throw makeContainedError(
        errnoCode(openError) === "ELOOP" ? "symlink-path" : "io-error",
        gitignorePath,
        `failed to create .takten/.gitignore: ${openError instanceof Error ? openError.message : String(openError)}`,
      );
    }
    try {
      await handle.writeFile("*\n", "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  return realEngineDir;
}

/** Effect wrapper around `ensureSafeEngineDir`. */
export const ensureSafeEngineDirEffect = (
  projectRoot: string,
): Effect.Effect<string, ContainedPathError> =>
  Effect.tryPromise({
    try: () => ensureSafeEngineDir(projectRoot),
    catch: (error) =>
      error instanceof ContainedPathError
        ? error
        : makeContainedError(
            "io-error",
            join(projectRoot, ".takten"),
            error instanceof Error ? error.message : String(error),
          ),
  });

/**
 * Atomically writes `<projectRoot>/.takten/<fileName>` using `ensureSafeEngineDir`,
 * target symlink rejection, unique `O_CREAT | O_EXCL | O_NOFOLLOW` temp file, `fsync`, and `rename`.
 *
 * Returns the canonical target file path inside `.takten`.
 */
export async function writeEngineFileAtomic(
  projectRoot: string,
  fileName: string,
  content: string | Uint8Array,
  options: WriteEngineFileAtomicOptions = {},
): Promise<string> {
  validateEngineFileName(fileName);
  const mode = options.mode ?? 0o644;
  const engineDir = await ensureSafeEngineDir(projectRoot);
  const target = join(engineDir, fileName);

  try {
    const existing = await lstat(target);
    if (existing.isSymbolicLink()) {
      throw makeContainedError(
        "symlink-path",
        target,
        `refusing to overwrite symlink "${fileName}" inside .takten`,
      );
    }
    if (!existing.isFile()) {
      throw makeContainedError(
        "not-a-file",
        target,
        `refusing to overwrite non-regular file "${fileName}" inside .takten`,
      );
    }
  } catch (error) {
    if (error instanceof ContainedPathError) throw error;
    if (errnoCode(error) !== "ENOENT") {
      throw makeContainedError(
        "io-error",
        target,
        `failed to inspect "${fileName}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  const tempPath = join(engineDir, `.${fileName}.${process.pid}.${crypto.randomUUID()}.tmp`);
  const flags =
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);

  let handle;
  try {
    handle = await open(tempPath, flags, mode);
  } catch (error) {
    throw makeContainedError(
      errnoCode(error) === "ELOOP" ? "symlink-path" : "io-error",
      tempPath,
      `failed to create temp file for "${fileName}": ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  try {
    if (typeof content === "string") {
      await handle.writeFile(content, "utf8");
    } else {
      await handle.writeFile(content);
    }
    await handle.sync();
  } catch (writeError) {
    await handle.close().catch(() => {});
    await unlink(tempPath).catch(() => {});
    throw makeContainedError(
      "io-error",
      target,
      `failed to write "${fileName}": ${writeError instanceof Error ? writeError.message : String(writeError)}`,
    );
  }
  await handle.close();

  try {
    await rename(tempPath, target);
  } catch (renameError) {
    await unlink(tempPath).catch(() => {});
    throw makeContainedError(
      "io-error",
      target,
      `failed to commit "${fileName}": ${renameError instanceof Error ? renameError.message : String(renameError)}`,
    );
  }

  return target;
}

/** Uninterruptible Effect wrapper around `writeEngineFileAtomic`. */
export const writeEngineFileAtomicEffect = (
  projectRoot: string,
  fileName: string,
  content: string | Uint8Array,
  options?: WriteEngineFileAtomicOptions,
): Effect.Effect<string, ContainedPathError> =>
  Effect.uninterruptible(
    Effect.tryPromise({
      try: () => writeEngineFileAtomic(projectRoot, fileName, content, options),
      catch: (error) =>
        error instanceof ContainedPathError
          ? error
          : makeContainedError(
              "io-error",
              join(projectRoot, ".takten", fileName),
              error instanceof Error ? error.message : String(error),
            ),
    }),
  );
