import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import {
  createScanner,
  LanguageVariant,
  SyntaxKind,
  tokenIsIdentifierOrKeyword,
} from "typescript/ast";

import { CONTROLLED_TSCONFIG_NAME } from "../contentMapper/controlledConfig";
import { parseJsonc } from "../jsonc";

import type {
  TsApiModules,
  TsCallExpression,
  TsChecker,
  TsElementAccessExpression,
  TsExpression,
  TsNode,
  TsNodeHandle,
  TsObjectBindingPattern,
  TsProject,
  TsPropertyAccessExpression,
  TsSnapshot,
  TsSourceFile,
  TsSymbol,
  TsType,
} from "./tsApi";
import type {
  CodeLocation,
  CodeRefConfidence,
  CodeRefScanActivity,
  CodeRefSite,
  CodeRefTarget,
  CoverageStatus,
  DiskFreshnessResult,
  MissingMessageTemplateRef,
  ReferenceScanContext,
  TableCoverage,
  TsCodeRefSnapshot,
  UnknownCodeReason,
} from "./types";

const TS_FILE_EXT = /\.(?:[cm]?tsx?)$/;
const JS_FILE_EXT = /\.(?:[cm]?jsx?)$/;
const DECL_FILE_EXT = /\.d\.[cm]?ts$/;
const TSCONFIG_FILE_NAME = /^tsconfig(?:\.[^/]+)?\.json$/;
const IGNORED_DIRS = new Set(["node_modules", "dist", ".takten", ".git", "releases"]);
const ALWAYS_SKIPPED_RUNTIME_DIRS = new Set([
  "node_modules",
  ".git",
  ".takten",
  ".agents",
  ".claude",
  ".codex",
  ".vscode",
  ".idea",
  ".cursor",
]);
const CASE_INSENSITIVE_FS = process.platform === "darwin" || process.platform === "win32";
const MAX_EXPANSION = 256;
const CONTEXTUAL_CONCURRENCY = 8;

/** Semantic diagnostic codes that break module, symbol, or type resolution. */
const BLOCKING_SEMANTIC_CODES = new Set([
  2304, // Cannot find name
  2305, // Module has no exported member
  2307, // Cannot find module
  2503, // Cannot find namespace
  2552, // Cannot find name (did you mean)
  2614, // Module has no exported member (default)
  2724, // Module has no exported member (did you mean)
  2792, // Cannot find module (moduleResolution)
  6053, // File not found
  6054, // Unsupported file extension
]);

const TABLES_KEYED_METHODS = new Set(["get", "tryGet", "has"]);
const TABLES_COLLECTION_METHODS = new Set([
  "all",
  "ids",
  "keys",
  "byGroup",
  "groups",
  "groupKeys",
  "prefix",
  "constants",
  "values",
]);
const TABLES_SAFE_METHODS = new Set(["load", "isLoaded", "invalidateSubpackage"]);
const TABLES_METHODS = new Set([
  ...TABLES_KEYED_METHODS,
  "byId",
  ...TABLES_COLLECTION_METHODS,
  ...TABLES_SAFE_METHODS,
]);
const LOADED_TABLE_SENSITIVE_PROPS = new Set([
  ...TABLES_KEYED_METHODS,
  "byId",
  ...TABLES_COLLECTION_METHODS,
]);
const LOADED_TABLE_TYPE_NAMES = new Set([
  "LoadedTable",
  "LoadedCompositeTable",
  "LoadedGroupedTable",
  "LoadedConstantsTable",
]);
const TABLES_SERVICE_TYPE_NAMES = new Set(["TablesApi", "TablesService", "Tables"]);
const DECODED_TABLE_VIEW_TYPE_NAMES = new Set([
  "DecodedSingleTableView",
  "DecodedCompositeTableView",
  "DecodedGroupedTableView",
  "DecodedConstantsTableView",
]);
const I18N_SERVICE_TYPE_NAMES = new Set(["I18n", "InternalI18n"]);
const TEXT_API_TYPE_NAMES = new Set(["TextApi", "MessageSource", "TextService"]);
const TABLE_REF_TYPE_NAMES = new Set([
  "MainTableRef",
  "SubpackageTableRef",
  "TableRef",
  "MainCompositeTableRef",
  "SubpackageCompositeTableRef",
  "CompositeTableRef",
  "MainGroupedTableRef",
  "SubpackageGroupedTableRef",
  "GroupedTableRef",
  "MainConstantsTableRef",
  "SubpackageConstantsTableRef",
  "ConstantsTableRef",
  "AnyMainTableRef",
  "AnySubpackageTableRef",
  "AnyTableRef",
]);
const SINGLE_KEY_TABLE_REF_TYPE_NAMES = new Set(["MainTableRef", "SubpackageTableRef", "TableRef"]);
const CONSTANTS_TABLE_REF_TYPE_NAMES = new Set([
  "MainConstantsTableRef",
  "SubpackageConstantsTableRef",
  "ConstantsTableRef",
]);
const I18N_SENSITIVE_PROPS = new Set(["t", "message"]);
const WEAKMAP_KEY_METHODS = new Set(["get", "has", "set", "delete"]);

export interface ProjectDiskManifest {
  readonly tsFiles: readonly string[];
  readonly jsFiles: readonly string[];
  readonly managedFiles: readonly string[];
  /** All TS module-resolution config files (`tsconfig*.json`, `package.json`, and recursive `extends` targets). */
  readonly configFiles: readonly string[];
  readonly fileHashes: Readonly<Record<string, string>>;
  readonly unreadablePaths: readonly string[];
  readonly i18nDir: string;
  readonly tablesDir: string;
}

export interface CodeReferenceScanOptions {
  readonly projectRoot: string;
  readonly tsApi: TsApiModules;
  readonly snapshot: TsSnapshot;
  readonly revision: number;
  readonly epoch: number;
  readonly engineDirs: {
    readonly i18nDirs: readonly string[];
    readonly textDirs: readonly string[];
    readonly tablesDirs: readonly string[];
  };
  readonly toDisplayPath: (fsPath: string) => string | null;
  readonly context?: ReferenceScanContext;
  /** Config file hashes (`tsconfig*.json`, `package.json`, `.takten/tsconfig*.json`) actually synced to LSP. */
  readonly syncedConfigHashes?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

type ProvenanceResult =
  | { readonly closed: true; readonly values: readonly string[] }
  | { readonly closed: false; readonly reason: string };

interface MutableTableMeta {
  readonly rowIds: Set<string>;
  readonly columns: Set<string>;
}

interface SnapshotMetadata {
  readonly knownMessageKeys: Set<string>;
  readonly knownTables: Map<string, MutableTableMeta>;
}

export function hashSourceText(text: string): string {
  const normalized = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  return createHash("sha256").update(normalized, "utf8").digest("hex");
}

function normalizePathForCompare(path: string): string {
  const fwd = path.replaceAll("\\", "/");
  return CASE_INSENSITIVE_FS ? fwd.toLowerCase() : fwd;
}

function makePathMatcher(dirs: readonly string[]): (path: string) => boolean {
  const prefixes = dirs.map((dir) => `${normalizePathForCompare(dir).replace(/\/+$/, "")}/`);
  return (path: string) => {
    const normalized = normalizePathForCompare(path);
    return prefixes.some((prefix) => normalized.startsWith(prefix));
  };
}

function readEngineJsonHints(projectRoot: string): {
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

export { parseJsonc } from "../jsonc";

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

/**
 * Collects SHA-256 content hashes for all TypeScript module-resolution config files
 * (`tsconfig*.json`, `.takten/tsconfig*.json`, `package.json`, and recursive `extends` targets).
 */
export function collectConfigFileHashes(projectRoot: string): {
  readonly fileHashes: Readonly<Record<string, string>>;
  readonly unreadablePaths: readonly string[];
} {
  const manifest = collectProjectDiskManifest(projectRoot, undefined, {
    skipJsClassification: true,
  });
  const fileHashes: Record<string, string> = {};
  for (const file of manifest.configFiles) {
    const hash = manifest.fileHashes[file];
    if (hash !== undefined) fileHashes[file] = hash;
  }
  return { fileHashes, unreadablePaths: manifest.unreadablePaths };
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

function isInsideDir(root: string, target: string): boolean {
  const rel = relative(root, target);
  return !rel.startsWith("..") && !isAbsolute(rel);
}

function insideProjectRoot(root: string, filePath: string): string | null {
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

interface JsTok {
  readonly kind: SyntaxKind;
  readonly value: string;
  readonly hadLineBreakBefore: boolean;
}

const DIVISION_PREVIOUS_TOKENS = new Set<SyntaxKind>([
  SyntaxKind.Identifier,
  SyntaxKind.PrivateIdentifier,
  SyntaxKind.RequireKeyword,
  SyntaxKind.TypeKeyword,
  SyntaxKind.FromKeyword,
  SyntaxKind.AsKeyword,
  SyntaxKind.NumericLiteral,
  SyntaxKind.BigIntLiteral,
  SyntaxKind.StringLiteral,
  SyntaxKind.NoSubstitutionTemplateLiteral,
  SyntaxKind.TemplateTail,
  SyntaxKind.RegularExpressionLiteral,
  SyntaxKind.TrueKeyword,
  SyntaxKind.FalseKeyword,
  SyntaxKind.NullKeyword,
  SyntaxKind.ThisKeyword,
  SyntaxKind.SuperKeyword,
  SyntaxKind.CloseParenToken,
  SyntaxKind.CloseBracketToken,
  SyntaxKind.PlusPlusToken,
  SyntaxKind.MinusMinusToken,
]);

function tokenizeWithTsScanner(text: string): readonly JsTok[] {
  const scanner = createScanner(true, LanguageVariant.Standard, text);
  const tokens: JsTok[] = [];
  let braceDepth = 0;
  const templateBraceStack: number[] = [];
  let canStartRegex = true;

  let tok = scanner.scan();
  while (tok !== SyntaxKind.EndOfFile) {
    // Recover if malformed source hits a zero-width token (e.g. `##`).
    if (scanner.getTokenEnd() === scanner.getTokenStart()) {
      scanner.resetTokenState(scanner.getTokenStart() + 1);
      tok = scanner.scan();
      continue;
    }

    if (canStartRegex && (tok === SyntaxKind.SlashToken || tok === SyntaxKind.SlashEqualsToken)) {
      tok = scanner.reScanSlashToken();
    } else if (tok === SyntaxKind.GreaterThanToken) {
      tok = scanner.reScanGreaterToken();
    }

    if (tok === SyntaxKind.CloseBraceToken) {
      if (
        templateBraceStack.length > 0 &&
        templateBraceStack[templateBraceStack.length - 1] === braceDepth
      ) {
        braceDepth -= 1;
        templateBraceStack.pop();
        tok = scanner.reScanTemplateToken(false);
      } else {
        if (braceDepth > 0) braceDepth -= 1;
      }
    }

    if (tok === SyntaxKind.OpenBraceToken) {
      braceDepth += 1;
    } else if (tok === SyntaxKind.TemplateHead || tok === SyntaxKind.TemplateMiddle) {
      braceDepth += 1;
      templateBraceStack.push(braceDepth);
    }

    tokens.push({
      kind: tok,
      value: scanner.getTokenValue(),
      hadLineBreakBefore: scanner.hasPrecedingLineBreak(),
    });

    canStartRegex = !DIVISION_PREVIOUS_TOKENS.has(tok);
    tok = scanner.scan();
  }

  return tokens;
}

type JsExpr =
  | { readonly kind: "str"; readonly value: string }
  | { readonly kind: "ident"; readonly name: string }
  | { readonly kind: "import-meta" }
  | { readonly kind: "import-kw" }
  | {
      readonly kind: "member";
      readonly object: JsExpr;
      readonly prop: string | null;
      readonly computedExpr: JsExpr | null;
    }
  | { readonly kind: "call"; readonly callee: JsExpr; readonly args: readonly JsExpr[] }
  | { readonly kind: "new"; readonly callee: JsExpr; readonly args: readonly JsExpr[] }
  | { readonly kind: "typeof"; readonly operand: JsExpr }
  | { readonly kind: "assign"; readonly left: JsExpr; readonly right: JsExpr }
  | { readonly kind: "sequence"; readonly exprs: readonly JsExpr[] }
  | { readonly kind: "array"; readonly elements: readonly JsExpr[] }
  | {
      readonly kind: "object";
      readonly props: readonly {
        readonly keyName: string | null;
        readonly computedExpr: JsExpr | null;
        readonly shorthand: boolean;
        readonly value: JsExpr | null;
        readonly methodParams: readonly JsPattern[] | null;
        readonly methodBody: JsStmt | null;
      }[];
    }
  | {
      readonly kind: "fn";
      readonly params: readonly JsPattern[];
      readonly bodyBlock: JsStmt | null;
      readonly bodyExpr: JsExpr | null;
    }
  | {
      readonly kind: "class";
      readonly superClass: JsExpr | null;
      readonly elements: readonly JsClassElement[];
    }
  | { readonly kind: "unary"; readonly operand: JsExpr }
  | { readonly kind: "binary"; readonly left: JsExpr; readonly right: JsExpr }
  | {
      readonly kind: "cond";
      readonly test: JsExpr;
      readonly whenTrue: JsExpr;
      readonly whenFalse: JsExpr;
    }
  | { readonly kind: "template"; readonly exprs: readonly JsExpr[] }
  | { readonly kind: "lit" };

type JsPattern =
  | { readonly kind: "ident"; readonly name: string }
  | { readonly kind: "assign"; readonly target: JsPattern; readonly defaultExpr: JsExpr }
  | {
      readonly kind: "array";
      readonly elements: readonly JsPattern[];
      readonly rest: JsPattern | null;
    }
  | {
      readonly kind: "object";
      readonly props: readonly {
        readonly keyName: string | null;
        readonly computedExpr: JsExpr | null;
        readonly target: JsPattern;
      }[];
      readonly rest: JsPattern | null;
    }
  | { readonly kind: "ignored" };

type JsClassElement =
  | { readonly kind: "static-block"; readonly body: JsStmt }
  | {
      readonly kind: "member";
      readonly computedExpr: JsExpr | null;
      readonly init: JsExpr | null;
      readonly params: readonly JsPattern[] | null;
      readonly body: JsStmt | null;
    };

type JsStmt =
  | { readonly kind: "block"; readonly body: readonly JsStmt[] }
  | {
      readonly kind: "import";
      readonly source: string;
      readonly defaultLocal: string | null;
      readonly namespaceLocal: string | null;
      readonly named: readonly { readonly imported: string; readonly local: string }[];
    }
  | {
      readonly kind: "export";
      readonly declaration: JsStmt | null;
      readonly expr: JsExpr | null;
    }
  | {
      readonly kind: "reexport";
      readonly source: string;
      readonly star: boolean;
      readonly namespaceName: string | null;
      readonly specifiers: readonly { readonly imported: string; readonly exported: string }[];
    }
  | {
      readonly kind: "var";
      readonly decls: readonly { readonly pattern: JsPattern; readonly init: JsExpr | null }[];
    }
  | {
      readonly kind: "fn";
      readonly name: string | null;
      readonly params: readonly JsPattern[];
      readonly body: JsStmt;
    }
  | {
      readonly kind: "class";
      readonly name: string | null;
      readonly superClass: JsExpr | null;
      readonly elements: readonly JsClassElement[];
    }
  | {
      readonly kind: "for";
      readonly initStmt: JsStmt | null;
      readonly initExpr: JsExpr | null;
      readonly test: JsExpr | null;
      readonly update: JsExpr | null;
      readonly right: JsExpr | null;
      readonly body: JsStmt;
    }
  | {
      readonly kind: "if";
      readonly test: JsExpr;
      readonly consequent: JsStmt;
      readonly alternate: JsStmt | null;
    }
  | { readonly kind: "while"; readonly test: JsExpr; readonly body: JsStmt }
  | {
      readonly kind: "switch";
      readonly discriminant: JsExpr;
      readonly cases: readonly { readonly test: JsExpr | null; readonly body: readonly JsStmt[] }[];
    }
  | {
      readonly kind: "try";
      readonly block: JsStmt;
      readonly catchParam: JsPattern | null;
      readonly catchBlock: JsStmt | null;
      readonly finallyBlock: JsStmt | null;
    }
  | { readonly kind: "expr"; readonly expr: JsExpr }
  | { readonly kind: "empty" };

const RESERVED_ES_KEYWORD_KINDS = new Set<SyntaxKind>([
  SyntaxKind.BreakKeyword,
  SyntaxKind.CaseKeyword,
  SyntaxKind.CatchKeyword,
  SyntaxKind.ClassKeyword,
  SyntaxKind.ConstKeyword,
  SyntaxKind.ContinueKeyword,
  SyntaxKind.DebuggerKeyword,
  SyntaxKind.DefaultKeyword,
  SyntaxKind.DeleteKeyword,
  SyntaxKind.DoKeyword,
  SyntaxKind.ElseKeyword,
  SyntaxKind.EnumKeyword,
  SyntaxKind.ExportKeyword,
  SyntaxKind.ExtendsKeyword,
  SyntaxKind.FalseKeyword,
  SyntaxKind.FinallyKeyword,
  SyntaxKind.ForKeyword,
  SyntaxKind.FunctionKeyword,
  SyntaxKind.IfKeyword,
  SyntaxKind.ImportKeyword,
  SyntaxKind.InKeyword,
  SyntaxKind.InstanceOfKeyword,
  SyntaxKind.NewKeyword,
  SyntaxKind.NullKeyword,
  SyntaxKind.ReturnKeyword,
  SyntaxKind.SuperKeyword,
  SyntaxKind.SwitchKeyword,
  SyntaxKind.ThisKeyword,
  SyntaxKind.ThrowKeyword,
  SyntaxKind.TrueKeyword,
  SyntaxKind.TryKeyword,
  SyntaxKind.TypeOfKeyword,
  SyntaxKind.VarKeyword,
  SyntaxKind.VoidKeyword,
  SyntaxKind.WhileKeyword,
  SyntaxKind.WithKeyword,
]);

const UNARY_PREFIX_KINDS = new Set<SyntaxKind>([
  SyntaxKind.ExclamationToken,
  SyntaxKind.TildeToken,
  SyntaxKind.PlusToken,
  SyntaxKind.MinusToken,
  SyntaxKind.PlusPlusToken,
  SyntaxKind.MinusMinusToken,
  SyntaxKind.VoidKeyword,
  SyntaxKind.DeleteKeyword,
  SyntaxKind.AwaitKeyword,
  SyntaxKind.YieldKeyword,
  SyntaxKind.DotDotDotToken,
]);

const SAFE_IMPORT_META_PROPS = new Set([
  "url",
  "dir",
  "file",
  "path",
  "main",
  "env",
  "hot",
  "dirname",
  "filename",
  "resolve",
  "jest",
]);
const MODULE_SPECIFIERS = new Set(["module", "node:module"]);
const PROCESS_SPECIFIERS = new Set(["process", "node:process"]);
const SAFE_NODE_MODULE_PROPS = new Set(["isBuiltin", "builtinModules"]);
const SAFE_PROCESS_PROPS = new Set([
  "env",
  "argv",
  "cwd",
  "exit",
  "platform",
  "arch",
  "version",
  "versions",
  "pid",
  "ppid",
  "stdout",
  "stderr",
  "stdin",
  "hrtime",
  "nextTick",
  "on",
  "once",
  "off",
  "removeListener",
  "kill",
  "memoryUsage",
  "cpuUsage",
  "uptime",
  "title",
  "emitWarning",
  "execPath",
  "execArgv",
  "chdir",
  "umask",
  "exitCode",
]);
const GLOBAL_OBJECT_NAMES = new Set(["globalThis", "global", "window", "self"]);
const DYNAMIC_LOADER_PROP_NAMES = new Set(["getBuiltinModule", "createRequire", "mainModule"]);

function binaryPrecedence(kind: SyntaxKind): number {
  if (kind >= SyntaxKind.FirstAssignment && kind <= SyntaxKind.LastAssignment) return 2;
  if (kind === SyntaxKind.QuestionToken) return 3;
  if (kind === SyntaxKind.QuestionQuestionToken) return 4;
  if (kind === SyntaxKind.BarBarToken) return 5;
  if (kind === SyntaxKind.AmpersandAmpersandToken) return 6;
  if (kind === SyntaxKind.BarToken) return 7;
  if (kind === SyntaxKind.CaretToken) return 8;
  if (kind === SyntaxKind.AmpersandToken) return 9;
  if (
    kind === SyntaxKind.EqualsEqualsToken ||
    kind === SyntaxKind.ExclamationEqualsToken ||
    kind === SyntaxKind.EqualsEqualsEqualsToken ||
    kind === SyntaxKind.ExclamationEqualsEqualsToken
  ) {
    return 10;
  }
  if (
    kind === SyntaxKind.LessThanToken ||
    kind === SyntaxKind.LessThanEqualsToken ||
    kind === SyntaxKind.GreaterThanToken ||
    kind === SyntaxKind.GreaterThanEqualsToken ||
    kind === SyntaxKind.InKeyword ||
    kind === SyntaxKind.InstanceOfKeyword
  ) {
    return 11;
  }
  if (
    kind === SyntaxKind.LessThanLessThanToken ||
    kind === SyntaxKind.GreaterThanGreaterThanToken ||
    kind === SyntaxKind.GreaterThanGreaterThanGreaterThanToken
  ) {
    return 12;
  }
  if (kind === SyntaxKind.PlusToken || kind === SyntaxKind.MinusToken) return 13;
  if (
    kind === SyntaxKind.AsteriskToken ||
    kind === SyntaxKind.SlashToken ||
    kind === SyntaxKind.PercentToken
  ) {
    return 14;
  }
  if (kind === SyntaxKind.AsteriskAsteriskToken) return 15;
  return -1;
}

function parseRuntimeJsAst(tokens: readonly JsTok[]): {
  readonly statements: readonly JsStmt[];
  readonly complete: boolean;
} {
  let pos = 0;
  let incomplete = false;

  const peek = (offset = 0): JsTok | undefined => tokens[pos + offset];
  const at = (kind: SyntaxKind, offset = 0): boolean => peek(offset)?.kind === kind;
  const consume = (): JsTok | undefined => {
    const t = tokens[pos];
    if (t) pos += 1;
    return t;
  };
  const eat = (kind: SyntaxKind): boolean => {
    if (!at(kind)) return false;
    pos += 1;
    return true;
  };
  const eatSemi = (): void => {
    eat(SyntaxKind.SemicolonToken);
  };
  const isIdentLike = (tok: JsTok | undefined): tok is JsTok =>
    tok !== undefined &&
    (tok.kind === SyntaxKind.Identifier ||
      (tokenIsIdentifierOrKeyword(tok.kind) && !RESERVED_ES_KEYWORD_KINDS.has(tok.kind)));

  const readIdentName = (): string | null => {
    const tok = peek();
    if (!isIdentLike(tok)) return null;
    pos += 1;
    return tok.value;
  };

  const isStaticIdentOrKeyword = (tok: JsTok | undefined): tok is JsTok =>
    tok !== undefined &&
    (tokenIsIdentifierOrKeyword(tok.kind) || tok.kind === SyntaxKind.PrivateIdentifier);

  const staticPropKeyName = (expr: JsExpr | null): string | null =>
    expr?.kind === "str" ? expr.value : null;

  const parseArgList = (): readonly JsExpr[] => {
    const args: JsExpr[] = [];
    if (!eat(SyntaxKind.OpenParenToken)) return args;
    while (pos < tokens.length && !at(SyntaxKind.CloseParenToken)) {
      const prevPos = pos;
      eat(SyntaxKind.DotDotDotToken);
      args.push(parseExpr(1));
      if (!eat(SyntaxKind.CommaToken)) break;
      if (pos === prevPos) break;
    }
    if (!eat(SyntaxKind.CloseParenToken)) incomplete = true;
    return args;
  };

  const parseTemplate = (): JsExpr => {
    const exprs: JsExpr[] = [];
    consume(); // TemplateHead
    while (pos < tokens.length) {
      const prevPos = pos;
      exprs.push(parseExpr(0));
      if (eat(SyntaxKind.TemplateMiddle)) continue;
      if (eat(SyntaxKind.TemplateTail)) break;
      incomplete = true;
      if (pos === prevPos) pos += 1;
      break;
    }
    return { kind: "template", exprs };
  };

  const parsePattern = (): JsPattern => {
    const tok = peek();
    if (!tok) {
      incomplete = true;
      return { kind: "ignored" };
    }
    if (eat(SyntaxKind.OpenBraceToken)) {
      const props: Array<{
        readonly keyName: string | null;
        readonly computedExpr: JsExpr | null;
        readonly target: JsPattern;
      }> = [];
      let rest: JsPattern | null = null;
      while (pos < tokens.length && !at(SyntaxKind.CloseBraceToken)) {
        const prevPos = pos;
        if (eat(SyntaxKind.DotDotDotToken)) {
          rest = parsePattern();
          eat(SyntaxKind.CommaToken);
          break;
        }
        let keyName: string | null = null;
        let computedExpr: JsExpr | null = null;
        if (eat(SyntaxKind.OpenBracketToken)) {
          computedExpr = parseExpr(0);
          eat(SyntaxKind.CloseBracketToken);
          keyName = staticPropKeyName(computedExpr);
        } else if (at(SyntaxKind.StringLiteral) || at(SyntaxKind.NoSubstitutionTemplateLiteral)) {
          keyName = consume()!.value;
        } else if (at(SyntaxKind.NumericLiteral) || at(SyntaxKind.BigIntLiteral)) {
          keyName = consume()!.value;
        } else if (isStaticIdentOrKeyword(peek())) {
          keyName = consume()!.value;
        } else {
          incomplete = true;
          pos += 1;
          break;
        }

        let target: JsPattern;
        if (eat(SyntaxKind.ColonToken)) {
          target = parsePattern();
        } else {
          target = keyName !== null ? { kind: "ident", name: keyName } : { kind: "ignored" };
        }
        if (eat(SyntaxKind.EqualsToken)) {
          const defaultExpr = parseExpr(1);
          target = { kind: "assign", target, defaultExpr };
        }
        props.push({ keyName, computedExpr, target });
        if (!eat(SyntaxKind.CommaToken)) break;
        if (pos === prevPos) break;
      }
      if (!eat(SyntaxKind.CloseBraceToken)) incomplete = true;
      return { kind: "object", props, rest };
    }
    if (eat(SyntaxKind.OpenBracketToken)) {
      const elements: JsPattern[] = [];
      let rest: JsPattern | null = null;
      while (pos < tokens.length && !at(SyntaxKind.CloseBracketToken)) {
        const prevPos = pos;
        if (eat(SyntaxKind.CommaToken)) continue;
        if (eat(SyntaxKind.DotDotDotToken)) {
          rest = parsePattern();
          eat(SyntaxKind.CommaToken);
          break;
        }
        let target = parsePattern();
        if (eat(SyntaxKind.EqualsToken)) {
          target = { kind: "assign", target, defaultExpr: parseExpr(1) };
        }
        elements.push(target);
        if (!eat(SyntaxKind.CommaToken)) break;
        if (pos === prevPos) break;
      }
      if (!eat(SyntaxKind.CloseBracketToken)) incomplete = true;
      return { kind: "array", elements, rest };
    }
    const name = readIdentName();
    if (name !== null) return { kind: "ident", name };
    incomplete = true;
    consume();
    return { kind: "ignored" };
  };

  const parseParamList = (): readonly JsPattern[] => {
    const params: JsPattern[] = [];
    if (!eat(SyntaxKind.OpenParenToken)) {
      incomplete = true;
      return params;
    }
    while (pos < tokens.length && !at(SyntaxKind.CloseParenToken)) {
      const prevPos = pos;
      eat(SyntaxKind.DotDotDotToken);
      let pat = parsePattern();
      if (eat(SyntaxKind.EqualsToken)) {
        pat = { kind: "assign", target: pat, defaultExpr: parseExpr(1) };
      }
      params.push(pat);
      if (!eat(SyntaxKind.CommaToken)) break;
      if (pos === prevPos) break;
    }
    if (!eat(SyntaxKind.CloseParenToken)) incomplete = true;
    return params;
  };

  const isParenArrowAhead = (): boolean => {
    if (!at(SyntaxKind.OpenParenToken)) return false;
    let depth = 0;
    let cursor = pos;
    while (cursor < tokens.length) {
      const k = tokens[cursor]!.kind;
      if (k === SyntaxKind.OpenParenToken) depth += 1;
      else if (k === SyntaxKind.CloseParenToken) {
        depth -= 1;
        if (depth === 0) return tokens[cursor + 1]?.kind === SyntaxKind.EqualsGreaterThanToken;
      }
      cursor += 1;
    }
    return false;
  };

  const parseArrowBody = (params: readonly JsPattern[]): JsExpr => {
    eat(SyntaxKind.EqualsGreaterThanToken);
    if (at(SyntaxKind.OpenBraceToken)) {
      return { kind: "fn", params, bodyBlock: parseBlockStmt(), bodyExpr: null };
    }
    return { kind: "fn", params, bodyBlock: null, bodyExpr: parseExpr(1) };
  };

  const parseClassBody = (): readonly JsClassElement[] => {
    const elements: JsClassElement[] = [];
    if (!eat(SyntaxKind.OpenBraceToken)) {
      incomplete = true;
      return elements;
    }
    while (pos < tokens.length && !at(SyntaxKind.CloseBraceToken)) {
      const prevPos = pos;
      if (eat(SyntaxKind.SemicolonToken)) continue;
      if (at(SyntaxKind.StaticKeyword) && peek(1)?.kind === SyntaxKind.OpenBraceToken) {
        consume();
        elements.push({ kind: "static-block", body: parseBlockStmt() });
        continue;
      }
      while (
        at(SyntaxKind.StaticKeyword) ||
        at(SyntaxKind.AsyncKeyword) ||
        at(SyntaxKind.AccessorKeyword)
      ) {
        if (
          peek(1)?.kind === SyntaxKind.OpenParenToken ||
          peek(1)?.kind === SyntaxKind.EqualsToken ||
          peek(1)?.kind === SyntaxKind.SemicolonToken
        ) {
          break;
        }
        consume();
      }
      if (
        (at(SyntaxKind.GetKeyword) || at(SyntaxKind.SetKeyword)) &&
        peek(1)?.kind !== SyntaxKind.OpenParenToken &&
        peek(1)?.kind !== SyntaxKind.EqualsToken &&
        peek(1)?.kind !== SyntaxKind.SemicolonToken
      ) {
        consume();
      }
      eat(SyntaxKind.AsteriskToken);
      let computedExpr: JsExpr | null = null;
      if (eat(SyntaxKind.OpenBracketToken)) {
        computedExpr = parseExpr(0);
        eat(SyntaxKind.CloseBracketToken);
      } else if (
        at(SyntaxKind.StringLiteral) ||
        at(SyntaxKind.NoSubstitutionTemplateLiteral) ||
        at(SyntaxKind.NumericLiteral) ||
        at(SyntaxKind.BigIntLiteral) ||
        isStaticIdentOrKeyword(peek())
      ) {
        consume();
      } else {
        incomplete = true;
        pos += 1;
        break;
      }
      if (at(SyntaxKind.OpenParenToken)) {
        const params = parseParamList();
        const body = parseBlockStmt();
        elements.push({ kind: "member", computedExpr, init: null, params, body });
      } else {
        const init = eat(SyntaxKind.EqualsToken) ? parseExpr(1) : null;
        eatSemi();
        elements.push({ kind: "member", computedExpr, init, params: null, body: null });
      }
      if (pos === prevPos) break;
    }
    if (!eat(SyntaxKind.CloseBraceToken)) incomplete = true;
    return elements;
  };

  const parseObjectLiteral = (): JsExpr => {
    const props: Array<{
      readonly keyName: string | null;
      readonly computedExpr: JsExpr | null;
      readonly shorthand: boolean;
      readonly value: JsExpr | null;
      readonly methodParams: readonly JsPattern[] | null;
      readonly methodBody: JsStmt | null;
    }> = [];
    consume(); // {
    while (pos < tokens.length && !at(SyntaxKind.CloseBraceToken)) {
      const prevPos = pos;
      if (eat(SyntaxKind.DotDotDotToken)) {
        props.push({
          keyName: null,
          computedExpr: null,
          shorthand: false,
          value: parseExpr(1),
          methodParams: null,
          methodBody: null,
        });
        if (!eat(SyntaxKind.CommaToken)) break;
        continue;
      }
      let sawAsyncOrGen = false;
      if (
        at(SyntaxKind.AsyncKeyword) &&
        peek(1)?.kind !== SyntaxKind.ColonToken &&
        peek(1)?.kind !== SyntaxKind.CommaToken &&
        peek(1)?.kind !== SyntaxKind.CloseBraceToken &&
        peek(1)?.kind !== SyntaxKind.OpenParenToken
      ) {
        consume();
        sawAsyncOrGen = true;
      }
      if (eat(SyntaxKind.AsteriskToken)) sawAsyncOrGen = true;
      if (
        !sawAsyncOrGen &&
        (at(SyntaxKind.GetKeyword) || at(SyntaxKind.SetKeyword)) &&
        peek(1)?.kind !== SyntaxKind.ColonToken &&
        peek(1)?.kind !== SyntaxKind.CommaToken &&
        peek(1)?.kind !== SyntaxKind.CloseBraceToken &&
        peek(1)?.kind !== SyntaxKind.OpenParenToken &&
        peek(1)?.kind !== SyntaxKind.EqualsToken
      ) {
        consume();
      }
      let keyName: string | null = null;
      let computedExpr: JsExpr | null = null;
      if (eat(SyntaxKind.OpenBracketToken)) {
        computedExpr = parseExpr(0);
        eat(SyntaxKind.CloseBracketToken);
        keyName = staticPropKeyName(computedExpr);
      } else if (
        at(SyntaxKind.StringLiteral) ||
        at(SyntaxKind.NoSubstitutionTemplateLiteral) ||
        at(SyntaxKind.NumericLiteral) ||
        at(SyntaxKind.BigIntLiteral) ||
        isStaticIdentOrKeyword(peek())
      ) {
        keyName = consume()!.value;
      } else {
        incomplete = true;
        pos += 1;
        break;
      }

      if (at(SyntaxKind.OpenParenToken)) {
        const methodParams = parseParamList();
        const methodBody = parseBlockStmt();
        props.push({
          keyName,
          computedExpr,
          shorthand: false,
          value: null,
          methodParams,
          methodBody,
        });
      } else if (eat(SyntaxKind.ColonToken)) {
        props.push({
          keyName,
          computedExpr,
          shorthand: false,
          value: parseExpr(1),
          methodParams: null,
          methodBody: null,
        });
      } else {
        const defaultVal = eat(SyntaxKind.EqualsToken) ? parseExpr(1) : null;
        props.push({
          keyName,
          computedExpr,
          shorthand: true,
          value:
            defaultVal !== null && keyName !== null
              ? { kind: "assign", left: { kind: "ident", name: keyName }, right: defaultVal }
              : keyName !== null
                ? { kind: "ident", name: keyName }
                : null,
          methodParams: null,
          methodBody: null,
        });
      }
      if (!eat(SyntaxKind.CommaToken)) break;
      if (pos === prevPos) break;
    }
    if (!eat(SyntaxKind.CloseBraceToken)) incomplete = true;
    return { kind: "object", props };
  };

  const parsePrimaryOrPrefix = (): JsExpr => {
    const tok = peek();
    if (!tok) {
      incomplete = true;
      return { kind: "lit" };
    }
    if (
      tok.kind === SyntaxKind.StringLiteral ||
      tok.kind === SyntaxKind.NoSubstitutionTemplateLiteral
    ) {
      consume();
      return { kind: "str", value: tok.value };
    }
    if (tok.kind === SyntaxKind.TemplateHead) {
      return parseTemplate();
    }
    if (
      tok.kind === SyntaxKind.NumericLiteral ||
      tok.kind === SyntaxKind.BigIntLiteral ||
      tok.kind === SyntaxKind.RegularExpressionLiteral ||
      tok.kind === SyntaxKind.TrueKeyword ||
      tok.kind === SyntaxKind.FalseKeyword ||
      tok.kind === SyntaxKind.NullKeyword ||
      tok.kind === SyntaxKind.ThisKeyword ||
      tok.kind === SyntaxKind.SuperKeyword ||
      tok.kind === SyntaxKind.PrivateIdentifier
    ) {
      consume();
      return { kind: "lit" };
    }
    if (tok.kind === SyntaxKind.ImportKeyword) {
      consume();
      if (at(SyntaxKind.DotToken) && peek(1)?.value === "meta") {
        consume();
        consume();
        return { kind: "import-meta" };
      }
      return { kind: "import-kw" };
    }
    if (tok.kind === SyntaxKind.NewKeyword) {
      consume();
      if (at(SyntaxKind.DotToken)) {
        consume();
        if (isStaticIdentOrKeyword(peek())) consume();
        return { kind: "lit" };
      }
      const callee = parseMemberOnly();
      const args = at(SyntaxKind.OpenParenToken) ? parseArgList() : [];
      return { kind: "new", callee, args };
    }
    if (tok.kind === SyntaxKind.TypeOfKeyword) {
      consume();
      return { kind: "typeof", operand: parseExpr(16) };
    }
    if (UNARY_PREFIX_KINDS.has(tok.kind)) {
      consume();
      if (tok.kind === SyntaxKind.YieldKeyword) eat(SyntaxKind.AsteriskToken);
      if (
        (tok.kind === SyntaxKind.YieldKeyword || tok.kind === SyntaxKind.DotDotDotToken) &&
        (at(SyntaxKind.SemicolonToken) ||
          at(SyntaxKind.CloseBraceToken) ||
          at(SyntaxKind.CloseParenToken))
      ) {
        return { kind: "lit" };
      }
      return { kind: "unary", operand: parseExpr(16) };
    }
    if (tok.kind === SyntaxKind.FunctionKeyword) {
      consume();
      eat(SyntaxKind.AsteriskToken);
      if (isIdentLike(peek())) consume();
      const params = parseParamList();
      const bodyBlock = parseBlockStmt();
      return { kind: "fn", params, bodyBlock, bodyExpr: null };
    }
    if (tok.kind === SyntaxKind.AsyncKeyword) {
      if (peek(1)?.kind === SyntaxKind.FunctionKeyword) {
        consume();
        consume();
        eat(SyntaxKind.AsteriskToken);
        if (isIdentLike(peek())) consume();
        const params = parseParamList();
        const bodyBlock = parseBlockStmt();
        return { kind: "fn", params, bodyBlock, bodyExpr: null };
      }
      if (
        peek(1)?.kind === SyntaxKind.OpenParenToken &&
        (() => {
          pos += 1;
          const isArrow = isParenArrowAhead();
          pos -= 1;
          return isArrow;
        })()
      ) {
        consume();
        const params = parseParamList();
        return parseArrowBody(params);
      }
      if (isIdentLike(peek(1)) && peek(2)?.kind === SyntaxKind.EqualsGreaterThanToken) {
        consume();
        const paramName = consume()!.value;
        return parseArrowBody([{ kind: "ident", name: paramName }]);
      }
    }
    if (tok.kind === SyntaxKind.ClassKeyword) {
      consume();
      if (isIdentLike(peek()) && !at(SyntaxKind.ExtendsKeyword)) consume();
      const superClass = eat(SyntaxKind.ExtendsKeyword) ? parseExpr(17) : null;
      const elements = parseClassBody();
      return { kind: "class", superClass, elements };
    }
    if (tok.kind === SyntaxKind.OpenBracketToken) {
      consume();
      const elements: JsExpr[] = [];
      while (pos < tokens.length && !at(SyntaxKind.CloseBracketToken)) {
        const prevPos = pos;
        if (eat(SyntaxKind.CommaToken)) continue;
        eat(SyntaxKind.DotDotDotToken);
        elements.push(parseExpr(1));
        if (!eat(SyntaxKind.CommaToken)) break;
        if (pos === prevPos) break;
      }
      if (!eat(SyntaxKind.CloseBracketToken)) incomplete = true;
      return { kind: "array", elements };
    }
    if (tok.kind === SyntaxKind.OpenBraceToken) {
      return parseObjectLiteral();
    }
    if (tok.kind === SyntaxKind.OpenParenToken) {
      if (isParenArrowAhead()) {
        const params = parseParamList();
        return parseArrowBody(params);
      }
      consume();
      if (eat(SyntaxKind.CloseParenToken)) return { kind: "lit" };
      const inner = parseExpr(0);
      if (!eat(SyntaxKind.CloseParenToken)) incomplete = true;
      return inner;
    }
    if (isIdentLike(tok)) {
      consume();
      if (at(SyntaxKind.EqualsGreaterThanToken)) {
        return parseArrowBody([{ kind: "ident", name: tok.value }]);
      }
      return { kind: "ident", name: tok.value };
    }
    incomplete = true;
    consume();
    return { kind: "lit" };
  };

  const applyPostfix = (initial: JsExpr, allowCall: boolean): JsExpr => {
    let expr = initial;
    while (pos < tokens.length) {
      if (eat(SyntaxKind.DotToken)) {
        if (isStaticIdentOrKeyword(peek())) {
          const propTok = consume()!;
          expr = { kind: "member", object: expr, prop: propTok.value, computedExpr: null };
        } else {
          incomplete = true;
          break;
        }
      } else if (eat(SyntaxKind.QuestionDotToken)) {
        if (allowCall && at(SyntaxKind.OpenParenToken)) {
          expr = { kind: "call", callee: expr, args: parseArgList() };
        } else if (eat(SyntaxKind.OpenBracketToken)) {
          const computedExpr = parseExpr(0);
          eat(SyntaxKind.CloseBracketToken);
          expr = {
            kind: "member",
            object: expr,
            prop: staticPropKeyName(computedExpr),
            computedExpr,
          };
        } else if (isStaticIdentOrKeyword(peek())) {
          const propTok = consume()!;
          expr = { kind: "member", object: expr, prop: propTok.value, computedExpr: null };
        } else {
          incomplete = true;
          break;
        }
      } else if (eat(SyntaxKind.OpenBracketToken)) {
        const computedExpr = parseExpr(0);
        if (!eat(SyntaxKind.CloseBracketToken)) incomplete = true;
        expr = {
          kind: "member",
          object: expr,
          prop: staticPropKeyName(computedExpr),
          computedExpr,
        };
      } else if (allowCall && at(SyntaxKind.OpenParenToken)) {
        expr = { kind: "call", callee: expr, args: parseArgList() };
      } else if (allowCall && at(SyntaxKind.NoSubstitutionTemplateLiteral)) {
        consume();
        expr = { kind: "call", callee: expr, args: [] };
      } else if (allowCall && at(SyntaxKind.TemplateHead)) {
        const tpl = parseTemplate();
        expr = { kind: "call", callee: expr, args: [tpl] };
      } else if (
        !peek()?.hadLineBreakBefore &&
        (eat(SyntaxKind.PlusPlusToken) || eat(SyntaxKind.MinusMinusToken))
      ) {
        expr = { kind: "unary", operand: expr };
      } else {
        break;
      }
    }
    return expr;
  };

  const parseMemberOnly = (): JsExpr => applyPostfix(parsePrimaryOrPrefix(), false);

  const parseExpr = (minBp: number, disallowIn = false): JsExpr => {
    let left = applyPostfix(parsePrimaryOrPrefix(), true);
    while (pos < tokens.length) {
      const tok = peek();
      if (!tok) break;
      if (tok.kind === SyntaxKind.CommaToken) {
        if (minBp > 0) break;
        consume();
        const exprs: JsExpr[] = [left, parseExpr(1, disallowIn)];
        while (eat(SyntaxKind.CommaToken)) {
          exprs.push(parseExpr(1, disallowIn));
        }
        left = { kind: "sequence", exprs };
        continue;
      }
      if (disallowIn && tok.kind === SyntaxKind.InKeyword) break;
      const bp = binaryPrecedence(tok.kind);
      if (bp < 0 || bp < minBp) break;
      consume();
      if (tok.kind === SyntaxKind.QuestionToken) {
        const whenTrue = parseExpr(1, false);
        if (!eat(SyntaxKind.ColonToken)) incomplete = true;
        const whenFalse = parseExpr(2, disallowIn);
        left = { kind: "cond", test: left, whenTrue, whenFalse };
      } else if (tok.kind >= SyntaxKind.FirstAssignment && tok.kind <= SyntaxKind.LastAssignment) {
        const right = parseExpr(2, disallowIn);
        left = { kind: "assign", left, right };
      } else {
        const nextMinBp = tok.kind === SyntaxKind.AsteriskAsteriskToken ? bp : bp + 1;
        const right = parseExpr(nextMinBp, disallowIn);
        left = { kind: "binary", left, right };
      }
    }
    return left;
  };

  const parseNamedSpecifiers = (): ReadonlyArray<{
    readonly first: string;
    readonly second: string;
  }> => {
    const entries: Array<{ readonly first: string; readonly second: string }> = [];
    while (pos < tokens.length && !at(SyntaxKind.CloseBraceToken)) {
      const prevPos = pos;
      const firstTok = at(SyntaxKind.StringLiteral)
        ? consume()!
        : isStaticIdentOrKeyword(peek())
          ? consume()!
          : null;
      if (!firstTok) {
        incomplete = true;
        break;
      }
      let second = firstTok.value;
      if (at(SyntaxKind.AsKeyword) || peek()?.value === "as") {
        consume();
        if (at(SyntaxKind.StringLiteral)) {
          second = consume()!.value;
        } else {
          second = readIdentName() ?? second;
        }
      }
      entries.push({ first: firstTok.value, second });
      if (!eat(SyntaxKind.CommaToken)) break;
      if (pos === prevPos) break;
    }
    if (!eat(SyntaxKind.CloseBraceToken)) incomplete = true;
    return entries;
  };

  const parseImportStmt = (): JsStmt => {
    consume(); // import
    if (at(SyntaxKind.StringLiteral)) {
      const src = consume()!.value;
      eatSemi();
      return { kind: "import", source: src, defaultLocal: null, namespaceLocal: null, named: [] };
    }
    let defaultLocal: string | null = null;
    let namespaceLocal: string | null = null;
    let named: Array<{ readonly imported: string; readonly local: string }> = [];
    if (isIdentLike(peek())) {
      defaultLocal = consume()!.value;
      eat(SyntaxKind.CommaToken);
    }
    if (eat(SyntaxKind.AsteriskToken)) {
      if (at(SyntaxKind.AsKeyword) || peek()?.value === "as") consume();
      namespaceLocal = readIdentName();
    } else if (eat(SyntaxKind.OpenBraceToken)) {
      named = parseNamedSpecifiers().map((entry) => ({
        imported: entry.first,
        local: entry.second,
      }));
    }
    if (at(SyntaxKind.FromKeyword) || peek()?.value === "from") consume();
    const source = at(SyntaxKind.StringLiteral) ? consume()!.value : "";
    if (!source) incomplete = true;
    eatSemi();
    return { kind: "import", source, defaultLocal, namespaceLocal, named };
  };

  const parseVarDeclList = (): JsStmt => {
    consume(); // var / let / const / using
    const decls: Array<{ readonly pattern: JsPattern; readonly init: JsExpr | null }> = [];
    while (pos < tokens.length) {
      const prevPos = pos;
      const pattern = parsePattern();
      const init = eat(SyntaxKind.EqualsToken) ? parseExpr(1) : null;
      decls.push({ pattern, init });
      if (!eat(SyntaxKind.CommaToken)) break;
      if (pos === prevPos) break;
    }
    return { kind: "var", decls };
  };

  const parseBlockStmt = (): JsStmt => {
    if (!eat(SyntaxKind.OpenBraceToken)) {
      incomplete = true;
      return { kind: "empty" };
    }
    const body: JsStmt[] = [];
    while (pos < tokens.length && !at(SyntaxKind.CloseBraceToken)) {
      const prevPos = pos;
      body.push(parseStmt());
      if (pos === prevPos) {
        incomplete = true;
        pos += 1;
      }
    }
    if (!eat(SyntaxKind.CloseBraceToken)) incomplete = true;
    return { kind: "block", body };
  };

  const parseStmt = (): JsStmt => {
    const tok = peek();
    if (!tok) return { kind: "empty" };
    if (eat(SyntaxKind.SemicolonToken)) return { kind: "empty" };
    if (at(SyntaxKind.OpenBraceToken)) return parseBlockStmt();
    if (
      tok.kind === SyntaxKind.ImportKeyword &&
      peek(1)?.kind !== SyntaxKind.OpenParenToken &&
      peek(1)?.kind !== SyntaxKind.DotToken
    ) {
      return parseImportStmt();
    }
    if (tok.kind === SyntaxKind.ExportKeyword) {
      consume();
      if (eat(SyntaxKind.DefaultKeyword)) {
        if (
          at(SyntaxKind.FunctionKeyword) ||
          (at(SyntaxKind.AsyncKeyword) && peek(1)?.kind === SyntaxKind.FunctionKeyword) ||
          at(SyntaxKind.ClassKeyword)
        ) {
          return { kind: "export", declaration: parseStmt(), expr: null };
        }
        const expr = parseExpr(0);
        eatSemi();
        return { kind: "export", declaration: null, expr };
      }
      if (eat(SyntaxKind.AsteriskToken)) {
        let namespaceName: string | null = null;
        if (at(SyntaxKind.AsKeyword) || peek()?.value === "as") {
          consume();
          namespaceName = at(SyntaxKind.StringLiteral) ? consume()!.value : readIdentName();
          if (namespaceName === null) incomplete = true;
        }
        const sawFrom = at(SyntaxKind.FromKeyword) || peek()?.value === "from";
        if (sawFrom) consume();
        else incomplete = true;
        const source = sawFrom && at(SyntaxKind.StringLiteral) ? consume()!.value : "";
        if (!source) incomplete = true;
        eatSemi();
        return { kind: "reexport", source, star: true, namespaceName, specifiers: [] };
      }
      if (eat(SyntaxKind.OpenBraceToken)) {
        const specifiers = parseNamedSpecifiers().map((entry) => ({
          imported: entry.first,
          exported: entry.second,
        }));
        if (at(SyntaxKind.FromKeyword) || peek()?.value === "from") {
          consume();
          const source = at(SyntaxKind.StringLiteral) ? consume()!.value : "";
          if (!source) incomplete = true;
          eatSemi();
          return { kind: "reexport", source, star: false, namespaceName: null, specifiers };
        }
        eatSemi();
        return { kind: "empty" };
      }
      return { kind: "export", declaration: parseStmt(), expr: null };
    }
    if (
      tok.kind === SyntaxKind.VarKeyword ||
      tok.kind === SyntaxKind.LetKeyword ||
      tok.kind === SyntaxKind.ConstKeyword ||
      (tok.kind === SyntaxKind.UsingKeyword && isIdentLike(peek(1)))
    ) {
      const stmt = parseVarDeclList();
      eatSemi();
      return stmt;
    }
    if (
      tok.kind === SyntaxKind.AwaitKeyword &&
      peek(1)?.kind === SyntaxKind.UsingKeyword &&
      isIdentLike(peek(2))
    ) {
      consume();
      const stmt = parseVarDeclList();
      eatSemi();
      return stmt;
    }
    if (
      tok.kind === SyntaxKind.FunctionKeyword ||
      (tok.kind === SyntaxKind.AsyncKeyword && peek(1)?.kind === SyntaxKind.FunctionKeyword)
    ) {
      if (tok.kind === SyntaxKind.AsyncKeyword) consume();
      consume(); // function
      eat(SyntaxKind.AsteriskToken);
      const name = readIdentName();
      const params = parseParamList();
      const body = parseBlockStmt();
      return { kind: "fn", name, params, body };
    }
    if (tok.kind === SyntaxKind.ClassKeyword) {
      consume();
      const name =
        !at(SyntaxKind.ExtendsKeyword) && !at(SyntaxKind.OpenBraceToken) ? readIdentName() : null;
      const superClass = eat(SyntaxKind.ExtendsKeyword) ? parseExpr(17) : null;
      const elements = parseClassBody();
      return { kind: "class", name, superClass, elements };
    }
    if (tok.kind === SyntaxKind.IfKeyword) {
      consume();
      eat(SyntaxKind.OpenParenToken);
      const test = parseExpr(0);
      eat(SyntaxKind.CloseParenToken);
      const consequent = parseStmt();
      const alternate = eat(SyntaxKind.ElseKeyword) ? parseStmt() : null;
      return { kind: "if", test, consequent, alternate };
    }
    if (tok.kind === SyntaxKind.WhileKeyword) {
      consume();
      eat(SyntaxKind.OpenParenToken);
      const test = parseExpr(0);
      eat(SyntaxKind.CloseParenToken);
      return { kind: "while", test, body: parseStmt() };
    }
    if (tok.kind === SyntaxKind.DoKeyword) {
      consume();
      const body = parseStmt();
      eat(SyntaxKind.WhileKeyword);
      eat(SyntaxKind.OpenParenToken);
      const test = parseExpr(0);
      eat(SyntaxKind.CloseParenToken);
      eatSemi();
      return { kind: "while", test, body };
    }
    if (tok.kind === SyntaxKind.ForKeyword) {
      consume();
      eat(SyntaxKind.AwaitKeyword);
      eat(SyntaxKind.OpenParenToken);
      let initStmt: JsStmt | null = null;
      let initExpr: JsExpr | null = null;
      if (!at(SyntaxKind.SemicolonToken)) {
        if (
          at(SyntaxKind.VarKeyword) ||
          at(SyntaxKind.LetKeyword) ||
          at(SyntaxKind.ConstKeyword) ||
          at(SyntaxKind.UsingKeyword)
        ) {
          initStmt = parseVarDeclList();
        } else {
          initExpr = parseExpr(0, true);
        }
      }
      if (eat(SyntaxKind.OfKeyword) || peek()?.value === "of" || eat(SyntaxKind.InKeyword)) {
        const right = parseExpr(0);
        eat(SyntaxKind.CloseParenToken);
        return {
          kind: "for",
          initStmt,
          initExpr,
          test: null,
          update: null,
          right,
          body: parseStmt(),
        };
      }
      eatSemi();
      const test = !at(SyntaxKind.SemicolonToken) ? parseExpr(0) : null;
      eatSemi();
      const update = !at(SyntaxKind.CloseParenToken) ? parseExpr(0) : null;
      eat(SyntaxKind.CloseParenToken);
      return { kind: "for", initStmt, initExpr, test, update, right: null, body: parseStmt() };
    }
    if (tok.kind === SyntaxKind.SwitchKeyword) {
      consume();
      eat(SyntaxKind.OpenParenToken);
      const discriminant = parseExpr(0);
      eat(SyntaxKind.CloseParenToken);
      eat(SyntaxKind.OpenBraceToken);
      const cases: Array<{ readonly test: JsExpr | null; readonly body: readonly JsStmt[] }> = [];
      while (pos < tokens.length && !at(SyntaxKind.CloseBraceToken)) {
        const prevPos = pos;
        let test: JsExpr | null = null;
        if (eat(SyntaxKind.CaseKeyword)) {
          test = parseExpr(0);
          eat(SyntaxKind.ColonToken);
        } else if (eat(SyntaxKind.DefaultKeyword)) {
          eat(SyntaxKind.ColonToken);
        } else {
          incomplete = true;
          pos += 1;
          break;
        }
        const caseBody: JsStmt[] = [];
        while (
          pos < tokens.length &&
          !at(SyntaxKind.CloseBraceToken) &&
          !at(SyntaxKind.CaseKeyword) &&
          !at(SyntaxKind.DefaultKeyword)
        ) {
          const innerPos = pos;
          caseBody.push(parseStmt());
          if (pos === innerPos) break;
        }
        cases.push({ test, body: caseBody });
        if (pos === prevPos) break;
      }
      eat(SyntaxKind.CloseBraceToken);
      return { kind: "switch", discriminant, cases };
    }
    if (tok.kind === SyntaxKind.TryKeyword) {
      consume();
      const block = parseBlockStmt();
      let catchParam: JsPattern | null = null;
      let catchBlock: JsStmt | null = null;
      if (eat(SyntaxKind.CatchKeyword)) {
        if (eat(SyntaxKind.OpenParenToken)) {
          catchParam = parsePattern();
          eat(SyntaxKind.CloseParenToken);
        }
        catchBlock = parseBlockStmt();
      }
      const finallyBlock = eat(SyntaxKind.FinallyKeyword) ? parseBlockStmt() : null;
      return { kind: "try", block, catchParam, catchBlock, finallyBlock };
    }
    if (tok.kind === SyntaxKind.WithKeyword) {
      consume();
      eat(SyntaxKind.OpenParenToken);
      const test = parseExpr(0);
      eat(SyntaxKind.CloseParenToken);
      return { kind: "while", test, body: parseStmt() };
    }
    if (tok.kind === SyntaxKind.ReturnKeyword || tok.kind === SyntaxKind.ThrowKeyword) {
      consume();
      if (
        at(SyntaxKind.SemicolonToken) ||
        at(SyntaxKind.CloseBraceToken) ||
        peek()?.hadLineBreakBefore
      ) {
        eatSemi();
        return { kind: "empty" };
      }
      const expr = parseExpr(0);
      eatSemi();
      return { kind: "expr", expr };
    }
    if (tok.kind === SyntaxKind.BreakKeyword || tok.kind === SyntaxKind.ContinueKeyword) {
      consume();
      if (!peek()?.hadLineBreakBefore && isIdentLike(peek())) consume();
      eatSemi();
      return { kind: "empty" };
    }
    if (tok.kind === SyntaxKind.DebuggerKeyword) {
      consume();
      eatSemi();
      return { kind: "empty" };
    }
    if (isIdentLike(tok) && peek(1)?.kind === SyntaxKind.ColonToken) {
      consume();
      consume();
      return parseStmt();
    }
    const expr = parseExpr(0);
    eatSemi();
    return { kind: "expr", expr };
  };

  const statements: JsStmt[] = [];
  while (pos < tokens.length) {
    const prevPos = pos;
    statements.push(parseStmt());
    if (pos === prevPos) {
      incomplete = true;
      pos += 1;
    }
  }
  return { statements, complete: !incomplete };
}

function analyzeRuntimeJsAst(
  statements: readonly JsStmt[],
  complete: boolean,
): {
  readonly specifiers: readonly string[];
  readonly hasNonLiteralDynamicLoad: boolean;
} {
  const extraSpecifiers: string[] = [];
  let hasNonLiteralDynamicLoad = !complete;
  type BindingKind = "normal" | "global";
  const scopes: Array<Map<string, BindingKind>> = [new Map()];

  const pushScope = (names?: Iterable<string>): void => {
    const scope = new Map<string, BindingKind>();
    if (names) {
      for (const name of names) scope.set(name, "normal");
    }
    scopes.push(scope);
  };
  const popScope = (): void => {
    if (scopes.length > 1) scopes.pop();
  };
  const declareName = (name: string | null): void => {
    if (name !== null) {
      const top = scopes[scopes.length - 1]!;
      if (!top.has(name)) top.set(name, "normal");
    }
  };
  const resolveBindingKind = (name: string): BindingKind | null => {
    for (let i = scopes.length - 1; i >= 0; i--) {
      const kind = scopes[i]!.get(name);
      if (kind !== undefined) return kind;
    }
    return null;
  };
  const setBindingKind = (name: string, kind: BindingKind): void => {
    for (let i = scopes.length - 1; i >= 0; i--) {
      if (scopes[i]!.has(name)) {
        scopes[i]!.set(name, kind);
        return;
      }
    }
  };
  const isShadowed = (name: string): boolean => resolveBindingKind(name) !== null;
  const collectPatternNames = (pat: JsPattern, out: string[]): void => {
    if (pat.kind === "ident") out.push(pat.name);
    else if (pat.kind === "assign") collectPatternNames(pat.target, out);
    else if (pat.kind === "array") {
      for (const el of pat.elements) collectPatternNames(el, out);
      if (pat.rest) collectPatternNames(pat.rest, out);
    } else if (pat.kind === "object") {
      for (const p of pat.props) collectPatternNames(p.target, out);
      if (pat.rest) collectPatternNames(pat.rest, out);
    }
  };
  const collectBlockHoistedNames = (stmts: readonly JsStmt[], out: string[]): void => {
    for (const stmt of stmts) {
      if (stmt.kind === "import") {
        if (stmt.defaultLocal) out.push(stmt.defaultLocal);
        if (stmt.namespaceLocal) out.push(stmt.namespaceLocal);
        for (const n of stmt.named) out.push(n.local);
      } else if (stmt.kind === "var") {
        for (const d of stmt.decls) collectPatternNames(d.pattern, out);
      } else if (stmt.kind === "fn" && stmt.name) {
        out.push(stmt.name);
      } else if (stmt.kind === "class" && stmt.name) {
        out.push(stmt.name);
      } else if (stmt.kind === "export" && stmt.declaration) {
        collectBlockHoistedNames([stmt.declaration], out);
      }
    }
  };

  const safePropsForBuiltinSpecifier = (specifier: string): ReadonlySet<string> | null => {
    if (MODULE_SPECIFIERS.has(specifier)) return SAFE_NODE_MODULE_PROPS;
    if (PROCESS_SPECIFIERS.has(specifier)) return SAFE_PROCESS_PROPS;
    return null;
  };

  const unwrapTailExpr = (expr: JsExpr | null): JsExpr | null => {
    let cur = expr;
    while (cur && cur.kind === "sequence" && cur.exprs.length > 0) {
      cur = cur.exprs[cur.exprs.length - 1] ?? null;
    }
    return cur;
  };

  const isGlobalObjectExpr = (expr: JsExpr | null): boolean => {
    const unwrapped = unwrapTailExpr(expr);
    if (!unwrapped) return false;
    if (unwrapped.kind === "ident") {
      const kind = resolveBindingKind(unwrapped.name);
      if (kind === "global") return true;
      if (kind === "normal") return false;
      return GLOBAL_OBJECT_NAMES.has(unwrapped.name);
    }
    return (
      unwrapped.kind === "member" &&
      unwrapped.prop !== null &&
      GLOBAL_OBJECT_NAMES.has(unwrapped.prop) &&
      isGlobalObjectExpr(unwrapped.object)
    );
  };

  const isProcessObjectExpr = (expr: JsExpr | null): boolean => {
    const unwrapped = unwrapTailExpr(expr);
    if (!unwrapped) return false;
    if (unwrapped.kind === "ident") {
      return unwrapped.name === "process" && !isShadowed("process");
    }
    return (
      unwrapped.kind === "member" &&
      unwrapped.prop === "process" &&
      isGlobalObjectExpr(unwrapped.object)
    );
  };

  const hasLoaderDestructureExpr = (expr: JsExpr): boolean => {
    if (expr.kind === "object") {
      return expr.props.some(
        (p) =>
          (p.keyName !== null && DYNAMIC_LOADER_PROP_NAMES.has(p.keyName)) ||
          (p.value !== null && hasLoaderDestructureExpr(p.value)),
      );
    }
    if (expr.kind === "array") {
      return expr.elements.some((el) => hasLoaderDestructureExpr(el));
    }
    if (expr.kind === "assign") {
      return hasLoaderDestructureExpr(expr.left);
    }
    return false;
  };

  const builtinFactorySafeProps = (expr: JsExpr | null): ReadonlySet<string> | null => {
    if (!expr || expr.kind !== "call") return null;
    const { callee, args } = expr;
    const firstLit = args[0]?.kind === "str" ? args[0].value : null;
    if (firstLit === null) return null;
    const safeProps = safePropsForBuiltinSpecifier(firstLit);
    if (!safeProps) return null;
    if (callee.kind === "import-kw") return safeProps;
    if (callee.kind === "ident" && callee.name === "require" && !isShadowed("require")) {
      return safeProps;
    }
    if (
      callee.kind === "member" &&
      callee.object.kind === "import-meta" &&
      callee.prop === "require"
    ) {
      return safeProps;
    }
    if (
      callee.kind === "member" &&
      isProcessObjectExpr(callee.object) &&
      callee.prop === "getBuiltinModule"
    ) {
      return safeProps;
    }
    return null;
  };

  const safeDestructurePropsForSource = (expr: JsExpr): ReadonlySet<string> | null => {
    if (expr.kind === "import-meta") return SAFE_IMPORT_META_PROPS;
    if (isProcessObjectExpr(expr)) return SAFE_PROCESS_PROPS;
    return builtinFactorySafeProps(expr);
  };

  const isSafeObjectPattern = (pat: JsPattern, safeProps: ReadonlySet<string>): boolean =>
    pat.kind === "object" &&
    pat.rest === null &&
    pat.props.every((p) => p.keyName !== null && safeProps.has(p.keyName));

  const isSafeObjectExpr = (expr: JsExpr, safeProps: ReadonlySet<string>): boolean =>
    expr.kind === "object" &&
    expr.props.every(
      (p) => p.keyName !== null && safeProps.has(p.keyName) && p.methodBody === null,
    );

  const isSafeGlobalObjectPattern = (pat: JsPattern): boolean =>
    pat.kind === "object" &&
    pat.rest === null &&
    pat.props.every((p) => {
      if (p.keyName === null || p.keyName === "require" || p.keyName === "eval") return false;
      const inner = p.target.kind === "assign" ? p.target.target : p.target;
      if (p.keyName === "process") return isSafeObjectPattern(inner, SAFE_PROCESS_PROPS);
      if (GLOBAL_OBJECT_NAMES.has(p.keyName)) return isSafeGlobalObjectPattern(inner);
      return true;
    });

  const isSafeGlobalObjectExpr = (expr: JsExpr): boolean =>
    expr.kind === "object" &&
    expr.props.every((p) => {
      if (p.keyName === null || p.methodBody !== null) return false;
      if (p.keyName === "require" || p.keyName === "eval") return false;
      const rawTarget = p.shorthand ? null : p.value;
      const target = rawTarget?.kind === "assign" ? rawTarget.left : rawTarget;
      if (p.keyName === "process") {
        return target !== null && isSafeObjectExpr(target, SAFE_PROCESS_PROPS);
      }
      if (GLOBAL_OBJECT_NAMES.has(p.keyName)) {
        return target !== null && isSafeGlobalObjectExpr(target);
      }
      return true;
    });

  const visitNonTailSequenceItems = (expr: JsExpr | null): void => {
    let cur = expr;
    while (cur && cur.kind === "sequence" && cur.exprs.length > 0) {
      for (let i = 0; i < cur.exprs.length - 1; i++) visitExpr(cur.exprs[i]!);
      cur = cur.exprs[cur.exprs.length - 1] ?? null;
    }
  };

  const checkDestructurePatternInit = (pat: JsPattern, init: JsExpr): void => {
    const safeProps = safeDestructurePropsForSource(init);
    if (safeProps) {
      visitNonTailSequenceItems(init);
      if (!isSafeObjectPattern(pat, safeProps)) {
        hasNonLiteralDynamicLoad = true;
      }
      return;
    }
    if (isGlobalObjectExpr(init)) {
      visitNonTailSequenceItems(init);
      if (pat.kind === "object") {
        if (!isSafeGlobalObjectPattern(pat)) {
          hasNonLiteralDynamicLoad = true;
        }
      } else if (pat.kind === "ident") {
        setBindingKind(pat.name, "global");
      } else {
        visitExpr(init);
      }
      return;
    }
    if (pat.kind === "ident") {
      setBindingKind(pat.name, "normal");
    }
    visitExpr(init);
  };

  const visitPattern = (pat: JsPattern): void => {
    if (pat.kind === "assign") {
      visitPattern(pat.target);
      checkDestructurePatternInit(pat.target, pat.defaultExpr);
    } else if (pat.kind === "array") {
      for (const el of pat.elements) visitPattern(el);
      if (pat.rest) visitPattern(pat.rest);
    } else if (pat.kind === "object") {
      for (const p of pat.props) {
        if (p.computedExpr) visitExpr(p.computedExpr);
        if (p.keyName !== null && DYNAMIC_LOADER_PROP_NAMES.has(p.keyName)) {
          hasNonLiteralDynamicLoad = true;
          return;
        }
        visitPattern(p.target);
      }
      if (pat.rest) visitPattern(pat.rest);
    }
  };

  const visitClassElements = (elements: readonly JsClassElement[]): void => {
    for (const el of elements) {
      if (el.kind === "static-block") {
        visitStmt(el.body);
      } else {
        if (el.computedExpr) visitExpr(el.computedExpr);
        if (el.init) visitExpr(el.init);
        if (el.params && el.body) {
          const names: string[] = [];
          for (const p of el.params) collectPatternNames(p, names);
          pushScope(names);
          for (const p of el.params) visitPattern(p);
          visitStmt(el.body);
          popScope();
        }
      }
    }
  };

  const visitExpr = (expr: JsExpr): void => {
    if (hasNonLiteralDynamicLoad) return;
    switch (expr.kind) {
      case "str":
      case "lit":
        return;
      case "import-kw":
        hasNonLiteralDynamicLoad = true;
        return;
      case "import-meta":
        // Bare `import.meta` escaping as a value (not direct member access or safe destructure).
        hasNonLiteralDynamicLoad = true;
        return;
      case "ident":
        if (
          (expr.name === "require" ||
            expr.name === "eval" ||
            expr.name === "createRequire" ||
            expr.name === "process") &&
          !isShadowed(expr.name)
        ) {
          hasNonLiteralDynamicLoad = true;
        }
        return;
      case "typeof":
        // Allow `typeof x` feature checks without counting `x` as an invoked value escape.
        if (
          (expr.operand.kind === "ident" &&
            (expr.operand.name === "require" || expr.operand.name === "eval")) ||
          isProcessObjectExpr(expr.operand) ||
          isGlobalObjectExpr(expr.operand)
        ) {
          return;
        }
        if (
          expr.operand.kind === "member" &&
          ((expr.operand.object.kind === "import-meta" && expr.operand.prop === "require") ||
            (expr.operand.prop !== null &&
              (isProcessObjectExpr(expr.operand.object) ||
                isGlobalObjectExpr(expr.operand.object))))
        ) {
          return;
        }
        if (
          expr.operand.kind === "member" &&
          expr.operand.prop !== null &&
          DYNAMIC_LOADER_PROP_NAMES.has(expr.operand.prop)
        ) {
          visitExpr(expr.operand.object);
          return;
        }
        visitExpr(expr.operand);
        return;
      case "member":
        if (expr.computedExpr && expr.computedExpr.kind !== "str") {
          visitExpr(expr.computedExpr);
        }
        if (expr.object.kind === "import-meta") {
          if (expr.prop === null || !SAFE_IMPORT_META_PROPS.has(expr.prop)) {
            hasNonLiteralDynamicLoad = true;
          }
          return;
        }
        if (isProcessObjectExpr(expr.object)) {
          visitNonTailSequenceItems(expr.object);
          if (expr.prop === null || !SAFE_PROCESS_PROPS.has(expr.prop)) {
            hasNonLiteralDynamicLoad = true;
          }
          return;
        }
        if (isGlobalObjectExpr(expr.object)) {
          visitNonTailSequenceItems(expr.object);
          if (
            expr.prop === null ||
            expr.prop === "require" ||
            expr.prop === "eval" ||
            expr.prop === "process" ||
            GLOBAL_OBJECT_NAMES.has(expr.prop) ||
            DYNAMIC_LOADER_PROP_NAMES.has(expr.prop)
          ) {
            hasNonLiteralDynamicLoad = true;
          }
          return;
        }
        if (
          expr.object.kind === "ident" &&
          expr.object.name === "module" &&
          !isShadowed("module") &&
          (expr.prop === null || expr.prop === "require" || expr.prop === "constructor")
        ) {
          hasNonLiteralDynamicLoad = true;
          return;
        }
        if (expr.prop !== null && DYNAMIC_LOADER_PROP_NAMES.has(expr.prop)) {
          hasNonLiteralDynamicLoad = true;
          return;
        }
        visitExpr(expr.object);
        return;
      case "call": {
        const { callee, args } = expr;
        if (callee.kind === "import-kw") {
          if (args.length >= 1 && args[0]?.kind === "str") {
            extraSpecifiers.push(args[0].value);
            if (safePropsForBuiltinSpecifier(args[0].value) !== null) {
              hasNonLiteralDynamicLoad = true;
              return;
            }
            for (let i = 1; i < args.length; i++) visitExpr(args[i]!);
            return;
          }
          hasNonLiteralDynamicLoad = true;
          return;
        }
        if (callee.kind === "member" && callee.object.kind === "import-meta") {
          if (callee.prop === "require") {
            if (args.length === 1 && args[0]?.kind === "str") {
              extraSpecifiers.push(args[0].value);
              if (safePropsForBuiltinSpecifier(args[0].value) !== null) {
                hasNonLiteralDynamicLoad = true;
              }
              return;
            }
            hasNonLiteralDynamicLoad = true;
            return;
          }
          if (callee.prop !== null && SAFE_IMPORT_META_PROPS.has(callee.prop)) {
            for (const a of args) visitExpr(a);
            return;
          }
          hasNonLiteralDynamicLoad = true;
          return;
        }
        if (callee.kind === "ident" && callee.name === "require" && !isShadowed("require")) {
          if (args.length === 1 && args[0]?.kind === "str") {
            if (safePropsForBuiltinSpecifier(args[0].value) !== null) {
              hasNonLiteralDynamicLoad = true;
            }
            return;
          }
          hasNonLiteralDynamicLoad = true;
          return;
        }
        if (
          callee.kind === "member" &&
          isProcessObjectExpr(callee.object) &&
          callee.prop === "getBuiltinModule"
        ) {
          if (
            args.length === 1 &&
            args[0]?.kind === "str" &&
            safePropsForBuiltinSpecifier(args[0].value) === null
          ) {
            return;
          }
          hasNonLiteralDynamicLoad = true;
          return;
        }
        const unwrappedCallee = unwrapTailExpr(callee);
        if (
          unwrappedCallee?.kind === "member" &&
          unwrappedCallee.object.kind === "ident" &&
          unwrappedCallee.object.name === "Reflect" &&
          !isShadowed("Reflect") &&
          unwrappedCallee.prop === "get" &&
          args.length >= 1 &&
          isGlobalObjectExpr(args[0]!)
        ) {
          visitNonTailSequenceItems(callee);
          visitNonTailSequenceItems(args[0]!);
          const keyArg = args[1];
          const keyName = keyArg?.kind === "str" ? keyArg.value : null;
          if (
            keyName === null ||
            keyName === "process" ||
            keyName === "require" ||
            keyName === "eval" ||
            GLOBAL_OBJECT_NAMES.has(keyName) ||
            DYNAMIC_LOADER_PROP_NAMES.has(keyName)
          ) {
            hasNonLiteralDynamicLoad = true;
            return;
          }
          for (let i = 1; i < args.length; i++) visitExpr(args[i]!);
          return;
        }
        if (
          callee.kind === "ident" &&
          (callee.name === "eval" || callee.name === "createRequire") &&
          !isShadowed(callee.name)
        ) {
          hasNonLiteralDynamicLoad = true;
          return;
        }
        visitExpr(callee);
        for (const a of args) visitExpr(a);
        return;
      }
      case "new":
        visitExpr(expr.callee);
        for (const a of expr.args) visitExpr(a);
        return;
      case "assign": {
        if (hasLoaderDestructureExpr(expr.left)) {
          hasNonLiteralDynamicLoad = true;
          return;
        }
        const safeProps = safeDestructurePropsForSource(expr.right);
        if (safeProps) {
          visitNonTailSequenceItems(expr.right);
          if (!isSafeObjectExpr(expr.left, safeProps)) {
            hasNonLiteralDynamicLoad = true;
            return;
          }
          visitExpr(expr.left);
          return;
        }
        if (isGlobalObjectExpr(expr.right)) {
          visitNonTailSequenceItems(expr.right);
          if (expr.left.kind === "object") {
            if (!isSafeGlobalObjectExpr(expr.left)) {
              hasNonLiteralDynamicLoad = true;
              return;
            }
            visitExpr(expr.left);
            return;
          }
          if (expr.left.kind === "ident") {
            setBindingKind(expr.left.name, "global");
            visitExpr(expr.left);
            return;
          }
        }
        if (expr.left.kind === "ident" && resolveBindingKind(expr.left.name) === "global") {
          setBindingKind(expr.left.name, "normal");
        }
        visitExpr(expr.left);
        visitExpr(expr.right);
        return;
      }
      case "sequence":
        for (const item of expr.exprs) visitExpr(item);
        return;
      case "array":
        for (const el of expr.elements) visitExpr(el);
        return;
      case "object":
        for (const p of expr.props) {
          if (p.computedExpr) visitExpr(p.computedExpr);
          if (p.value) visitExpr(p.value);
          if (p.methodParams && p.methodBody) {
            const names: string[] = [];
            for (const param of p.methodParams) collectPatternNames(param, names);
            pushScope(names);
            for (const param of p.methodParams) visitPattern(param);
            visitStmt(p.methodBody);
            popScope();
          }
        }
        return;
      case "fn": {
        const names: string[] = [];
        for (const p of expr.params) collectPatternNames(p, names);
        pushScope(names);
        for (const p of expr.params) visitPattern(p);
        if (expr.bodyBlock) visitStmt(expr.bodyBlock);
        else if (expr.bodyExpr) visitExpr(expr.bodyExpr);
        popScope();
        return;
      }
      case "class":
        if (expr.superClass) visitExpr(expr.superClass);
        visitClassElements(expr.elements);
        return;
      case "unary":
        visitExpr(expr.operand);
        return;
      case "binary":
        visitExpr(expr.left);
        visitExpr(expr.right);
        return;
      case "cond":
        visitExpr(expr.test);
        visitExpr(expr.whenTrue);
        visitExpr(expr.whenFalse);
        return;
      case "template":
        for (const item of expr.exprs) visitExpr(item);
        return;
    }
  };

  const visitStmt = (stmt: JsStmt): void => {
    if (hasNonLiteralDynamicLoad) return;
    switch (stmt.kind) {
      case "empty":
        return;
      case "import": {
        declareName(stmt.defaultLocal);
        declareName(stmt.namespaceLocal);
        for (const n of stmt.named) declareName(n.local);
        const safeProps = safePropsForBuiltinSpecifier(stmt.source);
        if (
          safeProps &&
          (stmt.defaultLocal !== null ||
            stmt.namespaceLocal !== null ||
            stmt.named.some((n) => !safeProps.has(n.imported)))
        ) {
          hasNonLiteralDynamicLoad = true;
        }
        return;
      }
      case "reexport": {
        const safeProps = safePropsForBuiltinSpecifier(stmt.source);
        if (safeProps && (stmt.star || stmt.specifiers.some((s) => !safeProps.has(s.imported)))) {
          hasNonLiteralDynamicLoad = true;
        }
        return;
      }
      case "export":
        if (stmt.declaration) visitStmt(stmt.declaration);
        if (stmt.expr) visitExpr(stmt.expr);
        return;
      case "block": {
        const hoisted: string[] = [];
        collectBlockHoistedNames(stmt.body, hoisted);
        pushScope(hoisted);
        for (const s of stmt.body) visitStmt(s);
        popScope();
        return;
      }
      case "var":
        for (const decl of stmt.decls) {
          const bound: string[] = [];
          collectPatternNames(decl.pattern, bound);
          for (const name of bound) declareName(name);
          visitPattern(decl.pattern);
          if (!decl.init) continue;
          checkDestructurePatternInit(decl.pattern, decl.init);
        }
        return;
      case "fn": {
        declareName(stmt.name);
        const names: string[] = [];
        for (const p of stmt.params) collectPatternNames(p, names);
        pushScope(names);
        for (const p of stmt.params) visitPattern(p);
        visitStmt(stmt.body);
        popScope();
        return;
      }
      case "class":
        declareName(stmt.name);
        if (stmt.superClass) visitExpr(stmt.superClass);
        visitClassElements(stmt.elements);
        return;
      case "for": {
        const names: string[] = [];
        if (stmt.initStmt?.kind === "var") {
          for (const d of stmt.initStmt.decls) collectPatternNames(d.pattern, names);
        }
        pushScope(names);
        if (stmt.initStmt) visitStmt(stmt.initStmt);
        if (stmt.initExpr) visitExpr(stmt.initExpr);
        if (stmt.test) visitExpr(stmt.test);
        if (stmt.update) visitExpr(stmt.update);
        if (stmt.right) visitExpr(stmt.right);
        visitStmt(stmt.body);
        popScope();
        return;
      }
      case "if":
        visitExpr(stmt.test);
        visitStmt(stmt.consequent);
        if (stmt.alternate) visitStmt(stmt.alternate);
        return;
      case "while":
        visitExpr(stmt.test);
        visitStmt(stmt.body);
        return;
      case "switch":
        visitExpr(stmt.discriminant);
        for (const c of stmt.cases) {
          if (c.test) visitExpr(c.test);
          const hoisted: string[] = [];
          collectBlockHoistedNames(c.body, hoisted);
          pushScope(hoisted);
          for (const s of c.body) visitStmt(s);
          popScope();
        }
        return;
      case "try":
        visitStmt(stmt.block);
        if (stmt.catchBlock) {
          const names: string[] = [];
          if (stmt.catchParam) collectPatternNames(stmt.catchParam, names);
          pushScope(names);
          if (stmt.catchParam) visitPattern(stmt.catchParam);
          visitStmt(stmt.catchBlock);
          popScope();
        }
        if (stmt.finallyBlock) visitStmt(stmt.finallyBlock);
        return;
      case "expr":
        visitExpr(stmt.expr);
        return;
    }
  };

  const topHoisted: string[] = [];
  collectBlockHoistedNames(statements, topHoisted);
  for (const name of topHoisted) declareName(name);
  for (const stmt of statements) visitStmt(stmt);

  return { specifiers: extraSpecifiers, hasNonLiteralDynamicLoad };
}

type TranspilerLoader = "ts" | "tsx" | "js" | "jsx";

const transpilerCache = new Map<TranspilerLoader, InstanceType<typeof Bun.Transpiler>>();

function getRuntimeImportTranspiler(loader: TranspilerLoader): InstanceType<typeof Bun.Transpiler> {
  let cached = transpilerCache.get(loader);
  if (!cached) {
    cached = new Bun.Transpiler({
      loader,
      deadCodeElimination: false,
      trimUnusedImports: false,
    });
    transpilerCache.set(loader, cached);
  }
  return cached;
}

function transpilerLoaderForFile(filePath: string): TranspilerLoader {
  if (filePath.endsWith(".tsx")) return "tsx";
  if (filePath.endsWith(".jsx")) return "jsx";
  if (/\.[cm]?ts$/.test(filePath)) return "ts";
  return "js";
}

/**
 * Parses a TS/TSX/JS/JSX module with Bun's AST transpiler (erasing TypeScript syntax at true AST
 * boundaries), then builds and walks an ES2023 AST over the runtime JavaScript to resolve direct
 * loader calls (`import`, `require`, `import.meta.require`) and fail closed on indirect or unproven
 * loaders (`import.meta` escapes, `module` / `node:module` `createRequire` factories, global
 * `require`, dynamic `import`, indirect `eval` / `Function`).
 */
function extractRuntimeImportSpecifiers(
  text: string,
  filePath: string,
): {
  readonly specifiers: readonly string[];
  readonly hasNonLiteralDynamicLoad: boolean;
} {
  const loader = transpilerLoaderForFile(filePath);
  const parseAndTransform = (
    targetLoader: TranspilerLoader,
  ): { readonly transformedJs: string; readonly specifiers: readonly string[] } => {
    const transpiler = getRuntimeImportTranspiler(targetLoader);
    const transformedJs = transpiler.transformSync(text);
    const specifiers = transpiler.scanImports(transformedJs).map((imp) => imp.path);
    return { transformedJs, specifiers };
  };

  let parsed: { readonly transformedJs: string; readonly specifiers: readonly string[] };
  try {
    parsed = parseAndTransform(loader);
  } catch {
    if (loader === "js") {
      try {
        parsed = parseAndTransform("jsx");
      } catch {
        return { specifiers: [], hasNonLiteralDynamicLoad: true };
      }
    } else {
      return { specifiers: [], hasNonLiteralDynamicLoad: true };
    }
  }

  const ast = parseRuntimeJsAst(tokenizeWithTsScanner(parsed.transformedJs));
  const analyzed = analyzeRuntimeJsAst(ast.statements, ast.complete);
  return {
    specifiers: [...new Set([...parsed.specifiers, ...analyzed.specifiers])],
    hasNonLiteralDynamicLoad: analyzed.hasNonLiteralDynamicLoad,
  };
}

function collectRuntimeEntryAndImportsConfig(projectRoot: string): {
  readonly taktenTargets: readonly string[];
  readonly packageTargets: readonly string[];
  readonly packageImports: Readonly<Record<string, readonly string[]>>;
} {
  const taktenTargets: string[] = [];
  const packageTargets: string[] = [];
  const packageImports: Record<string, readonly string[]> = {};

  const collectStrings = (value: unknown, out: string[]): void => {
    if (typeof value === "string" && value.length > 0) {
      out.push(value);
    } else if (Array.isArray(value)) {
      for (const item of value) collectStrings(item, out);
    } else if (value && typeof value === "object") {
      for (const v of Object.values(value as Record<string, unknown>)) {
        collectStrings(v, out);
      }
    }
  };

  const taktenPath = join(projectRoot, "takten.json");
  if (existsSync(taktenPath)) {
    try {
      const raw = parseJsonc(readFileSync(taktenPath, "utf8")) as Record<string, unknown> | null;
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        taktenTargets.push(typeof raw.entry === "string" ? raw.entry : "src/main.ts");
        if (typeof raw.openDataContext === "string" && raw.openDataContext.startsWith(".")) {
          taktenTargets.push(raw.openDataContext);
        }
        if (raw.server && typeof raw.server === "object" && !Array.isArray(raw.server)) {
          const srv = raw.server as {
            readonly entry?: unknown;
            readonly apiEntry?: unknown;
            readonly gameEntry?: unknown;
          };
          taktenTargets.push(typeof srv.entry === "string" ? srv.entry : "src/server/main.ts");
          if (typeof srv.apiEntry === "string") taktenTargets.push(srv.apiEntry);
          if (typeof srv.gameEntry === "string") taktenTargets.push(srv.gameEntry);
        }
        if (typeof raw.tables === "string") {
          taktenTargets.push(raw.tables);
        } else if (raw.tables && typeof raw.tables === "object" && !Array.isArray(raw.tables)) {
          const tbl = raw.tables as { readonly schema?: unknown; readonly module?: unknown };
          taktenTargets.push(typeof tbl.schema === "string" ? tbl.schema : "src/tables.ts");
          if (typeof tbl.module === "string") taktenTargets.push(tbl.module);
        }
        if (raw.i18n && typeof raw.i18n === "object" && !Array.isArray(raw.i18n)) {
          const i18n = raw.i18n as { readonly module?: unknown };
          if (typeof i18n.module === "string") taktenTargets.push(i18n.module);
        }
        if (Array.isArray(raw.plugins)) {
          for (const plugin of raw.plugins) {
            if (plugin && typeof plugin === "object" && !Array.isArray(plugin)) {
              const cfg = (plugin as { readonly config?: unknown }).config;
              if (cfg && typeof cfg === "object" && !Array.isArray(cfg)) {
                collectStrings((cfg as { readonly entries?: unknown }).entries, taktenTargets);
              }
            }
          }
        }
      }
    } catch {
      // Ignore malformed takten.json during entrypoint inspection.
    }
  }

  const pkgPath = join(projectRoot, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as Record<string, unknown> | null;
      if (pkg && typeof pkg === "object" && !Array.isArray(pkg)) {
        for (const field of ["main", "module", "browser", "bin", "exports"]) {
          collectStrings(pkg[field], packageTargets);
        }
        if (pkg.imports && typeof pkg.imports === "object" && !Array.isArray(pkg.imports)) {
          for (const [pat, target] of Object.entries(pkg.imports as Record<string, unknown>)) {
            const list: string[] = [];
            collectStrings(target, list);
            if (list.length > 0) packageImports[pat] = list;
          }
        }
      }
    } catch {
      // Ignore malformed package.json during entrypoint inspection.
    }
  }

  return { taktenTargets, packageTargets, packageImports };
}

function siblingJsCandidatesForDecl(declRel: string): readonly string[] {
  if (declRel.endsWith(".d.mts")) {
    const stem = declRel.slice(0, -".d.mts".length);
    return [`${stem}.mjs`, `${stem}.js`];
  }
  if (declRel.endsWith(".d.cts")) {
    const stem = declRel.slice(0, -".d.cts".length);
    return [`${stem}.cjs`, `${stem}.js`];
  }
  if (declRel.endsWith(".d.ts")) {
    const stem = declRel.slice(0, -".d.ts".length);
    return [`${stem}.js`, `${stem}.mjs`, `${stem}.cjs`, `${stem}.jsx`];
  }
  return [];
}

function classifyRuntimeJsFiles(params: {
  readonly projectRoot: string;
  readonly realProjectRoot: string;
  readonly rawTsFiles: readonly string[];
  readonly rawJsFiles: readonly string[];
  readonly skippedRuntimeDirs: readonly string[];
  readonly skippedRuntimeJsFiles: readonly string[];
  readonly tsTextByFile: Map<string, string>;
  readonly programSourceFiles?: ReadonlySet<string>;
}): {
  readonly jsFiles: string[];
  readonly trackedTsFiles: string[];
  readonly extraReachableTsFiles: string[];
} {
  const {
    projectRoot,
    realProjectRoot,
    rawTsFiles,
    rawJsFiles,
    skippedRuntimeDirs,
    skippedRuntimeJsFiles,
    tsTextByFile,
    programSourceFiles,
  } = params;

  const rawJsSet = new Set(rawJsFiles);
  const nonDeclTsSet = new Set<string>();
  const declTsSet = new Set<string>();
  for (const f of rawTsFiles) {
    if (DECL_FILE_EXT.test(f)) declTsSet.add(f);
    else nonDeclTsSet.add(f);
  }

  const snapshotTsconfigs = discoverDiskSnapshotTsconfigs(realProjectRoot);
  const matcher = createTsconfigMatcher(realProjectRoot);
  const declaredOutDirs = new Set<string>();
  for (const cfg of snapshotTsconfigs) {
    const outDir = matcher.getEffectiveConfig(cfg).outDir;
    if (outDir) declaredOutDirs.add(outDir);
  }
  const isInDeclaredOutDir = (rel: string): boolean => {
    for (const outDir of declaredOutDirs) {
      if (rel === outDir || rel.startsWith(`${outDir}/`)) return true;
    }
    return false;
  };

  const hasSkippedSegment = (rel: string): boolean =>
    rel.split("/").some((seg) => ALWAYS_SKIPPED_RUNTIME_DIRS.has(seg));

  const existsDirectRegularFile = (rel: string): boolean => {
    if (hasSkippedSegment(rel)) return false;
    const abs = join(projectRoot, rel);
    try {
      const st = statSync(abs);
      if (!st.isFile()) return false;
      const realTarget = realpathSync(abs);
      return isInsideDir(realProjectRoot, realTarget);
    } catch {
      return false;
    }
  };

  const existsDirectJsFile = (cand: string): string | null => {
    if (rawJsSet.has(cand)) return cand;
    if (!existsDirectRegularFile(cand)) return null;
    rawJsSet.add(cand);
    return cand;
  };

  const collectSkippedRuntimeJs = (): readonly string[] => {
    const collected = [...skippedRuntimeJsFiles];
    if (skippedRuntimeDirs.length === 0) return collected;
    const visitedExtraRealDirs = new Set<string>([realProjectRoot]);
    const walkExtraDir = (dir: string, prefix: string): void => {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (ALWAYS_SKIPPED_RUNTIME_DIRS.has(entry.name)) continue;
        const rel = `${prefix}/${entry.name}`;
        const fullPath = join(dir, entry.name);
        if (entry.isSymbolicLink()) {
          try {
            const st = statSync(fullPath);
            const realTarget = realpathSync(fullPath);
            if (!isInsideDir(realProjectRoot, realTarget)) continue;
            if (st.isDirectory()) {
              if (visitedExtraRealDirs.has(realTarget)) continue;
              visitedExtraRealDirs.add(realTarget);
              walkExtraDir(fullPath, rel);
            } else if (
              st.isFile() &&
              (JS_FILE_EXT.test(entry.name) || JS_FILE_EXT.test(realTarget))
            ) {
              collected.push(rel);
            }
          } catch {
            // Skip unreadable symlinks during extra JS discovery.
          }
        } else if (entry.isDirectory()) {
          try {
            const realTarget = realpathSync(fullPath);
            if (visitedExtraRealDirs.has(realTarget)) continue;
            visitedExtraRealDirs.add(realTarget);
            walkExtraDir(fullPath, rel);
          } catch {
            // Skip unreadable dirs.
          }
        } else if (entry.isFile() && JS_FILE_EXT.test(entry.name)) {
          collected.push(rel);
        }
      }
    };

    for (const skippedDir of skippedRuntimeDirs) {
      if (hasSkippedSegment(skippedDir)) continue;
      const fullDir = join(projectRoot, skippedDir);
      try {
        const realTarget = realpathSync(fullDir);
        if (!isInsideDir(realProjectRoot, realTarget) || visitedExtraRealDirs.has(realTarget)) {
          continue;
        }
        visitedExtraRealDirs.add(realTarget);
        walkExtraDir(fullDir, skippedDir);
      } catch {
        // Ignore missing/unreadable skipped directories.
      }
    }
    return collected;
  };

  const reachableJs = new Set<string>();
  const jsQueue: string[] = [];
  const visitedReachableTs = new Set<string>();
  const tsQueue: string[] = [];
  const extraReachableTs = new Set<string>();

  const markReachable = (jsRel: string): void => {
    if (!rawJsSet.has(jsRel) || reachableJs.has(jsRel)) return;
    reachableJs.add(jsRel);
    jsQueue.push(jsRel);
  };
  const markReachableTs = (tsRel: string): void => {
    if (
      DECL_FILE_EXT.test(tsRel) ||
      tsRel.startsWith(".takten/") ||
      visitedReachableTs.has(tsRel)
    ) {
      return;
    }
    visitedReachableTs.add(tsRel);
    tsQueue.push(tsRel);
    if (!nonDeclTsSet.has(tsRel)) {
      extraReachableTs.add(tsRel);
    }
  };
  const markAllReachableIncludingOutAndHidden = (): void => {
    for (const js of rawJsFiles) {
      markReachable(js);
    }
    for (const js of collectSkippedRuntimeJs()) {
      rawJsSet.add(js);
      markReachable(js);
    }
    for (const ts of nonDeclTsSet) {
      markReachableTs(ts);
    }
  };

  // 1. Compiler-loaded JS OR `allowJs`/`checkJs` tsconfig inclusion outside `outDir`.
  for (const js of rawJsFiles) {
    if (programSourceFiles?.has(js)) {
      markReachable(js);
      continue;
    }
    if (
      !isInDeclaredOutDir(js) &&
      snapshotTsconfigs.some((cfg) => matcher.configAllowsJsFile(cfg, js))
    ) {
      markReachable(js);
    }
  }

  // 2. Sibling JS twins of loaded/active `.d.{ts,mts,cts}` declaration files (outside `.takten/` and `outDir`).
  const trackedDeclTs = new Set<string>();
  for (const declRel of declTsSet) {
    if (declRel.startsWith(".takten/")) continue;
    const declIncluded =
      programSourceFiles?.has(declRel) ||
      snapshotTsconfigs.length === 0 ||
      snapshotTsconfigs.some((cfg) => matcher.configIncludesFile(cfg, declRel));
    if (declIncluded) trackedDeclTs.add(declRel);
    if (isInDeclaredOutDir(declRel)) continue;
    if (!declIncluded) continue;
    for (const twin of siblingJsCandidatesForDecl(declRel)) {
      markReachable(twin);
    }
  }

  const { taktenTargets, packageTargets, packageImports } =
    collectRuntimeEntryAndImportsConfig(projectRoot);

  const normalizeProjectCand = (rawCand: string): string | null => {
    const normalized = posix.normalize(rawCand.replaceAll("\\", "/").replace(/^\.\//, ""));
    if (normalized === "." || normalized.startsWith("..")) return null;
    return normalized;
  };

  type ResolvedRuntimeTarget =
    { readonly kind: "js"; readonly rel: string } | { readonly kind: "ts"; readonly rel: string };

  const resolveCandidateToTarget = (rawCand: string): ResolvedRuntimeTarget | null => {
    const base = normalizeProjectCand(rawCand);
    if (!base) return null;
    if (JS_FILE_EXT.test(base)) {
      const direct = existsDirectJsFile(base);
      if (direct) return { kind: "js", rel: direct };
      if (base.endsWith(".js")) {
        const jsx = `${base.slice(0, -3)}.jsx`;
        const jsxDirect = existsDirectJsFile(jsx);
        if (jsxDirect) return { kind: "js", rel: jsxDirect };
      }
      // ESM TypeScript imports write `.js`/`.mjs`/`.cjs` to target `.ts`/`.tsx`/`.mts`/`.cts` sources.
      const tsExtCandidates = base.endsWith(".mjs")
        ? [`${base.slice(0, -4)}.mts`]
        : base.endsWith(".cjs")
          ? [`${base.slice(0, -4)}.cts`]
          : base.endsWith(".js")
            ? [`${base.slice(0, -3)}.ts`, `${base.slice(0, -3)}.tsx`]
            : [];
      for (const tsCand of tsExtCandidates) {
        if (nonDeclTsSet.has(tsCand) || existsDirectRegularFile(tsCand)) {
          return { kind: "ts", rel: tsCand };
        }
      }
      return null;
    }
    if (TS_FILE_EXT.test(base)) {
      if (DECL_FILE_EXT.test(base)) return null;
      if (nonDeclTsSet.has(base) || existsDirectRegularFile(base)) {
        return { kind: "ts", rel: base };
      }
      return null;
    }

    const hasTsTarget = (rel: string): boolean =>
      nonDeclTsSet.has(rel) || existsDirectRegularFile(rel);
    const hasDeclTarget = (rel: string): boolean =>
      declTsSet.has(rel) || existsDirectRegularFile(rel);
    const firstNonDeclTs =
      [
        `${base}.ts`,
        `${base}.tsx`,
        `${base}.mts`,
        `${base}.cts`,
        `${base}/index.ts`,
        `${base}/index.tsx`,
        `${base}/index.mts`,
        `${base}/index.cts`,
      ].find(hasTsTarget) ?? null;
    const hasDeclTwin = [
      `${base}.d.ts`,
      `${base}.d.mts`,
      `${base}.d.cts`,
      `${base}/index.d.ts`,
      `${base}/index.d.mts`,
      `${base}/index.d.cts`,
    ].some(hasDeclTarget);

    if (firstNonDeclTs === null || hasDeclTwin) {
      for (const cand of [
        `${base}.mjs`,
        `${base}.js`,
        `${base}.cjs`,
        `${base}.jsx`,
        `${base}/index.mjs`,
        `${base}/index.js`,
        `${base}/index.cjs`,
        `${base}/index.jsx`,
      ]) {
        const hit = existsDirectJsFile(cand);
        if (hit) return { kind: "js", rel: hit };
      }
    }
    if (firstNonDeclTs !== null) {
      return { kind: "ts", rel: firstNonDeclTs };
    }
    return null;
  };

  const markResolvedTarget = (hit: ResolvedRuntimeTarget | null): void => {
    if (!hit) return;
    if (hit.kind === "js") markReachable(hit.rel);
    else markReachableTs(hit.rel);
  };

  // 3. Configured project runtime entrypoints in `takten.json` (JS and TS) and `package.json` (JS only).
  for (const target of taktenTargets) {
    const clean = target.replaceAll("\\", "/");
    if (clean.startsWith("./") || clean.startsWith("../") || !clean.startsWith("@")) {
      markResolvedTarget(resolveCandidateToTarget(clean));
    }
  }
  for (const target of packageTargets) {
    const clean = target.replaceAll("\\", "/");
    if (clean.startsWith("./") || clean.startsWith("../") || !clean.startsWith("@")) {
      const hit = resolveCandidateToTarget(clean);
      if (hit?.kind === "js") markResolvedTarget(hit);
    }
  }

  const resolvePackageImport = (specifier: string): string[] => {
    const out: string[] = [];
    for (const [pattern, targets] of Object.entries(packageImports)) {
      const starIdx = pattern.indexOf("*");
      let wildcard: string | null = null;
      if (starIdx === -1) {
        if (pattern === specifier) wildcard = "";
      } else {
        const prefix = pattern.slice(0, starIdx);
        const suffix = pattern.slice(starIdx + 1);
        if (
          specifier.length >= prefix.length + suffix.length &&
          specifier.startsWith(prefix) &&
          specifier.endsWith(suffix)
        ) {
          wildcard = specifier.slice(prefix.length, specifier.length - suffix.length);
        }
      }
      if (wildcard === null) continue;
      for (const t of targets) {
        out.push(t.replaceAll("*", wildcard));
      }
    }
    return out;
  };

  const nonRelativeSpecCache = new Map<string, ResolvedRuntimeTarget | null>();
  const resolveSpecifierToTarget = (
    fromFile: string,
    specifier: string,
  ): ResolvedRuntimeTarget | null => {
    if (specifier.startsWith("./") || specifier.startsWith("../")) {
      const fromDir = posix.dirname(fromFile);
      const joined = fromDir === "." ? specifier : `${fromDir}/${specifier}`;
      return resolveCandidateToTarget(joined);
    }
    const cached = nonRelativeSpecCache.get(specifier);
    if (cached !== undefined) return cached;
    let resolved: ResolvedRuntimeTarget | null = null;
    if (specifier.startsWith("#")) {
      for (const target of resolvePackageImport(specifier)) {
        const hit = resolveCandidateToTarget(target);
        if (hit) {
          resolved = hit;
          break;
        }
      }
    } else {
      for (const cand of matcher.resolveSpecifierFromConfigs(snapshotTsconfigs, specifier)) {
        const hit = resolveCandidateToTarget(cand);
        if (hit) {
          resolved = hit;
          break;
        }
      }
    }
    nonRelativeSpecCache.set(specifier, resolved);
    return resolved;
  };

  const readFileTextForReachability = (rel: string): string | null => {
    const cached = tsTextByFile.get(rel);
    if (cached !== undefined) return cached;
    try {
      const text = readFileSync(join(projectRoot, rel), "utf8");
      tsTextByFile.set(rel, text);
      return text;
    } catch {
      return null;
    }
  };

  const inspectFile = (rel: string): boolean => {
    const text = readFileTextForReachability(rel);
    if (text === null) {
      // Unreadable source prevents proving runtime JS unreachability -> fail closed across all JS outputs/hidden dirs.
      markAllReachableIncludingOutAndHidden();
      return true;
    }
    const { specifiers, hasNonLiteralDynamicLoad } = extractRuntimeImportSpecifiers(text, rel);
    if (hasNonLiteralDynamicLoad) {
      markAllReachableIncludingOutAndHidden();
      return true;
    }
    for (const spec of specifiers) {
      markResolvedTarget(resolveSpecifierToTarget(rel, spec));
    }
    return false;
  };

  // 4. Seed BFS with loaded program files and tsconfig-included TS sources (outside `outDir`),
  //    excluding standalone scripts outside tsconfig `include` unless referenced or imported.
  if (programSourceFiles) {
    for (const sfRel of programSourceFiles) {
      if (TS_FILE_EXT.test(sfRel) && !DECL_FILE_EXT.test(sfRel)) {
        markReachableTs(sfRel);
      }
    }
  }
  for (const tsFile of nonDeclTsSet) {
    if (
      !isInDeclaredOutDir(tsFile) &&
      (snapshotTsconfigs.length === 0 ||
        snapshotTsconfigs.some((cfg) => matcher.configIncludesFile(cfg, tsFile)))
    ) {
      markReachableTs(tsFile);
    }
  }
  while (tsQueue.length > 0 || jsQueue.length > 0) {
    const nextFile = tsQueue.length > 0 ? tsQueue.shift()! : jsQueue.shift()!;
    if (inspectFile(nextFile)) break;
  }

  const trackedTsFiles = [...new Set([...visitedReachableTs, ...trackedDeclTs])].sort();
  return {
    jsFiles: [...reachableJs].sort(),
    trackedTsFiles,
    extraReachableTsFiles: [...extraReachableTs].sort(),
  };
}

export interface CollectManifestOptions {
  readonly skipJsClassification?: boolean;
  readonly programSourceFiles?: ReadonlySet<string>;
}

/**
 * Enumerates every non-ignored TS/JS source file, tsconfig/module-resolution input, and managed
 * data file in `projectRoot`, computing SHA-256 content hashes and reporting unreadable paths or
 * unsafe symlinks.
 */
export function collectProjectDiskManifest(
  projectRoot: string,
  extraManagedFiles?: readonly string[],
  options?: CollectManifestOptions,
): ProjectDiskManifest {
  const rawTsFiles: string[] = [];
  const rawJsFiles: string[] = [];
  const skippedRuntimeDirs: string[] = [];
  const skippedRuntimeJsFiles: string[] = [];
  const managedSet = new Set<string>();
  const configFileSet = new Set<string>();
  const unreadableSet = new Set<string>();
  const fileHashes: Record<string, string> = {};

  let realProjectRoot = projectRoot;
  try {
    realProjectRoot = realpathSync(projectRoot);
  } catch {
    unreadableSet.add(".");
  }

  const { i18nDir, tablesDir, extraManaged } = readEngineJsonHints(projectRoot);
  const visitedRealDirs = new Set<string>([realProjectRoot]);

  const classifyFile = (rel: string, name: string, realPath?: string): void => {
    const extTarget = realPath ?? name;
    if (JS_FILE_EXT.test(name) || JS_FILE_EXT.test(extTarget)) {
      rawJsFiles.push(rel);
    } else if (TS_FILE_EXT.test(name) || TS_FILE_EXT.test(extTarget)) {
      rawTsFiles.push(rel);
    } else if (TSCONFIG_FILE_NAME.test(name)) {
      if (rel === CONTROLLED_TSCONFIG_NAME) return;
      managedSet.add(rel);
      configFileSet.add(rel);
    } else if (
      (rel.startsWith(`${tablesDir}/`) && name.endsWith(".csv")) ||
      (rel.startsWith(`${i18nDir}/`) && name.endsWith(".messages"))
    ) {
      managedSet.add(rel);
    }
  };

  const walk = (dir: string, prefix: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      unreadableSet.add(prefix || ".");
      return;
    }
    for (const entry of entries) {
      if (ALWAYS_SKIPPED_RUNTIME_DIRS.has(entry.name)) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      // Record non-tooling ignored/hidden directories lazily so unimported build outputs stay
      // excluded while dynamic `import()` ambiguity can still discover candidate runtime JS.
      if (IGNORED_DIRS.has(entry.name) || entry.name.startsWith(".")) {
        if (entry.isDirectory() || entry.isSymbolicLink()) {
          skippedRuntimeDirs.push(rel);
        } else if (entry.isFile() && JS_FILE_EXT.test(entry.name)) {
          skippedRuntimeJsFiles.push(rel);
        }
        continue;
      }
      const fullPath = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        let st;
        let realTarget: string;
        try {
          st = statSync(fullPath);
          realTarget = realpathSync(fullPath);
        } catch {
          unreadableSet.add(rel);
          continue;
        }
        if (st.isDirectory()) {
          if (!isInsideDir(realProjectRoot, realTarget) || visitedRealDirs.has(realTarget)) {
            // Symlinked directory escaping project root or forming a cycle cannot be safely expanded.
            unreadableSet.add(rel);
            continue;
          }
          visitedRealDirs.add(realTarget);
          walk(fullPath, rel);
        } else if (st.isFile()) {
          classifyFile(rel, entry.name, realTarget);
        } else {
          unreadableSet.add(rel);
        }
      } else if (entry.isDirectory()) {
        try {
          visitedRealDirs.add(realpathSync(fullPath));
        } catch {
          unreadableSet.add(rel);
          continue;
        }
        walk(fullPath, rel);
      } else if (entry.isFile()) {
        classifyFile(rel, entry.name);
      }
    }
  };
  walk(projectRoot, "");

  // Track `.takten/` resolution inputs (tsconfig*.json, *.d.ts, and generated contract files).
  const engineDir = join(projectRoot, ".takten");
  if (existsSync(engineDir)) {
    try {
      for (const entry of readdirSync(engineDir, { withFileTypes: true })) {
        const rel = `.takten/${entry.name}`;
        if (
          TSCONFIG_FILE_NAME.test(entry.name) ||
          DECL_FILE_EXT.test(entry.name) ||
          entry.name === "tables.ts" ||
          entry.name === "messages.ts"
        ) {
          if (entry.isFile() || entry.isSymbolicLink()) {
            managedSet.add(rel);
            if (TSCONFIG_FILE_NAME.test(entry.name)) configFileSet.add(rel);
          }
        }
      }
    } catch {
      unreadableSet.add(".takten");
    }
  }

  for (const candidate of [
    "takten.json",
    "package.json",
    ...extraManaged,
    ...(extraManagedFiles ?? []),
  ]) {
    const rel = candidate.replaceAll("\\", "/").replace(/^\.\//, "");
    const abs = join(projectRoot, rel);
    if (existsSync(abs)) {
      managedSet.add(rel);
      if (rel === "package.json" || rel === "takten.json") configFileSet.add(rel);
    }
  }

  // Recursively expand `tsconfig*.json` `extends` and `references` closures into `configFileSet`.
  const visitedConfigRealPaths = new Set<string>();
  const configQueue: { readonly key: string; readonly abs: string }[] = [];
  for (const rel of configFileSet) {
    if (rel === "package.json" || rel === "takten.json") continue;
    configQueue.push({ key: rel, abs: join(projectRoot, rel) });
  }
  while (configQueue.length > 0) {
    const current = configQueue.shift()!;
    let realAbs: string;
    try {
      realAbs = realpathSync(current.abs);
    } catch {
      unreadableSet.add(current.key);
      continue;
    }
    if (visitedConfigRealPaths.has(realAbs)) continue;
    visitedConfigRealPaths.add(realAbs);

    let text: string;
    try {
      text = readFileSync(realAbs, "utf8");
    } catch {
      unreadableSet.add(current.key);
      continue;
    }
    let parsed: unknown;
    try {
      parsed = parseJsonc(text);
    } catch {
      // Unparseable tsconfig/extends file cannot be safely trusted -> force stale/unavailable.
      unreadableSet.add(current.key);
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const obj = parsed as {
      readonly extends?: unknown;
      readonly references?: readonly { readonly path?: unknown }[];
    };

    const extendsSpecs: string[] = [];
    if (typeof obj.extends === "string") {
      extendsSpecs.push(obj.extends);
    } else if (Array.isArray(obj.extends)) {
      for (const item of obj.extends) {
        if (typeof item === "string") extendsSpecs.push(item);
      }
    }
    const referencePaths: string[] = [];
    if (Array.isArray(obj.references)) {
      for (const ref of obj.references) {
        if (ref && typeof ref === "object" && typeof ref.path === "string" && ref.path.length > 0) {
          referencePaths.push(ref.path);
        }
      }
    }

    const enqueueConfigTarget = (spec: string, targetAbs: string | null): void => {
      if (!targetAbs) {
        unreadableSet.add(`${current.key}->${spec}`);
        return;
      }
      let targetReal: string;
      try {
        targetReal = realpathSync(targetAbs);
      } catch {
        unreadableSet.add(`${current.key}->${spec}`);
        return;
      }
      const key = isInsideDir(realProjectRoot, targetReal)
        ? relative(realProjectRoot, targetReal).replaceAll("\\", "/")
        : targetReal;
      configFileSet.add(key);
      managedSet.add(key);
      if (!visitedConfigRealPaths.has(targetReal)) {
        configQueue.push({ key, abs: targetReal });
      }
    };

    for (const spec of extendsSpecs) {
      const normalized = spec.replaceAll("\\", "/");
      const isRelativeOrAbsolute =
        normalized === "." ||
        normalized === ".." ||
        normalized.startsWith("./") ||
        normalized.startsWith("../") ||
        isAbsolute(normalized);
      if (!isRelativeOrAbsolute) continue;
      enqueueConfigTarget(spec, resolveTsconfigExtendsTarget(current.abs, normalized));
    }
    for (const refPath of referencePaths) {
      enqueueConfigTarget(refPath, resolveTsconfigReferenceTarget(current.abs, refPath));
    }
  }

  const tsFiles = rawTsFiles;
  tsFiles.sort();
  const managedFiles = [...managedSet].sort();
  const configFiles = [...configFileSet].sort();

  const shouldClassifyJs = !options?.skipJsClassification;
  const tsTextByFile = new Map<string, string>();

  const hashFile = (key: string, cacheText = false): void => {
    const cached = tsTextByFile.get(key);
    if (cached !== undefined) {
      fileHashes[key] = hashSourceText(cached);
      return;
    }
    const abs = isAbsolute(key) ? key : join(projectRoot, key);
    try {
      const text = readFileSync(abs, "utf8");
      fileHashes[key] = hashSourceText(text);
      if (cacheText) tsTextByFile.set(key, text);
    } catch {
      unreadableSet.add(key);
    }
  };

  const { jsFiles, trackedTsFiles, extraReachableTsFiles } = shouldClassifyJs
    ? classifyRuntimeJsFiles({
        projectRoot,
        realProjectRoot,
        rawTsFiles: tsFiles,
        rawJsFiles,
        skippedRuntimeDirs,
        skippedRuntimeJsFiles,
        tsTextByFile,
        programSourceFiles: options?.programSourceFiles,
      })
    : { jsFiles: [], trackedTsFiles: tsFiles, extraReachableTsFiles: [] };
  jsFiles.sort();

  const finalTsFiles = shouldClassifyJs ? trackedTsFiles : tsFiles;
  if (shouldClassifyJs) {
    for (const f of finalTsFiles) {
      if (!(f in fileHashes)) hashFile(f);
    }
  }
  for (const f of jsFiles) hashFile(f);
  for (const f of extraReachableTsFiles) {
    if (!(f in fileHashes)) hashFile(f);
  }
  for (const f of managedFiles) hashFile(f);

  return {
    tsFiles: finalTsFiles,
    jsFiles,
    managedFiles,
    configFiles,
    fileHashes,
    unreadablePaths: [...unreadableSet].sort(),
    i18nDir,
    tablesDir,
  };
}

export interface VerifySnapshotDiskOptions {
  /**
   * When true, skip diffing managed data files (tables CSVs, i18n `.messages` / overlays,
   * and caller-supplied `extraManagedFiles`) because the caller verifies them separately against
   * `appliedDisk`. All source files, resolution configs (`tsconfig*`, `takten.json`,
   * `package.json`, `extends`/`references` closure), snapshot-loaded `.takten/*` files, and
   * `frozenSourceConfigKeys` continue through the exact same disk hash verification path.
   */
  readonly skipManagedDataFiles?: boolean;
  /**
   * Optional pre-flight source/config key baseline captured before managed writes begin; any key
   * in this set is never treated as a skipped managed data file during final recheck.
   */
  readonly frozenSourceConfigKeys?: ReadonlySet<string>;
}

/**
 * Re-enumerates all project source and managed files on disk and compares their content
 * hashes against `snapshot.fileHashes` before destructive commits or saves.
 */
export function verifySnapshotAgainstDisk(
  projectRoot: string,
  snapshot: TsCodeRefSnapshot,
  extraManagedFiles?: readonly string[],
  options?: VerifySnapshotDiskOptions,
): DiskFreshnessResult {
  if (snapshot.status === "unavailable") {
    return {
      fresh: false,
      status: "unavailable",
      reason: snapshot.reason ?? "LSP code reference scanner is unavailable",
      changedFiles: [],
      addedFiles: [],
      removedFiles: [],
      unreadablePaths: [],
    };
  }
  if (snapshot.status === "stale") {
    return {
      fresh: false,
      status: "stale",
      reason: snapshot.reason ?? "Code reference snapshot is stale",
      changedFiles: [],
      addedFiles: [],
      removedFiles: [],
      unreadablePaths: [],
    };
  }

  const manifest = collectProjectDiskManifest(projectRoot, extraManagedFiles);
  const diskHashes: Record<string, string> = { ...manifest.fileHashes };
  const unreadableSet = new Set<string>(manifest.unreadablePaths);

  // Also verify `.takten/*.ts` inputs and any imported out-of-include JS/TS files loaded into the snapshot.
  const extraSnapshotSourceKeys: string[] = [];
  for (const file of Object.keys(snapshot.fileHashes)) {
    if (file in diskHashes) continue;
    if (!file.startsWith(".takten/") && !JS_FILE_EXT.test(file) && !TS_FILE_EXT.test(file)) {
      continue;
    }
    const abs = join(projectRoot, file);
    if (!existsSync(abs)) continue;
    extraSnapshotSourceKeys.push(file);
    try {
      diskHashes[file] = hashSourceText(readFileSync(abs, "utf8"));
    } catch {
      unreadableSet.add(file);
    }
  }

  const sourceConfigKeys = [
    ...new Set([
      ...manifest.tsFiles,
      ...manifest.jsFiles,
      ...manifest.configFiles,
      ...extraSnapshotSourceKeys,
    ]),
  ].sort();
  const protectedKeys = new Set<string>([
    ...sourceConfigKeys,
    ...(options?.frozenSourceConfigKeys ?? []),
  ]);
  const managedDataSet = new Set<string>();
  if (options?.skipManagedDataFiles) {
    for (const file of manifest.managedFiles) {
      if (!protectedKeys.has(file) && !file.startsWith(".takten/")) {
        managedDataSet.add(file);
      }
    }
    for (const raw of extraManagedFiles ?? []) {
      const normalized = raw.replaceAll("\\", "/").replace(/^\.\//, "");
      if (!protectedKeys.has(normalized) && !normalized.startsWith(".takten/")) {
        managedDataSet.add(normalized);
      }
    }
  }
  const isSkippedManagedData = (file: string): boolean => {
    if (!options?.skipManagedDataFiles) return false;
    if (protectedKeys.has(file) || file.startsWith(".takten/")) return false;
    if (managedDataSet.has(file)) return true;
    if (file.startsWith(`${manifest.tablesDir}/`) && file.endsWith(".csv")) return true;
    if (file.startsWith(`${manifest.i18nDir}/`) && file.endsWith(".messages")) return true;
    return false;
  };

  const changedFiles: string[] = [];
  const addedFiles: string[] = [];
  const removedFiles: string[] = [];

  for (const [file, hash] of Object.entries(diskHashes)) {
    if (isSkippedManagedData(file)) continue;
    const prev = snapshot.fileHashes[file];
    if (prev === undefined) addedFiles.push(file);
    else if (prev !== hash) changedFiles.push(file);
  }
  for (const file of Object.keys(snapshot.fileHashes)) {
    if (isSkippedManagedData(file)) continue;
    if (!(file in diskHashes)) removedFiles.push(file);
  }

  changedFiles.sort();
  addedFiles.sort();
  removedFiles.sort();
  const unreadablePaths = [...unreadableSet].sort();

  if (
    unreadablePaths.length > 0 ||
    addedFiles.length > 0 ||
    removedFiles.length > 0 ||
    changedFiles.length > 0
  ) {
    const parts: string[] = [];
    if (unreadablePaths.length > 0) {
      parts.push(`unreadable: ${unreadablePaths.join(", ")}`);
    }
    if (addedFiles.length > 0) parts.push(`added: ${addedFiles.join(", ")}`);
    if (removedFiles.length > 0) parts.push(`removed: ${removedFiles.join(", ")}`);
    if (changedFiles.length > 0) parts.push(`changed: ${changedFiles.join(", ")}`);
    return {
      fresh: false,
      status: "stale",
      reason: `Project files diverged from scanned snapshot (${parts.join("; ")})`,
      changedFiles,
      addedFiles,
      removedFiles,
      unreadablePaths,
    };
  }

  return {
    fresh: true,
    revision: snapshot.revision,
    epoch: snapshot.epoch,
    fileHashes: snapshot.fileHashes,
  };
}

function makeLocator(text: string, ast: TsApiModules["ast"]) {
  const lineStarts = ast.computeLineStarts(text);
  const lines = text.split(/\r?\n/);
  return (offset: number): CodeLocation => {
    let low = 0;
    let high = lineStarts.length - 1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      const start = lineStarts[mid] ?? 0;
      if (start <= offset) low = mid + 1;
      else high = mid - 1;
    }
    const lineIndex = Math.max(0, high);
    const line = lineIndex + 1;
    const column = offset - (lineStarts[lineIndex] ?? 0) + 1;
    const preview = lines[lineIndex]?.trim();
    return {
      file: "",
      line,
      column,
      ...(preview && preview.length > 0 ? { preview } : {}),
    };
  };
}

function isConstTypeNode(node: TsNode, ast: TsApiModules["ast"]): boolean {
  return (
    ast.isTypeReferenceNode(node) &&
    ast.isIdentifier(node.typeName) &&
    node.typeName.text === "const"
  );
}

function isInTypePosition(node: TsNode, ast: TsApiModules["ast"]): boolean {
  let current: TsNode | undefined = node.parent;
  while (current) {
    if (ast.isTypeNode(current)) return true;
    if (
      ast.isInterfaceDeclaration(current) ||
      ast.isTypeAliasDeclaration(current) ||
      ast.isTypeParameterDeclaration(current)
    ) {
      return true;
    }
    if (ast.isImportDeclaration(current) || ast.isExportDeclaration(current)) return true;
    if (ast.isExpression(current) && !ast.isIdentifier(current)) return false;
    current = current.parent;
  }
  return false;
}

function isDeclarationName(node: TsNode, ast: TsApiModules["ast"]): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (ast.isVariableDeclaration(parent) && parent.name === node) return true;
  if (ast.isParameterDeclaration(parent) && parent.name === node) return true;
  if (ast.isFunctionDeclaration(parent) && parent.name === node) return true;
  if (ast.isClassDeclaration(parent) && parent.name === node) return true;
  if (
    ast.isImportSpecifier(parent) ||
    ast.isImportClause(parent) ||
    ast.isNamespaceImport(parent)
  ) {
    return true;
  }
  if (ast.isExportSpecifier(parent)) return true;
  if (ast.isBindingElement(parent) && (parent.name === node || parent.propertyName === node)) {
    return true;
  }
  if (ast.isPropertyAssignment(parent) && parent.name === node) return true;
  if (ast.isPropertyDeclaration(parent) && parent.name === node) return true;
  if (ast.isMethodDeclaration(parent) && parent.name === node) return true;
  if (ast.isPropertyAccessExpression(parent) && parent.name === node) return true;
  if (ast.isEnumMember(parent) && parent.name === node) return true;
  return false;
}

function unwrapOuterParensAndSatisfies(node: TsNode, ast: TsApiModules["ast"]): TsNode {
  let current = node;
  while (
    current.parent &&
    (ast.isParenthesizedExpression(current.parent) || ast.isSatisfiesExpression(current.parent))
  ) {
    current = current.parent;
  }
  return current;
}

function stripDisplayAssertions(expr: TsExpression, ast: TsApiModules["ast"]): TsExpression {
  let current: TsExpression = expr;
  while (true) {
    if (ast.isParenthesizedExpression(current)) {
      current = current.expression;
    } else if (ast.isAsExpression(current)) {
      current = current.expression;
    } else if (ast.isTypeAssertion(current)) {
      current = current.expression;
    } else if (ast.isNonNullExpression(current)) {
      current = current.expression;
    } else {
      return current;
    }
  }
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`);
}

function ensureTableMeta(
  knownTables: Map<string, MutableTableMeta>,
  tableName: string,
): MutableTableMeta {
  let meta = knownTables.get(tableName);
  if (!meta) {
    meta = { rowIds: new Set(), columns: new Set() };
    knownTables.set(tableName, meta);
  }
  return meta;
}

function seedDiskMetadata(
  projectRoot: string,
  manifest: ProjectDiskManifest,
  context: ReferenceScanContext | undefined,
  knownMessageKeys: Set<string>,
  knownTables: Map<string, MutableTableMeta>,
): void {
  if (context?.messageKeys) {
    for (const key of context.messageKeys) knownMessageKeys.add(key);
  }
  if (context?.tables) {
    for (const [tableName, info] of Object.entries(context.tables)) {
      const meta = ensureTableMeta(knownTables, tableName);
      if (info.rowIds) for (const id of info.rowIds) meta.rowIds.add(id);
      if (info.columns) for (const col of info.columns) meta.columns.add(col);
    }
  }

  for (const rel of manifest.managedFiles) {
    if (rel.startsWith(`${manifest.i18nDir}/`) && rel.endsWith(".messages")) {
      try {
        const parsed = JSON.parse(readFileSync(join(projectRoot, rel), "utf8")) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          for (const key of Object.keys(parsed as Record<string, unknown>)) {
            knownMessageKeys.add(key);
          }
        }
      } catch {
        // Ignore malformed JSON during metadata seeding.
      }
    } else if (rel.startsWith(`${manifest.tablesDir}/`) && rel.endsWith(".csv")) {
      // Only register table presence; row IDs and columns come strictly from generated `.takten/tables.ts`
      // or host-provided decoded metadata in `context.tables` (never ad-hoc CSV string splitting).
      const tableName = rel.slice(manifest.tablesDir.length + 1, -".csv".length);
      if (tableName && !tableName.includes("/")) {
        ensureTableMeta(knownTables, tableName);
      }
    }
  }
}

async function collectFiniteStringsFromType(
  type: TsType | undefined,
  tsApi: TsApiModules,
  depth = 0,
): Promise<readonly string[] | null> {
  if (!type || depth > 8) return null;
  const { async: asyncApi } = tsApi;
  if (asyncApi.isErrorType(type)) return null;
  if (
    (type.flags &
      (asyncApi.TypeFlags.Any |
        asyncApi.TypeFlags.Unknown |
        asyncApi.TypeFlags.String |
        asyncApi.TypeFlags.Number |
        asyncApi.TypeFlags.BigInt |
        asyncApi.TypeFlags.Never)) !==
    0
  ) {
    return null;
  }
  if (asyncApi.isStringLiteralType(type)) {
    return [String(type.value)];
  }
  if (asyncApi.isNumberLiteralType(type)) {
    return [String(type.value)];
  }
  if (asyncApi.isBooleanLiteralType(type)) {
    return [String(type.value)];
  }
  if (asyncApi.isUnionType(type)) {
    const members = await type.getTypes();
    if (!members || members.length === 0) return null;
    const out = new Set<string>();
    for (const member of members) {
      const part = await collectFiniteStringsFromType(member, tsApi, depth + 1);
      if (!part) return null;
      for (const s of part) {
        out.add(s);
        if (out.size > MAX_EXPANSION) return null;
      }
    }
    return [...out];
  }
  if (asyncApi.isTemplateLiteralType(type)) {
    const texts = type.texts;
    const spans = await type.getTypes();
    if (!spans || texts.length !== spans.length + 1) return null;
    let acc: string[] = [texts[0] ?? ""];
    for (let i = 0; i < spans.length; i++) {
      const spanVals = await collectFiniteStringsFromType(spans[i], tsApi, depth + 1);
      if (!spanVals) return null;
      const tail = texts[i + 1] ?? "";
      const next: string[] = [];
      for (const prefix of acc) {
        for (const val of spanVals) {
          next.push(`${prefix}${val}${tail}`);
          if (next.length > MAX_EXPANSION) return null;
        }
      }
      acc = next;
    }
    return [...new Set(acc)];
  }
  return null;
}

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  signal: AbortSignal | undefined,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < items.length) {
      if (signal?.aborted) throw signal.reason ?? new Error("reference scan aborted");
      const index = cursor++;
      await fn(items[index]!);
    }
  };
  const workers = Array.from({ length: Math.min(limit, items.length) }, () => worker());
  await Promise.all(workers);
}

/**
 * Scans every non-ignored TypeScript source file in a single TS 7 LSP `Snapshot` for table
 * row/column and i18n message references using positive provenance (`proveClosedValues`).
 *
 * All `Symbol.id` and `Type.id` values are strictly scoped to this single call and discarded
 * before returning.
 */
export async function scanCodeReferencesInSnapshot(
  options: CodeReferenceScanOptions,
): Promise<TsCodeRefSnapshot> {
  const {
    projectRoot,
    tsApi,
    snapshot,
    revision,
    epoch,
    engineDirs,
    toDisplayPath,
    context,
    syncedConfigHashes,
    signal,
  } = options;
  const { ast, async: asyncApi } = tsApi;

  const checkAborted = (): void => {
    if (signal?.aborted) throw signal.reason ?? new Error("reference scan aborted");
  };
  checkAborted();

  const isI18nFile = makePathMatcher(engineDirs.i18nDirs);
  const isTextFile = makePathMatcher(engineDirs.textDirs);
  const isTablesFile = makePathMatcher(engineDirs.tablesDirs);

  const projects = snapshot.getProjects();

  interface LoadedFile {
    readonly project: TsProject;
    readonly fileName: string;
    readonly display: string;
    readonly sf: TsSourceFile;
  }

  interface CheckerState {
    readonly checker: TsChecker;
    readonly programUserFiles: Map<string, LoadedFile>;
    readonly programGeneratedFiles: Map<string, LoadedFile>;
    readonly tableRefSymbols: WeakMap<TsSymbol, string>;
    readonly tableIdsSymbols: WeakMap<TsSymbol, string>;
    readonly rowTypeSymbols: WeakMap<TsSymbol, string>;
    readonly rowIdAliasSymbols: WeakMap<TsSymbol, string>;
    readonly messageKeyAliasSymbols: WeakSet<TsSymbol>;
    readonly messageParamsMapSymbols: WeakSet<TsSymbol>;
    readonly aliasTargetCache: WeakMap<TsSymbol, Promise<TsSymbol | null>>;
    readonly tableRefTypeCache: Map<number, Promise<boolean>>;
    readonly i18nTypeCache: Map<number, Promise<boolean>>;
    readonly textApiTypeCache: Map<number, Promise<boolean>>;
    readonly tablesServiceTypeCache: Map<number, Promise<boolean>>;
    readonly loadedTableTypeCache: Map<number, Promise<string | null>>;
    readonly rowTableNameCache: Map<number, Promise<string | null>>;
    readonly setMessageSymCache: WeakMap<TsSymbol, Promise<boolean>>;
    readonly asConstBindingSafety: WeakMap<TsSymbol, Promise<boolean>>;
    readonly immutableBindingCache: WeakMap<TsSymbol, Promise<boolean>>;
    readonly implicitArgsBodyCache: WeakMap<TsSymbol, boolean>;
    readonly serviceFieldClasses: Map<
      TsSymbol,
      readonly (
        { readonly scope: "messages" } | { readonly scope: "table-rows"; readonly table?: string }
      )[]
    >;
    readonly serviceHolderCtorTypeIds: Set<number>;
    readonly serviceHolderTypeCache: Map<
      number,
      Promise<{
        readonly entries: readonly (
          { readonly scope: "messages" } | { readonly scope: "table-rows"; readonly table?: string }
        )[];
        readonly syms: readonly TsSymbol[];
      } | null>
    >;
  }

  const checkerStates = new Map<TsChecker, CheckerState>();
  const getCheckerState = (checker: TsChecker): CheckerState => {
    let state = checkerStates.get(checker);
    if (!state) {
      state = {
        checker,
        programUserFiles: new Map(),
        programGeneratedFiles: new Map(),
        tableRefSymbols: new WeakMap(),
        tableIdsSymbols: new WeakMap(),
        rowTypeSymbols: new WeakMap(),
        rowIdAliasSymbols: new WeakMap(),
        messageKeyAliasSymbols: new WeakSet(),
        messageParamsMapSymbols: new WeakSet(),
        aliasTargetCache: new WeakMap(),
        tableRefTypeCache: new Map(),
        i18nTypeCache: new Map(),
        textApiTypeCache: new Map(),
        tablesServiceTypeCache: new Map(),
        loadedTableTypeCache: new Map(),
        rowTableNameCache: new Map(),
        setMessageSymCache: new WeakMap(),
        asConstBindingSafety: new WeakMap(),
        immutableBindingCache: new WeakMap(),
        implicitArgsBodyCache: new WeakMap(),
        serviceFieldClasses: new Map(),
        serviceHolderCtorTypeIds: new Set(),
        serviceHolderTypeCache: new Map(),
      };
      checkerStates.set(checker, state);
    }
    return state;
  };

  // Pre-collect `program.getSourceFileNames()` across all projects so disk manifest JS classification
  // and snapshot loading share the exact compiler-loaded file set.
  const programSourceFiles = new Set<string>();
  const projectFileLists: Array<{
    readonly project: TsProject;
    readonly fileNames: readonly string[];
  }> = [];
  const earlyMetadata: SnapshotMetadata = {
    knownMessageKeys: new Set(),
    knownTables: new Map(),
  };

  for (const project of projects) {
    checkAborted();
    const configDiags = await project.program.getConfigFileParsingDiagnostics();
    const blockingConfig = configDiags.find(
      (d) => d.category === asyncApi.DiagnosticCategory.Error,
    );
    if (blockingConfig) {
      return makeUnavailableSnapshot(
        revision,
        epoch,
        `tsconfig error (TS${blockingConfig.code}) blocks symbol resolution`,
        earlyMetadata.knownTables,
      );
    }
    const fileNames = await project.program.getSourceFileNames();
    projectFileLists.push({ project, fileNames });
    for (const fileName of fileNames) {
      const display = toDisplayPath(fileName);
      if (display && !display.startsWith("engine/") && !display.includes("/node_modules/")) {
        programSourceFiles.add(display);
      }
    }
  }

  const manifest = collectProjectDiskManifest(projectRoot, context?.managedFiles, {
    programSourceFiles,
  });
  const manifestConfigSet = new Set<string>(manifest.configFiles);
  // Seed `fileHashes` ONLY with non-TS managed/data files, JS files, and LSP-synced config hashes;
  // every TS / `.d.ts` / `.takten/*.ts` hash MUST come strictly from `sf.text` in this LSP `Snapshot`,
  // and unsynced `tsconfig*.json` / `extends` / `package.json` disk changes are never stamped onto an older LSP snapshot.
  const fileHashes: Record<string, string> = {};
  for (const [file, hash] of Object.entries(manifest.fileHashes)) {
    if (TS_FILE_EXT.test(file)) continue;
    if (syncedConfigHashes && (manifestConfigSet.has(file) || isResolutionConfigFile(file))) {
      if (file in syncedConfigHashes) fileHashes[file] = syncedConfigHashes[file]!;
      continue;
    }
    fileHashes[file] = hash;
  }
  if (syncedConfigHashes) {
    for (const [file, hash] of Object.entries(syncedConfigHashes)) {
      fileHashes[file] = hash;
    }
  }
  const isTestSourceFile = (filePath: string): boolean =>
    /(?:^|\/)(?:__tests__|__mocks__)\/|\.(?:test|spec|test-helper)\.[cm]?[jt]sx?$/i.test(filePath);
  const unknownReasons: UnknownCodeReason[] = [];
  const unknownReasonSeen = new Set<string>();
  const pushUnknownReason = (entry: UnknownCodeReason): void => {
    if (isTestSourceFile(entry.file)) return;
    const key = `${entry.scope}\0${entry.table ?? ""}\0${entry.kind}\0${entry.file}\0${entry.location?.line ?? 0}\0${entry.location?.column ?? 0}\0${entry.message}`;
    if (unknownReasonSeen.has(key)) return;
    unknownReasonSeen.add(key);
    unknownReasons.push(entry);
  };
  const missingMessageKeys: MissingMessageTemplateRef[] = [];
  const missingSeen = new Set<string>();

  for (const jsFile of manifest.jsFiles) {
    pushUnknownReason({
      scope: "all",
      kind: "js-file",
      file: jsFile,
      message: `JavaScript source file "${jsFile}" cannot be statically proven closed`,
    });
  }
  for (const unreadable of manifest.unreadablePaths) {
    pushUnknownReason({
      scope: "all",
      kind: "unreadable-file",
      file: unreadable,
      message: `Unreadable source or managed path "${unreadable}"`,
    });
  }

  const index = earlyMetadata;
  seedDiskMetadata(projectRoot, manifest, context, index.knownMessageKeys, index.knownTables);

  const runtimeTsOnDisk = manifest.tsFiles.filter((f) => !DECL_FILE_EXT.test(f));

  if (projects.length === 0 && runtimeTsOnDisk.length > 0) {
    return makeUnavailableSnapshot(
      revision,
      epoch,
      "No TypeScript project loaded in LSP snapshot",
      index.knownTables,
    );
  }

  const manifestJsSet = new Set(manifest.jsFiles);
  const allLoadedUserFiles: LoadedFile[] = [];
  const seenUserDisplays = new Set<string>();
  const semanticTargets: Array<{
    readonly project: TsProject;
    readonly userFileNames: readonly string[];
  }> = [];

  for (const { project, fileNames } of projectFileLists) {
    checkAborted();
    const state = getCheckerState(project.checker);
    const genBatch: Array<{ readonly fileName: string; readonly display: string }> = [];
    const declBatch: Array<{ readonly fileName: string; readonly display: string }> = [];
    const jsBatch: Array<{ readonly fileName: string; readonly display: string }> = [];
    const userBatch: Array<{ readonly fileName: string; readonly display: string }> = [];

    for (const fileName of fileNames) {
      checkAborted();
      const display = toDisplayPath(fileName);
      if (!display || display.startsWith("engine/") || display.includes("/node_modules/")) {
        continue;
      }
      if (JS_FILE_EXT.test(display)) {
        if (!manifestJsSet.has(display)) {
          manifestJsSet.add(display);
          jsBatch.push({ fileName, display });
        }
        continue;
      }
      if (!TS_FILE_EXT.test(display)) continue;

      if (display === ".takten/tables.ts" || display === ".takten/messages.ts") {
        if (!state.programGeneratedFiles.has(display)) genBatch.push({ fileName, display });
        continue;
      }
      if (display.startsWith(".takten/") || DECL_FILE_EXT.test(display)) {
        if (!(display in fileHashes)) declBatch.push({ fileName, display });
        continue;
      }
      if (!state.programUserFiles.has(display)) {
        userBatch.push({ fileName, display });
      }
    }

    const userFileNames = userBatch.map((u) => u.fileName);
    const [genSfs, declSfs, jsSfs, userSfs, syntacticDiags, bindDiags] = await Promise.all([
      Promise.all(genBatch.map((b) => project.program.getSourceFile(b.fileName))),
      Promise.all(declBatch.map((b) => project.program.getSourceFile(b.fileName))),
      Promise.all(jsBatch.map((b) => project.program.getSourceFile(b.fileName))),
      Promise.all(userFileNames.map((fn) => project.program.getSourceFile(fn))),
      userFileNames.length > 0
        ? project.program.getSyntacticDiagnostics(userFileNames)
        : Promise.resolve([]),
      userFileNames.length > 0
        ? project.program.getBindDiagnostics(userFileNames)
        : Promise.resolve([]),
    ]);

    for (let i = 0; i < genBatch.length; i++) {
      const sf = genSfs[i];
      const item = genBatch[i]!;
      if (sf && !state.programGeneratedFiles.has(item.display)) {
        state.programGeneratedFiles.set(item.display, { project, ...item, sf });
        if (!(item.display in fileHashes)) {
          fileHashes[item.display] = hashSourceText(sf.text);
        }
      }
    }
    for (let i = 0; i < declBatch.length; i++) {
      const sf = declSfs[i];
      const item = declBatch[i]!;
      if (sf && !(item.display in fileHashes)) {
        fileHashes[item.display] = hashSourceText(sf.text);
      }
    }
    for (let i = 0; i < jsBatch.length; i++) {
      const sf = jsSfs[i];
      const item = jsBatch[i]!;
      if (sf && !(item.display in fileHashes)) {
        fileHashes[item.display] = hashSourceText(sf.text);
      }
      pushUnknownReason({
        scope: "all",
        kind: "js-file",
        file: item.display,
        message: `JavaScript source file "${item.display}" cannot be statically proven closed`,
      });
    }

    if (syntacticDiags.length > 0) {
      const first = syntacticDiags[0]!;
      const errDisplay =
        (first.fileName ? toDisplayPath(first.fileName) : null) ??
        userBatch[0]?.display ??
        "project";
      return makeUnavailableSnapshot(
        revision,
        epoch,
        `Syntax error in ${errDisplay} blocks symbol resolution`,
        index.knownTables,
      );
    }
    const blockingBind = bindDiags.find((d) => d.category === asyncApi.DiagnosticCategory.Error);
    if (blockingBind) {
      const errDisplay =
        (blockingBind.fileName ? toDisplayPath(blockingBind.fileName) : null) ??
        userBatch[0]?.display ??
        "project";
      return makeUnavailableSnapshot(
        revision,
        epoch,
        `Bind error in ${errDisplay} (TS${blockingBind.code}) blocks symbol resolution`,
        index.knownTables,
      );
    }

    for (let i = 0; i < userBatch.length; i++) {
      const sf = userSfs[i];
      const item = userBatch[i]!;
      if (!sf || state.programUserFiles.has(item.display)) continue;
      // Hash the exact source text parsed in this LSP Snapshot (not disk bytes) so
      // `verifySnapshotAgainstDisk` catches an older LSP AST behind newer disk edits.
      if (!(item.display in fileHashes)) {
        fileHashes[item.display] = hashSourceText(sf.text);
      }
      const loaded: LoadedFile = { project, ...item, sf };
      state.programUserFiles.set(item.display, loaded);
      allLoadedUserFiles.push(loaded);
      seenUserDisplays.add(item.display);
    }

    if (userFileNames.length > 0) {
      semanticTargets.push({ project, userFileNames });
    }
  }

  for (const diskTs of runtimeTsOnDisk) {
    if (!seenUserDisplays.has(diskTs)) {
      pushUnknownReason({
        scope: "all",
        kind: "untracked-source",
        file: diskTs,
        message: `TypeScript file "${diskTs}" is not part of any loaded tsconfig project`,
      });
    }
  }

  // --- Helper functions scoped to this single Snapshot ---

  const PRIMITIVE_NON_NULL_TYPE_FLAGS =
    asyncApi.TypeFlags.String |
    asyncApi.TypeFlags.StringLiteral |
    asyncApi.TypeFlags.TemplateLiteral |
    asyncApi.TypeFlags.Number |
    asyncApi.TypeFlags.NumberLiteral |
    asyncApi.TypeFlags.Boolean |
    asyncApi.TypeFlags.BooleanLiteral |
    asyncApi.TypeFlags.BigInt |
    asyncApi.TypeFlags.BigIntLiteral |
    asyncApi.TypeFlags.Void |
    asyncApi.TypeFlags.Undefined |
    asyncApi.TypeFlags.Null |
    asyncApi.TypeFlags.Never |
    asyncApi.TypeFlags.ESSymbol |
    asyncApi.TypeFlags.UniqueESSymbol;

  const isObviouslyPrimitiveType = (type: TsType | undefined): boolean =>
    Boolean(type && (type.flags & ~PRIMITIVE_NON_NULL_TYPE_FLAGS) === 0);

  const followAlias = (checker: TsChecker, symbol: TsSymbol): Promise<TsSymbol | null> => {
    if ((symbol.flags & asyncApi.SymbolFlags.Alias) === 0) return Promise.resolve(symbol);
    const state = getCheckerState(checker);
    let cached = state.aliasTargetCache.get(symbol);
    if (!cached) {
      cached = (async () => {
        const aliased = await checker.getAliasedSymbol(symbol);
        return (await checker.isUnknownSymbol(aliased)) ? null : aliased;
      })();
      state.aliasTargetCache.set(symbol, cached);
    }
    return cached;
  };

  const symbolMatchesDirs = (symbol: TsSymbol, matcher: (path: string) => boolean): boolean => {
    if (symbol.valueDeclaration && matcher(symbol.valueDeclaration.path)) return true;
    return symbol.declarations.some((d) => matcher(d.path));
  };

  const getTypeSymbolAndAlias = async (
    type: TsType,
  ): Promise<{ readonly sym: TsSymbol | undefined; readonly alias: TsSymbol | undefined }> => {
    const [sym, alias] = await Promise.all([type.getSymbol(), type.getAliasSymbol()]);
    return { sym, alias };
  };

  const extractStringPropFromObjectLiteral = (obj: TsNode, propName: string): string | null => {
    if (!ast.isObjectLiteralExpression(obj)) return null;
    for (const prop of obj.properties) {
      if (!ast.isPropertyAssignment(prop)) continue;
      const name = ast.isIdentifier(prop.name)
        ? prop.name.text
        : ast.isStringLiteral(prop.name)
          ? prop.name.text
          : null;
      if (name !== propName) continue;
      if (
        ast.isStringLiteral(prop.initializer) ||
        ast.isNoSubstitutionTemplateLiteral(prop.initializer)
      ) {
        return prop.initializer.text;
      }
    }
    return null;
  };

  const extractIdentifierPropFromObjectLiteral = (obj: TsNode, propName: string): TsNode | null => {
    if (!ast.isObjectLiteralExpression(obj)) return null;
    for (const prop of obj.properties) {
      if (ast.isPropertyAssignment(prop)) {
        const name = ast.isIdentifier(prop.name)
          ? prop.name.text
          : ast.isStringLiteral(prop.name)
            ? prop.name.text
            : null;
        if (name === propName) return prop.initializer;
      } else if (
        ast.isShorthandPropertyAssignment(prop) &&
        ast.isIdentifier(prop.name) &&
        prop.name.text === propName
      ) {
        return prop.name;
      }
    }
    return null;
  };

  // Index `.takten/messages.ts` and `.takten/tables.ts` per program/checker inside this Snapshot.
  const indexGeneratedMessages = async (loaded: LoadedFile): Promise<void> => {
    const { sf, project } = loaded;
    const checker = project.checker;
    const state = getCheckerState(checker);
    const visit = async (node: TsNode): Promise<void> => {
      if (ast.isInterfaceDeclaration(node) && node.name.text === "MessageParamsMap") {
        const sym = await checker.getSymbolAtLocation(node.name);
        if (sym) {
          state.messageParamsMapSymbols.add(sym);
          const declared = await checker.getDeclaredTypeOfSymbol(sym);
          const props = await checker.getPropertiesOfType(declared);
          for (const prop of props) index.knownMessageKeys.add(prop.name);
        }
      } else if (
        ast.isTypeAliasDeclaration(node) &&
        (node.name.text === "MessageKey" || node.name.text === "MessageKeyFor")
      ) {
        const sym = await checker.getSymbolAtLocation(node.name);
        if (sym) state.messageKeyAliasSymbols.add(sym);
      }
    };
    const nodes: TsNode[] = [];
    sf.forEachChild((n) => {
      nodes.push(n);
    });
    for (const node of nodes) await visit(node);
  };

  const registerTableFromTypeAndDecl = async (
    checker: TsChecker,
    varSymbol: TsSymbol,
    refType: TsType,
    initializer: TsExpression | undefined,
  ): Promise<string | null> => {
    const state = getCheckerState(checker);
    let tableName: string | null = null;
    const nameProp = await checker.getPropertyOfType(refType, "name");
    if (nameProp) {
      const nameType = await checker.getTypeOfSymbol(nameProp);
      if (nameType && asyncApi.isStringLiteralType(nameType)) {
        tableName = String(nameType.value);
      }
    }
    if (!tableName && initializer && ast.isCallExpression(initializer)) {
      const arg0 = initializer.arguments[0];
      if (arg0) tableName = extractStringPropFromObjectLiteral(arg0, "name");
    }
    if (!tableName) tableName = varSymbol.name;

    state.tableRefSymbols.set(varSymbol, tableName);
    const meta = ensureTableMeta(index.knownTables, tableName);

    let refTypeName: string | undefined;
    if (asyncApi.isTypeReference(refType)) {
      const refInfo = await getTypeSymbolAndAlias(refType);
      refTypeName = refInfo.alias?.name ?? refInfo.sym?.name;
      const typeArgs = await checker.getTypeArguments(refType);
      const idType = typeArgs[0];
      const rowType = typeArgs[1];
      if (idType) {
        if (refTypeName && CONSTANTS_TABLE_REF_TYPE_NAMES.has(refTypeName)) {
          if ((idType.flags & asyncApi.TypeFlags.Object) !== 0) {
            const valProps = await checker.getPropertiesOfType(idType);
            for (const prop of valProps) meta.rowIds.add(prop.name);
          }
        } else {
          const idAlias = await idType.getAliasSymbol();
          if (
            idAlias &&
            refTypeName &&
            SINGLE_KEY_TABLE_REF_TYPE_NAMES.has(refTypeName) &&
            !state.rowIdAliasSymbols.has(idAlias)
          ) {
            state.rowIdAliasSymbols.set(idAlias, tableName);
          }
          const ids = await collectFiniteStringsFromType(idType, tsApi);
          if (ids) for (const id of ids) meta.rowIds.add(id);
        }
      }
      if (rowType) {
        const { sym: rowSym, alias: rowAlias } = await getTypeSymbolAndAlias(rowType);
        if (rowSym) state.rowTypeSymbols.set(rowSym, tableName);
        if (rowAlias) state.rowTypeSymbols.set(rowAlias, tableName);
        const props = await checker.getPropertiesOfType(rowType);
        for (const prop of props) meta.columns.add(prop.name);
      }
    }

    if (initializer && ast.isCallExpression(initializer)) {
      const arg0 = initializer.arguments[0];
      if (arg0) {
        for (const idsPropName of ["ids", "expectedIds", "keys", "expectedKeys"]) {
          const idsNode = extractIdentifierPropFromObjectLiteral(arg0, idsPropName);
          if (idsNode && ast.isIdentifier(idsNode)) {
            const idsSym = await checker.getSymbolAtLocation(idsNode);
            if (idsSym) {
              const target = (await followAlias(checker, idsSym)) ?? idsSym;
              state.tableIdsSymbols.set(target, tableName);
            }
          }
        }
      }
    }

    return tableName;
  };

  const isTableRefType = (checker: TsChecker, rawType: TsType): Promise<boolean> => {
    if (isObviouslyPrimitiveType(rawType) || asyncApi.isErrorType(rawType)) {
      return Promise.resolve(false);
    }
    const state = getCheckerState(checker);
    let cached = state.tableRefTypeCache.get(rawType.id);
    if (!cached) {
      cached = (async () => {
        const type = (await checker.getNonNullableType(rawType)) ?? rawType;
        if (isObviouslyPrimitiveType(type) || asyncApi.isErrorType(type)) return false;
        const { sym, alias } = await getTypeSymbolAndAlias(type);
        const name = alias?.name ?? sym?.name;
        if (!name || !TABLE_REF_TYPE_NAMES.has(name)) {
          return false;
        }
        if (engineDirs.tablesDirs.length === 0) return true;
        // Allow both real `@takten/tables` declarations and project/fixture contracts.
        return Boolean(
          (sym && (symbolMatchesDirs(sym, isTablesFile) || sym.name === name)) ||
          (alias && (symbolMatchesDirs(alias, isTablesFile) || alias.name === name)),
        );
      })();
      state.tableRefTypeCache.set(rawType.id, cached);
    }
    return cached;
  };

  const indexTableDeclarationsInFile = async (loaded: LoadedFile): Promise<void> => {
    const { sf, project } = loaded;
    const checker = project.checker;
    const varDecls: TsNode[] = [];
    const walk = (n: TsNode): void => {
      if (ast.isVariableDeclaration(n)) varDecls.push(n);
      n.forEachChild(walk);
    };
    sf.forEachChild(walk);

    for (const decl of varDecls) {
      if (!ast.isVariableDeclaration(decl) || !ast.isIdentifier(decl.name)) continue;
      const varType = await checker.getTypeAtLocation(decl.name);
      if (!varType || !(await isTableRefType(checker, varType))) continue;
      const sym = await checker.getSymbolAtLocation(decl.name);
      if (sym) await registerTableFromTypeAndDecl(checker, sym, varType, decl.initializer);
    }
  };

  for (const state of checkerStates.values()) {
    checkAborted();
    const genMessages = state.programGeneratedFiles.get(".takten/messages.ts");
    if (genMessages) await indexGeneratedMessages(genMessages);
    const genTables = state.programGeneratedFiles.get(".takten/tables.ts");
    if (genTables) await indexTableDeclarationsInFile(genTables);

    // Also index any user-declared table refs or MessageParamsMap / MessageKey per program.
    for (const loaded of state.programUserFiles.values()) {
      checkAborted();
      if (!genMessages && loaded.sf.text.includes("MessageParamsMap")) {
        await indexGeneratedMessages(loaded);
      }
      if (
        loaded.sf.text.includes("defineMainTable") ||
        loaded.sf.text.includes("defineSubpackageTable") ||
        loaded.sf.text.includes("defineMainCompositeTable") ||
        loaded.sf.text.includes("defineSubpackageCompositeTable") ||
        loaded.sf.text.includes("defineMainGroupedTable") ||
        loaded.sf.text.includes("defineSubpackageGroupedTable") ||
        loaded.sf.text.includes("defineMainConstantsTable") ||
        loaded.sf.text.includes("defineSubpackageConstantsTable") ||
        loaded.sf.text.includes("TableRef")
      ) {
        await indexTableDeclarationsInFile(loaded);
      }
    }
  }

  // --- Type classifiers (strictly scoped per checker) ---

  const unwrapNullableType = async (
    checker: TsChecker,
    type: TsType | undefined,
  ): Promise<TsType | undefined> => {
    if (!type || asyncApi.isErrorType(type)) return undefined;
    const nonNull = (await checker.getNonNullableType(type)) ?? type;
    if (asyncApi.isErrorType(nonNull) || (nonNull.flags & asyncApi.TypeFlags.Never) !== 0) {
      return undefined;
    }
    return nonNull;
  };

  const isMemberOwnedBy = async (
    prop: TsSymbol | undefined,
    dirMatcher: (path: string) => boolean,
    allowedOwners: ReadonlySet<string>,
  ): Promise<boolean> => {
    if (!prop || !symbolMatchesDirs(prop, dirMatcher)) return false;
    const parent = await prop.getParent();
    if (parent?.name) return allowedOwners.has(parent.name);
    const handles = prop.valueDeclaration ? [prop.valueDeclaration] : prop.declarations;
    for (const declHandle of handles) {
      const decl = await declHandle.resolve();
      const owner = decl?.parent;
      const ownerName =
        owner && (ast.isInterfaceDeclaration(owner) || ast.isClassDeclaration(owner))
          ? owner.name?.text
          : undefined;
      if (ownerName && allowedOwners.has(ownerName)) return true;
    }
    return false;
  };

  const isI18nType = (checker: TsChecker, rawType: TsType | undefined): Promise<boolean> => {
    if (!rawType || isObviouslyPrimitiveType(rawType) || asyncApi.isErrorType(rawType)) {
      return Promise.resolve(false);
    }
    const state = getCheckerState(checker);
    let cached = state.i18nTypeCache.get(rawType.id);
    if (!cached) {
      cached = (async () => {
        const type = await unwrapNullableType(checker, rawType);
        if (!type || isObviouslyPrimitiveType(type)) return false;
        const { sym, alias } = await getTypeSymbolAndAlias(type);
        const name = sym?.name ?? alias?.name;
        const [tProp, msgProp] = await Promise.all([
          checker.getPropertyOfType(type, "t"),
          checker.getPropertyOfType(type, "message"),
        ]);
        // Recognize projected I18n types (e.g. `Pick<I18n, "message">`) when owned by `@takten/i18n` service interfaces.
        if (
          engineDirs.i18nDirs.length > 0 &&
          ((await isMemberOwnedBy(tProp, isI18nFile, I18N_SERVICE_TYPE_NAMES)) ||
            (await isMemberOwnedBy(msgProp, isI18nFile, I18N_SERVICE_TYPE_NAMES)))
        ) {
          return true;
        }
        if (!name || !I18N_SERVICE_TYPE_NAMES.has(name)) return false;
        if (!tProp || !msgProp) return false;
        if (engineDirs.i18nDirs.length > 0 && sym && symbolMatchesDirs(sym, isI18nFile))
          return true;
        return name === "I18n";
      })();
      state.i18nTypeCache.set(rawType.id, cached);
    }
    return cached;
  };

  const isTextApiType = (checker: TsChecker, rawType: TsType | undefined): Promise<boolean> => {
    if (!rawType || isObviouslyPrimitiveType(rawType) || asyncApi.isErrorType(rawType)) {
      return Promise.resolve(false);
    }
    const state = getCheckerState(checker);
    let cached = state.textApiTypeCache.get(rawType.id);
    if (!cached) {
      cached = (async () => {
        const type = await unwrapNullableType(checker, rawType);
        if (!type || isObviouslyPrimitiveType(type)) return false;
        const { sym, alias } = await getTypeSymbolAndAlias(type);
        const name = sym?.name ?? alias?.name;
        const msgProp = await checker.getPropertyOfType(type, "message");
        if (!msgProp) return false;
        // Recognize projected TextApi types (e.g. `Pick<TextApi, "message">`) when owned by `@takten/text` service interfaces.
        if (
          engineDirs.textDirs.length > 0 &&
          (await isMemberOwnedBy(msgProp, isTextFile, TEXT_API_TYPE_NAMES))
        ) {
          return true;
        }
        if (!name || !TEXT_API_TYPE_NAMES.has(name)) return false;
        if (engineDirs.textDirs.length > 0 && sym && symbolMatchesDirs(sym, isTextFile))
          return true;
        return name === "TextApi";
      })();
      state.textApiTypeCache.set(rawType.id, cached);
    }
    return cached;
  };

  const isTablesServiceType = (
    checker: TsChecker,
    rawType: TsType | undefined,
  ): Promise<boolean> => {
    if (!rawType || isObviouslyPrimitiveType(rawType) || asyncApi.isErrorType(rawType)) {
      return Promise.resolve(false);
    }
    const state = getCheckerState(checker);
    let cached = state.tablesServiceTypeCache.get(rawType.id);
    if (!cached) {
      cached = (async () => {
        const type = await unwrapNullableType(checker, rawType);
        if (!type || isObviouslyPrimitiveType(type)) return false;
        const { sym, alias } = await getTypeSymbolAndAlias(type);
        const name = sym?.name ?? alias?.name;
        if (
          name &&
          (LOADED_TABLE_TYPE_NAMES.has(name) || DECODED_TABLE_VIEW_TYPE_NAMES.has(name))
        ) {
          return false;
        }
        const [getProp, byIdProp] = await Promise.all([
          checker.getPropertyOfType(type, "get"),
          checker.getPropertyOfType(type, "byId"),
        ]);
        if (
          engineDirs.tablesDirs.length > 0 &&
          ((await isMemberOwnedBy(getProp, isTablesFile, TABLES_SERVICE_TYPE_NAMES)) ||
            (await isMemberOwnedBy(byIdProp, isTablesFile, TABLES_SERVICE_TYPE_NAMES)))
        ) {
          return true;
        }
        if (!name || !TABLES_SERVICE_TYPE_NAMES.has(name)) return false;
        return Boolean(getProp && byIdProp);
      })();
      state.tablesServiceTypeCache.set(rawType.id, cached);
    }
    return cached;
  };

  const resolveLoadedTableNameFromType = (
    checker: TsChecker,
    rawType: TsType | undefined,
  ): Promise<string | null> => {
    if (!rawType || isObviouslyPrimitiveType(rawType) || asyncApi.isErrorType(rawType)) {
      return Promise.resolve(null);
    }
    const state = getCheckerState(checker);
    let cached = state.loadedTableTypeCache.get(rawType.id);
    if (!cached) {
      cached = (async () => {
        const type = await unwrapNullableType(checker, rawType);
        if (!type || isObviouslyPrimitiveType(type)) return null;
        const { sym, alias } = await getTypeSymbolAndAlias(type);
        const name = alias?.name ?? sym?.name;
        if (!name || !LOADED_TABLE_TYPE_NAMES.has(name)) return null;

        const nameProp = await checker.getPropertyOfType(type, "name");
        if (nameProp) {
          const nameType = await checker.getTypeOfSymbol(nameProp);
          if (nameType && asyncApi.isStringLiteralType(nameType)) {
            const table = String(nameType.value);
            ensureTableMeta(index.knownTables, table);
            return table;
          }
        }
        if (asyncApi.isTypeReference(type)) {
          const args = await checker.getTypeArguments(type);
          if (args[1]) {
            const rowInfo = await getTypeSymbolAndAlias(args[1]);
            if (rowInfo.sym && state.rowTypeSymbols.has(rowInfo.sym)) {
              return state.rowTypeSymbols.get(rowInfo.sym)!;
            }
            if (rowInfo.alias && state.rowTypeSymbols.has(rowInfo.alias)) {
              return state.rowTypeSymbols.get(rowInfo.alias)!;
            }
          }
          if (name === "LoadedTable") {
            const idAlias = args[0] ? await args[0].getAliasSymbol() : undefined;
            if (idAlias && state.rowIdAliasSymbols.has(idAlias)) {
              return state.rowIdAliasSymbols.get(idAlias)!;
            }
          }
        }
        return null;
      })();
      state.loadedTableTypeCache.set(rawType.id, cached);
    }
    return cached;
  };

  const resolveLoadedTableName = async (
    checker: TsChecker,
    rawType: TsType | undefined,
    expr?: TsNode,
  ): Promise<string | null> => {
    const byType = await resolveLoadedTableNameFromType(checker, rawType);
    if (byType) return byType;
    if (!rawType || isObviouslyPrimitiveType(rawType) || asyncApi.isErrorType(rawType)) {
      return null;
    }
    const type = await unwrapNullableType(checker, rawType);
    if (!type) return null;
    const { sym, alias } = await getTypeSymbolAndAlias(type);
    const name = alias?.name ?? sym?.name;
    if (!name || !LOADED_TABLE_TYPE_NAMES.has(name)) return null;

    if (expr && ast.isIdentifier(expr)) {
      const symId = await checker.getSymbolAtLocation(expr);
      const target = symId ? await followAlias(checker, symId) : null;
      const declHandle = target?.valueDeclaration ?? target?.declarations[0];
      const decl = declHandle ? await declHandle.resolve() : undefined;
      if (decl && ast.isVariableDeclaration(decl) && decl.initializer) {
        let init: TsNode = decl.initializer;
        while (
          ast.isParenthesizedExpression(init) ||
          ast.isYieldExpression(init) ||
          ast.isAwaitExpression(init)
        ) {
          if (!init.expression) break;
          init = init.expression;
        }
        if (ast.isCallExpression(init) && init.arguments[0]) {
          const fromArg = await resolveTableNameFromRefExpr(checker, init.arguments[0]);
          if (fromArg) return fromArg;
        }
      }
    }
    return null;
  };

  const resolveTableNameFromRefExpr = async (
    checker: TsChecker,
    expr: TsNode,
  ): Promise<string | null> => {
    const state = getCheckerState(checker);
    let inner = expr;
    while (ast.isParenthesizedExpression(inner) || ast.isSatisfiesExpression(inner)) {
      inner = inner.expression;
    }
    if (ast.isIdentifier(inner) || ast.isPropertyAccessExpression(inner)) {
      const sym = await checker.getSymbolAtLocation(inner);
      if (sym) {
        const target = (await followAlias(checker, sym)) ?? sym;
        const cached = state.tableRefSymbols.get(target);
        if (cached) return cached;
      }
    }
    const rawType = await checker.getTypeAtLocation(inner);
    const type = await unwrapNullableType(checker, rawType);
    if (!type || !(await isTableRefType(checker, type))) return null;
    const nameProp = await checker.getPropertyOfType(type, "name");
    if (nameProp) {
      const nameType = await checker.getTypeOfSymbol(nameProp);
      if (nameType && asyncApi.isStringLiteralType(nameType)) {
        const table = String(nameType.value);
        ensureTableMeta(index.knownTables, table);
        return table;
      }
    }
    if (ast.isIdentifier(inner)) {
      const sym = await checker.getSymbolAtLocation(inner);
      if (sym) {
        const target = (await followAlias(checker, sym)) ?? sym;
        const declHandle = target.valueDeclaration ?? target.declarations[0];
        const decl = declHandle ? await declHandle.resolve() : undefined;
        const init = decl && ast.isVariableDeclaration(decl) ? decl.initializer : undefined;
        return registerTableFromTypeAndDecl(checker, target, type, init);
      }
    }
    return null;
  };

  const resolveRowTableNameFromType = (
    checker: TsChecker,
    rawType: TsType | undefined,
  ): Promise<string | null> => {
    if (!rawType || isObviouslyPrimitiveType(rawType) || asyncApi.isErrorType(rawType)) {
      return Promise.resolve(null);
    }
    const state = getCheckerState(checker);
    let cached = state.rowTableNameCache.get(rawType.id);
    if (!cached) {
      cached = (async () => {
        const type = (await checker.getNonNullableType(rawType)) ?? rawType;
        if (isObviouslyPrimitiveType(type) || asyncApi.isErrorType(type)) return null;
        const { sym, alias } = await getTypeSymbolAndAlias(type);
        if (sym && state.rowTypeSymbols.has(sym)) return state.rowTypeSymbols.get(sym)!;
        if (alias && state.rowTypeSymbols.has(alias)) {
          return state.rowTypeSymbols.get(alias)!;
        }
        if (alias?.name === "Readonly") {
          const aliasArgs = await type.getAliasTypeArguments();
          if (aliasArgs[0]) return resolveRowTableNameFromType(checker, aliasArgs[0]);
        }
        return null;
      })();
      state.rowTableNameCache.set(rawType.id, cached);
    }
    return cached;
  };

  const isSetMessageSymbol = (checker: TsChecker, symbol: TsSymbol): Promise<boolean> => {
    if ((symbol.flags & asyncApi.SymbolFlags.Alias) === 0 && symbol.name !== "setMessage") {
      return Promise.resolve(false);
    }
    const state = getCheckerState(checker);
    let cached = state.setMessageSymCache.get(symbol);
    if (!cached) {
      cached = (async () => {
        const target = await followAlias(checker, symbol);
        if (!target || target.name !== "setMessage") return false;
        if (engineDirs.textDirs.length > 0) {
          return symbolMatchesDirs(target, isTextFile);
        }
        return true;
      })();
      state.setMessageSymCache.set(symbol, cached);
    }
    return cached;
  };

  // --- Site deduplication & recording ---

  const siteMap = new Map<string, CodeRefSite>();
  const targetKeyOf = (target: CodeRefTarget): string => {
    switch (target.kind) {
      case "message":
        return `m:${target.key}`;
      case "table-row":
        return `r:${target.table}:${target.key}`;
      case "table-column":
        return `c:${target.table}:${target.column}`;
    }
  };

  const recordSite = (
    target: CodeRefTarget,
    confidence: CodeRefConfidence,
    file: string,
    startOffset: number,
    endOffset: number,
    location: CodeLocation,
  ): void => {
    const dedupeKey = `${targetKeyOf(target)}@${file}:${startOffset}:${endOffset}`;
    const existing = siteMap.get(dedupeKey);
    if (existing) {
      if (existing.confidence === "possible" && confidence === "confirmed") {
        siteMap.set(dedupeKey, { ...existing, confidence: "confirmed" });
      }
      return;
    }
    siteMap.set(dedupeKey, {
      target,
      confidence,
      location: { ...location, file },
      startOffset,
      endOffset,
    });
  };

  const recordMissingMessageKey = (key: string, file: string, loc: CodeLocation): void => {
    const dedupe = `${key}@${file}:${loc.line}:${loc.column}`;
    if (missingSeen.has(dedupe)) return;
    missingSeen.add(dedupe);
    missingMessageKeys.push({ key, location: { ...loc, file } });
  };

  // --- Positive provenance: proveClosedValues(expr) ---

  const resolveConstDeclaration = async (
    checker: TsChecker,
    symbol: TsSymbol,
  ): Promise<TsNode | null> => {
    const target = await followAlias(checker, symbol);
    if (!target) return null;
    const handles: readonly TsNodeHandle[] = target.valueDeclaration
      ? [target.valueDeclaration]
      : target.declarations;
    if (handles.length !== 1) return null;
    const decl = await handles[0]!.resolve();
    return decl ?? null;
  };

  const isConstBindingDecl = (decl: TsNode): boolean =>
    ast.isVariableDeclaration(decl) &&
    Boolean(decl.parent) &&
    ast.isVariableDeclarationList(decl.parent) &&
    (decl.parent.flags & ast.NodeFlags.Const) !== 0;

  const isAsConstWrapped = (node: TsNode): TsExpression | null => {
    let cur = node;
    while (ast.isParenthesizedExpression(cur) || ast.isSatisfiesExpression(cur)) {
      cur = cur.expression;
    }
    if ((ast.isAsExpression(cur) || ast.isTypeAssertion(cur)) && isConstTypeNode(cur.type, ast)) {
      let inner = cur.expression;
      while (ast.isParenthesizedExpression(inner)) inner = inner.expression;
      return inner;
    }
    return null;
  };

  const isStrictlyStringType = async (type: TsType | undefined, depth = 0): Promise<boolean> => {
    if (!type || depth > 6 || asyncApi.isErrorType(type)) return false;
    if (
      (type.flags &
        (asyncApi.TypeFlags.Any |
          asyncApi.TypeFlags.Unknown |
          asyncApi.TypeFlags.Never |
          asyncApi.TypeFlags.Number |
          asyncApi.TypeFlags.NumberLiteral |
          asyncApi.TypeFlags.Boolean |
          asyncApi.TypeFlags.BooleanLiteral |
          asyncApi.TypeFlags.BigInt |
          asyncApi.TypeFlags.BigIntLiteral |
          asyncApi.TypeFlags.Undefined |
          asyncApi.TypeFlags.Null)) !==
      0
    ) {
      return false;
    }
    if (
      (type.flags &
        (asyncApi.TypeFlags.String |
          asyncApi.TypeFlags.StringLiteral |
          asyncApi.TypeFlags.TemplateLiteral)) !==
      0
    ) {
      return true;
    }
    if (asyncApi.isUnionType(type)) {
      const members = await type.getTypes();
      if (!members || members.length === 0) return false;
      for (const member of members) {
        if (!(await isStrictlyStringType(member, depth + 1))) return false;
      }
      return true;
    }
    return false;
  };

  const isImmutablePrimitiveType = async (
    type: TsType | undefined,
    depth = 0,
  ): Promise<boolean> => {
    if (!type || depth > 6 || asyncApi.isErrorType(type)) return false;
    if ((type.flags & (asyncApi.TypeFlags.Any | asyncApi.TypeFlags.Unknown)) !== 0) return false;
    const primitiveMask =
      asyncApi.TypeFlags.String |
      asyncApi.TypeFlags.StringLiteral |
      asyncApi.TypeFlags.TemplateLiteral |
      asyncApi.TypeFlags.Number |
      asyncApi.TypeFlags.NumberLiteral |
      asyncApi.TypeFlags.Boolean |
      asyncApi.TypeFlags.BooleanLiteral |
      asyncApi.TypeFlags.BigInt |
      asyncApi.TypeFlags.BigIntLiteral |
      asyncApi.TypeFlags.Undefined |
      asyncApi.TypeFlags.Null;
    if ((type.flags & primitiveMask) !== 0) return true;
    if (asyncApi.isUnionType(type)) {
      const members = await type.getTypes();
      if (!members || members.length === 0) return false;
      for (const member of members) {
        if (!(await isImmutablePrimitiveType(member, depth + 1))) return false;
      }
      return true;
    }
    return false;
  };

  const isMutationTarget = (node: TsNode): boolean => {
    const outer = unwrapOuterParensAndSatisfies(node, ast);
    const parent = outer.parent;
    if (!parent) return false;
    if (
      ast.isBinaryExpression(parent) &&
      parent.left === outer &&
      ast.isAssignmentOperator(parent.operatorToken.kind)
    ) {
      return true;
    }
    if (
      ast.isPrefixUnaryExpression(parent) &&
      (parent.operator === ast.SyntaxKind.PlusPlusToken ||
        parent.operator === ast.SyntaxKind.MinusMinusToken)
    ) {
      return true;
    }
    if (ast.isPostfixUnaryExpression(parent)) return true;
    if (ast.isDeleteExpression(parent)) return true;
    if (
      (ast.isForOfStatement(parent) || ast.isForInStatement(parent)) &&
      parent.initializer === outer
    ) {
      return true;
    }
    return false;
  };

  const sourceFileOfNode = (node: TsNode): TsSourceFile | null => {
    let cur: TsNode | undefined = node;
    while (cur) {
      if (ast.isSourceFile(cur)) return cur;
      cur = cur.parent;
    }
    return null;
  };

  const isExportedVariableDecl = (decl: TsNode): boolean => {
    const stmt = decl.parent?.parent;
    if (!stmt || !ast.isVariableStatement(stmt)) return false;
    return Boolean(stmt.modifiers?.some((m) => m.kind === ast.SyntaxKind.ExportKeyword));
  };

  /**
   * Proves that a module-private (non-exported) named `const` object/array container declared with
   * `as const` is never mutated and never escapes into an alias, export, dynamic import surface,
   * function call, return value, or non-primitive property leak.
   *
   * Exported user containers fail closed (`false`) because dynamic `import()`, re-exports, or other
   * modules can alias and mutate them outside static import tracking.
   */
  const isSafeAsConstBinding = (
    checker: TsChecker,
    target: TsSymbol,
    decl: TsNode,
  ): Promise<boolean> => {
    const state = getCheckerState(checker);
    const existing = state.asConstBindingSafety.get(target);
    if (existing) return existing;

    const promise = (async (): Promise<boolean> => {
      if (isExportedVariableDecl(decl)) return false;

      const declSf = sourceFileOfNode(decl);
      if (!declSf) return false;
      const declDisplay = toDisplayPath(declSf.fileName);
      if (!declDisplay || !state.programUserFiles.has(declDisplay)) return false;

      const declLoaded = state.programUserFiles.get(declDisplay)!;
      const handles = await checker.getReferencesToSymbolInFile(declLoaded.fileName, target);
      for (const handle of handles) {
        const refNode = await handle.resolve();
        if (!refNode) return false;
        if (ast.isVariableDeclaration(decl) && refNode === decl.name) continue;

        // Check value exports BEFORE `isInTypePosition`: any non-type-only export (`export { keys }`)
        // exposes the container across modules (including `await import(...)`), so fail closed.
        if (refNode.parent && ast.isExportSpecifier(refNode.parent)) {
          const spec = refNode.parent;
          const exportDecl = spec.parent?.parent;
          const isTypeOnlyExport =
            spec.isTypeOnly ||
            (exportDecl !== undefined &&
              ast.isExportDeclaration(exportDecl) &&
              exportDecl.isTypeOnly);
          if (isTypeOnlyExport) continue;
          return false;
        }
        if (isInTypePosition(refNode, ast)) continue;

        const outer = unwrapOuterParensAndSatisfies(refNode, ast);
        const parent = outer.parent;
        if (!parent) return false;

        // `for (const x of ARR)` — safe only if elements are immutable primitives
        if (ast.isForOfStatement(parent) && parent.expression === outer) {
          continue;
        }

        // `OBJ.prop` read — must not be mutated and must yield an immutable primitive (or `.length`)
        if (ast.isPropertyAccessExpression(parent) && parent.expression === outer) {
          if (isMutationTarget(parent)) return false;
          if (parent.name.text === "length") continue;
          const propType = await checker.getTypeAtLocation(parent);
          if (!(await isImmutablePrimitiveType(propType))) return false;
          continue;
        }

        // `ARR[i]` / `OBJ[k]` read — must not be mutated and must yield an immutable primitive
        if (ast.isElementAccessExpression(parent) && parent.expression === outer) {
          if (isMutationTarget(parent)) return false;
          const elemType = await checker.getTypeAtLocation(parent);
          if (!(await isImmutablePrimitiveType(elemType))) return false;
          continue;
        }

        // `const { k } = OBJ` — safe only without `...rest` and only for primitive properties
        if (
          ast.isVariableDeclaration(parent) &&
          parent.initializer === outer &&
          isConstBindingDecl(parent) &&
          ast.isObjectBindingPattern(parent.name)
        ) {
          let allPrimitive = true;
          for (const el of parent.name.elements) {
            if (el.dotDotDotToken) {
              allPrimitive = false;
              break;
            }
            const bindType = await checker.getTypeAtLocation(el);
            if (!(await isImmutablePrimitiveType(bindType))) {
              allPrimitive = false;
              break;
            }
          }
          if (allPrimitive) continue;
          return false;
        }

        // Any other use (aliasing `const alias = o`, `export default o`, `fn(o)`, `return o`, `{ o }`, `[o]`) escapes!
        return false;
      }

      return true;
    })();
    state.asConstBindingSafety.set(target, promise);
    return promise;
  };

  const resolveAsConstContainer = async (
    checker: TsChecker,
    expr: TsExpression,
    visited: Set<TsSymbol>,
  ): Promise<TsExpression | null> => {
    const direct = isAsConstWrapped(expr);
    if (direct) return direct;

    let cur: TsNode = expr;
    while (ast.isParenthesizedExpression(cur) || ast.isSatisfiesExpression(cur)) {
      cur = cur.expression;
    }
    if (!ast.isIdentifier(cur)) return null;
    const sym = await checker.getSymbolAtLocation(cur);
    if (!sym) return null;
    const target = await followAlias(checker, sym);
    if (!target || visited.has(target)) return null;
    const nextVisited = new Set(visited);
    nextVisited.add(target);

    const decl = await resolveConstDeclaration(checker, target);
    if (
      !decl ||
      !isConstBindingDecl(decl) ||
      !ast.isVariableDeclaration(decl) ||
      !decl.initializer
    ) {
      return null;
    }
    if (!(await isSafeAsConstBinding(checker, target, decl))) {
      return null;
    }
    return resolveAsConstContainer(checker, decl.initializer, nextVisited);
  };

  const proveClosedArrayElements = async (
    checker: TsChecker,
    expr: TsExpression,
    visited: Set<TsSymbol>,
    insideAsConst = false,
  ): Promise<ProvenanceResult> => {
    let innerExpr: TsExpression = expr;
    while (ast.isParenthesizedExpression(innerExpr) || ast.isSatisfiesExpression(innerExpr)) {
      innerExpr = innerExpr.expression;
    }
    const container =
      insideAsConst && ast.isArrayLiteralExpression(innerExpr)
        ? innerExpr
        : await resolveAsConstContainer(checker, expr, visited);
    if (!container || !ast.isArrayLiteralExpression(container)) {
      return { closed: false, reason: "array expression is not an `as const` literal array" };
    }
    const out = new Set<string>();
    for (const elem of container.elements) {
      if (ast.isSpreadElement(elem)) {
        const spread = await proveClosedArrayElements(checker, elem.expression, visited, true);
        if (!spread.closed) return spread;
        for (const v of spread.values) {
          out.add(v);
          if (out.size > MAX_EXPANSION) {
            return { closed: false, reason: `closed expansion exceeds ${MAX_EXPANSION} entries` };
          }
        }
      } else if (ast.isOmittedExpression(elem)) {
        return { closed: false, reason: "sparse array hole is not closed" };
      } else {
        const item = await proveClosedValues(checker, elem, visited, false);
        if (!item.closed) return item;
        for (const v of item.values) {
          out.add(v);
          if (out.size > MAX_EXPANSION) {
            return { closed: false, reason: `closed expansion exceeds ${MAX_EXPANSION} entries` };
          }
        }
      }
    }
    if (out.size === 0) return { closed: false, reason: "empty closed array" };
    return { closed: true, values: [...out] };
  };

  const proveClosedObjectProp = async (
    checker: TsChecker,
    objLiteral: TsExpression,
    propNames: readonly string[],
    visited: Set<TsSymbol>,
  ): Promise<ProvenanceResult> => {
    if (!ast.isObjectLiteralExpression(objLiteral)) {
      return { closed: false, reason: "object expression is not an `as const` object literal" };
    }
    const propMap = new Map<string, TsExpression>();
    for (const prop of objLiteral.properties) {
      if (ast.isSpreadAssignment(prop)) {
        return { closed: false, reason: "object spread in lookup map is not proven closed" };
      }
      if (ast.isPropertyAssignment(prop)) {
        const key = ast.isIdentifier(prop.name)
          ? prop.name.text
          : ast.isStringLiteral(prop.name) || ast.isNoSubstitutionTemplateLiteral(prop.name)
            ? prop.name.text
            : ast.isNumericLiteral(prop.name)
              ? prop.name.text
              : null;
        if (key === null) {
          return { closed: false, reason: "computed property in object literal is not closed" };
        }
        propMap.set(key, prop.initializer);
      } else if (ast.isShorthandPropertyAssignment(prop) && ast.isIdentifier(prop.name)) {
        propMap.set(prop.name.text, prop.name);
      } else {
        return { closed: false, reason: "unsupported object literal member in lookup map" };
      }
    }
    const out = new Set<string>();
    for (const key of propNames) {
      const valExpr = propMap.get(key);
      if (!valExpr) {
        return { closed: false, reason: `property "${key}" not present on \`as const\` object` };
      }
      const proven = await proveClosedValues(checker, valExpr, visited, false);
      if (!proven.closed) return proven;
      for (const v of proven.values) {
        out.add(v);
        if (out.size > MAX_EXPANSION) {
          return { closed: false, reason: `closed expansion exceeds ${MAX_EXPANSION} entries` };
        }
      }
    }
    if (out.size === 0) return { closed: false, reason: "empty object lookup result" };
    return { closed: true, values: [...out] };
  };

  const proveClosedValues = async (
    checker: TsChecker,
    expr: TsExpression,
    visited: Set<TsSymbol>,
    allowPrimitiveCoercion: boolean,
  ): Promise<ProvenanceResult> => {
    if (ast.isParenthesizedExpression(expr) || ast.isSatisfiesExpression(expr)) {
      return proveClosedValues(checker, expr.expression, visited, allowPrimitiveCoercion);
    }

    if (ast.isAsExpression(expr) || ast.isTypeAssertion(expr)) {
      if (isConstTypeNode(expr.type, ast)) {
        return proveClosedValues(checker, expr.expression, visited, allowPrimitiveCoercion);
      }
      return { closed: false, reason: "type assertion breaks closed value provenance" };
    }

    if (ast.isNonNullExpression(expr)) {
      return { closed: false, reason: "non-null assertion breaks closed value provenance" };
    }

    if (ast.isStringLiteral(expr) || ast.isNoSubstitutionTemplateLiteral(expr)) {
      return { closed: true, values: [expr.text] };
    }

    if (allowPrimitiveCoercion) {
      if (ast.isNumericLiteral(expr)) return { closed: true, values: [expr.text] };
      if (ast.isTrueLiteral(expr)) return { closed: true, values: ["true"] };
      if (ast.isFalseLiteral(expr)) return { closed: true, values: ["false"] };
    }

    if (ast.isTemplateExpression(expr)) {
      let acc: string[] = [expr.head.text];
      for (const span of expr.templateSpans) {
        const spanRes = await proveClosedValues(checker, span.expression, visited, true);
        if (!spanRes.closed) return spanRes;
        const tail = span.literal.text;
        const next: string[] = [];
        for (const prefix of acc) {
          for (const val of spanRes.values) {
            next.push(`${prefix}${val}${tail}`);
            if (next.length > MAX_EXPANSION) {
              return {
                closed: false,
                reason: `template expansion exceeds ${MAX_EXPANSION} entries`,
              };
            }
          }
        }
        acc = next;
      }
      return { closed: true, values: [...new Set(acc)] };
    }

    if (ast.isConditionalExpression(expr)) {
      const [t, f] = await Promise.all([
        proveClosedValues(checker, expr.whenTrue, visited, allowPrimitiveCoercion),
        proveClosedValues(checker, expr.whenFalse, visited, allowPrimitiveCoercion),
      ]);
      if (!t.closed) return t;
      if (!f.closed) return f;
      const merged = [...new Set([...t.values, ...f.values])];
      if (merged.length > MAX_EXPANSION) {
        return { closed: false, reason: `conditional expansion exceeds ${MAX_EXPANSION} entries` };
      }
      return { closed: true, values: merged };
    }

    if (ast.isBinaryExpression(expr)) {
      const op = expr.operatorToken.kind;
      if (op === ast.SyntaxKind.PlusToken) {
        const [leftType, rightType] = await Promise.all([
          checker.getTypeAtLocation(expr.left),
          checker.getTypeAtLocation(expr.right),
        ]);
        if (!(await isStrictlyStringType(leftType)) || !(await isStrictlyStringType(rightType))) {
          return {
            closed: false,
            reason: "binary '+' requires both operands to have strictly string types",
          };
        }
        const [l, r] = await Promise.all([
          proveClosedValues(checker, expr.left, visited, false),
          proveClosedValues(checker, expr.right, visited, false),
        ]);
        if (!l.closed) return l;
        if (!r.closed) return r;
        const out = new Set<string>();
        for (const lv of l.values) {
          for (const rv of r.values) {
            out.add(`${lv}${rv}`);
            if (out.size > MAX_EXPANSION) {
              return { closed: false, reason: `concatenation exceeds ${MAX_EXPANSION} entries` };
            }
          }
        }
        return { closed: true, values: [...out] };
      }
      if (op === ast.SyntaxKind.BarBarToken || op === ast.SyntaxKind.QuestionQuestionToken) {
        const [l, r] = await Promise.all([
          proveClosedValues(checker, expr.left, visited, allowPrimitiveCoercion),
          proveClosedValues(checker, expr.right, visited, allowPrimitiveCoercion),
        ]);
        if (!l.closed) return l;
        if (!r.closed) return r;
        const merged = [...new Set([...l.values, ...r.values])];
        if (merged.length > MAX_EXPANSION) {
          return {
            closed: false,
            reason: `logical branch expansion exceeds ${MAX_EXPANSION} entries`,
          };
        }
        return { closed: true, values: merged };
      }
      return { closed: false, reason: "unsupported binary expression" };
    }

    if (ast.isIdentifier(expr)) {
      const locType = await checker.getTypeAtLocation(expr);
      if (
        !locType ||
        asyncApi.isErrorType(locType) ||
        (locType.flags & (asyncApi.TypeFlags.Any | asyncApi.TypeFlags.Unknown)) !== 0
      ) {
        return { closed: false, reason: `identifier "${expr.text}" has any/unknown/error type` };
      }
      const sym = await checker.getSymbolAtLocation(expr);
      if (!sym) return { closed: false, reason: `unresolved identifier "${expr.text}"` };
      const target = await followAlias(checker, sym);
      if (!target) return { closed: false, reason: `unresolved alias "${expr.text}"` };
      if (visited.has(target)) {
        return { closed: false, reason: `cyclic binding "${expr.text}"` };
      }
      const nextVisited = new Set(visited);
      nextVisited.add(target);

      const decl = await resolveConstDeclaration(checker, target);
      if (!decl) {
        return {
          closed: false,
          reason: `binding "${expr.text}" has multiple or missing declarations`,
        };
      }

      if (ast.isEnumMember(decl)) {
        if (decl.initializer) {
          return proveClosedValues(checker, decl.initializer, nextVisited, allowPrimitiveCoercion);
        }
        return { closed: false, reason: `enum member "${expr.text}" has no literal initializer` };
      }

      if (ast.isBindingElement(decl)) {
        const pattern = decl.parent;
        if (
          pattern &&
          ast.isObjectBindingPattern(pattern) &&
          pattern.parent &&
          isConstBindingDecl(pattern.parent) &&
          ast.isVariableDeclaration(pattern.parent) &&
          pattern.parent.initializer &&
          !decl.dotDotDotToken
        ) {
          const propName = decl.propertyName
            ? ast.isIdentifier(decl.propertyName)
              ? decl.propertyName.text
              : ast.isStringLiteral(decl.propertyName)
                ? decl.propertyName.text
                : null
            : decl.name && ast.isIdentifier(decl.name)
              ? decl.name.text
              : null;
          if (propName !== null) {
            const container = await resolveAsConstContainer(
              checker,
              pattern.parent.initializer,
              nextVisited,
            );
            if (container && ast.isObjectLiteralExpression(container)) {
              return proveClosedObjectProp(checker, container, [propName], nextVisited);
            }
          }
        }
        return {
          closed: false,
          reason: `destructured binding "${expr.text}" is not from an \`as const\` literal`,
        };
      }

      if (!isConstBindingDecl(decl) || !ast.isVariableDeclaration(decl)) {
        return {
          closed: false,
          reason: `binding "${expr.text}" is mutable or a function parameter`,
        };
      }

      // Support `for (const k of AS_CONST_ARRAY)`
      if (!decl.initializer && decl.parent?.parent && ast.isForOfStatement(decl.parent.parent)) {
        return proveClosedArrayElements(checker, decl.parent.parent.expression, nextVisited);
      }

      if (!decl.initializer) {
        return { closed: false, reason: `const binding "${expr.text}" has no initializer` };
      }

      return proveClosedValues(checker, decl.initializer, nextVisited, allowPrimitiveCoercion);
    }

    if (ast.isPropertyAccessExpression(expr)) {
      const container = await resolveAsConstContainer(checker, expr.expression, visited);
      if (container && ast.isObjectLiteralExpression(container)) {
        return proveClosedObjectProp(checker, container, [expr.name.text], visited);
      }
      // String enum member access: `MyEnum.Foo`
      const sym = await checker.getSymbolAtLocation(expr);
      if (sym) {
        const decl = await resolveConstDeclaration(checker, sym);
        if (decl && ast.isEnumMember(decl) && decl.initializer) {
          return proveClosedValues(checker, decl.initializer, visited, allowPrimitiveCoercion);
        }
      }
      return { closed: false, reason: "property access is not on an `as const` literal object" };
    }

    if (ast.isElementAccessExpression(expr)) {
      const container = await resolveAsConstContainer(checker, expr.expression, visited);
      if (!container) {
        return { closed: false, reason: "element access target is not an `as const` literal" };
      }
      if (ast.isArrayLiteralExpression(container)) {
        const hasSpread = container.elements.some((el) => ast.isSpreadElement(el));
        // Exact numeric index is ONLY valid when the array literal has no spread elements;
        // otherwise AST element indices do not match runtime element indices.
        let idxNode: TsNode = expr.argumentExpression;
        while (ast.isParenthesizedExpression(idxNode)) idxNode = idxNode.expression;
        if (!hasSpread && ast.isNumericLiteral(idxNode)) {
          const i = Number(idxNode.text);
          const elem = Number.isInteger(i) ? container.elements[i] : undefined;
          if (!elem || ast.isOmittedExpression(elem)) {
            return { closed: false, reason: `index ${idxNode.text} is out of bounds` };
          }
          return proveClosedValues(checker, elem, visited, allowPrimitiveCoercion);
        }
        // For spread arrays or arbitrary numeric indices into a closed `as const` array,
        // expand all proven elements conservatively as the closed candidate set.
        const idxType = await checker.getTypeAtLocation(expr.argumentExpression);
        if (
          idxType &&
          !asyncApi.isErrorType(idxType) &&
          (idxType.flags & (asyncApi.TypeFlags.Number | asyncApi.TypeFlags.NumberLiteral)) !== 0 &&
          (idxType.flags & (asyncApi.TypeFlags.Any | asyncApi.TypeFlags.Unknown)) === 0
        ) {
          return proveClosedArrayElements(checker, expr.expression, visited);
        }
        return { closed: false, reason: "array index is not a proven numeric index" };
      }
      if (ast.isObjectLiteralExpression(container)) {
        const keyRes = await proveClosedValues(checker, expr.argumentExpression, visited, true);
        if (!keyRes.closed) return keyRes;
        return proveClosedObjectProp(checker, container, keyRes.values, visited);
      }
      return { closed: false, reason: "element access is not on a closed literal container" };
    }

    if (ast.isCallExpression(expr)) {
      return { closed: false, reason: "function call return value is not positively closed" };
    }

    return {
      closed: false,
      reason: "expression cannot be positively proven to a closed literal set",
    };
  };

  // --- Display-only candidate extraction (when provenance is not closed) ---

  const extractDisplayCandidates = async (
    checker: TsChecker,
    arg: TsExpression,
    knownKeys: ReadonlySet<string>,
  ): Promise<{ readonly values: readonly string[]; readonly isTemplate: boolean }> => {
    const inner = stripDisplayAssertions(arg, ast);
    const isTemplate = ast.isTemplateExpression(inner);

    if (isTemplate) {
      let acc: string[] = [inner.head.text];
      let allFinite = true;
      for (const span of inner.templateSpans) {
        const spanType = await checker.getTypeAtLocation(span.expression);
        const spanVals = await collectFiniteStringsFromType(spanType, tsApi);
        if (!spanVals) {
          allFinite = false;
          break;
        }
        const tail = span.literal.text;
        const next: string[] = [];
        for (const prefix of acc) {
          for (const v of spanVals) {
            next.push(`${prefix}${v}${tail}`);
            if (next.length > MAX_EXPANSION) {
              allFinite = false;
              break;
            }
          }
          if (!allFinite) break;
        }
        if (!allFinite) break;
        acc = next;
      }
      if (allFinite) {
        return { values: [...new Set(acc)], isTemplate: true };
      }

      // Conservative prefix/suffix matching when template has a widened interpolation
      const prefix = inner.head.text;
      const lastSpan = inner.templateSpans[inner.templateSpans.length - 1];
      const suffix = lastSpan ? lastSpan.literal.text : "";
      if (prefix.length > 0 || suffix.length > 0) {
        const matched: string[] = [];
        for (const candidate of knownKeys) {
          if (
            candidate.startsWith(prefix) &&
            candidate.endsWith(suffix) &&
            candidate.length >= prefix.length + suffix.length
          ) {
            matched.push(candidate);
          }
        }
        return { values: matched, isTemplate: false };
      }
      return { values: [], isTemplate: true };
    }

    const innerType = await checker.getTypeAtLocation(inner);
    const finite = await collectFiniteStringsFromType(innerType, tsApi);
    if (finite) return { values: finite, isTemplate: false };
    return { values: [], isTemplate: false };
  };

  // --- Class service-field indexer (tracks non-#private classes holding service instances) ---

  type ServiceScopeEntry =
    { readonly scope: "messages" } | { readonly scope: "table-rows"; readonly table?: string };

  const mergeServiceEntries = (entries: readonly ServiceScopeEntry[]): ServiceScopeEntry[] => {
    let hasMessages = false;
    let hasAllTables = false;
    const tables = new Set<string>();
    for (const entry of entries) {
      if (entry.scope === "messages") {
        hasMessages = true;
      } else if (entry.table !== undefined) {
        tables.add(entry.table);
      } else {
        hasAllTables = true;
      }
    }
    const merged: ServiceScopeEntry[] = [];
    if (hasMessages) merged.push({ scope: "messages" });
    if (hasAllTables) {
      merged.push({ scope: "table-rows" });
    } else {
      for (const table of [...tables].sort()) {
        merged.push({ scope: "table-rows", table });
      }
    }
    return merged;
  };

  const hasParameterPropertyModifier = (
    param: import("typescript/ast").ParameterDeclaration,
  ): boolean =>
    Boolean(
      param.modifiers?.some(
        (m) =>
          m.kind === ast.SyntaxKind.PublicKeyword ||
          m.kind === ast.SyntaxKind.PrivateKeyword ||
          m.kind === ast.SyntaxKind.ProtectedKeyword ||
          m.kind === ast.SyntaxKind.ReadonlyKeyword,
      ),
    );

  const classifyDirectServiceEntry = async (
    checker: TsChecker,
    rawType: TsType,
  ): Promise<ServiceScopeEntry | null> => {
    if (isObviouslyPrimitiveType(rawType) || asyncApi.isErrorType(rawType)) return null;
    if ((await isI18nType(checker, rawType)) || (await isTextApiType(checker, rawType))) {
      return { scope: "messages" };
    }
    if (await isTablesServiceType(checker, rawType)) {
      return { scope: "table-rows" };
    }
    const loadedTable = await resolveLoadedTableNameFromType(checker, rawType);
    if (loadedTable) return { scope: "table-rows", table: loadedTable };
    return null;
  };

  for (const state of checkerStates.values()) {
    checkAborted();
    const { checker } = state;
    interface ClassRecord {
      readonly sym: TsSymbol;
      readonly fieldNodes: TsNode[];
      readonly baseTypeNodes: TsNode[];
      entries: ServiceScopeEntry[];
    }
    const classRecords: ClassRecord[] = [];
    const seenClassSyms = new Set<TsSymbol>();
    const nodesForBatch: TsNode[] = [];

    for (const loaded of state.programUserFiles.values()) {
      checkAborted();
      if (!loaded.sf.text.includes("class")) continue;
      const classNodes: import("typescript/ast").ClassDeclaration[] = [];
      const collectClasses = (node: TsNode): void => {
        if (ast.isClassDeclaration(node) && node.name) {
          if (!node.modifiers?.some((m) => m.kind === ast.SyntaxKind.DeclareKeyword)) {
            classNodes.push(node);
          }
        }
        node.forEachChild(collectClasses);
      };
      loaded.sf.forEachChild(collectClasses);

      for (const classNode of classNodes) {
        const classSym = await checker.getSymbolAtLocation(classNode.name!);
        if (!classSym || seenClassSyms.has(classSym)) continue;

        const fieldNodes: TsNode[] = [];
        for (const member of classNode.members) {
          if (ast.isPropertyDeclaration(member)) {
            if (
              ast.isPrivateIdentifier(member.name) ||
              member.modifiers?.some((m) => m.kind === ast.SyntaxKind.StaticKeyword)
            ) {
              continue;
            }
            fieldNodes.push(member);
            nodesForBatch.push(member);
          } else if (ast.isConstructorDeclaration(member) && member.body !== undefined) {
            for (const param of member.parameters) {
              if (hasParameterPropertyModifier(param)) {
                fieldNodes.push(param);
                nodesForBatch.push(param);
              }
            }
          }
        }

        const baseTypeNodes: TsNode[] = [];
        if (classNode.heritageClauses) {
          for (const clause of classNode.heritageClauses) {
            if (clause.token !== ast.SyntaxKind.ExtendsKeyword) continue;
            for (const exprWithTypeArgs of clause.types) {
              baseTypeNodes.push(exprWithTypeArgs);
              nodesForBatch.push(exprWithTypeArgs);
            }
          }
        }

        if (fieldNodes.length === 0 && baseTypeNodes.length === 0) continue;
        seenClassSyms.add(classSym);
        classRecords.push({ sym: classSym, fieldNodes, baseTypeNodes, entries: [] });
      }
    }

    if (classRecords.length === 0 || nodesForBatch.length === 0) continue;
    const batchTypes = await checker.getTypeAtLocation(nodesForBatch);
    const typeByNode = new Map<TsNode, TsType>();
    for (let i = 0; i < nodesForBatch.length; i++) {
      const t = batchTypes[i];
      if (t) typeByNode.set(nodesForBatch[i]!, t);
    }

    for (const rec of classRecords) {
      const directEntries: ServiceScopeEntry[] = [];
      for (const fieldNode of rec.fieldNodes) {
        const fieldType = typeByNode.get(fieldNode);
        if (!fieldType) continue;
        const entry = await classifyDirectServiceEntry(checker, fieldType);
        if (entry) directEntries.push(entry);
      }
      if (directEntries.length > 0) {
        rec.entries = mergeServiceEntries(directEntries);
        state.serviceFieldClasses.set(rec.sym, rec.entries);
      }
    }

    // Propagate through `extends` inheritance and transitive non-#private service-holder fields.
    let changed = true;
    while (changed) {
      changed = false;
      for (const rec of classRecords) {
        const inherited: ServiceScopeEntry[] = [...rec.entries];
        for (const depNode of [...rec.fieldNodes, ...rec.baseTypeNodes]) {
          const rawType = typeByNode.get(depNode);
          if (!rawType) continue;
          const unwrapped = await unwrapNullableType(checker, rawType);
          if (!unwrapped || isObviouslyPrimitiveType(unwrapped)) continue;
          const { sym } = await getTypeSymbolAndAlias(unwrapped);
          const depEntries = sym ? state.serviceFieldClasses.get(sym) : undefined;
          if (depEntries) inherited.push(...depEntries);
        }
        const merged = mergeServiceEntries(inherited);
        const prev = state.serviceFieldClasses.get(rec.sym);
        const same =
          prev !== undefined &&
          prev.length === merged.length &&
          prev.every(
            (p, idx) =>
              p.scope === merged[idx]?.scope &&
              (p as { table?: string }).table ===
                (merged[idx] as { table?: string } | undefined)?.table,
          );
        if (merged.length > 0 && !same) {
          rec.entries = merged;
          state.serviceFieldClasses.set(rec.sym, merged);
          changed = true;
        }
      }
    }

    if (state.serviceFieldClasses.size > 0) {
      const holderSyms = [...state.serviceFieldClasses.keys()];
      const ctorTypes = await checker.getTypeOfSymbol(holderSyms);
      for (const ct of ctorTypes) {
        if (ct) state.serviceHolderCtorTypeIds.add(ct.id);
      }
    }
  }

  const resolveServiceHolderInfo = (
    checker: TsChecker,
    rawType: TsType | undefined,
  ): Promise<{
    readonly entries: readonly ServiceScopeEntry[];
    readonly syms: readonly TsSymbol[];
  } | null> => {
    const state = getCheckerState(checker);
    if (
      state.serviceFieldClasses.size === 0 ||
      !rawType ||
      isObviouslyPrimitiveType(rawType) ||
      asyncApi.isErrorType(rawType)
    ) {
      return Promise.resolve(null);
    }
    let cached = state.serviceHolderTypeCache.get(rawType.id);
    if (!cached) {
      cached = (async () => {
        const type = await unwrapNullableType(checker, rawType);
        if (
          !type ||
          state.serviceHolderCtorTypeIds.has(type.id) ||
          isObviouslyPrimitiveType(type) ||
          (type.flags &
            (asyncApi.TypeFlags.Any |
              asyncApi.TypeFlags.Unknown |
              asyncApi.TypeFlags.Never |
              asyncApi.TypeFlags.TypeParameter)) !==
            0
        ) {
          return null;
        }
        if (asyncApi.isUnionType(type)) {
          const members = await type.getTypes();
          if (!members || members.length === 0) return null;
          const combined: ServiceScopeEntry[] = [];
          const syms: TsSymbol[] = [];
          for (const member of members) {
            if ((member.flags & (asyncApi.TypeFlags.Undefined | asyncApi.TypeFlags.Null)) !== 0) {
              continue;
            }
            const { sym } = await getTypeSymbolAndAlias(member);
            const entries = sym ? state.serviceFieldClasses.get(sym) : undefined;
            if (!sym || !entries) return null;
            combined.push(...entries);
            syms.push(sym);
          }
          return combined.length > 0
            ? { entries: mergeServiceEntries(combined), syms: [...new Set(syms)] }
            : null;
        }
        const { sym } = await getTypeSymbolAndAlias(type);
        const entries = sym ? state.serviceFieldClasses.get(sym) : undefined;
        return sym && entries ? { entries, syms: [sym] } : null;
      })();
      state.serviceHolderTypeCache.set(rawType.id, cached);
    }
    return cached;
  };

  // --- Per-file AST scan ---

  type TargetSpec =
    | { readonly kind: "message" }
    | { readonly kind: "table-row"; readonly table: string }
    | { readonly kind: "table-column"; readonly table: string };

  const scanFile = async (loaded: LoadedFile): Promise<void> => {
    checkAborted();
    const { sf, display, project } = loaded;
    const checker = project.checker;
    const state = getCheckerState(checker);
    const locate = makeLocator(sf.text, ast);

    const locOf = (
      node: TsNode,
    ): { readonly start: number; readonly end: number; readonly loc: CodeLocation } => {
      const start = ast.skipTrivia(sf.text, node.pos);
      const end = node.end;
      return { start, end, loc: locate(start) };
    };

    const addUnknown = (
      scope: UnknownCodeReason["scope"],
      kind: UnknownCodeReason["kind"],
      message: string,
      node: TsNode,
      table?: string,
    ): void => {
      const { loc } = locOf(node);
      pushUnknownReason({
        scope,
        ...(table !== undefined ? { table } : {}),
        kind,
        message,
        file: display,
        location: { ...loc, file: display },
      });
    };

    const analyzeKeyArg = async (arg: TsExpression, spec: TargetSpec): Promise<void> => {
      const { start, end, loc } = locOf(arg);
      const knownKeys: ReadonlySet<string> =
        spec.kind === "message"
          ? index.knownMessageKeys
          : spec.kind === "table-row"
            ? ensureTableMeta(index.knownTables, spec.table).rowIds
            : ensureTableMeta(index.knownTables, spec.table).columns;

      const emit = (value: string, confidence: CodeRefConfidence): void => {
        if (spec.kind === "message") {
          recordSite({ kind: "message", key: value }, confidence, display, start, end, loc);
        } else if (spec.kind === "table-row") {
          recordSite(
            { kind: "table-row", table: spec.table, key: value },
            confidence,
            display,
            start,
            end,
            loc,
          );
        } else {
          recordSite(
            { kind: "table-column", table: spec.table, column: value },
            confidence,
            display,
            start,
            end,
            loc,
          );
        }
      };

      const proven = await proveClosedValues(checker, arg, new Set(), false);
      if (proven.closed) {
        const confidence: CodeRefConfidence = proven.values.length === 1 ? "confirmed" : "possible";
        const isTemplate = ast.isTemplateExpression(stripDisplayAssertions(arg, ast));
        for (const value of proven.values) {
          if (
            spec.kind === "message" &&
            isTemplate &&
            knownKeys.size > 0 &&
            !knownKeys.has(value)
          ) {
            recordMissingMessageKey(value, display, loc);
          } else {
            emit(value, confidence);
          }
        }
        return;
      }

      // Provenance is not closed -> downgrade coverage for this target scope.
      if (spec.kind === "message") {
        addUnknown("messages", "unclosed-expression", proven.reason, arg);
      } else if (spec.kind === "table-row") {
        addUnknown("table-rows", "unclosed-expression", proven.reason, arg, spec.table);
      } else {
        addUnknown("table-columns", "unclosed-expression", proven.reason, arg, spec.table);
      }

      // Still extract display-only `possible` references via TS type inference / prefix-suffix.
      const displayCands = await extractDisplayCandidates(checker, arg, knownKeys);
      for (const value of displayCands.values) {
        if (
          spec.kind === "message" &&
          displayCands.isTemplate &&
          knownKeys.size > 0 &&
          !knownKeys.has(value)
        ) {
          recordMissingMessageKey(value, display, loc);
        } else if (knownKeys.size === 0 || knownKeys.has(value)) {
          emit(value, "possible");
        }
      }
    };

    const calls: TsCallExpression[] = [];
    const propAccesses: TsPropertyAccessExpression[] = [];
    const elemAccesses: TsElementAccessExpression[] = [];
    const bindingPatterns: TsObjectBindingPattern[] = [];
    const identifiers: TsNode[] = [];
    const assertions: TsNode[] = [];
    const bareLiterals: TsExpression[] = [];
    const newExprs: import("typescript/ast").NewExpression[] = [];
    const instanceExprCandidates: TsExpression[] = [];

    const collect = (node: TsNode): void => {
      if (ast.isCallExpression(node)) {
        calls.push(node);
        instanceExprCandidates.push(node);
      } else if (ast.isNewExpression(node)) {
        newExprs.push(node);
        instanceExprCandidates.push(node);
      } else if (
        ast.isYieldExpression(node) ||
        ast.isAwaitExpression(node) ||
        node.kind === ast.SyntaxKind.ThisKeyword
      ) {
        instanceExprCandidates.push(node as TsExpression);
      } else if (ast.isPropertyAccessExpression(node)) {
        propAccesses.push(node);
      } else if (ast.isElementAccessExpression(node)) {
        elemAccesses.push(node);
      } else if (ast.isObjectBindingPattern(node)) {
        bindingPatterns.push(node);
      } else if (ast.isIdentifier(node)) {
        identifiers.push(node);
      } else if (ast.isAsExpression(node) || ast.isTypeAssertion(node)) {
        if (!isConstTypeNode(node.type, ast)) assertions.push(node);
      } else if (ast.isStringLiteral(node) || ast.isNoSubstitutionTemplateLiteral(node)) {
        bareLiterals.push(node);
      }
      node.forEachChild(collect);
    };
    sf.forEachChild(collect);

    // Track `tableRef` argument nodes consumed by direct `tables.{get,tryGet,has,byId,all,ids,...}(ref, ...)`.
    const consumedTableRefArgs = new Set<TsNode>();
    // Track `PropertyAccessExpression` / `ElementAccessExpression` nodes that are direct callees of handled calls.
    const consumedCalleeNodes = new Set<TsNode>();
    // Track `tables.byId(ref)` / `loaded.byId` expressions consumed by direct `.prop` or `[arg]`.
    const consumedByIdExprs = new Set<TsNode>();
    for (const newExpr of newExprs) {
      let callee: TsNode = newExpr.expression;
      while (ast.isParenthesizedExpression(callee)) callee = callee.expression;
      consumedCalleeNodes.add(callee);
    }

    // Batch-prefetch expression types across calls, property accesses, element accesses, binding patterns,
    // and call/yield/await instance candidates in a single IPC call per file.
    const batchTypeNodeSet = new Set<TsNode>();
    for (const call of calls) {
      let callee: TsNode = call.expression;
      while (ast.isParenthesizedExpression(callee)) callee = callee.expression;
      if (ast.isPropertyAccessExpression(callee) || ast.isElementAccessExpression(callee)) {
        batchTypeNodeSet.add(callee.expression);
      }
      batchTypeNodeSet.add(call);
    }
    for (const propAccess of propAccesses) batchTypeNodeSet.add(propAccess.expression);
    for (const elemAccess of elemAccesses) batchTypeNodeSet.add(elemAccess.expression);
    for (const pattern of bindingPatterns) batchTypeNodeSet.add(pattern);
    for (const instExpr of instanceExprCandidates) batchTypeNodeSet.add(instExpr);

    const batchTypeNodes = [...batchTypeNodeSet];
    const batchTypes =
      batchTypeNodes.length > 0 ? await checker.getTypeAtLocation(batchTypeNodes) : [];
    const nodeTypeMap = new Map<TsNode, TsType>();
    for (let i = 0; i < batchTypeNodes.length; i++) {
      const t = batchTypes[i];
      if (t) nodeTypeMap.set(batchTypeNodes[i]!, t);
    }
    const getTypeOfNode = async (node: TsNode): Promise<TsType> => {
      const cached = nodeTypeMap.get(node);
      if (cached) return cached;
      const t = await checker.getTypeAtLocation(node);
      nodeTypeMap.set(node, t);
      return t;
    };

    const handleByIdResult = async (byIdExpr: TsNode, table: string): Promise<void> => {
      const outer = unwrapOuterParensAndSatisfies(byIdExpr, ast);
      const parent = outer.parent;
      if (parent && ast.isPropertyAccessExpression(parent) && parent.expression === outer) {
        consumedByIdExprs.add(parent);
        const { start, end, loc } = locOf(parent.name);
        recordSite(
          { kind: "table-row", table, key: parent.name.text },
          "confirmed",
          display,
          start,
          end,
          loc,
        );
        return;
      }
      if (parent && ast.isElementAccessExpression(parent) && parent.expression === outer) {
        consumedByIdExprs.add(parent);
        await analyzeKeyArg(parent.argumentExpression, { kind: "table-row", table });
        return;
      }
      addUnknown(
        "table-rows",
        "table-escape",
        `byId map for table "${table}" escapes direct property/index read`,
        byIdExpr,
        table,
      );
    };

    // 1. Analyze CallExpressions
    const unconsumedDirectCallees: TsNode[] = [];
    for (const call of calls) {
      checkAborted();
      let callee: TsNode = call.expression;
      while (ast.isParenthesizedExpression(callee)) callee = callee.expression;

      if (ast.isPropertyAccessExpression(callee) || ast.isElementAccessExpression(callee)) {
        const methodName = ast.isPropertyAccessExpression(callee)
          ? callee.name.text
          : ast.isStringLiteral(callee.argumentExpression) ||
              ast.isNoSubstitutionTemplateLiteral(callee.argumentExpression)
            ? callee.argumentExpression.text
            : null;
        if (methodName !== null) {
          const recvType = await getTypeOfNode(callee.expression);

          // `i18n.t(arg, ...)` / `i18n.message(arg, ...)`
          if (
            (methodName === "t" || methodName === "message") &&
            (await isI18nType(checker, recvType))
          ) {
            consumedCalleeNodes.add(callee);
            const arg0 = call.arguments[0];
            if (arg0) await analyzeKeyArg(arg0, { kind: "message" });
            continue;
          }

          // `textApi.message(arg, ...)`
          if (methodName === "message" && (await isTextApiType(checker, recvType))) {
            consumedCalleeNodes.add(callee);
            const arg0 = call.arguments[0];
            if (arg0) await analyzeKeyArg(arg0, { kind: "message" });
            continue;
          }

          // `tables.{get,tryGet,has,byId,all,ids,keys,byGroup,groups,groupKeys,prefix,constants,values,load,isLoaded,invalidateSubpackage}(ref, ...)`
          if (TABLES_METHODS.has(methodName) && (await isTablesServiceType(checker, recvType))) {
            consumedCalleeNodes.add(callee);
            if (methodName === "invalidateSubpackage") {
              continue;
            }
            const refArg = call.arguments[0];
            if (refArg) {
              consumedTableRefArgs.add(refArg);
              const table = await resolveTableNameFromRefExpr(checker, refArg);
              if (!table) {
                addUnknown(
                  "table-rows",
                  "table-escape",
                  `tables.${methodName}() called with dynamic or unresolved table descriptor`,
                  refArg,
                );
                continue;
              }
              if (TABLES_KEYED_METHODS.has(methodName)) {
                if (call.arguments.length > 2) {
                  addUnknown(
                    "table-rows",
                    "collection-access",
                    `tables.${methodName}(${table}, ...) queries a composite table key`,
                    call,
                    table,
                  );
                } else {
                  const keyArg = call.arguments[1];
                  if (keyArg) await analyzeKeyArg(keyArg, { kind: "table-row", table });
                }
              } else if (methodName === "byId") {
                await handleByIdResult(call, table);
              } else if (methodName === "constants" || methodName === "values") {
                const outer = unwrapOuterParensAndSatisfies(call, ast);
                const parent = outer.parent;
                if (
                  parent &&
                  (ast.isPropertyAccessExpression(parent) ||
                    ast.isElementAccessExpression(parent)) &&
                  parent.expression === outer
                ) {
                  await handleByIdResult(call, table);
                } else {
                  addUnknown(
                    "table-rows",
                    "collection-access",
                    `tables.${methodName}(${table}) reads the entire row collection`,
                    call,
                    table,
                  );
                }
              } else if (TABLES_COLLECTION_METHODS.has(methodName)) {
                addUnknown(
                  "table-rows",
                  "collection-access",
                  `tables.${methodName}(${table}) reads the entire row collection`,
                  call,
                  table,
                );
              }
              // `tables.load(ref)` / `tables.isLoaded(ref)` are safe by themselves.
            }
            continue;
          }

          // `loaded.{get,tryGet,has}(arg)` / `loaded.{byGroup,prefix}(...)`
          if (TABLES_KEYED_METHODS.has(methodName) || TABLES_COLLECTION_METHODS.has(methodName)) {
            const loadedTable = await resolveLoadedTableName(checker, recvType, callee.expression);
            if (loadedTable) {
              consumedCalleeNodes.add(callee);
              if (TABLES_KEYED_METHODS.has(methodName)) {
                if (call.arguments.length > 1) {
                  addUnknown(
                    "table-rows",
                    "collection-access",
                    `loaded.${methodName}(...) queries a composite "${loadedTable}" key`,
                    call,
                    loadedTable,
                  );
                } else {
                  const arg0 = call.arguments[0];
                  if (arg0) await analyzeKeyArg(arg0, { kind: "table-row", table: loadedTable });
                }
              } else {
                addUnknown(
                  "table-rows",
                  "collection-access",
                  `loaded.${methodName} reads the entire "${loadedTable}" row collection`,
                  call,
                  loadedTable,
                );
              }
              continue;
            }
          }
        }
      }

      // Direct `setMessage(world, e, arg, ...)` or namespace `TextMod.setMessage(world, e, arg, ...)`
      if (ast.isIdentifier(callee) || ast.isPropertyAccessExpression(callee)) {
        unconsumedDirectCallees.push(callee);
      }
    }

    if (unconsumedDirectCallees.length > 0) {
      const calleeSyms = await checker.getSymbolAtLocation(unconsumedDirectCallees);
      for (let i = 0; i < unconsumedDirectCallees.length; i++) {
        checkAborted();
        const callee = unconsumedDirectCallees[i]!;
        const sym = calleeSyms[i];
        if (sym && (await isSetMessageSymbol(checker, sym))) {
          consumedCalleeNodes.add(callee);
          let callNode: TsNode | undefined = callee.parent;
          while (callNode && ast.isParenthesizedExpression(callNode)) callNode = callNode.parent;
          if (callNode && ast.isCallExpression(callNode)) {
            const keyArg = callNode.arguments[2];
            if (keyArg) await analyzeKeyArg(keyArg, { kind: "message" });
          }
        }
      }
    }

    // 2. Analyze PropertyAccessExpressions (method unbinding, loaded.{byId,all,ids,...}, row.column)
    const nsPropCandidates: TsPropertyAccessExpression[] = [];
    for (const propAccess of propAccesses) {
      checkAborted();
      const propName = propAccess.name.text;
      const recvType = await getTypeOfNode(propAccess.expression);

      if (!consumedCalleeNodes.has(propAccess)) {
        if (I18N_SENSITIVE_PROPS.has(propName) && (await isI18nType(checker, recvType))) {
          addUnknown(
            "messages",
            "method-escape",
            `i18n.${propName} is unbound or escapes direct invocation`,
            propAccess,
          );
          continue;
        }
        if (propName === "message" && (await isTextApiType(checker, recvType))) {
          addUnknown(
            "messages",
            "method-escape",
            "TextApi.message is unbound or escapes direct invocation",
            propAccess,
          );
          continue;
        }
        if (
          TABLES_METHODS.has(propName) &&
          !TABLES_SAFE_METHODS.has(propName) &&
          (await isTablesServiceType(checker, recvType))
        ) {
          addUnknown(
            "table-rows",
            "method-escape",
            `tables.${propName} is unbound or escapes direct invocation`,
            propAccess,
          );
          continue;
        }
        if (LOADED_TABLE_SENSITIVE_PROPS.has(propName)) {
          const loadedTable = await resolveLoadedTableName(
            checker,
            recvType,
            propAccess.expression,
          );
          if (loadedTable) {
            if (propName === "byId") {
              await handleByIdResult(propAccess, loadedTable);
            } else if (TABLES_COLLECTION_METHODS.has(propName)) {
              addUnknown(
                "table-rows",
                "collection-access",
                `loaded.${propName} reads the entire "${loadedTable}" row collection`,
                propAccess,
                loadedTable,
              );
            } else if (TABLES_KEYED_METHODS.has(propName)) {
              addUnknown(
                "table-rows",
                "method-escape",
                `loaded.${propName} for "${loadedTable}" is unbound or escapes direct invocation`,
                propAccess,
                loadedTable,
              );
            }
            continue;
          }
        }
      }

      // Skip the `.fork` in `tables.byId(weapons).fork` (already recorded as row access).
      if (consumedByIdExprs.has(propAccess)) continue;

      // Table Row column access: `row.damage`
      const rowTable = await resolveRowTableNameFromType(checker, recvType);
      if (rowTable) {
        const meta = ensureTableMeta(index.knownTables, rowTable);
        const nonNullRecv = recvType
          ? ((await checker.getNonNullableType(recvType)) ?? recvType)
          : undefined;
        const propSym = nonNullRecv
          ? await checker.getPropertyOfType(nonNullRecv, propName)
          : undefined;
        if (meta.columns.has(propName) || propSym) {
          const { start, end, loc } = locOf(propAccess.name);
          recordSite(
            { kind: "table-column", table: rowTable, column: propName },
            "confirmed",
            display,
            start,
            end,
            loc,
          );
        }
        continue;
      }

      // Queue non-primitive, non-row property accesses for namespace / qualified escape checks.
      if (
        !consumedCalleeNodes.has(propAccess) &&
        !consumedTableRefArgs.has(propAccess) &&
        !consumedTableRefArgs.has(unwrapOuterParensAndSatisfies(propAccess, ast)) &&
        !isObviouslyPrimitiveType(recvType) &&
        !isInTypePosition(propAccess, ast)
      ) {
        nsPropCandidates.push(propAccess);
      }
    }

    if (nsPropCandidates.length > 0) {
      const propSyms = await checker.getSymbolAtLocation(nsPropCandidates);
      for (let i = 0; i < nsPropCandidates.length; i++) {
        checkAborted();
        const propAccess = nsPropCandidates[i]!;
        const propSym = propSyms[i];
        if (!propSym) continue;
        const propTarget = (await followAlias(checker, propSym)) ?? propSym;
        if (await isSetMessageSymbol(checker, propTarget)) {
          addUnknown(
            "messages",
            "method-escape",
            "setMessage is unbound or escapes direct invocation",
            propAccess,
          );
          continue;
        }
        const idsTable = state.tableIdsSymbols.get(propTarget);
        if (idsTable) {
          addUnknown(
            "table-rows",
            "collection-access",
            `Table ID list for "${idsTable}" is read directly`,
            propAccess,
            idsTable,
          );
          continue;
        }
        const refTable = state.tableRefSymbols.get(propTarget);
        if (refTable) {
          addUnknown(
            "table-rows",
            "table-escape",
            `Table descriptor "${refTable}" escapes direct Tables API call`,
            propAccess,
            refTable,
          );
        }
      }
    }

    // 3. Analyze ElementAccessExpressions (dynamic method access & row[col])
    for (const elemAccess of elemAccesses) {
      checkAborted();
      if (consumedCalleeNodes.has(elemAccess) || consumedByIdExprs.has(elemAccess)) continue;
      const recvType = await getTypeOfNode(elemAccess.expression);

      if (await isI18nType(checker, recvType)) {
        addUnknown(
          "messages",
          "method-escape",
          "Computed or unbound element access on i18n instance",
          elemAccess,
        );
        continue;
      }
      if (await isTextApiType(checker, recvType)) {
        addUnknown(
          "messages",
          "method-escape",
          "Computed or unbound element access on TextApi instance",
          elemAccess,
        );
        continue;
      }
      if (await isTablesServiceType(checker, recvType)) {
        addUnknown(
          "table-rows",
          "method-escape",
          "Computed or unbound element access on Tables service",
          elemAccess,
        );
        continue;
      }
      const loadedTable = await resolveLoadedTableName(checker, recvType, elemAccess.expression);
      if (loadedTable) {
        addUnknown(
          "table-rows",
          "method-escape",
          `Computed or unbound element access on LoadedTable "${loadedTable}"`,
          elemAccess,
          loadedTable,
        );
        continue;
      }

      // Namespace computed/unbound access (e.g. `Text["setMessage"]`, `Text[k]`, `Mod["weapons"]`)
      const recvSym = await checker.getSymbolAtLocation(elemAccess.expression);
      const recvTarget = recvSym ? await followAlias(checker, recvSym) : null;
      if (recvTarget && (recvTarget.flags & asyncApi.SymbolFlags.Module) !== 0) {
        const setMsgMember = await checker.getMemberInModuleExports(recvTarget, "setMessage");
        if (setMsgMember && (await isSetMessageSymbol(checker, setMsgMember))) {
          addUnknown(
            "messages",
            "method-escape",
            "Computed or unbound element access on module exporting setMessage",
            elemAccess,
          );
          continue;
        }
        const exportsMap = await recvTarget.getExports();
        for (const expSym of exportsMap.values()) {
          const expTarget = (await followAlias(checker, expSym)) ?? expSym;
          const refTable = state.tableRefSymbols.get(expTarget);
          const idsTable = state.tableIdsSymbols.get(expTarget);
          if (refTable || idsTable) {
            addUnknown(
              "table-rows",
              "table-escape",
              `Computed or unbound element access on module exporting table "${refTable ?? idsTable}"`,
              elemAccess,
              refTable ?? idsTable,
            );
          }
        }
      }

      // Table Row column element access: `row["damage"]` / `row[dynKey]`
      const rowTable = await resolveRowTableNameFromType(checker, recvType);
      if (rowTable) {
        await analyzeKeyArg(elemAccess.argumentExpression, {
          kind: "table-column",
          table: rowTable,
        });
      }
    }

    // 4. Analyze ObjectBindingPatterns (destructuring method unbinding & `const { damage } = row`)
    for (const pattern of bindingPatterns) {
      checkAborted();
      const targetType = await getTypeOfNode(pattern);
      if (!targetType || asyncApi.isErrorType(targetType)) continue;

      const isI18n = await isI18nType(checker, targetType);
      const isText = !isI18n && (await isTextApiType(checker, targetType));
      const isTables = !isI18n && !isText && (await isTablesServiceType(checker, targetType));
      const loadedTable =
        !isI18n && !isText && !isTables ? await resolveLoadedTableName(checker, targetType) : null;
      const rowTable =
        !isI18n && !isText && !isTables && !loadedTable
          ? await resolveRowTableNameFromType(checker, targetType)
          : null;

      if (!isI18n && !isText && !isTables && !loadedTable && !rowTable) continue;

      for (const element of pattern.elements) {
        if (element.dotDotDotToken) {
          if (isI18n || isText) {
            addUnknown(
              "messages",
              "method-escape",
              "Rest destructuring escapes i18n/TextApi methods",
              element,
            );
          } else if (isTables) {
            addUnknown(
              "table-rows",
              "method-escape",
              "Rest destructuring escapes Tables methods",
              element,
            );
          } else if (loadedTable) {
            addUnknown(
              "table-rows",
              "method-escape",
              `Rest destructuring escapes LoadedTable "${loadedTable}"`,
              element,
              loadedTable,
            );
          } else if (rowTable) {
            addUnknown(
              "table-columns",
              "dynamic-property",
              `Rest destructuring reads unknown columns of "${rowTable}"`,
              element,
              rowTable,
            );
          }
          continue;
        }

        const propNode = element.propertyName ?? element.name;
        if (!propNode) continue;
        if (ast.isComputedPropertyName(propNode)) {
          if (isI18n || isText) {
            addUnknown(
              "messages",
              "method-escape",
              "Computed destructuring on i18n/TextApi",
              element,
            );
          } else if (isTables) {
            addUnknown("table-rows", "method-escape", "Computed destructuring on Tables", element);
          } else if (loadedTable) {
            addUnknown(
              "table-rows",
              "method-escape",
              `Computed destructuring on LoadedTable "${loadedTable}"`,
              element,
              loadedTable,
            );
          } else if (rowTable) {
            await analyzeKeyArg(propNode.expression, { kind: "table-column", table: rowTable });
          }
          continue;
        }

        const propName = ast.isIdentifier(propNode)
          ? propNode.text
          : ast.isStringLiteral(propNode) || ast.isNoSubstitutionTemplateLiteral(propNode)
            ? propNode.text
            : null;
        if (propName === null) continue;

        if (isI18n && I18N_SENSITIVE_PROPS.has(propName)) {
          let isSafeLocalBoundCall = false;
          const boundCallArgs: TsExpression[] = [];
          if (
            pattern.parent &&
            isConstBindingDecl(pattern.parent) &&
            !isExportedVariableDecl(pattern.parent) &&
            !element.initializer &&
            element.name &&
            ast.isIdentifier(element.name)
          ) {
            const localSym = await checker.getSymbolAtLocation(element.name);
            if (localSym) {
              const handles = await checker.getReferencesToSymbolInFile(loaded.fileName, localSym);
              let escaped = false;
              for (const handle of handles) {
                const refNode = await handle.resolve();
                if (!refNode) {
                  escaped = true;
                  break;
                }
                if (refNode.parent && ast.isExportSpecifier(refNode.parent)) {
                  const spec = refNode.parent;
                  const exportDecl = spec.parent?.parent;
                  const isTypeOnlyExport =
                    spec.isTypeOnly ||
                    (exportDecl !== undefined &&
                      ast.isExportDeclaration(exportDecl) &&
                      exportDecl.isTypeOnly);
                  if (isTypeOnlyExport) continue;
                  escaped = true;
                  break;
                }
                if (isInTypePosition(refNode, ast) || isDeclarationName(refNode, ast)) continue;
                const outer = unwrapOuterParensAndSatisfies(refNode, ast);
                if (
                  outer.parent &&
                  ast.isCallExpression(outer.parent) &&
                  outer.parent.expression === outer
                ) {
                  const arg0 = outer.parent.arguments[0];
                  if (arg0) boundCallArgs.push(arg0);
                  continue;
                }
                escaped = true;
                break;
              }
              isSafeLocalBoundCall = !escaped;
            }
          }
          if (isSafeLocalBoundCall) {
            for (const arg0 of boundCallArgs) {
              await analyzeKeyArg(arg0, { kind: "message" });
            }
          } else {
            addUnknown(
              "messages",
              "method-escape",
              `Destructuring "${propName}" unbinds i18n method`,
              element,
            );
          }
        } else if (isText && propName === "message") {
          addUnknown(
            "messages",
            "method-escape",
            'Destructuring "message" unbinds TextApi.message',
            element,
          );
        } else if (isTables && TABLES_METHODS.has(propName) && !TABLES_SAFE_METHODS.has(propName)) {
          addUnknown(
            "table-rows",
            "method-escape",
            `Destructuring "${propName}" unbinds Tables method`,
            element,
          );
        } else if (loadedTable && LOADED_TABLE_SENSITIVE_PROPS.has(propName)) {
          addUnknown(
            "table-rows",
            TABLES_COLLECTION_METHODS.has(propName) ? "collection-access" : "method-escape",
            `Destructuring "${propName}" from LoadedTable "${loadedTable}"`,
            element,
            loadedTable,
          );
        } else if (rowTable) {
          const nonNullRow = (await checker.getNonNullableType(targetType)) ?? targetType;
          const propSym = await checker.getPropertyOfType(nonNullRow, propName);
          const meta = ensureTableMeta(index.knownTables, rowTable);
          if (meta.columns.has(propName) || propSym) {
            const { start, end, loc } = locOf(propNode);
            recordSite(
              { kind: "table-column", table: rowTable, column: propName },
              "confirmed",
              display,
              start,
              end,
              loc,
            );
          }
        }
      }
    }

    // 5. Analyze Identifiers for `setMessage` unbinding, table descriptor escape, `*_IDS` traversal,
    //    and whole `I18n` / `Tables` / `LoadedTable` instance escape.
    type ServiceKind =
      | "i18n"
      | "text"
      | "tables"
      | { readonly loadedTable: string }
      | {
          readonly holderSyms: ReadonlySet<TsSymbol>;
          readonly holderEntries: readonly ServiceScopeEntry[];
        };

    const matchesServiceKind = async (
      type: TsType | undefined,
      serviceKind: ServiceKind,
    ): Promise<boolean> => {
      if (!type || asyncApi.isErrorType(type)) return false;
      if (
        (type.flags &
          (asyncApi.TypeFlags.Any |
            asyncApi.TypeFlags.Unknown |
            asyncApi.TypeFlags.Never |
            asyncApi.TypeFlags.TypeParameter)) !==
        0
      ) {
        return false;
      }
      if (serviceKind === "i18n") return isI18nType(checker, type);
      if (serviceKind === "text") return isTextApiType(checker, type);
      if (serviceKind === "tables") return isTablesServiceType(checker, type);
      if ("loadedTable" in serviceKind) {
        return (await resolveLoadedTableName(checker, type)) === serviceKind.loadedTable;
      }
      const targetInfo = await resolveServiceHolderInfo(checker, type);
      return Boolean(targetInfo && targetInfo.syms.every((s) => serviceKind.holderSyms.has(s)));
    };

    const isImmutableFunctionBinding = (
      targetSym: TsSymbol,
      fileName: string,
    ): Promise<boolean> => {
      let cached = state.immutableBindingCache.get(targetSym);
      if (!cached) {
        cached = (async (): Promise<boolean> => {
          const handles = await checker.getReferencesToSymbolInFile(fileName, targetSym);
          for (const handle of handles) {
            const refNode = await handle.resolve();
            if (!refNode) return false;
            if (isInTypePosition(refNode, ast) || isDeclarationName(refNode, ast)) continue;
            if (isMutationTarget(refNode)) return false;
          }
          return true;
        })();
        state.immutableBindingCache.set(targetSym, cached);
      }
      return cached;
    };

    const bindingNameHasIdent = (name: TsNode | undefined, target: string): boolean => {
      if (!name) return false;
      if (ast.isIdentifier(name)) return name.text === target;
      if (ast.isObjectBindingPattern(name) || ast.isArrayBindingPattern(name)) {
        for (const el of name.elements) {
          if (ast.isBindingElement(el) && bindingNameHasIdent(el.name, target)) return true;
        }
      }
      return false;
    };

    const blockLexicallyShadowsArguments = (block: TsNode): boolean => {
      if (!("statements" in block) || !Array.isArray(block.statements)) return false;
      for (const stmt of block.statements as readonly TsNode[]) {
        if (ast.isVariableStatement(stmt)) {
          // Only block-scoped `let`/`const`/`using` safely shadow `arguments`; hoisted `var` can leave reads before assignment exposed.
          if ((stmt.declarationList.flags & (ast.NodeFlags.Let | ast.NodeFlags.Const)) === 0) {
            continue;
          }
          for (const decl of stmt.declarationList.declarations) {
            if (bindingNameHasIdent(decl.name, "arguments")) return true;
          }
        } else if (ast.isFunctionDeclaration(stmt) && stmt.name?.text === "arguments") {
          return true;
        }
      }
      return false;
    };

    const isImplicitArgumentsValueRead = (node: import("typescript/ast").Identifier): boolean => {
      if (node.text !== "arguments") return false;
      if (isInTypePosition(node, ast) || isDeclarationName(node, ast)) return false;
      const parent = node.parent;
      if (!parent) return true;
      if (
        !ast.isShorthandPropertyAssignment(parent) &&
        "name" in parent &&
        (parent as { readonly name?: unknown }).name === node
      ) {
        return false;
      }
      if (
        (ast.isLabeledStatement(parent) ||
          ast.isBreakStatement(parent) ||
          ast.isContinueStatement(parent)) &&
        parent.label === node
      ) {
        return false;
      }
      if (ast.isQualifiedName(parent) && parent.right === node) return false;
      if (ast.isTypeQueryNode(parent)) return false;
      return true;
    };

    const hasImplicitArguments = (
      params: readonly import("typescript/ast").ParameterDeclaration[],
      body: TsNode,
    ): boolean => {
      let found = false;

      const visit = (node: TsNode): void => {
        if (found) return;
        if (ast.isIdentifier(node)) {
          if (isImplicitArgumentsValueRead(node)) found = true;
          return;
        }
        // Nested non-arrow functions bind their own `arguments` (even inside their default initializers);
        // only visit computed property names on them.
        if (
          ast.isFunctionDeclaration(node) ||
          ast.isFunctionExpression(node) ||
          ast.isMethodDeclaration(node) ||
          ast.isGetAccessorDeclaration(node) ||
          ast.isSetAccessorDeclaration(node) ||
          ast.isConstructorDeclaration(node)
        ) {
          if ("name" in node && node.name && ast.isComputedPropertyName(node.name)) {
            visit(node.name.expression);
          }
          return;
        }
        // Arrow functions inherit enclosing `arguments` in both parameter defaults and body
        // until a parameter explicitly shadows `arguments`.
        if (ast.isArrowFunction(node)) {
          visitParamsThenBody(node.parameters, node.body);
          return;
        }
        if (ast.isBlock(node) && blockLexicallyShadowsArguments(node)) return;
        if (
          ast.isCatchClause(node) &&
          bindingNameHasIdent(node.variableDeclaration?.name, "arguments")
        ) {
          return;
        }
        node.forEachChild(visit);
      };

      const visitBindingDefaults = (nameNode: TsNode | undefined): void => {
        if (found || !nameNode) return;
        if (ast.isObjectBindingPattern(nameNode) || ast.isArrayBindingPattern(nameNode)) {
          for (const el of nameNode.elements) {
            if (!ast.isBindingElement(el)) continue;
            if (el.propertyName && ast.isComputedPropertyName(el.propertyName)) {
              visit(el.propertyName.expression);
            }
            if (el.initializer) visit(el.initializer);
            visitBindingDefaults(el.name);
          }
        }
      };

      const visitParamsThenBody = (
        fnParams: readonly import("typescript/ast").ParameterDeclaration[],
        fnBody: TsNode,
      ): void => {
        for (const param of fnParams) {
          if (found) return;
          if (param.initializer) visit(param.initializer);
          visitBindingDefaults(param.name);
          if (bindingNameHasIdent(param.name, "arguments")) {
            return;
          }
        }
        visit(fnBody);
      };

      visitParamsThenBody(params, body);
      return found;
    };

    const bodyUsesImplicitArguments = (
      targetSym: TsSymbol,
      params: readonly import("typescript/ast").ParameterDeclaration[],
      body: TsNode,
    ): boolean => {
      const cached = state.implicitArgsBodyCache.get(targetSym);
      if (cached !== undefined) return cached;
      const found = hasImplicitArguments(params, body);
      state.implicitArgsBodyCache.set(targetSym, found);
      return found;
    };

    const resolveStaticCalleeSymbol = async (expr: TsExpression): Promise<TsSymbol | null> => {
      let calleeNode: TsNode = expr;
      while (ast.isParenthesizedExpression(calleeNode)) calleeNode = calleeNode.expression;
      if (ast.isIdentifier(calleeNode)) {
        // Direct static identifier call
      } else if (ast.isPropertyAccessExpression(calleeNode)) {
        // Only allow static ESM namespace-import property calls (`import * as Ns from "..."`),
        // failing closed on all object/class method (virtual or mutable) dispatch.
        if (!ast.isIdentifier(calleeNode.expression)) return null;
        const nsSym = await checker.getSymbolAtLocation(calleeNode.expression);
        if (!nsSym || nsSym.declarations.length !== 1) return null;
        const nsDecl = await nsSym.declarations[0]!.resolve();
        if (!nsDecl || !ast.isNamespaceImport(nsDecl)) return null;
      } else {
        return null;
      }
      const calleeSym = await checker.getSymbolAtLocation(calleeNode);
      return calleeSym ? followAlias(checker, calleeSym) : null;
    };

    const resolveStaticInProgramFunction = async (
      targetSym: TsSymbol,
    ): Promise<{
      readonly parameters: readonly import("typescript/ast").ParameterDeclaration[];
      readonly body: TsNode;
      readonly fileName: string;
    } | null> => {
      if (targetSym.declarations.length === 0) return null;
      let implParameters: readonly import("typescript/ast").ParameterDeclaration[] | null = null;
      let implBody: TsNode | null = null;
      let implFileName: string | null = null;
      if (targetSym.declarations.length === 1) {
        const singleDecl = await targetSym.declarations[0]!.resolve();
        if (!singleDecl) return null;
        if (ast.isFunctionDeclaration(singleDecl)) {
          if (!singleDecl.body) return null;
          const implSf = sourceFileOfNode(singleDecl);
          const implDisplay = implSf ? toDisplayPath(implSf.fileName) : null;
          if (!implDisplay || !state.programUserFiles.has(implDisplay)) return null;
          implFileName = state.programUserFiles.get(implDisplay)!.fileName;
          if (!(await isImmutableFunctionBinding(targetSym, implFileName))) {
            return null;
          }
          implParameters = singleDecl.parameters;
          implBody = singleDecl.body;
        } else if (
          isConstBindingDecl(singleDecl) &&
          ast.isVariableDeclaration(singleDecl) &&
          singleDecl.initializer
        ) {
          const implSf = sourceFileOfNode(singleDecl);
          const implDisplay = implSf ? toDisplayPath(implSf.fileName) : null;
          if (!implDisplay || !state.programUserFiles.has(implDisplay)) return null;
          implFileName = state.programUserFiles.get(implDisplay)!.fileName;
          let init: TsExpression = singleDecl.initializer;
          while (ast.isParenthesizedExpression(init)) init = init.expression;
          if (!ast.isArrowFunction(init) && !ast.isFunctionExpression(init)) return null;
          if (!init.body) return null;
          implParameters = init.parameters;
          implBody = init.body;
        } else {
          return null;
        }
      } else {
        // Overloaded function declarations: verify ALL declarations are FunctionDeclarations and
        // resolve the unique concrete implementation body inside this program.
        const resolvedDecls = await Promise.all(targetSym.declarations.map((h) => h.resolve()));
        let implDecl: import("typescript/ast").FunctionDeclaration | null = null;
        for (const decl of resolvedDecls) {
          if (!decl || !ast.isFunctionDeclaration(decl)) return null;
          if (decl.body !== undefined) {
            if (implDecl !== null) return null;
            implDecl = decl;
          }
        }
        if (!implDecl || !implDecl.body) return null;
        const implSf = sourceFileOfNode(implDecl);
        const implDisplay = implSf ? toDisplayPath(implSf.fileName) : null;
        if (!implDisplay || !state.programUserFiles.has(implDisplay)) return null;
        implFileName = state.programUserFiles.get(implDisplay)!.fileName;
        if (!(await isImmutableFunctionBinding(targetSym, implFileName))) {
          return null;
        }
        implParameters = implDecl.parameters;
        implBody = implDecl.body;
      }

      if (!implParameters || !implBody || !implFileName) return null;
      if (bodyUsesImplicitArguments(targetSym, implParameters, implBody)) {
        return null;
      }
      return { parameters: implParameters, body: implBody, fileName: implFileName };
    };

    const collectTopLevelReturnExprs = (body: TsNode): readonly TsExpression[] | null => {
      if (!ast.isBlock(body)) {
        return ast.isExpression(body) ? [body] : null;
      }
      const returns: TsExpression[] = [];
      let hasInvalidReturn = false;
      const walkStmt = (node: TsNode): void => {
        if (hasInvalidReturn) return;
        if (
          ast.isFunctionDeclaration(node) ||
          ast.isFunctionExpression(node) ||
          ast.isArrowFunction(node) ||
          ast.isClassDeclaration(node) ||
          ast.isClassExpression(node)
        ) {
          return;
        }
        if (ast.isReturnStatement(node)) {
          if (!node.expression) {
            hasInvalidReturn = true;
            return;
          }
          returns.push(node.expression);
          return;
        }
        node.forEachChild(walkStmt);
      };
      for (const stmt of body.statements) walkStmt(stmt);
      return hasInvalidReturn || returns.length === 0 ? null : returns;
    };

    const resolveInProgramFactoryReturnedCallables = async (
      targetSym: TsSymbol,
    ): Promise<{
      readonly callables: readonly (
        import("typescript/ast").ArrowFunction | import("typescript/ast").FunctionExpression
      )[];
      readonly fileName: string;
    } | null> => {
      if (targetSym.declarations.length !== 1) return null;
      const singleDecl = await targetSym.declarations[0]!.resolve();
      if (
        !singleDecl ||
        !isConstBindingDecl(singleDecl) ||
        !ast.isVariableDeclaration(singleDecl) ||
        !singleDecl.initializer
      ) {
        return null;
      }
      const declSf = sourceFileOfNode(singleDecl);
      const declDisplay = declSf ? toDisplayPath(declSf.fileName) : null;
      if (!declDisplay || !state.programUserFiles.has(declDisplay)) return null;

      let init: TsExpression = singleDecl.initializer;
      while (ast.isParenthesizedExpression(init)) init = init.expression;
      if (!ast.isCallExpression(init)) return null;

      const factorySig = await checker.getResolvedSignature(init);
      if (!factorySig || (await checker.isUnknownSignature(factorySig))) return null;
      const factorySym = await resolveStaticCalleeSymbol(init.expression);
      if (!factorySym) return null;
      const factoryFn = await resolveStaticInProgramFunction(factorySym);
      if (!factoryFn) return null;

      const returnExprs = collectTopLevelReturnExprs(factoryFn.body);
      if (!returnExprs) return null;
      const callables: (
        import("typescript/ast").ArrowFunction | import("typescript/ast").FunctionExpression
      )[] = [];
      for (const rawRet of returnExprs) {
        let retFn: TsExpression = rawRet;
        while (ast.isParenthesizedExpression(retFn)) retFn = retFn.expression;
        if ((!ast.isArrowFunction(retFn) && !ast.isFunctionExpression(retFn)) || !retFn.body) {
          return null;
        }
        if (hasImplicitArguments(retFn.parameters, retFn.body)) return null;
        callables.push(retFn);
      }
      return { callables, fileName: factoryFn.fileName };
    };

    const resolveInProgramClassConstructor = async (
      targetSym: TsSymbol,
    ): Promise<{
      readonly ctorDecl: import("typescript/ast").ConstructorDeclaration;
      readonly classFileName: string;
    } | null> => {
      if (targetSym.declarations.length === 0) return null;
      const classDeclHandle = targetSym.valueDeclaration ?? targetSym.declarations[0];
      const classDecl = classDeclHandle ? await classDeclHandle.resolve() : undefined;
      if (
        !classDecl ||
        !ast.isClassDeclaration(classDecl) ||
        !classDecl.name ||
        classDecl.modifiers?.some((m) => m.kind === ast.SyntaxKind.DeclareKeyword)
      ) {
        return null;
      }
      const classSf = sourceFileOfNode(classDecl);
      const classDisplay = classSf ? toDisplayPath(classSf.fileName) : null;
      if (!classDisplay || !state.programUserFiles.has(classDisplay)) return null;
      const classFileName = state.programUserFiles.get(classDisplay)!.fileName;
      if (!(await isImmutableFunctionBinding(targetSym, classFileName))) return null;
      const classNode = classDecl;

      let concreteCtor: import("typescript/ast").ConstructorDeclaration | null = null;
      for (const member of classNode.members) {
        if (ast.isConstructorDeclaration(member) && member.body !== undefined) {
          if (concreteCtor !== null) return null;
          concreteCtor = member;
        }
      }
      if (!concreteCtor || !concreteCtor.body) return null;
      if (bodyUsesImplicitArguments(targetSym, concreteCtor.parameters, concreteCtor.body)) {
        return null;
      }
      return { ctorDecl: concreteCtor, classFileName };
    };

    const isSafeForwardingTarget = async (
      callOrNew: TsCallExpression | import("typescript/ast").NewExpression,
      argIndex: number,
      validateParam: (
        param: import("typescript/ast").ParameterDeclaration,
        implFileName: string,
      ) => Promise<boolean>,
      validateSigType: (type: TsType | undefined) => Promise<boolean>,
    ): Promise<boolean> => {
      const sig = await checker.getResolvedSignature(callOrNew);
      if (
        !sig ||
        (await checker.isUnknownSignature(sig)) ||
        sig.hasRestParameter ||
        sig.thisParameter ||
        argIndex < 0 ||
        argIndex >= sig.parameters.length
      ) {
        return false;
      }

      const targetSym = await resolveStaticCalleeSymbol(callOrNew.expression);
      if (!targetSym) return false;

      const checkLeadingParams = (
        params: readonly import("typescript/ast").ParameterDeclaration[],
      ): boolean => {
        if (argIndex >= params.length) return false;
        for (let i = 0; i <= argIndex; i++) {
          const p = params[i]!;
          if (p.dotDotDotToken || (ast.isIdentifier(p.name) && p.name.text === "this")) {
            return false;
          }
        }
        return true;
      };

      if (ast.isCallExpression(callOrNew)) {
        const fnImpl = await resolveStaticInProgramFunction(targetSym);
        if (fnImpl) {
          if (!checkLeadingParams(fnImpl.parameters)) return false;
          if (!(await validateParam(fnImpl.parameters[argIndex]!, fnImpl.fileName))) {
            return false;
          }
        } else {
          const factoryReturned = await resolveInProgramFactoryReturnedCallables(targetSym);
          if (!factoryReturned) return false;
          for (const retFn of factoryReturned.callables) {
            if (!checkLeadingParams(retFn.parameters)) return false;
            if (!(await validateParam(retFn.parameters[argIndex]!, factoryReturned.fileName))) {
              return false;
            }
          }
        }
      } else {
        const ctorImpl = await resolveInProgramClassConstructor(targetSym);
        if (!ctorImpl) return false;
        if (!checkLeadingParams(ctorImpl.ctorDecl.parameters)) return false;
        if (
          !(await validateParam(ctorImpl.ctorDecl.parameters[argIndex]!, ctorImpl.classFileName))
        ) {
          return false;
        }
      }

      const sigParamType = await checker.getParameterType(sig, argIndex);
      if (!(await validateSigType(sigParamType))) return false;
      const callParamType = await checker.getContextualTypeForArgumentAtIndex(callOrNew, argIndex);
      return validateSigType(callParamType);
    };

    const isSafeServiceCallForwarding = (
      callOrNew: TsCallExpression | import("typescript/ast").NewExpression,
      argIndex: number,
      serviceKind: ServiceKind,
    ): Promise<boolean> =>
      isSafeForwardingTarget(
        callOrNew,
        argIndex,
        async (param) => {
          if (!ast.isIdentifier(param.name)) return false;
          return matchesServiceKind(await checker.getTypeAtLocation(param), serviceKind);
        },
        (sigType) => matchesServiceKind(sigType, serviceKind),
      );

    const isBuiltInLibDeclPath = (path: string): boolean => {
      const normalized = path.replaceAll("\\", "/");
      return /(?:^|\/)lib\.[^/]+\.d\.ts$/i.test(normalized) || normalized.startsWith("bundled:///");
    };

    const isLibWeakMapKeyCall = async (
      callExpr: TsCallExpression,
      argIndex: number,
    ): Promise<boolean> => {
      if (argIndex !== 0) return false;
      let callee: TsNode = callExpr.expression;
      while (ast.isParenthesizedExpression(callee)) callee = callee.expression;
      if (!ast.isPropertyAccessExpression(callee)) return false;
      if (!WEAKMAP_KEY_METHODS.has(callee.name.text)) return false;
      const recvType = await unwrapNullableType(checker, await getTypeOfNode(callee.expression));
      if (!recvType || isObviouslyPrimitiveType(recvType)) return false;
      const { sym } = await getTypeSymbolAndAlias(recvType);
      if (!sym || sym.name !== "WeakMap" || sym.declarations.length === 0) return false;
      return sym.declarations.every((d) => isBuiltInLibDeclPath(d.path));
    };

    const isSafeOptionsBagParam = async (
      param: import("typescript/ast").ParameterDeclaration,
      implFileName: string,
      objPropMatchesKind: (rawObjType: TsType | undefined) => Promise<boolean>,
    ): Promise<boolean> => {
      if (
        param.dotDotDotToken ||
        !ast.isIdentifier(param.name) ||
        param.name.text === "this" ||
        (param.modifiers && param.modifiers.length > 0)
      ) {
        return false;
      }
      const paramType = await checker.getTypeAtLocation(param);
      if (!(await objPropMatchesKind(paramType))) return false;
      const paramSym = await checker.getSymbolAtLocation(param.name);
      if (!paramSym) return false;
      const handles = await checker.getReferencesToSymbolInFile(implFileName, paramSym);
      for (const handle of handles) {
        const refNode = await handle.resolve();
        if (!refNode) return false;
        if (refNode === param.name || isInTypePosition(refNode, ast)) continue;
        const outer = unwrapOuterParensAndSatisfies(refNode, ast);
        const outerParent = outer.parent;
        if (
          !outerParent ||
          !ast.isPropertyAccessExpression(outerParent) ||
          outerParent.expression !== outer ||
          isMutationTarget(outerParent)
        ) {
          return false;
        }
      }
      return true;
    };

    const isSafeOptionsBagForwarding = async (
      propAssign:
        | import("typescript/ast").ShorthandPropertyAssignment
        | import("typescript/ast").PropertyAssignment,
      serviceKind: ServiceKind,
    ): Promise<boolean> => {
      const propName = ast.isShorthandPropertyAssignment(propAssign)
        ? ast.isIdentifier(propAssign.name)
          ? propAssign.name.text
          : null
        : ast.isIdentifier(propAssign.name)
          ? propAssign.name.text
          : ast.isStringLiteral(propAssign.name) ||
              ast.isNoSubstitutionTemplateLiteral(propAssign.name)
            ? propAssign.name.text
            : null;
      if (propName === null) return false;

      const objLit = propAssign.parent;
      if (!objLit || !ast.isObjectLiteralExpression(objLit)) return false;
      for (const prop of objLit.properties) {
        if (ast.isShorthandPropertyAssignment(prop)) continue;
        if (!ast.isPropertyAssignment(prop)) return false;
        let init: TsExpression = prop.initializer;
        while (
          ast.isParenthesizedExpression(init) ||
          ast.isSatisfiesExpression(init) ||
          ast.isAsExpression(init) ||
          ast.isTypeAssertion(init) ||
          ast.isNonNullExpression(init)
        ) {
          init = init.expression;
        }
        if (ast.isFunctionExpression(init)) return false;
      }
      const objOuter = unwrapOuterParensAndSatisfies(objLit, ast);
      const callOrNew = objOuter.parent;
      if (!callOrNew || (!ast.isCallExpression(callOrNew) && !ast.isNewExpression(callOrNew))) {
        return false;
      }
      const argIndex = callOrNew.arguments?.indexOf(objOuter as TsExpression) ?? -1;
      if (argIndex < 0) return false;

      const objPropMatchesKind = async (rawObjType: TsType | undefined): Promise<boolean> => {
        const objType = await unwrapNullableType(checker, rawObjType);
        if (
          !objType ||
          isObviouslyPrimitiveType(objType) ||
          (objType.flags &
            (asyncApi.TypeFlags.Any |
              asyncApi.TypeFlags.Unknown |
              asyncApi.TypeFlags.Never |
              asyncApi.TypeFlags.TypeParameter)) !==
            0
        ) {
          return false;
        }
        const propSym = await checker.getPropertyOfType(objType, propName);
        if (!propSym) return false;
        const propType = await checker.getTypeOfSymbol(propSym);
        return matchesServiceKind(propType, serviceKind);
      };

      return isSafeForwardingTarget(
        callOrNew,
        argIndex,
        (param, implFileName) => isSafeOptionsBagParam(param, implFileName, objPropMatchesKind),
        objPropMatchesKind,
      );
    };

    const resolveEnclosingClassNode = (
      node: TsNode,
    ): import("typescript/ast").ClassDeclaration | null => {
      let cur: TsNode | undefined = node.parent;
      while (cur) {
        if (ast.isClassDeclaration(cur)) {
          return cur.name ? cur : null;
        }
        if (
          ast.isClassExpression(cur) ||
          ast.isFunctionDeclaration(cur) ||
          ast.isFunctionExpression(cur) ||
          ast.isObjectLiteralExpression(cur) ||
          ast.isSourceFile(cur) ||
          cur.kind === ast.SyntaxKind.ClassStaticBlockDeclaration
        ) {
          return null;
        }
        if (
          (ast.isMethodDeclaration(cur) ||
            ast.isGetAccessorDeclaration(cur) ||
            ast.isSetAccessorDeclaration(cur) ||
            ast.isPropertyDeclaration(cur)) &&
          cur.modifiers?.some((m) => m.kind === ast.SyntaxKind.StaticKeyword)
        ) {
          return null;
        }
        cur = cur.parent;
      }
      return null;
    };

    const isOwnInProgramClassProperty = async (propAccessNode: TsNode): Promise<boolean> => {
      const enclosingClass = resolveEnclosingClassNode(propAccessNode);
      if (
        !enclosingClass ||
        enclosingClass.modifiers?.some((m) => m.kind === ast.SyntaxKind.DeclareKeyword)
      ) {
        return false;
      }
      const classSf = sourceFileOfNode(enclosingClass);
      const classDisplay = classSf ? toDisplayPath(classSf.fileName) : null;
      if (!classDisplay || !state.programUserFiles.has(classDisplay)) return false;

      const propSym = await checker.getSymbolAtLocation(propAccessNode);
      if (!propSym || propSym.declarations.length !== 1) return false;
      const propDecl = await propSym.declarations[0]!.resolve();
      if (
        !propDecl ||
        !ast.isPropertyDeclaration(propDecl) ||
        propDecl.parent !== enclosingClass ||
        propDecl.modifiers?.some((m) => m.kind === ast.SyntaxKind.StaticKeyword)
      ) {
        return false;
      }
      return true;
    };

    const checkInstanceEscape = async (node: TsNode): Promise<void> => {
      const outer = unwrapOuterParensAndSatisfies(node, ast);
      const parent = outer.parent;
      if (!parent) return;
      // Member access receiver: `inst.foo` or `inst[foo]` (handled by member visitors)
      if (
        (ast.isPropertyAccessExpression(parent) || ast.isElementAccessExpression(parent)) &&
        parent.expression === outer
      ) {
        return;
      }
      // Dead expression statement: `app.get(Texts);` or `void app.get(Texts);`
      if (
        ast.isExpressionStatement(parent) ||
        (ast.isVoidExpression(parent) && parent.parent && ast.isExpressionStatement(parent.parent))
      ) {
        return;
      }
      // Pure truthiness/nullish checks: `if (ctx.tables)`, `ctx.tables ? ... : ...`, `!ctx.tables`,
      // `ctx.tables !== undefined`, `ctx.tables && ...` (left side only).
      const isNullishLit = (expr: TsNode): boolean =>
        expr.kind === ast.SyntaxKind.NullKeyword ||
        (ast.isIdentifier(expr) && expr.text === "undefined");
      if (
        ((ast.isIfStatement(parent) || ast.isWhileStatement(parent) || ast.isDoStatement(parent)) &&
          parent.expression === outer) ||
        (ast.isForStatement(parent) && parent.condition === outer) ||
        (ast.isConditionalExpression(parent) && parent.condition === outer) ||
        (ast.isPrefixUnaryExpression(parent) &&
          parent.operator === ast.SyntaxKind.ExclamationToken) ||
        (ast.isBinaryExpression(parent) &&
          ((parent.operatorToken.kind === ast.SyntaxKind.AmpersandAmpersandToken &&
            parent.left === outer) ||
            ((parent.operatorToken.kind === ast.SyntaxKind.EqualsEqualsToken ||
              parent.operatorToken.kind === ast.SyntaxKind.ExclamationEqualsToken ||
              parent.operatorToken.kind === ast.SyntaxKind.EqualsEqualsEqualsToken ||
              parent.operatorToken.kind === ast.SyntaxKind.ExclamationEqualsEqualsToken) &&
              ((parent.left === outer && isNullishLit(parent.right)) ||
                (parent.right === outer && isNullishLit(parent.left))))))
      ) {
        return;
      }
      // Local `const inst = app.get(Texts)` or `const inst = cond ? app.get(Texts) : undefined`
      let checkParent: TsNode = parent;
      let checkChild: TsNode = outer;
      while (
        ast.isAwaitExpression(checkParent) ||
        ast.isYieldExpression(checkParent) ||
        (ast.isConditionalExpression(checkParent) &&
          (checkParent.whenTrue === checkChild || checkParent.whenFalse === checkChild)) ||
        (ast.isBinaryExpression(checkParent) &&
          (checkParent.operatorToken.kind === ast.SyntaxKind.BarBarToken ||
            checkParent.operatorToken.kind === ast.SyntaxKind.QuestionQuestionToken))
      ) {
        checkChild = unwrapOuterParensAndSatisfies(checkParent, ast);
        if (!checkChild.parent) return;
        checkParent = checkChild.parent;
      }
      if (
        (ast.isPropertyAccessExpression(checkParent) ||
          ast.isElementAccessExpression(checkParent)) &&
        checkParent.expression === checkChild
      ) {
        return;
      }
      const type = await getTypeOfNode(node);
      const hasValidType = Boolean(
        type && !isObviouslyPrimitiveType(type) && !asyncApi.isErrorType(type),
      );
      const initIsI18n = hasValidType && (await isI18nType(checker, type));
      const initIsText = hasValidType && !initIsI18n && (await isTextApiType(checker, type));
      const initIsTables =
        hasValidType && !initIsI18n && !initIsText && (await isTablesServiceType(checker, type));
      const initLoadedTable =
        hasValidType && !initIsI18n && !initIsText && !initIsTables
          ? await resolveLoadedTableName(checker, type, node)
          : null;

      let holderEntries: readonly ServiceScopeEntry[] | null = null;
      let holderSyms: ReadonlySet<TsSymbol> | null = null;
      if (!initIsI18n && !initIsText && !initIsTables && !initLoadedTable) {
        if (hasValidType) {
          const holderInfo = await resolveServiceHolderInfo(checker, type);
          if (holderInfo) {
            holderEntries = holderInfo.entries;
            holderSyms = new Set(holderInfo.syms);
          }
        }
        if (!holderEntries && node.kind === ast.SyntaxKind.ThisKeyword) {
          const enclosingClass = resolveEnclosingClassNode(node);
          if (
            enclosingClass &&
            enclosingClass.name &&
            !enclosingClass.modifiers?.some((m) => m.kind === ast.SyntaxKind.DeclareKeyword) &&
            state.serviceFieldClasses.size > 0
          ) {
            const classSym = await checker.getSymbolAtLocation(enclosingClass.name);
            const entries = classSym ? state.serviceFieldClasses.get(classSym) : undefined;
            if (classSym && entries) {
              holderEntries = entries;
              holderSyms = new Set([classSym]);
            }
          }
        }
        if (!holderEntries || !holderSyms) return;
      }

      const serviceKind: ServiceKind = initIsI18n
        ? "i18n"
        : initIsText
          ? "text"
          : initIsTables
            ? "tables"
            : initLoadedTable
              ? { loadedTable: initLoadedTable }
              : { holderSyms: holderSyms!, holderEntries: holderEntries! };

      if (
        ast.isVariableDeclaration(checkParent) &&
        checkParent.initializer === checkChild &&
        isConstBindingDecl(checkParent)
      ) {
        if (!holderEntries && ast.isObjectBindingPattern(checkParent.name)) return;
        if (ast.isIdentifier(checkParent.name)) {
          // Only exempt `const x = ...` if the declared variable's type is STILL recognized
          // by the call scanner (catches structural projections and widened holder types).
          const varType = await checker.getTypeAtLocation(checkParent.name);
          if (await matchesServiceKind(varType, serviceKind)) return;
          // Projected/widened variable type hides the service from call scanning -> fall through as escape!
        }
      }

      // Allow storing into an own declared `this.<prop>` PropertyDeclaration on an in-program class
      // whose declared type still matches `serviceKind`.
      if (
        ast.isBinaryExpression(checkParent) &&
        checkParent.operatorToken.kind === ast.SyntaxKind.EqualsToken &&
        checkParent.right === checkChild &&
        ast.isPropertyAccessExpression(checkParent.left) &&
        checkParent.left.expression.kind === ast.SyntaxKind.ThisKeyword
      ) {
        const lhsType = await getTypeOfNode(checkParent.left);
        if (
          (await isOwnInProgramClassProperty(checkParent.left)) &&
          (await matchesServiceKind(lhsType, serviceKind))
        ) {
          return;
        }
      }

      if (ast.isCallExpression(checkParent) || ast.isNewExpression(checkParent)) {
        const argIndex = checkParent.arguments?.indexOf(checkChild as TsExpression) ?? -1;
        if (argIndex >= 0) {
          if (
            ast.isCallExpression(checkParent) &&
            (await isLibWeakMapKeyCall(checkParent, argIndex))
          ) {
            return;
          }
          if (await isSafeServiceCallForwarding(checkParent, argIndex, serviceKind)) {
            return;
          }
        }
      }

      if (
        (ast.isShorthandPropertyAssignment(checkParent) && checkParent.name === checkChild) ||
        (ast.isPropertyAssignment(checkParent) && checkParent.initializer === checkChild)
      ) {
        if (await isSafeOptionsBagForwarding(checkParent, serviceKind)) return;
      }

      if (initIsI18n || initIsText) {
        addUnknown(
          "messages",
          "method-escape",
          "i18n/TextApi instance escapes local direct usage",
          node,
        );
      } else if (initIsTables) {
        addUnknown(
          "table-rows",
          "method-escape",
          "Tables service instance escapes local direct usage",
          node,
        );
      } else if (initLoadedTable) {
        addUnknown(
          "table-rows",
          "table-escape",
          `LoadedTable "${initLoadedTable}" instance escapes local direct usage`,
          node,
          initLoadedTable,
        );
      } else if (holderEntries) {
        for (const entry of holderEntries) {
          if (entry.scope === "messages") {
            addUnknown(
              "messages",
              "method-escape",
              "Class instance holding i18n/TextApi service escapes direct usage",
              node,
            );
          } else if (entry.table !== undefined) {
            addUnknown(
              "table-rows",
              "table-escape",
              `Class instance holding LoadedTable "${entry.table}" escapes direct usage`,
              node,
              entry.table,
            );
          } else {
            addUnknown(
              "table-rows",
              "method-escape",
              "Class instance holding Tables service escapes direct usage",
              node,
            );
          }
        }
      }
    };

    for (const callExpr of instanceExprCandidates) {
      checkAborted();
      await checkInstanceEscape(callExpr);
    }

    // Also inspect member expressions (`opts.tables`, `this.tables`, `opts["tables"]`) so class-stored
    // or options-bag services cannot escape undetected.
    const memberInstanceCandidates: TsExpression[] = [];
    for (const member of [...propAccesses, ...elemAccesses]) {
      if (isInTypePosition(member, ast)) continue;
      if (consumedCalleeNodes.has(member) || consumedByIdExprs.has(member)) continue;
      const outer = unwrapOuterParensAndSatisfies(member, ast);
      const parent = outer.parent;
      if (!parent) continue;
      if (
        (ast.isPropertyAccessExpression(parent) || ast.isElementAccessExpression(parent)) &&
        parent.expression === outer
      ) {
        continue;
      }
      if (
        ast.isBinaryExpression(parent) &&
        parent.left === outer &&
        ast.isAssignmentOperator(parent.operatorToken.kind)
      ) {
        continue;
      }
      memberInstanceCandidates.push(member);
    }
    const uncachedMembers = memberInstanceCandidates.filter((m) => !nodeTypeMap.has(m));
    if (uncachedMembers.length > 0) {
      const memberTypes = await checker.getTypeAtLocation(uncachedMembers);
      for (let i = 0; i < uncachedMembers.length; i++) {
        const t = memberTypes[i];
        if (t) nodeTypeMap.set(uncachedMembers[i]!, t);
      }
    }
    for (const member of memberInstanceCandidates) {
      checkAborted();
      await checkInstanceEscape(member);
    }

    const filteredIdentifiers: TsNode[] = [];
    for (const idNode of identifiers) {
      if (isInTypePosition(idNode, ast) || isDeclarationName(idNode, ast)) continue;
      if (consumedCalleeNodes.has(idNode)) continue;
      const outer = unwrapOuterParensAndSatisfies(idNode, ast);
      if (consumedTableRefArgs.has(outer) || consumedTableRefArgs.has(idNode)) continue;
      filteredIdentifiers.push(idNode);
    }

    if (filteredIdentifiers.length > 0) {
      const idSyms = await checker.getSymbolAtLocation(filteredIdentifiers);
      const uniqueRawSyms = new Set<TsSymbol>();
      for (const s of idSyms) {
        if (s) uniqueRawSyms.add(s);
      }
      const targetBySym = new Map<TsSymbol, TsSymbol>();
      await Promise.all(
        [...uniqueRawSyms].map(async (sym) => {
          const target = (await followAlias(checker, sym)) ?? sym;
          targetBySym.set(sym, target);
        }),
      );

      type IdSymKind =
        "setMessage" | "tableIds" | "tableRef" | "instance" | "maybeNarrowed" | "none";
      const symKindByTarget = new Map<TsSymbol, IdSymKind>();
      const targetsNeedingType: TsSymbol[] = [];
      for (const target of new Set(targetBySym.values())) {
        if (await isSetMessageSymbol(checker, target)) {
          symKindByTarget.set(target, "setMessage");
        } else if (state.tableIdsSymbols.has(target)) {
          symKindByTarget.set(target, "tableIds");
        } else if (state.tableRefSymbols.has(target)) {
          symKindByTarget.set(target, "tableRef");
        } else if ((target.flags & asyncApi.SymbolFlags.Class) !== 0) {
          symKindByTarget.set(target, "none");
        } else {
          targetsNeedingType.push(target);
        }
      }
      if (targetsNeedingType.length > 0) {
        const targetTypes = await checker.getTypeOfSymbol(targetsNeedingType);
        await Promise.all(
          targetsNeedingType.map(async (target, idx) => {
            const symType = targetTypes[idx];
            if (!symType || isObviouslyPrimitiveType(symType)) {
              symKindByTarget.set(target, "none");
              return;
            }
            if (
              asyncApi.isErrorType(symType) ||
              (symType.flags &
                (asyncApi.TypeFlags.Any |
                  asyncApi.TypeFlags.Unknown |
                  asyncApi.TypeFlags.TypeParameter)) !==
                0
            ) {
              symKindByTarget.set(target, "maybeNarrowed");
              return;
            }
            if (await isTableRefType(checker, symType)) {
              symKindByTarget.set(target, "tableRef");
              return;
            }
            if (
              (await isI18nType(checker, symType)) ||
              (await isTextApiType(checker, symType)) ||
              (await isTablesServiceType(checker, symType)) ||
              Boolean(await resolveLoadedTableNameFromType(checker, symType)) ||
              Boolean(await resolveServiceHolderInfo(checker, symType))
            ) {
              symKindByTarget.set(target, "instance");
              return;
            }
            if (asyncApi.isUnionType(symType)) {
              const nonNull = await unwrapNullableType(checker, symType);
              if (nonNull && asyncApi.isUnionType(nonNull)) {
                symKindByTarget.set(target, "maybeNarrowed");
                return;
              }
            }
            symKindByTarget.set(target, "none");
          }),
        );
      }

      for (let i = 0; i < filteredIdentifiers.length; i++) {
        checkAborted();
        const idNode = filteredIdentifiers[i]!;
        const sym = idSyms[i];
        if (!sym) continue;
        const target = targetBySym.get(sym) ?? sym;
        const kind = symKindByTarget.get(target) ?? "maybeNarrowed";
        if (kind === "none") continue;

        const outer = unwrapOuterParensAndSatisfies(idNode, ast);
        const outerParent = outer.parent;
        if (
          outerParent &&
          (ast.isExpressionStatement(outerParent) ||
            (ast.isVoidExpression(outerParent) &&
              outerParent.parent &&
              ast.isExpressionStatement(outerParent.parent)))
        ) {
          continue;
        }

        if (kind === "setMessage") {
          if (!(idNode.parent && consumedCalleeNodes.has(idNode.parent))) {
            addUnknown(
              "messages",
              "method-escape",
              "setMessage is unbound or escapes direct invocation",
              idNode,
            );
          }
          continue;
        }

        if (kind === "tableIds") {
          const idsTable = state.tableIdsSymbols.get(target)!;
          addUnknown(
            "table-rows",
            "collection-access",
            `Table ID list for "${idsTable}" is read directly`,
            idNode,
            idsTable,
          );
          continue;
        }

        if (kind === "tableRef") {
          const refTable =
            state.tableRefSymbols.get(target) ??
            (await resolveTableNameFromRefExpr(checker, idNode)) ??
            undefined;
          addUnknown(
            "table-rows",
            "table-escape",
            `Table descriptor${refTable ? ` "${refTable}"` : ""} escapes direct Tables API call`,
            idNode,
            refTable,
          );
          continue;
        }

        if (kind === "maybeNarrowed") {
          const idType = await getTypeOfNode(idNode);
          if (idType && (await isTableRefType(checker, idType))) {
            const table = (await resolveTableNameFromRefExpr(checker, idNode)) ?? undefined;
            addUnknown(
              "table-rows",
              "table-escape",
              `Table descriptor${table ? ` "${table}"` : ""} escapes direct Tables API call`,
              idNode,
              table,
            );
            continue;
          }
        }

        // Check if local `i18n`, `tables`, or `loaded` variable escaped
        await checkInstanceEscape(idNode);
      }
    }

    // 6. Top-level explicit type assertions (`raw as WeaponId`, `raw as MessageKey`, `<WeaponId>raw`)
    const classifyTypeForTarget = async (
      type: TsType | undefined,
    ): Promise<
      { readonly kind: "message" } | { readonly kind: "table-row"; readonly table: string } | null
    > => {
      if (!type || asyncApi.isErrorType(type)) return null;
      const alias = await type.getAliasSymbol();
      if (alias) {
        const table = state.rowIdAliasSymbols.get(alias);
        if (table) return { kind: "table-row", table };
        if (state.messageKeyAliasSymbols.has(alias)) return { kind: "message" };
      }
      if (asyncApi.isIndexType(type)) {
        const target = await type.getTarget();
        const targetSym = await target.getSymbol();
        if (targetSym && state.messageParamsMapSymbols.has(targetSym)) {
          return { kind: "message" };
        }
      }
      if (asyncApi.isUnionType(type)) {
        const members = await type.getTypes();
        if (members) {
          for (const member of members) {
            if ((member.flags & (asyncApi.TypeFlags.Undefined | asyncApi.TypeFlags.Null)) !== 0) {
              continue;
            }
            const sub = await classifyTypeForTarget(member);
            if (sub) return sub;
          }
        }
      }
      return null;
    };

    for (const assertion of assertions) {
      checkAborted();
      let classified:
        | { readonly kind: "message" }
        | { readonly kind: "table-row"; readonly table: string }
        | null = null;
      if (
        (ast.isAsExpression(assertion) || ast.isTypeAssertion(assertion)) &&
        ast.isTypeReferenceNode(assertion.type)
      ) {
        const typeNameSym = await checker.getSymbolAtLocation(assertion.type.typeName);
        if (typeNameSym) {
          const target = (await followAlias(checker, typeNameSym)) ?? typeNameSym;
          const table = state.rowIdAliasSymbols.get(target);
          if (table) classified = { kind: "table-row", table };
          else if (state.messageKeyAliasSymbols.has(target)) classified = { kind: "message" };
        }
      }
      if (!classified) {
        const assertedType = await checker.getTypeAtLocation(assertion);
        classified = await classifyTypeForTarget(assertedType);
      }
      if (!classified) continue;
      if (classified.kind === "message") {
        addUnknown(
          "messages",
          "type-assertion",
          "Explicit type assertion to MessageKey/MessageKeyFor prevents closed coverage",
          assertion,
        );
      } else {
        addUnknown(
          "table-rows",
          "type-assertion",
          `Explicit type assertion to table "${classified.table}" ID prevents closed coverage`,
          assertion,
          classified.table,
        );
      }
    }

    // 7. O(1) pre-screened bare contextual-typed string literals (single-node `getContextualType`)
    const knownAllStrings = new Set<string>(index.knownMessageKeys);
    for (const meta of index.knownTables.values()) {
      for (const id of meta.rowIds) knownAllStrings.add(id);
    }

    if (knownAllStrings.size > 0) {
      const candidateLiterals: TsExpression[] = [];
      for (const lit of bareLiterals) {
        if (!ast.isStringLiteral(lit) && !ast.isNoSubstitutionTemplateLiteral(lit)) continue;
        if (!knownAllStrings.has(lit.text)) continue;
        if (isInTypePosition(lit, ast) || isDeclarationName(lit, ast)) continue;
        const parent = lit.parent;
        if (
          parent &&
          ((ast.isAsExpression(parent) && !isConstTypeNode(parent.type, ast)) ||
            (ast.isTypeAssertion(parent) && !isConstTypeNode(parent.type, ast)))
        ) {
          continue;
        }
        candidateLiterals.push(lit);
      }

      await runWithConcurrency(candidateLiterals, CONTEXTUAL_CONCURRENCY, signal, async (lit) => {
        if (!ast.isStringLiteral(lit) && !ast.isNoSubstitutionTemplateLiteral(lit)) return;
        const ctxType = await checker.getContextualType(lit);
        const classified = await classifyTypeForTarget(ctxType);
        if (!classified) return;
        const { start, end, loc } = locOf(lit);
        if (classified.kind === "message" && index.knownMessageKeys.has(lit.text)) {
          recordSite({ kind: "message", key: lit.text }, "confirmed", display, start, end, loc);
        } else if (
          classified.kind === "table-row" &&
          index.knownTables.get(classified.table)?.rowIds.has(lit.text)
        ) {
          recordSite(
            { kind: "table-row", table: classified.table, key: lit.text },
            "confirmed",
            display,
            start,
            end,
            loc,
          );
        }
      });
    }
  };

  const semanticCheckJobs = semanticTargets.map(({ project, userFileNames }) =>
    project.program.getSemanticDiagnostics(userFileNames).then(
      (diags) => ({ ok: true as const, diags }),
      (error: unknown) => ({ ok: false as const, error }),
    ),
  );

  try {
    await runWithConcurrency(allLoadedUserFiles, CONTEXTUAL_CONCURRENCY, signal, scanFile);
  } catch (error) {
    if (!signal?.aborted) {
      await Promise.all(semanticCheckJobs);
    }
    throw error;
  }

  checkAborted();
  const semanticResults = await Promise.all(semanticCheckJobs);
  for (const res of semanticResults) {
    if (!res.ok) throw res.error;
    const blockingSemantic = res.diags.find(
      (d) =>
        d.category === asyncApi.DiagnosticCategory.Error && BLOCKING_SEMANTIC_CODES.has(d.code),
    );
    if (blockingSemantic) {
      const errDisplay =
        (blockingSemantic.fileName ? toDisplayPath(blockingSemantic.fileName) : null) ?? "project";
      return makeUnavailableSnapshot(
        revision,
        epoch,
        `Unresolved symbol/module in ${errDisplay} (TS${blockingSemantic.code}) blocks reference resolution`,
        index.knownTables,
      );
    }
  }

  // Apply configured `used` globs conservatively as `possible` sites (downgrade if decoded metadata is missing).
  const configLoc: CodeLocation = { file: "takten.json", line: 1, column: 1 };
  if (context?.usedMessageGlobs && context.usedMessageGlobs.length > 0) {
    if (index.knownMessageKeys.size === 0) {
      pushUnknownReason({
        scope: "messages",
        kind: "compiler-error",
        file: "takten.json",
        message: "usedMessageGlobs configured but no decoded message keys are available",
        location: configLoc,
      });
    } else {
      const matchers = context.usedMessageGlobs.map(globToRegExp);
      for (const key of index.knownMessageKeys) {
        if (matchers.some((re) => re.test(key))) {
          recordSite({ kind: "message", key }, "possible", "takten.json", 0, 0, configLoc);
        }
      }
    }
  }
  if (context?.usedTableRowGlobs) {
    for (const [table, patterns] of Object.entries(context.usedTableRowGlobs)) {
      if (patterns.length === 0) continue;
      const meta = ensureTableMeta(index.knownTables, table);
      if (meta.rowIds.size === 0) {
        pushUnknownReason({
          scope: "table-rows",
          table,
          kind: "compiler-error",
          file: "takten.json",
          message: `usedTableRowGlobs configured for "${table}" but no decoded row IDs are available`,
          location: configLoc,
        });
        continue;
      }
      const matchers = patterns.map(globToRegExp);
      for (const id of meta.rowIds) {
        if (matchers.some((re) => re.test(id))) {
          recordSite(
            { kind: "table-row", table, key: id },
            "possible",
            "takten.json",
            0,
            0,
            configLoc,
          );
        }
      }
    }
  }

  // Compute per-scope coverage status
  const hasGlobalUnknown = unknownReasons.some((r) => r.scope === "all");
  const messagesCoverage: CoverageStatus =
    hasGlobalUnknown || unknownReasons.some((r) => r.scope === "messages")
      ? "unknown-code"
      : "complete";

  const hasAllTableRowsUnknown = unknownReasons.some(
    (r) => r.scope === "table-rows" && r.table === undefined,
  );
  const hasAllTableColsUnknown = unknownReasons.some(
    (r) => r.scope === "table-columns" && r.table === undefined,
  );

  // Ensure any table mentioned in sites or unknownReasons is present in `tablesCoverage`.
  for (const site of siteMap.values()) {
    if (site.target.kind === "table-row" || site.target.kind === "table-column") {
      ensureTableMeta(index.knownTables, site.target.table);
    }
  }
  for (const reason of unknownReasons) {
    if (reason.table) ensureTableMeta(index.knownTables, reason.table);
  }

  const tablesCoverage: Record<string, TableCoverage> = {};
  for (const table of [...index.knownTables.keys()].sort()) {
    const rowsUnknown =
      hasGlobalUnknown ||
      hasAllTableRowsUnknown ||
      unknownReasons.some((r) => r.scope === "table-rows" && r.table === table);
    const colsUnknown =
      hasGlobalUnknown ||
      hasAllTableColsUnknown ||
      unknownReasons.some((r) => r.scope === "table-columns" && r.table === table);
    tablesCoverage[table] = {
      rows: rowsUnknown ? "unknown-code" : "complete",
      columns: colsUnknown ? "unknown-code" : "complete",
    };
  }

  const overallStatus: CoverageStatus =
    hasGlobalUnknown ||
    messagesCoverage === "unknown-code" ||
    unknownReasons.length > 0 ||
    Object.values(tablesCoverage).some((c) => c.rows !== "complete" || c.columns !== "complete")
      ? "unknown-code"
      : "complete";

  const sites = [...siteMap.values()].sort(
    (a, b) =>
      a.location.file.localeCompare(b.location.file) ||
      a.startOffset - b.startOffset ||
      targetKeyOf(a.target).localeCompare(targetKeyOf(b.target)),
  );
  unknownReasons.sort(
    (a, b) =>
      a.file.localeCompare(b.file) ||
      (a.location?.line ?? 0) - (b.location?.line ?? 0) ||
      (a.location?.column ?? 0) - (b.location?.column ?? 0) ||
      a.kind.localeCompare(b.kind) ||
      a.message.localeCompare(b.message),
  );
  missingMessageKeys.sort(
    (a, b) =>
      a.location.file.localeCompare(b.location.file) ||
      a.location.line - b.location.line ||
      a.location.column - b.location.column ||
      a.key.localeCompare(b.key),
  );

  return {
    status: overallStatus,
    activity: "idle",
    revision,
    epoch,
    fileHashes,
    messagesCoverage,
    tablesCoverage,
    sites,
    unknownReasons,
    missingMessageKeys,
  };
}

function makeUnavailableSnapshot(
  revision: number,
  epoch: number,
  reason: string,
  knownTables: ReadonlyMap<string, MutableTableMeta>,
): TsCodeRefSnapshot {
  const tablesCoverage: Record<string, TableCoverage> = {};
  for (const table of [...knownTables.keys()].sort()) {
    tablesCoverage[table] = { rows: "unavailable", columns: "unavailable" };
  }
  return {
    status: "unavailable",
    activity: "idle",
    revision,
    epoch,
    fileHashes: {},
    messagesCoverage: "unavailable",
    tablesCoverage,
    sites: [],
    unknownReasons: [],
    missingMessageKeys: [],
    reason,
  };
}

/** Creates an empty status snapshot for `stale` or `unavailable` lifecycle transitions. */
export function makeLifecycleSnapshot(
  status: "stale" | "unavailable",
  revision: number,
  epoch: number,
  knownTableNames: readonly string[],
  reason?: string,
  activity: CodeRefScanActivity = "idle",
): TsCodeRefSnapshot {
  const tablesCoverage: Record<string, TableCoverage> = {};
  for (const table of [...knownTableNames].sort()) {
    tablesCoverage[table] = { rows: status, columns: status };
  }
  return {
    status,
    activity,
    revision,
    epoch,
    fileHashes: {},
    messagesCoverage: status,
    tablesCoverage,
    sites: [],
    unknownReasons: [],
    missingMessageKeys: [],
    ...(reason !== undefined ? { reason } : {}),
  };
}

/** Helper to compute project-relative forward-slash path (used in tests/utilities). */
export function toProjectRelativePath(projectRoot: string, absPath: string): string | null {
  const rel = relative(projectRoot, absPath);
  return rel.startsWith("..") ? null : rel.replaceAll("\\", "/");
}
