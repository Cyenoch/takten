import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, posix, relative } from "node:path";

import { CONTROLLED_TSCONFIG_NAME } from "../../contentMapper/controlledConfig";
import { parseJsonc } from "../../jsonc";
import type { DiskFreshnessResult, TsCodeRefSnapshot } from "../types";
import {
  ALWAYS_SKIPPED_RUNTIME_DIRS,
  DECL_FILE_EXT,
  IGNORED_DIRS,
  JS_FILE_EXT,
  TSCONFIG_FILE_NAME,
  TS_FILE_EXT,
  type ProjectDiskManifest,
} from "./constants";
import { extractRuntimeImportSpecifiers } from "./runtimeJs";
import {
  createTsconfigMatcher,
  discoverDiskSnapshotTsconfigs,
  hashSourceText,
  isInsideDir,
  readEngineJsonHints,
  resolveTsconfigExtendsTarget,
  resolveTsconfigReferenceTarget,
} from "./tsconfig";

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
