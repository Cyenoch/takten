import { readdir, stat } from "node:fs/promises";
import { extname, isAbsolute, join, relative, resolve } from "node:path";

import {
  atlasFolder,
  DEFAULT_IMAGE_EXTENSIONS,
  isAtlasFolderSource,
  normalizeAtlasEntry,
  type NormalizedAtlasEntry,
  type ResolvedPackOptions,
} from "./config";
import { lexicographicCompare, naturalCompare, normalizePosixPath } from "./sort";
import type { AtlasConfig, AtlasEntryKind, AtlasFolderSource, AtlasPackOptions } from "./types";

export interface ResolvedAtlasInputFrame {
  /** Atlas key owning this frame. */
  readonly key: string;
  /** Member identifier inside the atlas entry (`"cleaver"`, `"slime/idle"`, or `"0"`). */
  readonly member: string;
  /** Canonical logical path relative to `rootDir` (POSIX `/`, no leading slash or `..`). */
  readonly relPath: string;
  /** Physical source path on disk (after optional `resolveSource` override). */
  readonly absPath: string;
}

export interface ResolvedAtlasEntry {
  readonly key: string;
  readonly kind: AtlasEntryKind;
  readonly options: ResolvedPackOptions;
  readonly frames: readonly ResolvedAtlasInputFrame[];
}

export interface ScanAtlasResult {
  readonly entries: readonly ResolvedAtlasEntry[];
  /** Canonical logical relative paths (under `rootDir`) of every source image consumed by any atlas. */
  readonly consumedSources: ReadonlySet<string>;
}

export type SourceResolverHook = (relPath: string, absPath: string) => Promise<string> | string;

export interface ScanAtlasOptions {
  readonly config: AtlasConfig;
  readonly rootDir: string;
  readonly defaults?: AtlasPackOptions;
  readonly overrides?: AtlasPackOptions;
  readonly resolveSource?: SourceResolverHook;
}

function toPatternList(patterns?: string | readonly string[]): readonly Bun.Glob[] {
  if (!patterns) return [];
  const list = typeof patterns === "string" ? [patterns] : patterns;
  return list.map((pattern) => new Bun.Glob(pattern));
}

function matchesAny(globs: readonly Bun.Glob[], rel: string): boolean {
  for (const glob of globs) {
    if (glob.match(rel)) return true;
  }
  return false;
}

/**
 * Resolve `relInput` beneath `rootDir` and verify it cannot escape `rootDir` via `..` or absolute paths.
 */
function resolveWithinRoot(
  rootDir: string,
  relInput: string,
  context: string,
  allowRootSelf = false,
): { readonly absPath: string; readonly canonicalRel: string } {
  const absRoot = resolve(rootDir);
  if (isAbsolute(relInput)) {
    throw new Error(`[atlas] ${context}: path "${relInput}" must be relative to rootDir`);
  }
  const absPath = resolve(absRoot, relInput);
  const rawRel = relative(absRoot, absPath);
  if (
    rawRel === ".." ||
    rawRel.startsWith(`..${join("a", "b")[1]}`) ||
    rawRel.startsWith("../") ||
    isAbsolute(rawRel)
  ) {
    throw new Error(`[atlas] ${context}: path "${relInput}" escapes rootDir "${absRoot}"`);
  }
  const canonicalRel = normalizePosixPath(rawRel);
  if (!allowRootSelf && canonicalRel.length === 0) {
    throw new Error(`[atlas] ${context}: path "${relInput}" must point to a file inside rootDir`);
  }
  return { absPath, canonicalRel };
}

async function collectFilesInFolder(
  absDir: string,
  recursive: boolean,
  prefix = "",
): Promise<string[]> {
  let dirents;
  try {
    dirents = await readdir(absDir, { withFileTypes: true });
  } catch (error) {
    throw new Error(`[atlas] failed to read folder "${absDir}": ${String(error)}`, {
      cause: error,
    });
  }
  const files: string[] = [];
  for (const dirent of dirents) {
    const name = dirent.name;
    if (name.startsWith(".")) continue;
    const full = join(absDir, name);
    const rel = prefix ? `${prefix}/${name}` : name;
    if (dirent.isDirectory()) {
      if (recursive) {
        files.push(...(await collectFilesInFolder(full, true, rel)));
      }
    } else if (dirent.isFile()) {
      files.push(rel);
    } else if (dirent.isSymbolicLink()) {
      let info;
      try {
        info = await stat(full);
      } catch (error) {
        throw new Error(`[atlas] broken symlink in folder scan: "${full}"`, { cause: error });
      }
      if (info.isFile()) files.push(rel);
      else if (info.isDirectory() && recursive) {
        files.push(...(await collectFilesInFolder(full, true, rel)));
      }
    }
  }
  return files;
}

async function resolveAndCollectFrame(
  key: string,
  member: string,
  relInput: string,
  context: string,
  rootDir: string,
  resolveSource: SourceResolverHook | undefined,
  consumedSources: Set<string>,
): Promise<ResolvedAtlasInputFrame> {
  const { absPath: defaultAbs, canonicalRel } = resolveWithinRoot(rootDir, relInput, context);
  const resolvedAbs = resolveSource ? await resolveSource(canonicalRel, defaultAbs) : defaultAbs;
  if (!(await Bun.file(resolvedAbs).exists())) {
    throw new Error(`[atlas] missing image for ${context}: ${resolvedAbs}`);
  }
  consumedSources.add(canonicalRel);
  return {
    key,
    member,
    relPath: canonicalRel,
    absPath: resolvedAbs,
  };
}

async function scanFolderEntry(
  normalized: NormalizedAtlasEntry,
  folder: AtlasFolderSource,
  rootDir: string,
  resolveSource: SourceResolverHook | undefined,
  consumedSources: Set<string>,
): Promise<ResolvedAtlasEntry> {
  const { absPath: absDir, canonicalRel: relDir } = resolveWithinRoot(
    rootDir,
    folder.dir,
    `"${normalized.key}" folder`,
    true,
  );
  const recursive = folder.recursive ?? true;
  const extensions = new Set(
    (folder.extensions ?? DEFAULT_IMAGE_EXTENSIONS).map((ext) =>
      ext.startsWith(".") ? ext.toLowerCase() : `.${ext.toLowerCase()}`,
    ),
  );
  const includes = toPatternList(folder.include);
  const excludes = toPatternList(folder.exclude);

  const rawFiles = await collectFilesInFolder(absDir, recursive);
  const matched = rawFiles
    .map((f) => normalizePosixPath(f))
    .filter((relInFolder) => {
      const ext = extname(relInFolder).toLowerCase();
      if (!extensions.has(ext)) return false;
      if (includes.length > 0 && !matchesAny(includes, relInFolder)) return false;
      if (excludes.length > 0 && matchesAny(excludes, relInFolder)) return false;
      return true;
    })
    .map((relInFolder) => {
      const ext = extname(relInFolder);
      const rawName = relInFolder.slice(0, relInFolder.length - ext.length);
      const name = folder.nameTransform ? folder.nameTransform(rawName) : rawName;
      return {
        name,
        relInFolder,
        relPath: relDir ? `${relDir}/${relInFolder}` : relInFolder,
      };
    });

  if (matched.length === 0) {
    throw new Error(
      `[atlas] "${normalized.key}": folder "${folder.dir}" matched 0 images (recursive=${recursive})`,
    );
  }

  const sortOpt = folder.sort ?? "natural";
  if (typeof sortOpt === "function") {
    matched.sort((a, b) =>
      sortOpt({ name: a.name, relPath: a.relPath }, { name: b.name, relPath: b.relPath }),
    );
  } else {
    const cmp = sortOpt === "lexicographic" ? lexicographicCompare : naturalCompare;
    matched.sort((a, b) => cmp(a.name, b.name) || cmp(a.relPath, b.relPath));
  }

  const mode: AtlasEntryKind = folder.mode ?? "named";
  const seenMembers = new Set<string>();
  const frames: ResolvedAtlasInputFrame[] = [];

  for (let i = 0; i < matched.length; i++) {
    const item = matched[i]!;
    const member = mode === "sequence" ? String(i) : normalizePosixPath(item.name);
    if (!member) {
      throw new Error(
        `[atlas] "${normalized.key}": empty frame name computed for "${item.relPath}"`,
      );
    }
    if (seenMembers.has(member)) {
      throw new Error(
        `[atlas] "${normalized.key}": duplicate frame name "${member}" (from "${item.relPath}")`,
      );
    }
    seenMembers.add(member);
    frames.push(
      await resolveAndCollectFrame(
        normalized.key,
        member,
        item.relPath,
        `"${normalized.key}" frame "${member}"`,
        rootDir,
        resolveSource,
        consumedSources,
      ),
    );
  }

  return {
    key: normalized.key,
    kind: mode,
    options: normalized.options,
    frames,
  };
}

/**
 * Resolve every entry in an `AtlasConfig` (folders, arrays, named maps) into canonical
 * ordered input frames with strict root containment, existence, and duplicate checks.
 */
export async function scanAtlasConfig(options: ScanAtlasOptions): Promise<ScanAtlasResult> {
  const { config, rootDir, defaults, overrides, resolveSource } = options;
  const entries: ResolvedAtlasEntry[] = [];
  const consumedSources = new Set<string>();

  for (const [key, rawEntry] of Object.entries(config)) {
    const normalized = normalizeAtlasEntry(key, rawEntry, defaults, overrides);
    const { images } = normalized;

    if (typeof images === "string") {
      entries.push(
        await scanFolderEntry(
          normalized,
          atlasFolder(images),
          rootDir,
          resolveSource,
          consumedSources,
        ),
      );
      continue;
    }

    if (isAtlasFolderSource(images)) {
      entries.push(
        await scanFolderEntry(normalized, images, rootDir, resolveSource, consumedSources),
      );
      continue;
    }

    if (Array.isArray(images)) {
      if (images.length === 0) {
        throw new Error(`[atlas] "${key}": image list must not be empty`);
      }
      const frames: ResolvedAtlasInputFrame[] = [];
      for (let i = 0; i < images.length; i++) {
        frames.push(
          await resolveAndCollectFrame(
            key,
            String(i),
            images[i]!,
            `"${key}#${i}"`,
            rootDir,
            resolveSource,
            consumedSources,
          ),
        );
      }
      entries.push({
        key,
        kind: "sequence",
        options: normalized.options,
        frames,
      });
      continue;
    }

    // Named record map: keys must already be canonical so compile-time literals match runtime keys
    const pairs = Object.entries(images);
    if (pairs.length === 0) {
      throw new Error(`[atlas] "${key}": named image map must not be empty`);
    }
    const frames: ResolvedAtlasInputFrame[] = [];
    const seen = new Set<string>();
    for (const [rawName, rawPath] of pairs) {
      const canonicalName = normalizePosixPath(rawName);
      if (!canonicalName || canonicalName !== rawName) {
        throw new Error(
          `[atlas] "${key}": named frame key "${rawName}" must be non-empty canonical POSIX path without leading/trailing slashes or backslashes`,
        );
      }
      if (seen.has(canonicalName)) {
        throw new Error(`[atlas] "${key}": duplicate frame name "${canonicalName}"`);
      }
      seen.add(canonicalName);
      frames.push(
        await resolveAndCollectFrame(
          key,
          canonicalName,
          rawPath,
          `"${key}/${canonicalName}"`,
          rootDir,
          resolveSource,
          consumedSources,
        ),
      );
    }
    entries.push({
      key,
      kind: "named",
      options: normalized.options,
      frames,
    });
  }

  return { entries, consumedSources };
}
