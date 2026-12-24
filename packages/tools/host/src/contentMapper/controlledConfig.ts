import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { Effect, Predicate, Schema } from "effect";

import { parseJsonc } from "../jsonc";
import { resolveTsconfigExtendsTarget, resolveTsconfigReferenceTarget } from "../lsp/references";
import { MAX_CODE_FILE_BYTES } from "../pathPolicy";
import { writeIfChanged } from "../writeFile";
import {
  parseStaticTableSchemas,
  type ParseStaticTableSchemasOptions,
  type StaticModuleResolution,
  type StaticTableSchema,
} from "./staticTableSchema";

/**
 * Bare filename required by TS 7.1.1-rc `lsutil.normalizeCustomConfigFileName`:
 * subpaths such as `.takten/tsconfig.lsp.json` or `.takten/tsconfig.engine-lsp.json` are ignored
 * by `tsc --lsp` (verified empirically: `computeConfigFileName` falls back to root `tsconfig.json`).
 */
export const CONTROLLED_TSCONFIG_NAME = "tsconfig.engine-lsp.json";

/**
 * Builds a containment-safe relative TS module resolver rooted at `realRoot` for static
 * `src/tables.ts` schema extraction (never follows symlinks outside `realRoot`).
 */
export function createContainedModuleResolver(
  realRoot: string,
  onResolved?: (resolvedRealPath: string) => void,
): NonNullable<ParseStaticTableSchemasOptions["resolveModule"]> {
  return (specifier: string, fromFilePath: string): StaticModuleResolution | undefined => {
    if (
      specifier.includes("\0") ||
      fromFilePath.includes("\0") ||
      (specifier !== "." &&
        specifier !== ".." &&
        !specifier.startsWith("./") &&
        !specifier.startsWith("../"))
    ) {
      return undefined;
    }
    const base = resolve(dirname(fromFilePath), specifier);
    const candidates: string[] = [];
    if (/\.[cm]?[jt]sx?$/i.test(base)) {
      candidates.push(base);
      if (/\.([cm]?)js$/i.test(base)) {
        candidates.push(base.replace(/\.([cm]?)js$/i, ".$1ts"));
      } else if (/\.jsx$/i.test(base)) {
        candidates.push(base.replace(/\.jsx$/i, ".tsx"));
      }
    } else {
      candidates.push(
        `${base}.ts`,
        `${base}.tsx`,
        `${base}.mts`,
        `${base}.cts`,
        join(base, "index.ts"),
        join(base, "index.tsx"),
        join(base, "index.mts"),
        join(base, "index.cts"),
      );
    }
    for (const cand of candidates) {
      if (!isPathInsideDir(cand, realRoot)) continue;
      let realCand: string;
      let realStat;
      try {
        lstatSync(cand);
        realCand = realpathSync(cand);
        if (!isPathInsideDir(realCand, realRoot)) continue;
        realStat = statSync(realCand);
      } catch {
        continue;
      }
      if (!realStat.isFile() || realStat.size > MAX_CODE_FILE_BYTES) continue;
      try {
        const content = readFileSync(realCand, "utf8");
        onResolved?.(realCand);
        return { resolvedPath: realCand, content };
      } catch {
        continue;
      }
    }
    return undefined;
  };
}

function readBunFmtPrintWidth(realRoot: string): number {
  const bunfigPath = join(realRoot, "bunfig.toml");
  if (!isExistingFile(bunfigPath) || !isPathInsideDir(safeRealpath(bunfigPath), realRoot)) {
    return 80;
  }
  try {
    const raw = readFileSync(bunfigPath, "utf8");
    const parsed: unknown = Bun.TOML.parse(raw);
    if (Predicate.isObject(parsed) && "fmt" in parsed && Predicate.isObject(parsed.fmt)) {
      const width = (parsed.fmt as Record<string, unknown>).printWidth;
      if (typeof width === "number" && Number.isInteger(width) && width >= 40 && width <= 320) {
        return width;
      }
    }
  } catch {
    // Ignore unreadable or malformed bunfig.toml and fall back to default width.
  }
  return 80;
}

function formatJsonValue(
  value: unknown,
  indentLevel: number,
  keyPrefix: string,
  trailingComma: string,
  printWidth: number,
): string {
  const indent = "  ".repeat(indentLevel);
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    const allPrimitives = value.every(
      (item) =>
        item === null ||
        typeof item === "string" ||
        typeof item === "number" ||
        typeof item === "boolean",
    );
    if (allPrimitives) {
      const inline = `[${value.map((item) => JSON.stringify(item)).join(", ")}]`;
      if (indent.length + keyPrefix.length + inline.length + trailingComma.length <= printWidth) {
        return inline;
      }
    }
    const lines = value.map((item, idx) => {
      const itemComma = idx < value.length - 1 ? "," : "";
      const rendered = formatJsonValue(item, indentLevel + 1, "", itemComma, printWidth);
      return `${"  ".repeat(indentLevel + 1)}${rendered}${itemComma}`;
    });
    return `[\n${lines.join("\n")}\n${indent}]`;
  }
  if (Predicate.isObject(value)) {
    const entries = Object.entries(value as Record<string, unknown>).filter(
      ([, v]) => v !== undefined,
    );
    if (entries.length === 0) return "{}";
    const lines = entries.map(([k, v], idx) => {
      const propComma = idx < entries.length - 1 ? "," : "";
      const prefix = `${JSON.stringify(k)}: `;
      const rendered = formatJsonValue(v, indentLevel + 1, prefix, propComma, printWidth);
      return `${"  ".repeat(indentLevel + 1)}${prefix}${rendered}${propComma}`;
    });
    return `{\n${lines.join("\n")}\n${indent}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function formatControlledTsconfigJson(config: Record<string, unknown>, realRoot: string): string {
  const printWidth = readBunFmtPrintWidth(realRoot);
  return `${formatJsonValue(config, 0, "", "", printWidth)}\n`;
}

/** Workspace-contained symlink path that satisfies TS 7.1.1-rc's workspace boundary check. */
export const MAPPER_SYMLINK_REL_PATH = ".takten/node_modules/@takten/content-mapper";

/** Absolute directory of the engine's built-in 4-extension Content Mapper package. */
export const ENGINE_CONTENT_MAPPER_DIR = realpathSync(import.meta.dir);

const SKIPPED_WALK_DIRS = new Set([
  "node_modules",
  "dist",
  ".git",
  "releases",
  ".archived",
  ".agents",
  ".claude",
  ".codex",
  ".cursor",
  ".vscode",
  ".idea",
  ".github",
]);
const TSCONFIG_FILE_PATTERN = /^tsconfig(?:\.[^/]+)?\.json$/;
const TS_IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const RESERVED_IDENTIFIERS = new Set([
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "import",
  "in",
  "instanceof",
  "new",
  "null",
  "return",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "var",
  "void",
  "while",
  "with",
  "yield",
  "let",
  "static",
  "implements",
  "interface",
  "package",
  "private",
  "protected",
  "public",
  "await",
]);

export class ControlledConfigError extends Schema.TaggedError<ControlledConfigError>()(
  "ControlledConfigError",
  {
    projectRoot: Schema.String,
    message: Schema.String,
  },
) {}

export class WarmupBarrierError extends Schema.TaggedError<WarmupBarrierError>()(
  "WarmupBarrierError",
  {
    stage: Schema.Literals(["workspace/configuration", "workspace/symbol"]),
    message: Schema.String,
  },
) {}

export interface ContentMapperViolation {
  readonly configPath: string;
  readonly reason: "third-party-mapper" | "invalid-content-mappers" | "unreadable-config";
  readonly packageRef?: string | undefined;
  readonly detail: string;
}

export type ContentMapperAuditResult =
  | {
      readonly allowed: true;
      readonly auditedConfigs: readonly string[];
    }
  | {
      readonly allowed: false;
      readonly reason: "third-party-mapper" | "unreadable-config";
      readonly violations: readonly ContentMapperViolation[];
      readonly auditedConfigs: readonly string[];
    };

export interface ContentMapperAuditOptions {
  /** Realpaths of mapper package directories permitted to run (defaults to `[ENGINE_CONTENT_MAPPER_DIR]`). */
  readonly allowedMapperDirs?: readonly string[];
}

export function safeRealpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

export function isPathInsideDir(candidate: string, dir: string): boolean {
  const rel = relative(dir, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function isExistingFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function resolveFileCandidate(baseDir: string, spec: string): string | null {
  const normalized = spec.replaceAll("\\", "/");
  const base = resolve(baseDir, normalized);
  const candidates = base.endsWith(".json")
    ? [base]
    : [base, `${base}.json`, join(base, "tsconfig.json")];
  for (const cand of candidates) {
    if (isExistingFile(cand)) return cand;
  }
  return null;
}

function parsePackageSpecifier(spec: string): {
  readonly packageName: string;
  readonly subpath: string;
} | null {
  const normalized = spec.replaceAll("\\", "/");
  if (normalized === "" || normalized.startsWith("/") || normalized.startsWith(".")) {
    return null;
  }
  const parts = normalized.split("/");
  if (normalized.startsWith("@")) {
    if (parts.length < 2 || !parts[0] || !parts[1]) return null;
    return {
      packageName: `${parts[0]}/${parts[1]}`,
      subpath: parts.slice(2).join("/"),
    };
  }
  return {
    packageName: parts[0]!,
    subpath: parts.slice(1).join("/"),
  };
}

interface ExportsExtractResult {
  readonly targets: readonly string[];
  readonly invalid: boolean;
}

/**
 * Recursively collects EVERY target string across ALL branches of a `package.json#exports`
 * value (strings, fallback arrays, and arbitrarily nested condition objects).
 *
 * Fail-closed: marks `invalid: true` if any branch contains an unsupported non-string/non-null
 * value so the auditor cannot miss an unparsed conditional target.
 */
function collectAllExportTargets(entry: unknown): ExportsExtractResult {
  if (typeof entry === "string") {
    return { targets: [entry], invalid: false };
  }
  if (entry === null) {
    return { targets: [], invalid: false };
  }
  if (Array.isArray(entry)) {
    const targets: string[] = [];
    let invalid = false;
    for (const item of entry) {
      const sub = collectAllExportTargets(item);
      targets.push(...sub.targets);
      if (sub.invalid) invalid = true;
    }
    return { targets, invalid };
  }
  if (Predicate.isObject(entry)) {
    const targets: string[] = [];
    let invalid = false;
    for (const value of Object.values(entry as Record<string, unknown>)) {
      const sub = collectAllExportTargets(value);
      targets.push(...sub.targets);
      if (sub.invalid) invalid = true;
    }
    return { targets, invalid };
  }
  return { targets: [], invalid: true };
}

/**
 * Active `package.json#exports` condition set used by TypeScript 7.1.1-rc when resolving
 * `tsconfig` `extends` (verified empirically via `tsc --showConfig`: key order in the JSON object
 * determines precedence among active conditions; `"import"` / `"browser"` / custom keys are skipped).
 */
const TS_EXTENDS_EXPORT_CONDITIONS = new Set(["types", "node", "require", "default"]);

/**
 * Selects the exact target string that TS 7.1.1-rc resolves from a `package.json#exports` value,
 * honoring Node/TS key-order precedence over `TS_EXTENDS_EXPORT_CONDITIONS` and array fallbacks.
 */
function selectActiveExportTarget(entry: unknown): string | null {
  if (typeof entry === "string") return entry;
  if (entry === null) return null;
  if (Array.isArray(entry)) {
    for (const item of entry) {
      const resolved = selectActiveExportTarget(item);
      if (resolved !== null) return resolved;
    }
    return null;
  }
  if (Predicate.isObject(entry)) {
    for (const [condition, value] of Object.entries(entry as Record<string, unknown>)) {
      if (!TS_EXTENDS_EXPORT_CONDITIONS.has(condition)) continue;
      const resolved = selectActiveExportTarget(value);
      if (resolved !== null) return resolved;
    }
  }
  return null;
}

interface MatchedExportsResult {
  readonly matched: boolean;
  readonly activeTarget: string | null;
  readonly targets: readonly string[];
  readonly invalid: boolean;
}

function matchExportsSubpath(exportsField: unknown, subpath: string): MatchedExportsResult {
  if (typeof exportsField === "string") {
    return subpath === ""
      ? { matched: true, activeTarget: exportsField, targets: [exportsField], invalid: false }
      : { matched: false, activeTarget: null, targets: [], invalid: false };
  }
  if (Array.isArray(exportsField)) {
    if (subpath !== "") return { matched: false, activeTarget: null, targets: [], invalid: false };
    const collected = collectAllExportTargets(exportsField);
    return {
      matched: true,
      activeTarget: selectActiveExportTarget(exportsField),
      targets: collected.targets,
      invalid: collected.invalid,
    };
  }
  if (!Predicate.isObject(exportsField)) {
    return { matched: true, activeTarget: null, targets: [], invalid: true };
  }

  const record = exportsField as Record<string, unknown>;
  const keys = Object.keys(record);
  const isSubpathMap = keys.some((k) => k.startsWith("."));
  if (!isSubpathMap) {
    if (subpath !== "") return { matched: false, activeTarget: null, targets: [], invalid: false };
    const collected = collectAllExportTargets(record);
    return {
      matched: true,
      activeTarget: selectActiveExportTarget(record),
      targets: collected.targets,
      invalid: collected.invalid,
    };
  }

  const matchCandidateSubpath = (candidate: string): MatchedExportsResult => {
    if (Object.hasOwn(record, candidate)) {
      const collected = collectAllExportTargets(record[candidate]);
      return {
        matched: true,
        activeTarget: selectActiveExportTarget(record[candidate]),
        targets: [...new Set(collected.targets)],
        invalid: collected.invalid,
      };
    }

    if (candidate === ".") {
      return { matched: false, activeTarget: null, targets: [], invalid: false };
    }

    const wildcardMatches: {
      readonly prefixLen: number;
      readonly suffixLen: number;
      readonly captured: string;
      readonly value: unknown;
    }[] = [];
    for (const [pattern, value] of Object.entries(record)) {
      const starIdx = pattern.indexOf("*");
      if (starIdx === -1 || starIdx !== pattern.lastIndexOf("*")) continue;
      const prefix = pattern.slice(0, starIdx);
      const suffix = pattern.slice(starIdx + 1);
      if (
        candidate.length >= prefix.length + suffix.length &&
        candidate.startsWith(prefix) &&
        candidate.endsWith(suffix)
      ) {
        wildcardMatches.push({
          prefixLen: prefix.length,
          suffixLen: suffix.length,
          captured: candidate.slice(prefix.length, candidate.length - suffix.length),
          value,
        });
      }
    }

    // Node/TS `PATTERN_KEY_COMPARE`: longest prefix before `*` wins, then longest suffix.
    wildcardMatches.sort((a, b) => b.prefixLen - a.prefixLen || b.suffixLen - a.suffixLen);

    const winner = wildcardMatches[0];
    if (winner !== undefined) {
      const selected = selectActiveExportTarget(winner.value);
      const collected = collectAllExportTargets(winner.value);
      return {
        matched: true,
        activeTarget: selected !== null ? selected.replaceAll("*", winner.captured) : null,
        targets: [...new Set(collected.targets.map((t) => t.replaceAll("*", winner.captured)))],
        invalid: collected.invalid,
      };
    }

    return { matched: false, activeTarget: null, targets: [], invalid: false };
  };

  if (subpath === "") {
    return matchCandidateSubpath(".");
  }

  // TS 7.1.1-rc does NOT auto-append `.json` when a package declares `exports`: match only the
  // exact raw subpath (`./${subpath}` -> exact key or most-specific wildcard).
  return matchCandidateSubpath(`./${subpath}`);
}

type ExtendsResolveResult =
  | {
      readonly ok: true;
      /** Exact config path that TS 7.1.1-rc loads for `extends` inheritance. */
      readonly activePath: string;
      /** Union of ALL conditional/fallback target paths that security audit MUST inspect. */
      readonly auditPaths: readonly string[];
    }
  | { readonly ok: false; readonly detail: string };

/**
 * Resolves a tsconfig `extends` target using TypeScript's lookup rules:
 * - Relative/absolute filesystem paths (`./base`, `./base.json`, `./dir` -> `./dir/tsconfig.json`)
 * - Bare package specifiers walking ancestor `node_modules`, auditing ALL conditional branches of
 *   `package.json#exports` while also identifying the exact `activePath` selected by TS 7.1.1-rc,
 *   plus `package.json#tsconfig`, root `tsconfig.json`, and `package.json#main`.
 *
 * Fail-closed: returns `{ ok: false, detail }` on any missing/invalid branch or malformed `package.json`.
 */
function resolveExtendsConfig(currentAbs: string, spec: string): ExtendsResolveResult {
  if (spec.trim() === "") {
    return { ok: false, detail: `Empty extends specifier in ${currentAbs}` };
  }

  if (spec === "." || spec === ".." || /^\.\.?[/\\]/.test(spec) || isAbsolute(spec)) {
    const local = resolveTsconfigExtendsTarget(currentAbs, spec);
    if (local !== null) return { ok: true, activePath: local, auditPaths: [local] };
    return {
      ok: false,
      detail: `Cannot resolve relative tsconfig extends "${spec}" from ${currentAbs}`,
    };
  }

  const parsedSpec = parsePackageSpecifier(spec);
  if (parsedSpec === null) {
    return {
      ok: false,
      detail: `Invalid tsconfig extends specifier "${spec}" in ${currentAbs}`,
    };
  }

  let dir = dirname(currentAbs);
  let sawEncapsulatedExports = false;
  const collectedAuditPaths: string[] = [];
  for (;;) {
    const pkgDir = join(dir, "node_modules", parsedSpec.packageName);
    let pkgDirExists = false;
    try {
      pkgDirExists = statSync(pkgDir).isDirectory();
    } catch {
      pkgDirExists = false;
    }

    if (pkgDirExists) {
      const pkgJsonPath = join(pkgDir, "package.json");
      let pkgJson: Record<string, unknown> | undefined;
      if (isExistingFile(pkgJsonPath)) {
        try {
          const rawPkg = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as unknown;
          if (!Predicate.isObject(rawPkg) || Array.isArray(rawPkg)) {
            return {
              ok: false,
              detail: `Malformed package.json (expected object) at ${pkgJsonPath}`,
            };
          }
          pkgJson = rawPkg as Record<string, unknown>;
        } catch (error) {
          return {
            ok: false,
            detail: `Cannot parse ${pkgJsonPath}: ${error instanceof Error ? error.message : String(error)}`,
          };
        }
      }

      let activePath: string | null = null;
      if (pkgJson?.exports !== undefined) {
        const exported = matchExportsSubpath(pkgJson.exports, parsedSpec.subpath);
        if (exported.invalid) {
          return {
            ok: false,
            detail: `Unsupported conditional package.json#exports entry for "${spec}" in ${pkgJsonPath}`,
          };
        }
        if (exported.matched) {
          if (exported.targets.length === 0) {
            return {
              ok: false,
              detail: `package.json#exports for "${spec}" in ${pkgJsonPath} resolved to no target`,
            };
          }
          for (const target of exported.targets) {
            const resolved = resolveFileCandidate(pkgDir, target);
            if (resolved === null) {
              return {
                ok: false,
                detail: `Resolved package.json#exports branch "${target}" for "${spec}" does not exist in ${pkgDir}`,
              };
            }
            collectedAuditPaths.push(resolved);
          }
          if (exported.activeTarget !== null) {
            activePath = resolveFileCandidate(pkgDir, exported.activeTarget);
          }
        }
        if (activePath === null) {
          // Package declares `exports` but has no active condition matching this subpath (e.g.
          // omitted subpath or inactive-only condition like `{ "browser": "./b.json" }`). Keep
          // any resolved targets in `collectedAuditPaths` for audit, never fabricate `activePath`
          // from an inactive branch, and continue walking ancestor `node_modules` like TS 7.1.1-rc.
          sawEncapsulatedExports = true;
          const parent = dirname(dir);
          if (parent === dir) break;
          dir = parent;
          continue;
        }
      }

      if (parsedSpec.subpath === "") {
        if (typeof pkgJson?.tsconfig === "string") {
          const resolved = resolveFileCandidate(pkgDir, pkgJson.tsconfig);
          if (resolved === null) {
            return {
              ok: false,
              detail: `package.json#tsconfig "${pkgJson.tsconfig}" in ${pkgJsonPath} does not exist`,
            };
          }
          collectedAuditPaths.push(resolved);
          if (activePath === null) activePath = resolved;
        }
        if (activePath !== null) {
          return {
            ok: true,
            activePath,
            auditPaths: [...new Set([...collectedAuditPaths, activePath])],
          };
        }
        const rootTsconfig = join(pkgDir, "tsconfig.json");
        if (isExistingFile(rootTsconfig)) {
          return {
            ok: true,
            activePath: rootTsconfig,
            auditPaths: [...new Set([...collectedAuditPaths, rootTsconfig])],
          };
        }
        if (typeof pkgJson?.main === "string") {
          const resolved = resolveFileCandidate(pkgDir, pkgJson.main);
          if (resolved !== null) {
            return {
              ok: true,
              activePath: resolved,
              auditPaths: [...new Set([...collectedAuditPaths, resolved])],
            };
          }
        }
      } else {
        if (activePath !== null) {
          return {
            ok: true,
            activePath,
            auditPaths: [...new Set([...collectedAuditPaths, activePath])],
          };
        }
        const resolved = resolveFileCandidate(pkgDir, parsedSpec.subpath);
        if (resolved !== null) {
          return {
            ok: true,
            activePath: resolved,
            auditPaths: [...new Set([...collectedAuditPaths, resolved])],
          };
        }
      }
    }

    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  // Secondary fallback via Node module resolution (handles workspace / hoisted package links).
  // Skip when an encountered package encapsulated resolution via `exports` with no active match.
  if (!sawEncapsulatedExports) {
    for (const candidate of [spec, `${spec}.json`]) {
      try {
        const req = createRequire(currentAbs);
        const resolved = req.resolve(candidate);
        if (isExistingFile(resolved)) {
          return {
            ok: true,
            activePath: resolved,
            auditPaths: [...new Set([...collectedAuditPaths, resolved])],
          };
        }
      } catch {
        // Try next candidate.
      }
    }
  }

  return {
    ok: false,
    detail: `Cannot resolve tsconfig extends target "${spec}" from ${currentAbs}`,
  };
}

function resolveMapperPackageDir(configAbs: string, packageRef: string): string | null {
  if (/^\.\.?[/\\]/.test(packageRef) || isAbsolute(packageRef)) {
    const candidate = resolve(dirname(configAbs), packageRef);
    return existsSync(candidate) ? safeRealpath(candidate) : null;
  }
  try {
    const req = createRequire(configAbs);
    const pkgJson = req.resolve(`${packageRef}/package.json`);
    return safeRealpath(dirname(pkgJson));
  } catch {
    return null;
  }
}

interface WorkspaceTsconfigScan {
  readonly configs: string[];
  readonly violations: ContentMapperViolation[];
}

function collectWorkspaceTsconfigs(realRoot: string): WorkspaceTsconfigScan {
  const configs: string[] = [];
  const violations: ContentMapperViolation[] = [];
  const seenDirs = new Set<string>([realRoot]);

  const walk = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      violations.push({
        configPath: dir,
        reason: "unreadable-config",
        detail: `Cannot read workspace directory "${dir}": ${error instanceof Error ? error.message : String(error)}`,
      });
      return;
    }

    for (const entry of entries) {
      if (SKIPPED_WALK_DIRS.has(entry.name)) continue;
      if (dir === realRoot && entry.name === ".takten") continue;
      const isRootControlledConfig = dir === realRoot && entry.name === CONTROLLED_TSCONFIG_NAME;

      const fullPath = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        let resolved: string;
        let st;
        try {
          resolved = realpathSync(fullPath);
          st = statSync(fullPath);
        } catch (error) {
          violations.push({
            configPath: fullPath,
            reason: "unreadable-config",
            detail: `Unreadable or dangling symlink "${fullPath}": ${error instanceof Error ? error.message : String(error)}`,
          });
          continue;
        }
        if (!isPathInsideDir(resolved, realRoot)) {
          violations.push({
            configPath: fullPath,
            reason: "unreadable-config",
            detail: `Symlink "${fullPath}" escapes project root "${realRoot}" -> "${resolved}"`,
          });
          continue;
        }
        if (st.isDirectory()) {
          if (!seenDirs.has(resolved)) {
            seenDirs.add(resolved);
            walk(fullPath);
          }
          continue;
        }
        if (st.isFile() && !isRootControlledConfig && TSCONFIG_FILE_PATTERN.test(entry.name)) {
          configs.push(fullPath);
        }
        continue;
      }

      if (entry.isDirectory()) {
        const resolved = safeRealpath(fullPath);
        if (!seenDirs.has(resolved)) {
          seenDirs.add(resolved);
          walk(fullPath);
        }
        continue;
      }

      if (!entry.isFile()) continue;
      if (isRootControlledConfig) continue;
      if (TSCONFIG_FILE_PATTERN.test(entry.name)) {
        configs.push(fullPath);
      }
    }
  };

  walk(realRoot);

  // Also audit `.takten/tsconfig*.json` explicitly (since `.takten/tsconfig.json` is extended when
  // root `tsconfig.json` is absent) and verify `.takten` itself is never a symlink.
  const dotEngine = join(realRoot, ".takten");
  const dotEngineStat = lstatSync(dotEngine, { throwIfNoEntry: false });
  if (dotEngineStat !== undefined) {
    if (dotEngineStat.isSymbolicLink()) {
      violations.push({
        configPath: dotEngine,
        reason: "unreadable-config",
        detail: `Refusing symlinked ".takten" directory at ${dotEngine}`,
      });
    } else if (!dotEngineStat.isDirectory()) {
      violations.push({
        configPath: dotEngine,
        reason: "unreadable-config",
        detail: `Expected ".takten" to be a directory at ${dotEngine}`,
      });
    } else {
      try {
        for (const entry of readdirSync(dotEngine, { withFileTypes: true })) {
          if (entry.name === CONTROLLED_TSCONFIG_NAME) continue;
          if (!TSCONFIG_FILE_PATTERN.test(entry.name)) continue;
          const fullPath = join(dotEngine, entry.name);
          if (entry.isSymbolicLink()) {
            violations.push({
              configPath: fullPath,
              reason: "unreadable-config",
              detail: `Refusing symlinked generated tsconfig "${fullPath}"`,
            });
            continue;
          }
          if (entry.isFile()) {
            configs.push(fullPath);
          }
        }
      } catch (error) {
        violations.push({
          configPath: dotEngine,
          reason: "unreadable-config",
          detail: `Cannot read ".takten" directory: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
    }
  }

  return { configs: configs.sort(), violations };
}

/**
 * Statically audits every `tsconfig*.json` in `projectRoot` (including `.takten/tsconfig*.json`)
 * and its full recursive `extends` + `references` closure BEFORE enabling `runExternalCode: true`.
 *
 * Strictly fail-closed: any non-whitelisted `contentMappers` entry, unreadable directory, symlink
 * escape, invalid JSON/JSONC, or unresolvable `extends`/`references` edge denies `runExternalCode`.
 */
export function auditTsconfigContentMappers(
  projectRoot: string,
  options?: ContentMapperAuditOptions,
): ContentMapperAuditResult {
  let realRoot: string;
  try {
    realRoot = realpathSync(projectRoot);
    if (!statSync(realRoot).isDirectory()) {
      return {
        allowed: false,
        reason: "unreadable-config",
        violations: [
          {
            configPath: projectRoot,
            reason: "unreadable-config",
            detail: `Project root is not a directory: ${projectRoot}`,
          },
        ],
        auditedConfigs: [],
      };
    }
  } catch (error) {
    return {
      allowed: false,
      reason: "unreadable-config",
      violations: [
        {
          configPath: projectRoot,
          reason: "unreadable-config",
          detail: `Cannot access project root "${projectRoot}": ${error instanceof Error ? error.message : String(error)}`,
        },
      ],
      auditedConfigs: [],
    };
  }

  const allowedDirs = (options?.allowedMapperDirs ?? [ENGINE_CONTENT_MAPPER_DIR]).map(safeRealpath);
  const scan = collectWorkspaceTsconfigs(realRoot);
  const queue = [...scan.configs];
  const visited = new Set<string>();
  const auditedConfigs: string[] = [];
  const violations: ContentMapperViolation[] = [...scan.violations];

  while (queue.length > 0) {
    const current = queue.shift()!;
    let canonical: string;
    try {
      canonical = realpathSync(current);
    } catch (error) {
      violations.push({
        configPath: current,
        reason: "unreadable-config",
        detail: `Cannot resolve tsconfig "${current}": ${error instanceof Error ? error.message : String(error)}`,
      });
      continue;
    }
    if (visited.has(canonical)) continue;
    visited.add(canonical);
    auditedConfigs.push(canonical);

    let parsed: unknown;
    try {
      const raw = readFileSync(canonical, "utf8");
      parsed = parseJsonc(raw);
    } catch (error) {
      violations.push({
        configPath: canonical,
        reason: "unreadable-config",
        detail: `Cannot parse tsconfig: ${error instanceof Error ? error.message : String(error)}`,
      });
      continue;
    }

    if (!Predicate.isObject(parsed) || Array.isArray(parsed)) {
      violations.push({
        configPath: canonical,
        reason: "unreadable-config",
        detail: "tsconfig root must be a JSON object",
      });
      continue;
    }

    const cfg = parsed as {
      readonly extends?: unknown;
      readonly references?: unknown;
      readonly contentMappers?: unknown;
    };

    if (cfg.contentMappers !== undefined) {
      if (!Array.isArray(cfg.contentMappers)) {
        violations.push({
          configPath: canonical,
          reason: "invalid-content-mappers",
          detail: "tsconfig contentMappers must be an array",
        });
      } else {
        for (const entry of cfg.contentMappers) {
          const pkgRef =
            Predicate.isObject(entry) &&
            typeof (entry as { package?: unknown }).package === "string"
              ? (entry as { package: string }).package
              : undefined;
          if (pkgRef === undefined || pkgRef.trim() === "") {
            violations.push({
              configPath: canonical,
              reason: "invalid-content-mappers",
              detail: "contentMappers entry is missing a string package field",
            });
            continue;
          }
          const resolvedDir = resolveMapperPackageDir(canonical, pkgRef);
          const allowed =
            resolvedDir !== null && allowedDirs.some((dir) => isPathInsideDir(resolvedDir, dir));
          if (!allowed) {
            violations.push({
              configPath: canonical,
              reason: "third-party-mapper",
              packageRef: pkgRef,
              detail: `Refusing non-engine contentMapper "${pkgRef}" in ${canonical}`,
            });
          }
        }
      }
    }

    if (cfg.extends !== undefined) {
      let extendsSpecs: string[] | null = null;
      if (typeof cfg.extends === "string") {
        extendsSpecs = [cfg.extends];
      } else if (
        Array.isArray(cfg.extends) &&
        cfg.extends.every((s): s is string => typeof s === "string")
      ) {
        extendsSpecs = cfg.extends;
      } else {
        violations.push({
          configPath: canonical,
          reason: "unreadable-config",
          detail: "tsconfig extends must be a string or string array",
        });
      }
      if (extendsSpecs !== null) {
        for (const spec of extendsSpecs) {
          const resolved = resolveExtendsConfig(canonical, spec);
          if (!resolved.ok) {
            violations.push({
              configPath: canonical,
              reason: "unreadable-config",
              detail: resolved.detail,
            });
          } else {
            queue.push(...resolved.auditPaths);
          }
        }
      }
    }

    if (cfg.references !== undefined) {
      if (!Array.isArray(cfg.references)) {
        violations.push({
          configPath: canonical,
          reason: "unreadable-config",
          detail: "tsconfig references must be an array",
        });
      } else {
        for (const ref of cfg.references) {
          if (!Predicate.isObject(ref) || typeof (ref as { path?: unknown }).path !== "string") {
            violations.push({
              configPath: canonical,
              reason: "unreadable-config",
              detail: "tsconfig references entry must be an object with a string path",
            });
            continue;
          }
          const refPath = (ref as { path: string }).path;
          const target = resolveTsconfigReferenceTarget(canonical, refPath);
          if (target === null) {
            violations.push({
              configPath: canonical,
              reason: "unreadable-config",
              detail: `Cannot resolve tsconfig reference "${refPath}" from ${canonical}`,
            });
          } else {
            queue.push(target);
          }
        }
      }
    }
  }

  if (violations.length === 0) {
    return { allowed: true, auditedConfigs };
  }
  const hasThirdParty = violations.some(
    (v) => v.reason === "third-party-mapper" || v.reason === "invalid-content-mappers",
  );
  return {
    allowed: false,
    reason: hasThirdParty ? "third-party-mapper" : "unreadable-config",
    violations,
    auditedConfigs,
  };
}

// ---------------------------------------------------------------------------
// Path-containment guards (prevent symlink traversal / out-of-project writes)
// ---------------------------------------------------------------------------

function assertSafeDirChain(
  realRoot: string,
  segments: readonly string[],
  createMissing: boolean,
): string {
  let current = realRoot;
  for (const segment of segments) {
    const next = join(current, segment);
    const st = lstatSync(next, { throwIfNoEntry: false });
    if (st === undefined) {
      if (!createMissing) {
        throw new ControlledConfigError({
          projectRoot: realRoot,
          message: `Missing expected directory: ${next}`,
        });
      }
      mkdirSync(next);
    } else if (st.isSymbolicLink()) {
      throw new ControlledConfigError({
        projectRoot: realRoot,
        message: `Refusing to traverse symlink directory at ${next}`,
      });
    } else if (!st.isDirectory()) {
      throw new ControlledConfigError({
        projectRoot: realRoot,
        message: `Expected directory at ${next}`,
      });
    }
    current = next;
  }
  const resolved = realpathSync(current);
  if (!isPathInsideDir(resolved, realRoot)) {
    throw new ControlledConfigError({
      projectRoot: realRoot,
      message: `Resolved directory "${resolved}" escapes project root "${realRoot}"`,
    });
  }
  return current;
}

function assertSafeOutputFile(realRoot: string, relSegments: readonly string[]): string {
  const dirSegments = relSegments.slice(0, -1);
  if (dirSegments.length > 0) {
    assertSafeDirChain(realRoot, dirSegments, true);
  }
  const target = join(realRoot, ...relSegments);
  const st = lstatSync(target, { throwIfNoEntry: false });
  if (st !== undefined) {
    if (st.isSymbolicLink()) {
      throw new ControlledConfigError({
        projectRoot: realRoot,
        message: `Refusing to write through symlink at ${target}`,
      });
    }
    if (!st.isFile()) {
      throw new ControlledConfigError({
        projectRoot: realRoot,
        message: `Refusing to overwrite non-file at ${target}`,
      });
    }
  }
  return target;
}

function ensureMapperSymlink(
  realRoot: string,
  targetDir: string,
  allowedDirs: readonly string[],
): string {
  const parentDir = assertSafeDirChain(realRoot, [".takten", "node_modules", "@takten"], true);
  let expectedTarget: string;
  try {
    expectedTarget = realpathSync(targetDir);
    if (!statSync(expectedTarget).isDirectory()) {
      throw new Error("not a directory");
    }
  } catch (error) {
    throw new ControlledConfigError({
      projectRoot: realRoot,
      message: `Invalid content mapper target directory "${targetDir}": ${error instanceof Error ? error.message : String(error)}`,
    });
  }
  if (!allowedDirs.some((dir) => isPathInsideDir(expectedTarget, dir))) {
    throw new ControlledConfigError({
      projectRoot: realRoot,
      message: `Refusing to link unapproved content mapper target "${expectedTarget}"`,
    });
  }

  const symlinkPath = join(parentDir, "content-mapper");
  const st = lstatSync(symlinkPath, { throwIfNoEntry: false });
  if (st !== undefined) {
    if (!st.isSymbolicLink()) {
      throw new ControlledConfigError({
        projectRoot: realRoot,
        message: `Refusing to overwrite non-symlink at ${symlinkPath}`,
      });
    }
    let existingTarget: string | undefined;
    try {
      existingTarget = realpathSync(resolve(parentDir, readlinkSync(symlinkPath)));
    } catch {
      existingTarget = undefined;
    }
    if (existingTarget === expectedTarget) {
      return symlinkPath;
    }
    unlinkSync(symlinkPath);
  }

  symlinkSync(expectedTarget, symlinkPath, "dir");
  return symlinkPath;
}

// ---------------------------------------------------------------------------
// Inheritance resolution for `compilerOptions.paths`, `include`, & `references`
// ---------------------------------------------------------------------------

interface InheritedTsconfigInfo {
  readonly effectiveBaseUrl?: string | undefined;
  readonly paths: Record<string, string[]>;
  readonly include?: readonly string[] | undefined;
  readonly hasFiles: boolean;
  readonly references?: readonly { readonly path: string }[] | undefined;
}

function rebasePattern(pattern: string, fromDir: string, toDir: string): string {
  if (isAbsolute(pattern) || pattern.startsWith("${configDir}")) {
    return pattern;
  }
  const abs = resolve(fromDir, pattern);
  const rel = relative(toDir, abs).replaceAll("\\", "/");
  if (rel === "" || rel === ".") return ".";
  if (rel === ".." || rel.startsWith("./") || rel.startsWith("../")) return rel;
  return `./${rel}`;
}

function resolveEffectiveTsconfigChain(
  configAbs: string,
  seen: Set<string>,
): {
  readonly baseUrlAbs?: string | undefined;
  readonly paths?: Readonly<Record<string, readonly string[]>> | undefined;
  readonly pathsOwnerDir?: string | undefined;
  readonly include?: readonly string[] | undefined;
  readonly includeOwnerDir?: string | undefined;
  readonly hasFiles: boolean;
} {
  const canonical = safeRealpath(configAbs);
  if (seen.has(canonical) || !isExistingFile(canonical)) {
    return { hasFiles: false };
  }
  seen.add(canonical);

  let parsed: unknown;
  try {
    parsed = parseJsonc(readFileSync(canonical, "utf8"));
  } catch {
    return { hasFiles: false };
  }
  if (!Predicate.isObject(parsed) || Array.isArray(parsed)) {
    return { hasFiles: false };
  }

  const cfg = parsed as {
    readonly extends?: unknown;
    readonly compilerOptions?: unknown;
    readonly include?: unknown;
    readonly files?: unknown;
  };
  const cfgDir = dirname(canonical);

  let mergedBaseUrlAbs: string | undefined;
  let mergedPaths: Readonly<Record<string, readonly string[]>> | undefined;
  let mergedPathsOwnerDir: string | undefined;
  let mergedInclude: readonly string[] | undefined;
  let mergedIncludeOwnerDir: string | undefined;
  let mergedHasFiles = false;

  const extendsSpecs: string[] =
    typeof cfg.extends === "string"
      ? [cfg.extends]
      : Array.isArray(cfg.extends)
        ? cfg.extends.filter((s): s is string => typeof s === "string")
        : [];
  for (const spec of extendsSpecs) {
    const target = resolveExtendsConfig(canonical, spec);
    if (!target.ok) continue;
    const base = resolveEffectiveTsconfigChain(target.activePath, new Set(seen));
    if (base.baseUrlAbs !== undefined) mergedBaseUrlAbs = base.baseUrlAbs;
    if (base.paths !== undefined) {
      mergedPaths = base.paths;
      mergedPathsOwnerDir = base.pathsOwnerDir;
    }
    if (base.include !== undefined) {
      mergedInclude = base.include;
      mergedIncludeOwnerDir = base.includeOwnerDir;
    }
    if (base.hasFiles) mergedHasFiles = true;
  }

  if (Predicate.isObject(cfg.compilerOptions) && !Array.isArray(cfg.compilerOptions)) {
    const co = cfg.compilerOptions as { readonly baseUrl?: unknown; readonly paths?: unknown };
    if (typeof co.baseUrl === "string") {
      mergedBaseUrlAbs = resolve(cfgDir, co.baseUrl);
    }
    if (Predicate.isObject(co.paths) && !Array.isArray(co.paths)) {
      const ownPaths: Record<string, string[]> = {};
      for (const [alias, targets] of Object.entries(co.paths as Record<string, unknown>)) {
        if (Array.isArray(targets) && targets.every((t): t is string => typeof t === "string")) {
          ownPaths[alias] = [...targets];
        }
      }
      mergedPaths = ownPaths;
      mergedPathsOwnerDir = cfgDir;
    }
  }

  if (Array.isArray(cfg.include) && cfg.include.every((s): s is string => typeof s === "string")) {
    mergedInclude = cfg.include;
    mergedIncludeOwnerDir = cfgDir;
  }
  if (Array.isArray(cfg.files)) {
    mergedHasFiles = true;
  }

  return {
    baseUrlAbs: mergedBaseUrlAbs,
    paths: mergedPaths,
    pathsOwnerDir: mergedPathsOwnerDir,
    include: mergedInclude,
    includeOwnerDir: mergedIncludeOwnerDir,
    hasFiles: mergedHasFiles,
  };
}

function readInheritedTsconfigInfo(realRoot: string, baseConfigAbs: string): InheritedTsconfigInfo {
  const chain = resolveEffectiveTsconfigChain(baseConfigAbs, new Set());
  const targetPathsBaseDir = chain.baseUrlAbs ?? realRoot;
  const sourcePathsBaseDir = chain.baseUrlAbs ?? chain.pathsOwnerDir ?? realRoot;

  const paths: Record<string, string[]> = {};
  if (chain.paths !== undefined) {
    for (const [alias, targets] of Object.entries(chain.paths)) {
      paths[alias] = targets.map((t) => rebasePattern(t, sourcePathsBaseDir, targetPathsBaseDir));
    }
  }

  const include =
    chain.include !== undefined
      ? chain.include.map((pat) => rebasePattern(pat, chain.includeOwnerDir ?? realRoot, realRoot))
      : undefined;

  let references: { readonly path: string }[] | undefined;
  if (isExistingFile(baseConfigAbs)) {
    try {
      const parsed = parseJsonc(readFileSync(baseConfigAbs, "utf8")) as {
        readonly references?: unknown;
      };
      if (Array.isArray(parsed?.references)) {
        const baseDir = dirname(safeRealpath(baseConfigAbs));
        const list: { readonly path: string }[] = [];
        for (const ref of parsed.references) {
          if (Predicate.isObject(ref) && typeof (ref as { path?: unknown }).path === "string") {
            list.push({
              path: rebasePattern((ref as { path: string }).path, baseDir, realRoot),
            });
          }
        }
        if (list.length > 0) references = list;
      }
    } catch {
      // Audited already; skip if absent.
    }
  }

  return {
    effectiveBaseUrl: chain.baseUrlAbs,
    paths,
    include,
    hasFiles: chain.hasFiles,
    references,
  };
}

// ---------------------------------------------------------------------------
// Production-aligned `@project/*` thin aggregators (all specifiers JSON-escaped)
// ---------------------------------------------------------------------------

export interface ProjectContentInventory {
  readonly tables: readonly string[];
  readonly messages: readonly string[];
  readonly scenes: readonly string[];
  readonly prefabs: readonly string[];
}

export interface ControlledLspConfigOptions extends ContentMapperAuditOptions {
  /** Directory containing `.csv` tables relative to project root (default `"tables"`). */
  readonly tablesDir?: string;
  /** Directory containing `.messages` catalogs relative to project root (default `"locales"`). */
  readonly localesDir?: string;
  /** Primary locale basename without extension (e.g. `"en"`). Defaults to `"en"` or first sorted `.messages` file. */
  readonly sourceLocale?: string;
  /** Directory containing `.scene` documents relative to project root (default `"scenes"`). */
  readonly scenesDir?: string;
  /** Directory containing `.prefab` documents relative to project root (default `"prefabs"`). */
  readonly prefabsDir?: string;
  /** Override mapper package directory (defaults to `ENGINE_CONTENT_MAPPER_DIR`). */
  readonly mapperPackageDir?: string;
}

export interface ProjectContentLayout {
  readonly tablesDir: string;
  readonly tablesSchemaFile: string;
  readonly localesDir: string;
  readonly sourceLocale: string;
  readonly subpackageTables: ReadonlyMap<string, string>;
  readonly subpackageLocales: Readonly<Record<string, string>>;
}

/**
 * Safely extracts content directory layout, source locale, table schema path, and subpackage
 * assignments from `<projectRoot>/takten.json` without executing any project code.
 */
export function readProjectContentLayout(projectRoot: string): ProjectContentLayout {
  const root = safeRealpath(projectRoot);
  let tablesDir = "tables";
  let tablesSchemaFile = "src/tables.ts";
  let localesDir = "locales";
  let sourceLocale = "en";
  const subpackageTables = new Map<string, string>();
  const subpackageLocales: Record<string, string> = {};

  const configAbs = join(root, "takten.json");
  if (!isExistingFile(configAbs) || !isPathInsideDir(safeRealpath(configAbs), root)) {
    return {
      tablesDir,
      tablesSchemaFile,
      localesDir,
      sourceLocale,
      subpackageTables,
      subpackageLocales,
    };
  }
  try {
    const parsed = parseJsonc(readFileSync(configAbs, "utf8")) as {
      readonly tables?: unknown;
      readonly i18n?: unknown;
      readonly subpackages?: unknown;
    };
    if (typeof parsed?.tables === "string" && parsed.tables.trim().length > 0) {
      tablesSchemaFile = parsed.tables.trim().replaceAll("\\", "/").replace(/^\.\//, "");
    } else if (Predicate.isObject(parsed?.tables) && !Array.isArray(parsed.tables)) {
      const tbl = parsed.tables as { readonly dir?: unknown; readonly schema?: unknown };
      if (typeof tbl.dir === "string" && tbl.dir.trim().length > 0) {
        tablesDir = tbl.dir
          .trim()
          .replaceAll("\\", "/")
          .replace(/^\/+|\/+$/g, "");
      }
      if (typeof tbl.schema === "string" && tbl.schema.trim().length > 0) {
        tablesSchemaFile = tbl.schema.trim().replaceAll("\\", "/").replace(/^\.\//, "");
      }
    }
    if (Predicate.isObject(parsed?.i18n) && !Array.isArray(parsed.i18n)) {
      const i18n = parsed.i18n as { readonly dir?: unknown; readonly source?: unknown };
      if (typeof i18n.dir === "string" && i18n.dir.trim().length > 0) {
        localesDir = i18n.dir
          .trim()
          .replaceAll("\\", "/")
          .replace(/^\/+|\/+$/g, "");
      }
      if (typeof i18n.source === "string" && i18n.source.trim().length > 0) {
        sourceLocale = i18n.source.trim();
      }
    }
    if (Predicate.isObject(parsed?.subpackages) && !Array.isArray(parsed.subpackages)) {
      for (const [subpkg, entry] of Object.entries(parsed.subpackages as Record<string, unknown>)) {
        if (!Predicate.isObject(entry) || Array.isArray(entry)) continue;
        const spec = entry as { readonly tables?: unknown; readonly locales?: unknown };
        if (Array.isArray(spec.tables)) {
          for (const t of spec.tables) {
            if (typeof t === "string" && t.length > 0) subpackageTables.set(t, subpkg);
          }
        }
        if (Array.isArray(spec.locales)) {
          for (const loc of spec.locales) {
            if (typeof loc === "string" && loc.length > 0) subpackageLocales[loc] = subpkg;
          }
        }
      }
    }
  } catch {
    // Malformed takten.json falls back to default layout.
  }

  return {
    tablesDir,
    tablesSchemaFile,
    localesDir,
    sourceLocale,
    subpackageTables,
    subpackageLocales,
  };
}

export type ControlledLspConfigResult =
  | {
      readonly mode: "controlled-mapper";
      readonly customConfigFileName: typeof CONTROLLED_TSCONFIG_NAME;
      readonly configPath: string;
      readonly mapperSymlinkPath: string;
      readonly aggregatorsChanged: boolean;
      readonly changedFiles: readonly {
        readonly file: string;
        readonly kind: "created" | "changed";
      }[];
      readonly contentFiles: ProjectContentInventory;
      readonly audit: Extract<ContentMapperAuditResult, { readonly allowed: true }>;
    }
  | {
      readonly mode: "fallback-disk";
      readonly audit: Extract<ContentMapperAuditResult, { readonly allowed: false }>;
    };

function listFilesWithExt(realRoot: string, relDir: string, ext: string): string[] {
  const baseDir = join(realRoot, relDir);
  if (!existsSync(baseDir)) return [];
  if (!isPathInsideDir(safeRealpath(baseDir), realRoot)) return [];
  const results: string[] = [];
  const walk = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (SKIPPED_WALK_DIRS.has(entry.name) || entry.name === ".takten") continue;
        walk(join(dir, entry.name));
      } else if (entry.isFile() && entry.name.endsWith(ext)) {
        results.push(relative(realRoot, join(dir, entry.name)).replaceAll("\\", "/"));
      }
    }
  };
  walk(baseDir);
  return results.sort();
}

function toPascalCase(name: string): string {
  return name
    .split(/[^A-Za-z0-9]+/)
    .filter((p) => p.length > 0)
    .map((p) => p[0]!.toUpperCase() + p.slice(1))
    .join("");
}

function toUpperSnake(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toUpperCase();
}

function isValidTableIdentifier(name: string): boolean {
  return TS_IDENTIFIER.test(name) && !RESERVED_IDENTIFIERS.has(name);
}

function prefabLogicalName(relPath: string, prefabsDir: string): string {
  const normalizedDir = prefabsDir.replace(/^\/+|\/+$/g, "");
  const prefix = normalizedDir.length > 0 ? `${normalizedDir}/` : "";
  const withoutPrefix =
    prefix.length > 0 && relPath.startsWith(prefix) ? relPath.slice(prefix.length) : relPath;
  return withoutPrefix.endsWith(".prefab")
    ? withoutPrefix.slice(0, -".prefab".length)
    : withoutPrefix;
}

interface EnginePackageAvailability {
  readonly hasEngineTables: boolean;
  readonly hasEngineI18n: boolean;
  readonly hasEngineScene: boolean;
  readonly hasEngineSceneRuntime: boolean;
}

function detectEnginePackages(
  realRoot: string,
  paths: Readonly<Record<string, readonly string[]>>,
): EnginePackageAvailability {
  const hasPkg = (pkg: string) =>
    Object.hasOwn(paths, pkg) || existsSync(join(realRoot, "node_modules", pkg));
  return {
    hasEngineTables: hasPkg("@takten/tables"),
    hasEngineI18n: hasPkg("@takten/i18n"),
    hasEngineScene: hasPkg("@takten/scene"),
    hasEngineSceneRuntime: hasPkg("@takten/scene/runtime") || hasPkg("@takten/scene"),
  };
}

function renderTablesAggregator(
  tables: readonly string[],
  availability: EnginePackageAvailability,
  tableSchemas: ReadonlyMap<string, StaticTableSchema>,
  subpackageTables: ReadonlyMap<string, string>,
): string {
  const imports = tables.map(
    (rel, i) => `import type * as table_${i} from ${JSON.stringify(`../../${rel}`)};`,
  );
  const refHeader = availability.hasEngineTables
    ? [
        'import type { MainCompositeTableRef as __MainCompositeTableRef, MainConstantsTableRef as __MainConstantsTableRef, MainGroupedTableRef as __MainGroupedTableRef, MainTableRef as __MainTableRef, SubpackageCompositeTableRef as __SubpackageCompositeTableRef, SubpackageConstantsTableRef as __SubpackageConstantsTableRef, SubpackageGroupedTableRef as __SubpackageGroupedTableRef, SubpackageTableRef as __SubpackageTableRef } from "@takten/tables";',
      ]
    : [
        "declare const __RowBrand: unique symbol;",
        "interface __MainTableRef<Id extends string | number = string, Row = unknown> {",
        '  readonly kind: "main";',
        "  readonly name: string;",
        "  readonly schemaHash: string;",
        "  readonly ids: readonly Id[];",
        "  readonly [__RowBrand]?: Row;",
        "}",
        "interface __SubpackageTableRef<Id extends string | number = string, Row = unknown> {",
        '  readonly kind: "subpackage";',
        "  readonly name: string;",
        "  readonly path: string;",
        "  readonly subpackage: string;",
        "  readonly schemaHash: string;",
        "  readonly expectedIds: readonly Id[];",
        "  readonly [__RowBrand]?: Row;",
        "}",
        "interface __MainCompositeTableRef<Key = unknown, Row = unknown, KeyInput = Key> {",
        '  readonly kind: "main-composite";',
        "  readonly name: string;",
        "  readonly schemaHash: string;",
        "  readonly keys: readonly Key[];",
        "  readonly [__RowBrand]?: readonly [Row, KeyInput];",
        "}",
        "interface __SubpackageCompositeTableRef<Key = unknown, Row = unknown, KeyInput = Key> {",
        '  readonly kind: "subpackage-composite";',
        "  readonly name: string;",
        "  readonly path: string;",
        "  readonly subpackage: string;",
        "  readonly schemaHash: string;",
        "  readonly expectedKeys: readonly Key[];",
        "  readonly [__RowBrand]?: readonly [Row, KeyInput];",
        "}",
        "interface __MainGroupedTableRef<GroupKey = unknown, Row = unknown> {",
        '  readonly kind: "main-grouped";',
        "  readonly name: string;",
        "  readonly schemaHash: string;",
        "  readonly rowCount: number;",
        "  readonly [__RowBrand]?: readonly [Row, GroupKey];",
        "}",
        "interface __SubpackageGroupedTableRef<GroupKey = unknown, Row = unknown> {",
        '  readonly kind: "subpackage-grouped";',
        "  readonly name: string;",
        "  readonly path: string;",
        "  readonly subpackage: string;",
        "  readonly schemaHash: string;",
        "  readonly rowCount: number;",
        "  readonly [__RowBrand]?: readonly [Row, GroupKey];",
        "}",
        "interface __MainConstantsTableRef<Values extends object = Record<string, unknown>, Row = unknown> {",
        '  readonly kind: "main-constants";',
        "  readonly name: string;",
        "  readonly schemaHash: string;",
        "  readonly ids: readonly (keyof Values & string)[];",
        "  readonly [__RowBrand]?: readonly [Values, Row];",
        "}",
        "interface __SubpackageConstantsTableRef<Values extends object = Record<string, unknown>, Row = unknown> {",
        '  readonly kind: "subpackage-constants";',
        "  readonly name: string;",
        "  readonly path: string;",
        "  readonly subpackage: string;",
        "  readonly schemaHash: string;",
        "  readonly expectedIds: readonly (keyof Values & string)[];",
        "  readonly [__RowBrand]?: readonly [Values, Row];",
        "}",
      ];

  const rowMapEntries: string[] = [];
  const tableExports: string[] = [];
  const seenRowMapKeys = new Set<string>();
  const seenExportNames = new Set<string>();

  for (let i = 0; i < tables.length; i += 1) {
    const rel = tables[i]!;
    const tableName = basename(rel, ".csv");
    if (!seenRowMapKeys.has(tableName)) {
      seenRowMapKeys.add(tableName);
      rowMapEntries.push(`  readonly ${JSON.stringify(tableName)}: table_${i}.RowMap;`);
    }
    if (isValidTableIdentifier(tableName) && !seenExportNames.has(tableName)) {
      seenExportNames.add(tableName);
      const schema = tableSchemas.get(tableName);
      const rawBase =
        schema?.typeName && isValidTableIdentifier(schema.typeName)
          ? schema.typeName
          : toPascalCase(tableName);
      const baseName = isValidTableIdentifier(rawBase)
        ? rawBase
        : rawBase === ""
          ? "_Table"
          : `_${rawBase}`;
      const rawUpper = toUpperSnake(baseName);
      const safeUpper =
        rawUpper === "" ? "_TABLE" : /^[A-Za-z_$]/.test(rawUpper) ? rawUpper : `_${rawUpper}`;
      const idTypeName =
        schema?.idTypeName && isValidTableIdentifier(schema.idTypeName)
          ? schema.idTypeName
          : `${baseName}Id`;
      const keyTypeName =
        schema?.keyTypeName && isValidTableIdentifier(schema.keyTypeName)
          ? schema.keyTypeName
          : `${baseName}Key`;
      const keyInputTypeName =
        schema?.keyInputTypeName && isValidTableIdentifier(schema.keyInputTypeName)
          ? schema.keyInputTypeName
          : `${baseName}KeyInput`;
      const groupKeyTypeName =
        schema?.groupKeyTypeName && isValidTableIdentifier(schema.groupKeyTypeName)
          ? schema.groupKeyTypeName
          : `${baseName}GroupKey`;
      const valuesTypeName =
        schema?.valuesTypeName && isValidTableIdentifier(schema.valuesTypeName)
          ? schema.valuesTypeName
          : `${baseName}Values`;
      const rowTypeName =
        schema?.rowTypeName && isValidTableIdentifier(schema.rowTypeName)
          ? schema.rowTypeName
          : `${baseName}Row`;
      const idsConstName =
        schema?.idsConstName && isValidTableIdentifier(schema.idsConstName)
          ? schema.idsConstName
          : `${safeUpper}_IDS`;
      const keysConstName =
        schema?.keysConstName && isValidTableIdentifier(schema.keysConstName)
          ? schema.keysConstName
          : `${safeUpper}_KEYS`;
      const modeKind = schema?.mode.kind ?? "key";
      const isSubpkg = subpackageTables.has(tableName);

      switch (modeKind) {
        case "compositeKey": {
          if (
            ![keyTypeName, keyInputTypeName, rowTypeName, keysConstName].every(
              isValidTableIdentifier,
            )
          ) {
            break;
          }
          const refType = isSubpkg
            ? `__SubpackageCompositeTableRef<${keyTypeName}, ${rowTypeName}, ${keyInputTypeName}>`
            : `__MainCompositeTableRef<${keyTypeName}, ${rowTypeName}, ${keyInputTypeName}>`;
          tableExports.push(
            `export type ${keyTypeName} = table_${i}.RowKey;`,
            `export type ${keyInputTypeName} = table_${i}.RowKeyInput;`,
            `export type ${rowTypeName} = table_${i}.Row;`,
            `export declare const ${keysConstName}: table_${i}.RowKeyTuple;`,
            `export declare const ${tableName}: ${refType};`,
          );
          break;
        }
        case "groupBy": {
          if (![groupKeyTypeName, rowTypeName].every(isValidTableIdentifier)) {
            break;
          }
          const refType = isSubpkg
            ? `__SubpackageGroupedTableRef<${groupKeyTypeName}, ${rowTypeName}>`
            : `__MainGroupedTableRef<${groupKeyTypeName}, ${rowTypeName}>`;
          tableExports.push(
            `export type ${groupKeyTypeName} = table_${i}.RowGroupKey;`,
            `export type ${rowTypeName} = table_${i}.Row;`,
            `export declare const ${tableName}: ${refType};`,
          );
          break;
        }
        case "constants": {
          if (
            ![valuesTypeName, idTypeName, rowTypeName, idsConstName].every(isValidTableIdentifier)
          ) {
            break;
          }
          const refType = isSubpkg
            ? `__SubpackageConstantsTableRef<${valuesTypeName}, ${rowTypeName}>`
            : `__MainConstantsTableRef<${valuesTypeName}, ${rowTypeName}>`;
          tableExports.push(
            `export type ${valuesTypeName} = table_${i}.Values;`,
            `export type ${idTypeName} = table_${i}.RowId;`,
            `export type ${rowTypeName} = table_${i}.Row;`,
            `export declare const ${idsConstName}: table_${i}.RowIdTuple;`,
            `export declare const ${tableName}: ${refType};`,
          );
          break;
        }
        case "key": {
          if (![idTypeName, rowTypeName, idsConstName].every(isValidTableIdentifier)) {
            break;
          }
          const refType = isSubpkg
            ? `__SubpackageTableRef<${idTypeName}, ${rowTypeName}>`
            : `__MainTableRef<${idTypeName}, ${rowTypeName}>`;
          tableExports.push(
            `export type ${idTypeName} = table_${i}.RowId;`,
            `export type ${rowTypeName} = table_${i}.Row;`,
            `export declare const ${idsConstName}: table_${i}.RowIdTuple;`,
            `export declare const ${tableName}: ${refType};`,
          );
          break;
        }
      }
    }
  }

  return [
    ...imports,
    ...refHeader,
    ...tableExports,
    "export interface TablesRowMap {",
    ...rowMapEntries,
    "}",
    "export declare const tableRows: TablesRowMap;",
    "",
  ].join("\n");
}

function renderMessagesAggregator(
  messages: readonly string[],
  sourceLocale: string,
  availability: EnginePackageAvailability,
): string {
  const primary =
    messages.find((rel) => basename(rel, ".messages") === sourceLocale) ?? messages[0];

  const headerLines = availability.hasEngineI18n
    ? [
        'import type { CompactCatalog as __CompactCatalog, MessageKeyFor as __EngineMessageKeyFor } from "@takten/i18n";',
      ]
    : [
        "type __KeysOfUnion<T> = T extends unknown ? keyof T : never;",
        "type __EngineMessageKeyFor<Map, Params = never> = {",
        "  [K in keyof Map & string]: [Params] extends [never]",
        "    ? [Map[K]] extends [never]",
        "      ? K",
        "      : never",
        "    : [Map[K]] extends [never]",
        "      ? never",
        "      : [Params] extends [Map[K]]",
        "        ? [__KeysOfUnion<Params>] extends [keyof Map[K]]",
        "          ? [keyof Map[K]] extends [keyof Params]",
        "            ? K",
        "            : never",
        "          : never",
        "        : never;",
        "}[keyof Map & string];",
        "type __CompactPart =",
        "  | string",
        "  | readonly [tag: 1, name: string]",
        '  | readonly [tag: 2, name: string, style?: "" | "integer" | "percent"]',
        '  | readonly [tag: 3, name: string, style: "" | "short" | "medium" | "long"]',
        "  | readonly [tag: 4, name: string, branches: readonly (readonly [selector: string, parts: readonly __CompactPart[]])[]]",
        "  | readonly [tag: 5, name: string, branches: readonly (readonly [selector: string, parts: readonly __CompactPart[]])[]];",
        "type __CompactCatalog = Readonly<Record<string, string | readonly __CompactPart[]>>;",
      ];

  const localeNames = [...new Set(messages.map((rel) => basename(rel, ".messages")))].sort();
  const localePathLines = localeNames.map(
    (loc) => `  readonly ${JSON.stringify(loc)}: ${JSON.stringify(`@locale/${loc}.json`)};`,
  );
  const localePathsType =
    localePathLines.length > 0 ? `{\n${localePathLines.join("\n")}\n}` : "Record<string, never>";

  const sourceLines =
    primary === undefined
      ? ["export interface MessageParamsMap {}"]
      : [
          `import type * as source from ${JSON.stringify(`../../${primary}`)};`,
          "export type MessageParamsMap = source.MessageParamsMap;",
        ];

  return [
    ...sourceLines,
    ...headerLines,
    "export type MessageKey = keyof MessageParamsMap;",
    "export type MessageKeyFor<Params = never> = __EngineMessageKeyFor<MessageParamsMap, Params>;",
    "export declare const MESSAGE_KEYS_NO_PARAM: readonly MessageKeyFor<never>[];",
    `export declare const localePaths: ${localePathsType};`,
    "export declare const localeSubpackages: Readonly<Record<string, string>>;",
    "export declare const sourceCatalog: __CompactCatalog;",
    "",
  ].join("\n");
}

function renderPrefabsAggregator(
  prefabs: readonly string[],
  scenes: readonly string[],
  prefabsDir: string,
  availability: EnginePackageAvailability,
): string {
  const documents = [...prefabs, ...scenes];
  const imports = documents.map(
    (rel, i) => `import type * as doc_${i} from ${JSON.stringify(`../../${rel}`)};`,
  );
  const headerLines = availability.hasEngineScene
    ? ['import type { PrefabFiles as __PrefabFiles } from "@takten/scene";']
    : [
        "declare const __prefabShape: unique symbol;",
        "type __PrefabFile<TShape> = string & { readonly [__prefabShape]?: TShape };",
        "type __PrefabFiles<TShapes> = { readonly [K in keyof TShapes]: __PrefabFile<TShapes[K]> };",
      ];

  const resolveHelpers =
    documents.length === 0
      ? []
      : [
          "type __MergeComps<A, B> =",
          "  string extends keyof A",
          "    ? B",
          "    : string extends keyof B",
          "      ? A",
          "      : {",
          "          readonly [K in keyof A | keyof B]: K extends keyof A",
          '            ? K extends "presentation" & keyof B ? A[K] | B[K] : A[K]',
          "            : K extends keyof B",
          "              ? B[K]",
          "              : never;",
          "        };",
          "type __MergeEntities<A, B> = {",
          "  readonly [K in keyof A | keyof B]: K extends keyof A",
          "    ? K extends keyof B",
          "      ? __MergeComps<A[K], B[K]>",
          "      : A[K]",
          "    : K extends keyof B",
          "      ? B[K]",
          "      : never;",
          "};",
          "interface __Layer {",
          "  readonly target: string;",
          "  readonly parent: string;",
          "  readonly addedEntities: unknown;",
          "  readonly addedComps: unknown;",
          "  readonly removedEntities: PropertyKey;",
          "  readonly removedVisual: unknown;",
          "}",
          "type __PrefixEntities<Prefix extends string, Parent extends string, TShape> = {",
          "  readonly [K in keyof TShape as `${Prefix}/${K & string}`]: TShape[K] extends { parent: infer P extends string }",
          "    ? Omit<TShape[K], 'parent'> & { parent: `${Prefix}/${P}` }",
          "    : [Parent] extends [never] ? TShape[K] : TShape[K] & { parent: Parent };",
          "};",
          "type __U2I<U> = (U extends unknown ? (k: U) => void : never) extends (k: infer I) => void ? I : never;",
          "type __LookupRawShape<TTarget extends string, TDepth extends readonly unknown[]> =",
          "  TTarget extends keyof __DocumentDefs ? __ResolveRaw<__DocumentDefs[TTarget], TDepth> : Record<never, never>;",
          'type __RemoveVisual<T, R> = T extends { presentation: infer P } ? Omit<T, "presentation"> & { presentation: Exclude<P, R> } : T;',
          "type __Removed<T, K, Gone, Seen = never> = [Gone] extends [never] ? false : K extends Gone ? true : K extends Seen ? false :",
          "  K extends keyof T ? T[K] extends { parent: infer P } ? __Removed<T, P, Gone, Seen | K> : false : false;",
          "type __Remaining<T, S extends __Layer> = {",
          '  [K in keyof T as __Removed<T, K, S["removedEntities"]> extends true ? never : K]:',
          '    K extends keyof S["removedVisual"] ? __RemoveVisual<T[K], S["removedVisual"][K]> : T[K];',
          "};",
          "type __ApplyLayer<T, S extends __Layer, Base = __Remaining<T, S>> = __MergeEntities<",
          '  __MergeEntities<Base, S["addedEntities"]>, Pick<S["addedComps"], keyof Base & keyof S["addedComps"]>',
          ">;",
          "type __ExpandLayer<Prefix extends string, S, Depth extends readonly unknown[]> =",
          '  S extends __Layer ? __PrefixEntities<Prefix, S["parent"], __ApplyLayer<__LookupRawShape<S["target"], readonly [unknown, ...Depth]>, S>>',
          "    : Record<never, never>;",
          "type __ExpandInstances<TInsts, TDepth extends readonly unknown[]> =",
          "  keyof TInsts extends never",
          "    ? Record<never, never>",
          "    : __U2I<{ readonly [P in keyof TInsts & string]: __ExpandLayer<P, TInsts[P], TDepth> }[keyof TInsts & string]>;",
          "type __ResolveRaw<TDef, TDepth extends readonly unknown[] = readonly []> =",
          '  TDepth["length"] extends 8',
          "    ? Record<never, never>",
          "    : TDef extends {",
          "          readonly own: infer TOwn;",
          "          readonly instances: infer TInsts;",
          "          readonly base: infer TBase;",
          "          readonly fallback: infer TFallback;",
          "        }",
          "      ? [TBase] extends [never]",
          "        ? keyof TInsts extends never",
          "          ? TFallback",
          "          : __MergeEntities<TOwn, __ExpandInstances<TInsts, TDepth>>",
          "        : TBase extends __Layer",
          '          ? __ApplyLayer<__LookupRawShape<TBase["target"], readonly [unknown, ...TDepth]>, TBase>',
          "          : TFallback",
          "      : Record<never, never>;",
          'type __Game<T> = { [K in keyof T as T[K] extends { domain: "presentation" } ? never : K]: T[K] };',
          'type __Parent<T> = T extends { domain: "presentation"; parent: infer P } ? P : never;',
          "type __Visual<T> = Extract<__Parent<T[keyof T]>, keyof T> | keyof {",
          '  [K in keyof T as T[K] extends { domain: "presentation" } ? K : T[K] extends { presentation: infer P } ? [P] extends [never] ? never : K : never]: T[K];',
          "};",
          "type __FinalizeShape<T, Parts = keyof __Game<T> extends never ? T : __Game<T>> = keyof T extends never ? Record<string, never> : {",
          '  readonly [K in keyof Parts]: Omit<Parts[K], "domain" | "parent" | "presentation">;',
          "};",
        ];

  const rawDefs: string[] = [];
  const sceneEntries: string[] = [];
  const visualEntries: string[] = [];
  const seenRawKeys = new Set<string>();
  const shapeEntries: string[] = [];
  const entityEntries: string[] = [];
  const seenNames = new Set<string>();
  for (let i = 0; i < documents.length; i += 1) {
    const rel = documents[i]!;
    const noExt = rel.endsWith(".prefab") ? rel.slice(0, -".prefab".length) : rel;
    const logicalName = prefabLogicalName(rel, prefabsDir);
    const defBody = `{ readonly own: doc_${i}.__OwnEntities; readonly instances: doc_${i}.__PrefabInstances; readonly base: doc_${i}.__BaseSpec; readonly fallback: doc_${i}.__OwnEntities }`;
    const resolved = `__ResolveRaw<__DocumentDefs[${JSON.stringify(noExt)}]>`;
    visualEntries.push(`  ${JSON.stringify(rel)}: __Visual<${resolved}>;`);
    if (i >= prefabs.length) {
      rawDefs.push(`  readonly ${JSON.stringify(rel)}: ${defBody};`);
      sceneEntries.push(`  ${JSON.stringify(rel)}: __SceneLookup<__Game<${resolved}>>;`);
      continue;
    }
    if (!seenRawKeys.has(noExt)) {
      seenRawKeys.add(noExt);
      rawDefs.push(`  readonly ${JSON.stringify(noExt)}: ${defBody};`);
    }
    if (!seenRawKeys.has(logicalName)) {
      seenRawKeys.add(logicalName);
      rawDefs.push(`  readonly ${JSON.stringify(logicalName)}: ${defBody};`);
    }
    if (!seenNames.has(logicalName)) {
      seenNames.add(logicalName);
      shapeEntries.push(`  readonly ${JSON.stringify(logicalName)}: __FinalizeShape<${resolved}>;`);
    }
    entityEntries.push(`  readonly ${JSON.stringify(rel)}: doc_${i}.Entities;`);
  }

  const lookup = availability.hasEngineSceneRuntime
    ? 'type __SceneLookup<Parts> = ReturnType<typeof import("@takten/scene/runtime").sceneEntitiesFor<keyof Parts & string>>;'
    : "type __SceneLookup<Parts> = (instance: unknown) => { readonly layout: string; get(world: unknown, id: keyof Parts): number | undefined; require(world: unknown, id: keyof Parts): number };";

  return [
    ...imports,
    ...headerLines,
    ...resolveHelpers,
    ...(rawDefs.length > 0 ? ["interface __DocumentDefs {", ...rawDefs, "}"] : []),
    ...(scenes.length ? [lookup] : []),
    "export declare const sceneEntities: {",
    ...sceneEntries,
    "};",
    "interface __VisualParts {",
    ...visualEntries,
    "}",
    "export type PresentationParts = { [K in keyof __VisualParts as [__VisualParts[K]] extends [never] ? never : K]: __VisualParts[K] };",
    "export interface PrefabShapes {",
    ...shapeEntries,
    "}",
    "export declare const prefabFiles: __PrefabFiles<PrefabShapes>;",
    "export interface PrefabEntities {",
    ...entityEntries,
    "}",
    "export declare const prefabEntities: PrefabEntities;",
    "",
  ].join("\n");
}

function renderDocumentsAggregator(
  scenes: readonly string[],
  prefabs: readonly string[],
  availability: EnginePackageAvailability,
): string {
  const headerLines = availability.hasEngineSceneRuntime
    ? [
        'import type { NameList as __NameList, SceneData as __SceneData } from "@takten/scene/runtime";',
      ]
    : [
        "type __NameList = readonly string[] | Readonly<Record<string, number>>;",
        "interface __SceneData {",
        "  readonly formatVersion: 1;",
        "  readonly file: string;",
        "  readonly root?: number;",
        "  readonly fields: Readonly<Record<string, Readonly<Record<string, string>>>>;",
        "  readonly entities: readonly unknown[];",
        "}",
      ];

  const allDocFiles = [...scenes, ...prefabs].sort();
  const docKeyUnion =
    allDocFiles.length > 0 ? allDocFiles.map((f) => JSON.stringify(f)).join(" | ") : "string";
  return [
    ...headerLines,
    'export { prefabFiles, sceneEntities, type PrefabShapes, type PresentationParts } from "./prefabs.lsp";',
    `export declare const documents: Readonly<Record<${docKeyUnion}, __SceneData>>;`,
    "export declare const navigation3D: Readonly<Record<string, { readonly digest: string; readonly data: string }>> | undefined;",
    "export declare const names: Readonly<Record<string, __NameList>>;",
    "export declare const playedByCode: readonly { readonly kind: string; readonly path: string }[];",
    "",
  ].join("\n");
}

/**
 * Audits workspace tsconfigs and, when clean, materializes the controlled root `tsconfig.engine-lsp.json`,
 * workspace-local `@takten/content-mapper` symlink, and thin static `.takten/.lsp/*.lsp.ts` aggregators.
 *
 * - Preserves original project `compilerOptions.paths`, `include`, and `references` (overriding
 *   only the 4 `@project/*` content-mapped aliases).
 * - Enforces strict segment-by-segment `lstat` containment before any write, delete, or symlink.
 * - Writes aggregators and `tsconfig.engine-lsp.json` with `writeIfChanged` (zero disk churn on edits).
 */
export function ensureControlledLspConfig(
  projectRoot: string,
  options?: ControlledLspConfigOptions,
): Effect.Effect<ControlledLspConfigResult, ControlledConfigError> {
  return Effect.gen(function* () {
    const realRoot = safeRealpath(projectRoot);
    const mapperDir = safeRealpath(options?.mapperPackageDir ?? ENGINE_CONTENT_MAPPER_DIR);
    const allowedDirs = (options?.allowedMapperDirs ?? [mapperDir]).map(safeRealpath);
    const audit = auditTsconfigContentMappers(realRoot, { allowedMapperDirs: allowedDirs });

    const configPath = join(realRoot, CONTROLLED_TSCONFIG_NAME);
    if (!audit.allowed) {
      // Only remove a regular generated file inside `realRoot`; never follow or unlink symlinks.
      try {
        const st = lstatSync(configPath, { throwIfNoEntry: false });
        if (st?.isFile()) {
          rmSync(configPath, { force: true });
        }
      } catch {
        // Best-effort cleanup of stale generated file.
      }
      return { mode: "fallback-disk" as const, audit };
    }

    const layout = readProjectContentLayout(realRoot);
    const tablesDir = options?.tablesDir ?? layout.tablesDir;
    const localesDir = options?.localesDir ?? layout.localesDir;
    const scenesDir = options?.scenesDir ?? "scenes";
    const prefabsDir = options?.prefabsDir ?? "prefabs";
    const sourceLocale = options?.sourceLocale ?? layout.sourceLocale;

    const contentFiles: ProjectContentInventory = {
      tables: listFilesWithExt(realRoot, tablesDir, ".csv"),
      messages: listFilesWithExt(realRoot, localesDir, ".messages"),
      scenes: listFilesWithExt(realRoot, scenesDir, ".scene"),
      prefabs: listFilesWithExt(realRoot, prefabsDir, ".prefab"),
    };

    const mapperSymlinkPath = yield* Effect.try({
      try: () => ensureMapperSymlink(realRoot, mapperDir, allowedDirs),
      catch: (error) =>
        error instanceof ControlledConfigError
          ? error
          : new ControlledConfigError({
              projectRoot: realRoot,
              message: `Failed to link content mapper: ${error instanceof Error ? error.message : String(error)}`,
            }),
    });

    const hasRootTsconfig = isExistingFile(join(realRoot, "tsconfig.json"));
    const hasDotEngineTsconfig = isExistingFile(join(realRoot, ".takten/tsconfig.json"));
    const baseExtends = hasRootTsconfig
      ? "./tsconfig.json"
      : hasDotEngineTsconfig
        ? "./.takten/tsconfig.json"
        : undefined;
    const baseConfigAbs = hasRootTsconfig
      ? join(realRoot, "tsconfig.json")
      : join(realRoot, ".takten/tsconfig.json");
    const inherited =
      baseExtends !== undefined
        ? readInheritedTsconfigInfo(realRoot, baseConfigAbs)
        : { paths: {}, hasFiles: false };
    const availability = detectEnginePackages(realRoot, inherited.paths);

    // Statically parse `src/tables.ts` (zero execution, contained within `realRoot`) so custom
    // `typeName` declarations match between `.takten/tables.lsp.ts` exports and cross-table `col.ref`.
    let tableSchemas: ReadonlyMap<string, StaticTableSchema> = new Map();
    const tablesSchemaPath = resolve(realRoot, layout.tablesSchemaFile);
    if (
      isPathInsideDir(tablesSchemaPath, realRoot) &&
      isExistingFile(tablesSchemaPath) &&
      isPathInsideDir(safeRealpath(tablesSchemaPath), realRoot)
    ) {
      try {
        const realSchemaPath = safeRealpath(tablesSchemaPath);
        tableSchemas = parseStaticTableSchemas(readFileSync(realSchemaPath, "utf8"), {
          filePath: realSchemaPath,
          resolveModule: createContainedModuleResolver(realRoot),
        });
      } catch {
        tableSchemas = new Map();
      }
    }

    const aggregatorDefs: readonly (readonly [readonly string[], string])[] = [
      [
        [".takten", ".lsp", "tables.lsp.ts"],
        renderTablesAggregator(
          contentFiles.tables,
          availability,
          tableSchemas,
          layout.subpackageTables,
        ),
      ],
      [
        [".takten", ".lsp", "messages.lsp.ts"],
        renderMessagesAggregator(contentFiles.messages, sourceLocale, availability),
      ],
      [
        [".takten", ".lsp", "prefabs.lsp.ts"],
        renderPrefabsAggregator(
          contentFiles.prefabs,
          contentFiles.scenes,
          prefabsDir,
          availability,
        ),
      ],
      [
        [".takten", ".lsp", "documents.lsp.ts"],
        renderDocumentsAggregator(contentFiles.scenes, contentFiles.prefabs, availability),
      ],
    ];

    let aggregatorsChanged = false;
    const changedFiles: { readonly file: string; readonly kind: "created" | "changed" }[] = [];
    for (const [relSegments, contents] of aggregatorDefs) {
      const safePath = yield* Effect.try({
        try: () => assertSafeOutputFile(realRoot, relSegments),
        catch: (error) =>
          error instanceof ControlledConfigError
            ? error
            : new ControlledConfigError({
                projectRoot: realRoot,
                message: `Refusing unsafe output path: ${error instanceof Error ? error.message : String(error)}`,
              }),
      });
      const outcome = yield* Effect.tryPromise({
        try: () => writeIfChanged(safePath, contents),
        catch: (error) =>
          new ControlledConfigError({
            projectRoot: realRoot,
            message: `Failed to write ${safePath}: ${error instanceof Error ? error.message : String(error)}`,
          }),
      });
      if (outcome !== "unchanged") {
        aggregatorsChanged = true;
        changedFiles.push({
          file: relSegments.join("/"),
          kind: outcome === "created" ? "created" : "changed",
        });
      }
    }

    const contentGlobs = [
      `${tablesDir}/**/*.csv`,
      `${localesDir}/**/*.messages`,
      `${scenesDir}/**/*.scene`,
      `${prefabsDir}/**/*.prefab`,
    ];

    const targetPathsBaseDir = inherited.effectiveBaseUrl ?? realRoot;
    const controlledPaths: Record<string, string[]> = {
      ...inherited.paths,
      "@project/tables": [
        rebasePattern(".takten/.lsp/tables.lsp.ts", realRoot, targetPathsBaseDir),
      ],
      "@project/messages": [
        rebasePattern(".takten/.lsp/messages.lsp.ts", realRoot, targetPathsBaseDir),
      ],
      "@project/documents": [
        rebasePattern(".takten/.lsp/documents.lsp.ts", realRoot, targetPathsBaseDir),
      ],
      "@project/prefabs": [
        rebasePattern(".takten/.lsp/prefabs.lsp.ts", realRoot, targetPathsBaseDir),
      ],
    };

    // Preserve TypeScript's implicit default `["**/*"]` (relative to base config dir) when neither
    // `include` nor `files` is declared in the base config inheritance chain.
    const defaultImplicitInclude =
      baseExtends !== undefined
        ? dirname(safeRealpath(baseConfigAbs)) === realRoot
          ? ["**/*"]
          : [rebasePattern("**/*", dirname(safeRealpath(baseConfigAbs)), realRoot)]
        : ["**/*"];
    const baseInclude = inherited.include ?? (inherited.hasFiles ? [] : defaultImplicitInclude);
    const mergedInclude = [...new Set([...baseInclude, ".takten/.lsp/*.lsp.ts", ...contentGlobs])];

    const controlledConfig: Record<string, unknown> = {
      ...(baseExtends !== undefined ? { extends: baseExtends } : {}),
      compilerOptions: {
        paths: controlledPaths,
      },
      contentMappers: [
        {
          package: `./${MAPPER_SYMLINK_REL_PATH}`,
          include: contentGlobs,
        },
      ],
      include: mergedInclude,
      ...(inherited.references !== undefined ? { references: inherited.references } : {}),
    };

    const safeConfigPath = yield* Effect.try({
      try: () => assertSafeOutputFile(realRoot, [CONTROLLED_TSCONFIG_NAME]),
      catch: (error) =>
        error instanceof ControlledConfigError
          ? error
          : new ControlledConfigError({
              projectRoot: realRoot,
              message: `Refusing unsafe config path: ${error instanceof Error ? error.message : String(error)}`,
            }),
    });

    const configOutcome = yield* Effect.tryPromise({
      try: () =>
        writeIfChanged(safeConfigPath, formatControlledTsconfigJson(controlledConfig, realRoot)),
      catch: (error) =>
        new ControlledConfigError({
          projectRoot: realRoot,
          message: `Failed to write ${safeConfigPath}: ${error instanceof Error ? error.message : String(error)}`,
        }),
    });
    if (configOutcome !== "unchanged") {
      changedFiles.push({
        file: CONTROLLED_TSCONFIG_NAME,
        kind: configOutcome === "created" ? "created" : "changed",
      });
    }

    return {
      mode: "controlled-mapper" as const,
      customConfigFileName: CONTROLLED_TSCONFIG_NAME,
      configPath: safeConfigPath,
      mapperSymlinkPath,
      aggregatorsChanged,
      changedFiles,
      contentFiles,
      audit,
    };
  });
}

export interface WarmupCustomConfigOptions {
  /**
   * Resolves only after the LSP server's `workspace/configuration` request has been answered with
   * `customConfigFileName`. Fails if configuration is not confirmed within the caller's deadline.
   */
  readonly awaitConfigurationAnswered: Effect.Effect<void, unknown>;
  /** Sends an LSP request and fails if the server rejects, closes, or times out. */
  readonly sendLspRequest: (method: string, params: unknown) => Effect.Effect<unknown, unknown>;
}

/**
 * Fail-closed warmup barrier for TS 7.1.1-rc's `customConfigFileName` Snapshot `0 -> 1` race:
 *
 * In TS 7.1.1-rc, answering `workspace/configuration` queues `DidChangeCustomConfigFileName`,
 * which only takes effect AFTER the next snapshot clone finishes. This barrier waits for
 * `workspace/configuration` to be answered and then requires a `workspace/symbol` round-trip to
 * succeed before the first `textDocument/didOpen`. If either step fails, it fails explicitly with
 * `WarmupBarrierError` so the caller can abort or fall back to disk mode.
 */
export function warmupCustomConfigSnapshot(
  options: WarmupCustomConfigOptions,
): Effect.Effect<void, WarmupBarrierError> {
  return Effect.gen(function* () {
    yield* options.awaitConfigurationAnswered.pipe(
      Effect.mapError(
        (error) =>
          new WarmupBarrierError({
            stage: "workspace/configuration",
            message: `LSP did not confirm workspace/configuration before warmup: ${error instanceof Error ? error.message : String(error)}`,
          }),
      ),
    );
    yield* options.sendLspRequest("workspace/symbol", { query: "" }).pipe(
      Effect.mapError(
        (error) =>
          new WarmupBarrierError({
            stage: "workspace/symbol",
            message: `LSP warmup workspace/symbol barrier failed: ${error instanceof Error ? error.message : String(error)}`,
          }),
      ),
      Effect.asVoid,
    );
  });
}
