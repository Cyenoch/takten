import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

import { CONTROLLED_TSCONFIG_NAME } from "../../contentMapper/controlledConfig";
import { parseJsonc } from "../../jsonc";
import { CASE_INSENSITIVE_FS, TSCONFIG_FILE_NAME } from "./constants";

export { parseJsonc };

export function hashSourceText(text: string): string {
  const normalized = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  return createHash("sha256").update(normalized, "utf8").digest("hex");
}

export function normalizePathForCompare(path: string): string {
  const fwd = path.replaceAll("\\", "/");
  return CASE_INSENSITIVE_FS ? fwd.toLowerCase() : fwd;
}

export function makePathMatcher(dirs: readonly string[]): (path: string) => boolean {
  const prefixes = dirs.map((dir) => `${normalizePathForCompare(dir).replace(/\/+$/, "")}/`);
  return (path: string) => {
    const normalized = normalizePathForCompare(path);
    return prefixes.some((prefix) => normalized.startsWith(prefix));
  };
}

export function readEngineJsonHints(projectRoot: string): {
  readonly i18nDir: string;
  readonly tablesDir: string;
  readonly extraManaged: readonly string[];
} {
  let i18nDir = "locales";
  const tablesDir = "tables";
  const extraManaged: string[] = [];
  const configPath = join(projectRoot, "takten.json");
  if (!existsSync(configPath)) return { i18nDir, tablesDir, extraManaged };
  try {
    const raw = parseJsonc(readFileSync(configPath, "utf8")) as {
      readonly i18n?: {
        readonly dir?: unknown;
        readonly targetOverlays?: Record<string, Record<string, unknown>>;
      };
    };
    if (typeof raw?.i18n?.dir === "string" && raw.i18n.dir.length > 0) {
      i18nDir = raw.i18n.dir.replace(/^\/+|\/+$/g, "");
    }
    if (raw?.i18n?.targetOverlays && typeof raw.i18n.targetOverlays === "object") {
      for (const targetMap of Object.values(raw.i18n.targetOverlays)) {
        if (!targetMap || typeof targetMap !== "object") continue;
        for (const overlayPath of Object.values(targetMap)) {
          if (typeof overlayPath === "string" && overlayPath.length > 0) {
            extraManaged.push(overlayPath.replaceAll("\\", "/"));
          }
        }
      }
    }
  } catch {
    // Malformed takten.json is still hashed as a managed file; skip hint parsing.
  }
  return { i18nDir, tablesDir, extraManaged };
}

export function resolveTsconfigExtendsTarget(currentAbs: string, spec: string): string | null {
  const normalized = spec.replaceAll("\\", "/");
  const base = resolve(dirname(currentAbs), normalized);
  const candidates = base.endsWith(".json")
    ? [base]
    : [base, `${base}.json`, join(base, "tsconfig.json")];
  for (const cand of candidates) {
    try {
      if (existsSync(cand) && statSync(cand).isFile()) return cand;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Resolves a TypeScript `references[].path` entry relative to the declaring tsconfig's directory.
 * Unlike `extends`, `references[].path` is always a filesystem path (never a package specifier),
 * accepting both custom filenames (`"child/settings.json"`) and directories (`"child"` → `"child/tsconfig.json"`).
 */
export function resolveTsconfigReferenceTarget(currentAbs: string, refPath: string): string | null {
  const normalized = refPath.replaceAll("\\", "/");
  const base = resolve(dirname(currentAbs), normalized);
  try {
    if (!existsSync(base)) return null;
    const st = statSync(base);
    if (st.isFile()) return base;
    if (st.isDirectory()) {
      const nested = join(base, "tsconfig.json");
      return existsSync(nested) && statSync(nested).isFile() ? nested : null;
    }
    return null;
  } catch {
    return null;
  }
}

export function isResolutionConfigFile(relPath: string): boolean {
  const normalized = relPath.replaceAll("\\", "/").replace(/^\.\//, "");
  if (normalized === "package.json" || normalized === "takten.json") return true;
  if (normalized.startsWith(".takten/")) {
    return TSCONFIG_FILE_NAME.test(normalized.slice(".takten/".length));
  }
  const base = normalized.split("/").pop() ?? normalized;
  return TSCONFIG_FILE_NAME.test(base);
}

/** Compares two config hash maps and returns human-readable divergence details if any differ. */
export function diffConfigHashes(
  baseline: Readonly<Record<string, string>>,
  current: Readonly<Record<string, string>>,
): {
  readonly changed: readonly string[];
  readonly added: readonly string[];
  readonly removed: readonly string[];
} {
  const changed: string[] = [];
  const added: string[] = [];
  const removed: string[] = [];
  for (const [file, hash] of Object.entries(current)) {
    const prev = baseline[file];
    if (prev === undefined) added.push(file);
    else if (prev !== hash) changed.push(file);
  }
  for (const file of Object.keys(baseline)) {
    if (!(file in current)) removed.push(file);
  }
  changed.sort();
  added.sort();
  removed.sort();
  return { changed, added, removed };
}

export function isInsideDir(root: string, target: string): boolean {
  const rel = relative(root, target);
  return !rel.startsWith("..") && !isAbsolute(rel);
}

export function insideProjectRoot(root: string, filePath: string): string | null {
  const rel = relative(root, filePath);
  return rel.startsWith("..") || isAbsolute(rel) ? null : rel.replaceAll("\\", "/");
}

export function canonicalizeFsPath(absPath: string): string {
  try {
    return realpathSync(absPath);
  } catch {
    return resolve(absPath);
  }
}

export function toProjectRelativePath(projectRoot: string, absPath: string): string | null {
  const rel = relative(projectRoot, absPath);
  if (rel.startsWith("..") || isAbsolute(rel)) return null;
  return rel.replaceAll("\\", "/");
}

export function discoverDiskSnapshotTsconfigs(projectRoot: string): string[] {
  const queue: string[] = [];
  const visited = new Set<string>();
  const configs: string[] = [];

  const enqueue = (absPath: string | null) => {
    if (!absPath || !existsSync(absPath)) return;
    const canonical = canonicalizeFsPath(absPath);
    if (
      canonical.endsWith(`/${CONTROLLED_TSCONFIG_NAME}`) ||
      canonical.endsWith(`\\${CONTROLLED_TSCONFIG_NAME}`)
    ) {
      return;
    }
    if (visited.has(canonical)) return;
    visited.add(canonical);
    queue.push(canonical);
  };

  enqueue(join(projectRoot, ".takten/tsconfig.solution.json"));
  enqueue(join(projectRoot, "tsconfig.json"));
  if (
    !existsSync(join(projectRoot, ".takten/tsconfig.solution.json")) &&
    !existsSync(join(projectRoot, "tsconfig.json"))
  ) {
    enqueue(join(projectRoot, ".takten/tsconfig.json"));
  }
  try {
    for (const entry of readdirSync(projectRoot, { withFileTypes: true })) {
      if (
        entry.isFile() &&
        entry.name !== CONTROLLED_TSCONFIG_NAME &&
        /^tsconfig(?:\..+)?\.json$/i.test(entry.name)
      ) {
        enqueue(join(projectRoot, entry.name));
      }
    }
  } catch {
    // Ignore unreadable root during tsconfig discovery.
  }

  while (queue.length > 0) {
    const configPath = queue.shift()!;
    configs.push(configPath);
    let parsed: Record<string, unknown> | null = null;
    try {
      const raw = parseJsonc(readFileSync(configPath, "utf8"));
      if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
        parsed = raw as Record<string, unknown>;
      }
    } catch {
      parsed = null;
    }
    const refs =
      parsed && Array.isArray(parsed.references) ? (parsed.references as readonly unknown[]) : [];
    for (const ref of refs) {
      if (typeof ref !== "object" || ref === null) continue;
      const refPath = (ref as { readonly path?: unknown }).path;
      if (typeof refPath !== "string") continue;
      enqueue(resolveTsconfigReferenceTarget(configPath, refPath));
    }
  }

  return configs;
}

interface TsconfigPatternList {
  readonly baseDir: string;
  readonly entries: readonly string[];
}

interface TsconfigPathsConfig {
  readonly baseDir: string;
  readonly entries: Readonly<Record<string, readonly string[]>>;
}

interface EffectiveTsconfig {
  readonly files?: TsconfigPatternList;
  readonly include?: TsconfigPatternList;
  readonly exclude?: TsconfigPatternList;
  readonly allowJs?: boolean;
  readonly checkJs?: boolean;
  readonly outDir?: string;
  readonly baseUrl?: string;
  readonly paths?: TsconfigPathsConfig;
}

export function createTsconfigMatcher(projectRoot: string) {
  const canonicalRoot = canonicalizeFsPath(projectRoot);
  const parsedCache = new Map<string, Record<string, unknown> | null>();

  const readTsconfig = (absPath: string): Record<string, unknown> | null => {
    const key = canonicalizeFsPath(absPath);
    if (parsedCache.has(key)) return parsedCache.get(key) ?? null;
    try {
      const raw = parseJsonc(readFileSync(key, "utf8"));
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        parsedCache.set(key, null);
        return null;
      }
      const record = raw as Record<string, unknown>;
      parsedCache.set(key, record);
      return record;
    } catch {
      parsedCache.set(key, null);
      return null;
    }
  };

  const resolveTsconfigDir = (baseDir: string, leafDir: string, rawDir: string): string => {
    let base = baseDir;
    let spec = rawDir.replaceAll("\\", "/");
    if (spec === "${configDir}") {
      return leafDir;
    }
    if (spec.startsWith("${configDir}/")) {
      base = leafDir;
      spec = spec.slice("${configDir}/".length);
    }
    return resolve(base, spec);
  };

  const effectiveCache = new Map<string, EffectiveTsconfig>();
  const resolveEffectiveTsconfig = (
    configPath: string,
    visiting: Set<string>,
    leafDirOverride?: string,
  ): EffectiveTsconfig => {
    const canonical = canonicalizeFsPath(configPath);
    const leafDir = leafDirOverride ?? dirname(canonical);
    if (!leafDirOverride) {
      const cached = effectiveCache.get(canonical);
      if (cached) return cached;
    }
    if (visiting.has(canonical)) return {};
    const parsed = readTsconfig(canonical);
    if (!parsed) return {};
    visiting.add(canonical);

    let merged: EffectiveTsconfig = {};
    const extendsList =
      typeof parsed.extends === "string"
        ? [parsed.extends]
        : Array.isArray(parsed.extends)
          ? parsed.extends.filter((item): item is string => typeof item === "string")
          : [];
    for (const spec of extendsList) {
      const normalized = spec.replaceAll("\\", "/");
      const isRelativeOrAbsolute =
        normalized.startsWith("./") || normalized.startsWith("../") || isAbsolute(normalized);
      if (!isRelativeOrAbsolute) continue;
      const parentAbs = resolveTsconfigExtendsTarget(canonical, normalized);
      if (!parentAbs) continue;
      const parent = resolveEffectiveTsconfig(parentAbs, visiting, leafDir);
      merged = {
        files: parent.files ?? merged.files,
        include: parent.include ?? merged.include,
        exclude: parent.exclude ?? merged.exclude,
        allowJs: parent.allowJs ?? merged.allowJs,
        checkJs: parent.checkJs ?? merged.checkJs,
        outDir: parent.outDir ?? merged.outDir,
        baseUrl: parent.baseUrl ?? merged.baseUrl,
        paths: parent.paths ?? merged.paths,
      };
    }

    const ownDir = dirname(canonical);
    if (Array.isArray(parsed.files)) {
      merged = {
        ...merged,
        files: {
          baseDir: ownDir,
          entries: parsed.files.filter((item): item is string => typeof item === "string"),
        },
      };
    }
    if (Array.isArray(parsed.include)) {
      merged = {
        ...merged,
        include: {
          baseDir: ownDir,
          entries: parsed.include.filter((item): item is string => typeof item === "string"),
        },
      };
    }
    if (Array.isArray(parsed.exclude)) {
      merged = {
        ...merged,
        exclude: {
          baseDir: ownDir,
          entries: parsed.exclude.filter((item): item is string => typeof item === "string"),
        },
      };
    }

    const compilerOpts =
      parsed.compilerOptions &&
      typeof parsed.compilerOptions === "object" &&
      !Array.isArray(parsed.compilerOptions)
        ? (parsed.compilerOptions as Record<string, unknown>)
        : null;
    if (compilerOpts) {
      if (typeof compilerOpts.allowJs === "boolean") {
        merged = { ...merged, allowJs: compilerOpts.allowJs };
      }
      if (typeof compilerOpts.checkJs === "boolean") {
        merged = { ...merged, checkJs: compilerOpts.checkJs };
      }
      if (typeof compilerOpts.outDir === "string" && compilerOpts.outDir.length > 0) {
        const absOut = resolveTsconfigDir(ownDir, leafDir, compilerOpts.outDir);
        const relOut = insideProjectRoot(canonicalRoot, absOut);
        if (relOut !== null && relOut !== "") {
          merged = { ...merged, outDir: relOut.replace(/\/+$/, "") };
        }
      }
      if (typeof compilerOpts.baseUrl === "string" && compilerOpts.baseUrl.length > 0) {
        const absBase = resolveTsconfigDir(ownDir, leafDir, compilerOpts.baseUrl);
        merged = { ...merged, baseUrl: absBase };
      }
      if (
        compilerOpts.paths &&
        typeof compilerOpts.paths === "object" &&
        !Array.isArray(compilerOpts.paths)
      ) {
        const entries: Record<string, readonly string[]> = {};
        for (const [pat, targets] of Object.entries(
          compilerOpts.paths as Record<string, unknown>,
        )) {
          if (Array.isArray(targets)) {
            const strings = targets.filter((t): t is string => typeof t === "string");
            if (strings.length > 0) entries[pat] = strings;
          }
        }
        merged = {
          ...merged,
          paths: {
            baseDir: merged.baseUrl ?? ownDir,
            entries,
          },
        };
      }
    }

    visiting.delete(canonical);
    if (!leafDirOverride) effectiveCache.set(canonical, merged);
    return merged;
  };

  const hasGlobMeta = (pattern: string) => /[*?[\]{}]/.test(pattern);

  const matchGlob = (pattern: string, candidate: string): boolean => {
    try {
      if (new Bun.Glob(pattern).match(candidate)) return true;
      const lastSegment = pattern.slice(pattern.lastIndexOf("/") + 1);
      if (lastSegment !== "" && !hasGlobMeta(lastSegment) && !lastSegment.includes(".")) {
        return new Bun.Glob(`${pattern}/**`).match(candidate);
      }
      return false;
    } catch {
      return false;
    }
  };

  const matchesTsconfigPattern = (
    baseDir: string,
    leafDir: string,
    rawPattern: string,
    fileRel: string,
  ): boolean => {
    let effectiveBase = baseDir;
    let pattern = rawPattern.replaceAll("\\", "/").replace(/\/+$/, "");
    if (pattern === "${configDir}") {
      effectiveBase = leafDir;
      pattern = ".";
    } else if (pattern.startsWith("${configDir}/")) {
      effectiveBase = leafDir;
      pattern = pattern.slice("${configDir}/".length);
    }
    pattern = pattern.replace(/^\.\//, "").replace(/\/+$/, "");
    if (pattern === "") return false;

    while (pattern === ".." || pattern.startsWith("../")) {
      effectiveBase = dirname(effectiveBase);
      pattern = pattern === ".." ? "." : pattern.slice(3);
    }
    if (isAbsolute(pattern)) {
      const absFile = join(canonicalRoot, fileRel).replaceAll("\\", "/");
      if (!hasGlobMeta(pattern)) {
        return absFile === pattern || absFile.startsWith(`${pattern}/`);
      }
      return matchGlob(pattern, absFile);
    }

    const relFromBase = relative(effectiveBase, join(canonicalRoot, fileRel)).replaceAll("\\", "/");
    if (relFromBase.startsWith("..") || isAbsolute(relFromBase)) return false;
    if (!hasGlobMeta(pattern)) {
      if (relFromBase === pattern) return true;
      return pattern === "." ? true : relFromBase.startsWith(`${pattern}/`);
    }
    return matchGlob(pattern, relFromBase);
  };

  const resolveFilesEntry = (filesList: TsconfigPatternList, leafDir: string, rawSpec: string) => {
    let baseDir = filesList.baseDir;
    let spec = rawSpec.replaceAll("\\", "/");
    if (spec.startsWith("${configDir}/")) {
      baseDir = leafDir;
      spec = spec.slice("${configDir}/".length);
    }
    return insideProjectRoot(canonicalRoot, resolve(baseDir, spec));
  };

  const configIncludesFile = (configPath: string, fileRel: string): boolean => {
    const leafDir = dirname(configPath);
    const effective = resolveEffectiveTsconfig(configPath, new Set());
    if (effective.files) {
      for (const rawSpec of effective.files.entries) {
        if (resolveFilesEntry(effective.files, leafDir, rawSpec) === fileRel) return true;
      }
    }
    const isExcluded = effective.exclude
      ? effective.exclude.entries.some((pattern) =>
          matchesTsconfigPattern(effective.exclude!.baseDir, leafDir, pattern, fileRel),
        )
      : false;
    if (effective.include) {
      return (
        !isExcluded &&
        effective.include.entries.some((inc) =>
          matchesTsconfigPattern(effective.include!.baseDir, leafDir, inc, fileRel),
        )
      );
    }
    if (effective.files) return false;

    const relDir = insideProjectRoot(canonicalRoot, leafDir);
    if (relDir === null || relDir.startsWith(".takten")) return false;
    if (isExcluded) return false;
    return relDir === "" || fileRel.startsWith(`${relDir}/`);
  };

  const configAllowsJsFile = (configPath: string, fileRel: string): boolean => {
    const effective = resolveEffectiveTsconfig(configPath, new Set());
    if (!effective.allowJs && !effective.checkJs) return false;
    return configIncludesFile(configPath, fileRel);
  };

  const getEffectiveConfig = (configPath: string): EffectiveTsconfig =>
    resolveEffectiveTsconfig(configPath, new Set());

  const resolveSpecifierFromConfigs = (
    configPaths: readonly string[],
    specifier: string,
  ): string[] => {
    const candidates: string[] = [];
    for (const configPath of configPaths) {
      const effective = resolveEffectiveTsconfig(configPath, new Set());
      const leafDir = dirname(canonicalizeFsPath(configPath));
      if (effective.paths) {
        for (const [pattern, targets] of Object.entries(effective.paths.entries)) {
          const starIdx = pattern.indexOf("*");
          let matchedWildcard: string | null = null;
          if (starIdx === -1) {
            if (pattern === specifier) matchedWildcard = "";
          } else {
            const prefix = pattern.slice(0, starIdx);
            const suffix = pattern.slice(starIdx + 1);
            if (
              specifier.length >= prefix.length + suffix.length &&
              specifier.startsWith(prefix) &&
              specifier.endsWith(suffix)
            ) {
              matchedWildcard = specifier.slice(prefix.length, specifier.length - suffix.length);
            }
          }
          if (matchedWildcard === null) continue;
          for (const rawTarget of targets) {
            const replaced = rawTarget.replaceAll("*", matchedWildcard).replaceAll("\\", "/");
            const absTarget = resolveTsconfigDir(effective.paths.baseDir, leafDir, replaced);
            const rel = insideProjectRoot(canonicalRoot, absTarget);
            if (rel !== null) candidates.push(rel);
          }
        }
      }
      if (effective.baseUrl && !specifier.startsWith(".")) {
        const absTarget = resolve(effective.baseUrl, specifier);
        const rel = insideProjectRoot(canonicalRoot, absTarget);
        if (rel !== null) candidates.push(rel);
      }
    }
    return candidates;
  };

  const pickAnchor = (
    configPath: string,
    sourceFiles: readonly string[],
    sourceSet: ReadonlySet<string>,
    pick: (file: string | undefined) => boolean,
  ): void => {
    const leafDir = dirname(configPath);
    const effective = resolveEffectiveTsconfig(configPath, new Set());
    if (effective.files) {
      for (const rawSpec of effective.files.entries) {
        const rel = resolveFilesEntry(effective.files, leafDir, rawSpec);
        if (rel !== null && sourceSet.has(rel)) {
          pick(rel);
          return;
        }
      }
    }
    const match = sourceFiles.find((file) => configIncludesFile(configPath, file));
    if (match) pick(match);
  };

  return {
    configIncludesFile,
    configAllowsJsFile,
    getEffectiveConfig,
    resolveSpecifierFromConfigs,
    pickAnchor,
  };
}
