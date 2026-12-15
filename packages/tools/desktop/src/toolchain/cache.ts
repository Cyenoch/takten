import { existsSync, lstatSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { currentToolchainSync, VERSIONS, type Toolchain } from "./digests";

const root = fileURLToPath(new URL("../../../../../", import.meta.url));

const archiveFileName = (url: string): string => url.slice(url.lastIndexOf("/") + 1);

const cacheSubpath = (repoRoot: string): string =>
  join(resolve(repoRoot), "node_modules", ".cache", "takten-desktop", VERSIONS.electrobun);

const isRealDirectory = (path: string): boolean =>
  lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

const isRegularFile = (path: string): boolean =>
  lstatSync(path, { throwIfNoEntry: false })?.isFile() === true;

/**
 * Resolves the main repository root when `worktreeRoot` is a linked `git worktree`
 * (`.git` is a regular file containing `gitdir: ...` whose `commondir` points back to the main `.git`).
 */
export function findGitMainRepoRoot(worktreeRoot: string): string | null {
  const resolvedWorktree = resolve(worktreeRoot);
  const dotGitPath = join(resolvedWorktree, ".git");
  const dotGitStat = lstatSync(dotGitPath, { throwIfNoEntry: false });
  if (!dotGitStat?.isFile()) return null;

  let dotGitText: string;
  try {
    dotGitText = readFileSync(dotGitPath, "utf8");
  } catch {
    return null;
  }
  const match = /^gitdir:\s*(.+)$/m.exec(dotGitText);
  if (!match?.[1]) return null;

  const gitDir = resolve(resolvedWorktree, match[1].trim());
  const commondirPath = join(gitDir, "commondir");
  const commondirStat = lstatSync(commondirPath, { throwIfNoEntry: false });
  if (!commondirStat?.isFile()) return null;

  let commonGitDir: string;
  try {
    commonGitDir = resolve(gitDir, readFileSync(commondirPath, "utf8").trim());
  } catch {
    return null;
  }
  if (basename(commonGitDir) !== ".git") return null;

  const mainRoot = dirname(commonGitDir);
  if (mainRoot === resolvedWorktree || !existsSync(mainRoot)) return null;
  return mainRoot;
}

/** True when `cacheDir` holds the unpacked private `HUTCH_HOME` and verified-archive files for `tools`. */
export function hasOfflineToolchainCache(cacheDir: string, tools: Toolchain): boolean {
  return (
    isRealDirectory(join(cacheDir, `home-${tools.platform}`)) &&
    isRegularFile(join(cacheDir, "archives", archiveFileName(tools.hutch.url))) &&
    isRegularFile(join(cacheDir, "archives", archiveFileName(tools.core.url)))
  );
}

/**
 * Resolves the desktop toolchain cache directory: prefers the current worktree's cache when it
 * has the offline toolchain, otherwise falls back to the main git repository's cache (for
 * `git worktree` checkouts) if it already holds the offline toolchain.
 */
export function resolveDesktopCache(
  worktreeRoot: string = root,
  tools: Toolchain | undefined = currentToolchainSync(),
): string {
  const localCache = cacheSubpath(worktreeRoot);
  if (!tools || hasOfflineToolchainCache(localCache, tools)) return localCache;

  const mainRoot = findGitMainRepoRoot(worktreeRoot);
  if (mainRoot) {
    const mainCache = cacheSubpath(mainRoot);
    if (hasOfflineToolchainCache(mainCache, tools)) return mainCache;
  }
  return localCache;
}

/** Resolves the main repo's cache directory if `worktreeRoot` is a linked git worktree, else `undefined`. */
export function resolveMainRepoCache(worktreeRoot: string = root): string | undefined {
  const mainRoot = findGitMainRepoRoot(worktreeRoot);
  return mainRoot ? cacheSubpath(mainRoot) : undefined;
}

/** Current worktree's own cache path (`tsconfig.json` resolves `api/` from here). */
export const LOCAL_CACHE = cacheSubpath(root);

/** Archives, the unpacked SDK sources and the private `HUTCH_HOME`. Falls back to main repo cache in git worktrees. */
export const CACHE = resolveDesktopCache(root);
