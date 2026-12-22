import {
  existsSync,
  lstatSync,
  readlinkSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { RecordImport } from "@takten/build";
import {
  FileChangedError,
  formatProblem,
  ProblemError,
  spellingOnDisk,
  type Problem,
} from "@takten/tools-host";

const isOutside = (rel: string): boolean =>
  rel === ".." || rel.startsWith(`..${sep}`) || rel.startsWith("../") || isAbsolute(rel);

const errnoCode = (error: unknown): string | undefined =>
  (error as NodeJS.ErrnoException | undefined)?.code;

/** Reads a symlink target, mapping `ENOENT`/`EINVAL` races to `FileChangedError`. */
export function readSymlinkTarget(path: string, reportPath = path): string {
  try {
    return readlinkSync(path);
  } catch (error) {
    const code = errnoCode(error);
    if (code === "ENOENT" || code === "EINVAL") {
      throw new FileChangedError(reportPath);
    }
    throw error;
  }
}

/**
 * Unlinks a symbolic link strictly confined under `rootDir` without following it or reading its target.
 * Rejects path traversal outside `rootDir` (lexically or via symlinked/non-directory ancestor segments)
 * and throws `FileChangedError` if the entry or an ancestor is missing, not a symbolic link, or repointed elsewhere.
 */
export function unlinkConfinedSymlink(
  rootDir: string,
  file: string,
  expectedLinkTarget: string,
): void {
  if (rootDir.includes("\0") || file.includes("\0")) {
    throw new Error(`refusing to unlink invalid path containing NUL byte: ${file}`);
  }
  const resolvedRoot = resolve(rootDir);
  const resolvedFile = resolve(file);
  const rel = relative(resolvedRoot, resolvedFile);
  if (rel === "" || isOutside(rel)) {
    throw new Error(`refusing to unlink symlink outside ${resolvedRoot}: ${file}`);
  }
  const realRoot = realpathSync(resolvedRoot);
  const segments = rel.split(sep);
  let cur = realRoot;
  for (const segment of segments.slice(0, -1)) {
    cur = join(cur, segment);
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (!st) throw new FileChangedError(file);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(
        `refusing to unlink symlink through symlinked or non-directory ancestor under ${realRoot}: ${file}`,
      );
    }
  }
  const canonicalFile = join(cur, basename(resolvedFile));
  const entry = lstatSync(canonicalFile, { throwIfNoEntry: false });
  if (
    !entry ||
    !entry.isSymbolicLink() ||
    readSymlinkTarget(canonicalFile, file) !== expectedLinkTarget
  ) {
    throw new FileChangedError(file);
  }
  try {
    unlinkSync(canonicalFile);
  } catch (error) {
    if (errnoCode(error) === "ENOENT") {
      throw new FileChangedError(file);
    }
    throw error;
  }
}

/** The files in a folder, also those that are links, sorted. */
export const filesIn = (dir: string, glob: string): string[] =>
  existsSync(dir)
    ? [...new Bun.Glob(glob).scanSync({ cwd: dir, onlyFiles: false })]
        .filter((path) => statSync(join(dir, path), { throwIfNoEntry: false })?.isFile())
        .map((path) => path.replaceAll("\\", "/"))
        .sort()
    : [];

/** Somebody has to change these documents before the import can go on. */
export function refusedError(code: string, problems: readonly Problem[]): ProblemError {
  const list = problems.map(formatProblem).join("\n");
  return new ProblemError(`[${code}] the import was refused:\n${list}`, problems);
}

const TRIES = 20;

/** Somebody saved a file that the import had read. What they added has to be in what it writes, so it starts again. */
export async function untilUnchanged<T>(work: () => Promise<T>): Promise<T> {
  for (let left = TRIES; ; left--) {
    try {
      return await work();
    } catch (error) {
      if (!(error instanceof FileChangedError) || left === 0) throw error;
    }
  }
}

/**
 * The name on disk of a file or folder of the import if it only differs in case and the disk takes both for the same. The
 * folders above it may be somebody else's, so those have to be right.
 */
export function misspelt(assetsDir: string, path: string): string | undefined {
  const found = spellingOnDisk(assetsDir, path);
  if (found === undefined || found === path) return undefined;
  const folder = (file: string) => file.slice(0, file.lastIndexOf("/") + 1);
  if (folder(found) !== folder(path)) {
    throw new Error(
      `it becomes ${path}, but the assets folder has ${folder(found)}; use the same upper and lower case`,
    );
  }
  return found;
}

/** Gives it the right spelling. Do all checks of the import first. */
export function takeSpelling(assetsDir: string, path: string, record?: RecordImport): void {
  const found = misspelt(assetsDir, path);
  if (found === undefined) return;
  const from = join(assetsDir, found);
  const to = join(assetsDir, path);
  renameSync(from, to);
  record?.({ from, to });
}
