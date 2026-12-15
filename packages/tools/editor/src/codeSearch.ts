import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
} from "node:fs";
import { extname, join, resolve } from "node:path";
import {
  checkProjectPath,
  classifyTreePath,
  decodeUtf8LogicalText,
  type FileIdentity,
} from "@takten/tools-host";
import { Result } from "effect";

import {
  compareAscii,
  searchTextLines,
  type CodeSearchMatch,
  type CodeSearchResponse,
} from "./client/code/searchModel";

export const DEFAULT_SEARCH_MAX_RESULTS = 500;
export const DEFAULT_SEARCH_MAX_FILES = 100;
export const MAX_SEARCH_FILE_BYTES = 1024 * 1024;
export const MAX_SEARCH_SCAN_FILES = 5000;
export const MAX_SEARCH_SCAN_BYTES = 64 * 1024 * 1024;
export const MAX_SEARCH_DIR_DEPTH = 32;
export const MAX_SEARCH_SCAN_DIRS = 2000;
const BINARY_SNIFF_BYTES = 8 * 1024;
const READ_CHUNK_BYTES = 16 * 1024;

const IGNORED_SEARCH_DIRS = new Set([".git", "node_modules", "dist", ".takten", "releases"]);

const PRIORITY_SOURCE_DIRS = new Set(["src", "scenes", "prefabs", "data", "locales", "scripts"]);
const LOW_PRIORITY_DIRS = new Set(["art", "docs", "public", "shots", "copyright", "licenses"]);

const BINARY_SEARCH_EXTENSIONS = new Set([
  ".png",
  ".webp",
  ".jpg",
  ".jpeg",
  ".gif",
  ".bmp",
  ".ico",
  ".icns",
  ".tif",
  ".tiff",
  ".avif",
  ".mp3",
  ".ogg",
  ".wav",
  ".flac",
  ".aac",
  ".m4a",
  ".opus",
  ".mp4",
  ".webm",
  ".mov",
  ".avi",
  ".mkv",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".eot",
  ".bin",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".wasm",
  ".pyc",
  ".pyo",
  ".zip",
  ".tar",
  ".gz",
  ".bz2",
  ".7z",
  ".rar",
  ".pdf",
  ".psd",
  ".ai",
  ".ase",
  ".aseprite",
  ".sqlite",
  ".db",
]);

function topLevelDirPriority(name: string): number {
  const lower = name.toLowerCase();
  if (PRIORITY_SOURCE_DIRS.has(lower)) return 0;
  if (LOW_PRIORITY_DIRS.has(lower)) return 2;
  return 1;
}

export interface ProjectSearchParams {
  readonly query: string;
  readonly caseSensitive?: boolean;
  readonly wholeWord?: boolean;
  readonly maxResults?: number;
  readonly maxFiles?: number;
  readonly maxScanFiles?: number;
  readonly maxScanBytes?: number;
}

export interface ProjectSearchExecutionOptions {
  readonly signal?: AbortSignal;
  readonly maxDirDepth?: number;
  readonly maxScanDirs?: number;
}

function hasNulByte(buf: Uint8Array, limit: number): boolean {
  const end = Math.min(buf.byteLength, limit);
  for (let i = 0; i < end; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/**
 * Streams a regular project file in chunks up to `maxBytes`, aborting immediately on NUL bytes
 * within the first 8 KiB, oversized files, identity mismatch, invalid UTF-8, or `AbortSignal`.
 */
function readSearchableTextStreaming(
  absPath: string,
  expectedIdentity: FileIdentity | null,
  maxBytes: number,
  signal?: AbortSignal,
): { readonly text: string; readonly bytesRead: number } | null {
  if (signal?.aborted) return null;
  const noFollow = constants.O_NOFOLLOW ?? 0;
  const nonBlocking = constants.O_NONBLOCK ?? 0;
  let fd: number;
  try {
    fd = openSync(absPath, constants.O_RDONLY | noFollow | nonBlocking);
  } catch {
    return null;
  }

  try {
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile()) return null;
    if (
      expectedIdentity !== null &&
      (st.dev !== expectedIdentity.dev || st.ino !== expectedIdentity.ino)
    ) {
      return null;
    }
    const declaredSize = Number(st.size);
    if (!Number.isFinite(declaredSize) || declaredSize > maxBytes) {
      return null;
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const chunkBuf = Buffer.allocUnsafe(READ_CHUNK_BYTES);

    while (true) {
      if (signal?.aborted) return null;
      const bytesRead = readSync(fd, chunkBuf, 0, READ_CHUNK_BYTES, null);
      if (bytesRead <= 0) break;

      if (totalBytes < BINARY_SNIFF_BYTES) {
        const sniffLimit = Math.min(bytesRead, BINARY_SNIFF_BYTES - totalBytes);
        if (hasNulByte(chunkBuf, sniffLimit)) {
          return null;
        }
      }

      totalBytes += bytesRead;
      if (totalBytes > maxBytes) {
        return null;
      }
      chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
    }

    const combined = Buffer.concat(chunks, totalBytes);
    try {
      const decoded = decodeUtf8LogicalText(combined, { fatal: true });
      return { text: decoded.text, bytesRead: totalBytes };
    } catch {
      return null;
    }
  } finally {
    closeSync(fd);
  }
}

function collectSearchableFiles(
  realRoot: string,
  maxScanFiles: number,
  maxDirDepth: number,
  maxScanDirs: number,
  signal?: AbortSignal,
): { readonly files: readonly string[]; readonly truncated: boolean; readonly cancelled: boolean } {
  const collected: string[] = [];
  let truncated = false;
  let cancelled = false;
  let visitedDirs = 0;

  // Iterative DFS stack guarantees bounded call-stack usage even on deeply nested trees.
  const stack: Array<{
    readonly absDir: string;
    readonly relPrefix: string;
    readonly depth: number;
  }> = [{ absDir: realRoot, relPrefix: "", depth: 0 }];

  while (stack.length > 0) {
    if (signal?.aborted) {
      cancelled = true;
      break;
    }
    if (collected.length >= maxScanFiles || visitedDirs >= maxScanDirs) {
      truncated = true;
      break;
    }

    const current = stack.pop()!;
    visitedDirs += 1;

    let dirents;
    try {
      dirents = readdirSync(current.absDir, { withFileTypes: true });
    } catch {
      continue;
    }
    dirents.sort((a, b) => compareAscii(a.name, b.name));

    const childDirs: Array<{
      readonly name: string;
      readonly absDir: string;
      readonly relPrefix: string;
      readonly depth: number;
    }> = [];

    for (const entry of dirents) {
      if (signal?.aborted) {
        cancelled = true;
        break;
      }
      if (entry.isSymbolicLink()) continue;
      if (IGNORED_SEARCH_DIRS.has(entry.name.toLowerCase())) continue;

      const isDir = entry.isDirectory();
      const isFile = !isDir && entry.isFile();
      if (isFile && BINARY_SEARCH_EXTENSIONS.has(extname(entry.name).toLowerCase())) continue;

      const relPath = current.relPrefix === "" ? entry.name : `${current.relPrefix}/${entry.name}`;
      const vis = classifyTreePath(relPath, isDir);
      if (vis.kind === "hidden") continue;

      if (isDir) {
        if (current.depth + 1 > maxDirDepth) {
          truncated = true;
          continue;
        }
        childDirs.push({
          name: entry.name,
          absDir: join(current.absDir, entry.name),
          relPrefix: relPath,
          depth: current.depth + 1,
        });
      } else if (isFile) {
        if (collected.length >= maxScanFiles) {
          truncated = true;
          break;
        }
        collected.push(relPath);
      }
    }

    if (cancelled || collected.length >= maxScanFiles) break;
    if (current.depth === 0) {
      childDirs.sort(
        (a, b) =>
          topLevelDirPriority(a.name) - topLevelDirPriority(b.name) || compareAscii(a.name, b.name),
      );
    }
    // Push subdirectories in reverse visit order so stack pop visits highest-priority dirs first.
    for (let i = childDirs.length - 1; i >= 0; i--) {
      stack.push(childDirs[i]!);
    }
  }

  collected.sort(compareAscii);
  return { files: collected, truncated, cancelled };
}

/**
 * Searches project source and content files using pure literal substring matching.
 * Enforces `pathPolicy`, symlink rejection, binary/size skipping, ASCII sorting, budgets, and `AbortSignal`.
 */
export async function searchProjectFiles(
  projectRoot: string,
  params: ProjectSearchParams,
  options: ProjectSearchExecutionOptions = {},
): Promise<CodeSearchResponse> {
  const { signal } = options;
  const query = params.query;
  const caseSensitive = params.caseSensitive ?? false;
  const wholeWord = params.wholeWord ?? false;
  const maxResults = Math.min(
    DEFAULT_SEARCH_MAX_RESULTS,
    Math.max(1, params.maxResults ?? DEFAULT_SEARCH_MAX_RESULTS),
  );
  const maxFiles = Math.min(
    DEFAULT_SEARCH_MAX_FILES,
    Math.max(1, params.maxFiles ?? DEFAULT_SEARCH_MAX_FILES),
  );
  const maxScanFiles = Math.max(1, params.maxScanFiles ?? MAX_SEARCH_SCAN_FILES);
  const maxScanBytes = Math.max(1, params.maxScanBytes ?? MAX_SEARCH_SCAN_BYTES);

  if (signal?.aborted) {
    return {
      query,
      results: [],
      fileCount: 0,
      totalMatches: 0,
      truncated: false,
      cancelled: true,
    };
  }

  if (query.length === 0 || query.includes("\n") || query.includes("\r")) {
    return { query, results: [], fileCount: 0, totalMatches: 0, truncated: false };
  }

  const maxDirDepth = Math.max(0, options.maxDirDepth ?? MAX_SEARCH_DIR_DEPTH);
  const maxScanDirs = Math.max(1, options.maxScanDirs ?? MAX_SEARCH_SCAN_DIRS);

  const realRoot = realpathSync.native(resolve(projectRoot));
  const walk = collectSearchableFiles(realRoot, maxScanFiles, maxDirDepth, maxScanDirs, signal);
  if (walk.cancelled || signal?.aborted) {
    return {
      query,
      results: [],
      fileCount: 0,
      totalMatches: 0,
      truncated: false,
      cancelled: true,
    };
  }

  const results: CodeSearchMatch[] = [];
  const matchedFiles = new Set<string>();
  let truncated = walk.truncated;
  let scannedBytes = 0;

  for (let i = 0; i < walk.files.length; i++) {
    if (signal?.aborted) {
      return {
        query,
        results,
        fileCount: matchedFiles.size,
        totalMatches: results.length,
        truncated: true,
        cancelled: true,
      };
    }

    // Yield periodically to keep the editor server event loop responsive on large repos.
    if (i > 0 && i % 32 === 0) {
      await Bun.sleep(0);
      if (signal?.aborted) {
        return {
          query,
          results,
          fileCount: matchedFiles.size,
          totalMatches: results.length,
          truncated: true,
          cancelled: true,
        };
      }
    }

    if (
      results.length >= maxResults ||
      matchedFiles.size >= maxFiles ||
      scannedBytes >= maxScanBytes
    ) {
      truncated = true;
      break;
    }

    const relPath = walk.files[i]!;
    const checked = checkProjectPath(realRoot, relPath, "read");
    if (Result.isFailure(checked) || checked.success.hasSymlink || !checked.success.exists) {
      continue;
    }

    const fileRead = readSearchableTextStreaming(
      checked.success.absPath,
      checked.success.identity,
      MAX_SEARCH_FILE_BYTES,
      signal,
    );
    if (signal?.aborted) {
      return {
        query,
        results,
        fileCount: matchedFiles.size,
        totalMatches: results.length,
        truncated: true,
        cancelled: true,
      };
    }
    if (fileRead === null) continue;

    scannedBytes += fileRead.bytesRead;
    const remainingBudget = maxResults - results.length;
    const found = searchTextLines(checked.success.canonicalPath, fileRead.text, {
      query,
      caseSensitive,
      wholeWord,
      maxMatches: remainingBudget,
    });
    if (found.matches.length > 0) {
      matchedFiles.add(checked.success.canonicalPath);
      for (const m of found.matches) results.push(m);
    }
    if (found.truncated) {
      truncated = true;
      break;
    }
  }

  return {
    query,
    results,
    fileCount: matchedFiles.size,
    totalMatches: results.length,
    truncated,
  };
}
