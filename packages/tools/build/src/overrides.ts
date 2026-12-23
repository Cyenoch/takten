import { existsSync, readdirSync, realpathSync, statSync, type Dirent } from "node:fs";
import { join, posix, sep } from "node:path";
import {
  PLATFORM_TARGETS,
  ProblemError,
  problemFile,
  problemsOf,
  type PlatformTarget,
  type Problem,
  type Project,
} from "@takten/tools-host";
import { Effect, Schema } from "effect";

import type { Asset } from "./assets";
import { resolveInsideProject } from "./i18n";
import { listProjectFiles } from "./projectFiles";

export const OVERRIDES_PLUGIN_USE = "@takten/build/overrides";

const nonEmpty = Schema.String.check(Schema.isMinLength(1));

const hasControlChar = (value: string): boolean => {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
};

const assetRelPath = nonEmpty.check(
  Schema.makeFilter((raw) => {
    if (hasControlChar(raw)) return "cannot contain control characters";
    if (raw.includes("\\")) return 'use "/" instead of "\\\\"';
    if (posix.isAbsolute(raw) || /^[A-Za-z]:/.test(raw)) {
      return "must be a path relative to the assets folder";
    }
    const norm = posix.normalize(raw).replace(/\/+$/, "");
    if (norm === "" || norm === "." || norm === ".." || norm.startsWith("../")) {
      return "must stay inside the assets folder";
    }
    return true;
  }),
);

const targetOverrideSchema = Schema.Struct({
  /** Target-specific override directory (relative to project root), e.g. `"assets-wechat"`. */
  dir: Schema.optionalKey(nonEmpty),
  /** Compliance alias map (`rawAssetPath -> compliantAssetPath`), relative to `assetsDir`. */
  aliases: Schema.Record(assetRelPath, assetRelPath).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed({})),
  ),
});

export const OverridesConfigSchema = Schema.Struct({
  web: Schema.optionalKey(targetOverrideSchema),
  wechat: Schema.optionalKey(targetOverrideSchema),
  douyin: Schema.optionalKey(targetOverrideSchema),
  native: Schema.optionalKey(targetOverrideSchema),
});

export type OverridesConfig = Schema.Schema.Type<typeof OverridesConfigSchema>;

export interface ResolvedTargetOverrides {
  readonly dir?: string | undefined;
  readonly absDir?: string | undefined;
  readonly aliases: Readonly<Record<string, string>>;
}

const decodeConfig = Schema.decodeUnknownSync(OverridesConfigSchema);

function normalizeRelAsset(raw: string): string {
  return posix.normalize(raw.replaceAll("\\", "/")).replace(/\/+$/, "");
}

function overrideConfigError(message: string, target?: PlatformTarget): ProblemError {
  return new ProblemError(`[overrides] takten.json: ${message}`, [
    {
      severity: "error",
      code: "overrides",
      ...(target !== undefined && { target }),
      file: "takten.json",
      path: "/plugins",
      message,
    },
  ]);
}

function isAssetsOrAncestor(project: Project, candidateAbs: string): boolean {
  const candLower = candidateAbs.toLowerCase();
  const rootLower = project.root.toLowerCase();
  const assetsLower = project.assetsDir.toLowerCase();
  if (
    candidateAbs === project.root ||
    candidateAbs === project.assetsDir ||
    project.assetsDir.startsWith(`${candidateAbs}${sep}`) ||
    candLower === rootLower ||
    candLower === assetsLower ||
    assetsLower.startsWith(`${candLower}${sep}`)
  ) {
    return true;
  }
  if (existsSync(candidateAbs) && existsSync(project.assetsDir)) {
    try {
      const realCandidate = realpathSync(candidateAbs);
      const realAssets = realpathSync(project.assetsDir);
      const realRoot = realpathSync(project.root);
      if (
        realCandidate === realRoot ||
        realCandidate === realAssets ||
        realAssets.startsWith(`${realCandidate}${sep}`)
      ) {
        return true;
      }
    } catch {
      // Unreadable or dangling path is reported during validation.
    }
  }
  return false;
}

function resolveValidatedOverrideDir(
  project: Project,
  rawDir: string,
  target: PlatformTarget,
): { readonly normDir: string; readonly absDir: string } {
  if (hasControlChar(rawDir)) {
    throw overrideConfigError(
      `override "dir" for target "${target}" cannot contain control characters`,
      target,
    );
  }
  if (rawDir.includes("\\")) {
    throw overrideConfigError(
      `override "dir" "${rawDir}" for target "${target}" must use "/" instead of "\\"`,
      target,
    );
  }
  const trimmed = rawDir.trim();
  if (posix.isAbsolute(trimmed) || /^[A-Za-z]:/.test(trimmed)) {
    throw overrideConfigError(
      `override "dir" "${rawDir}" for target "${target}" must be relative to the project root`,
      target,
    );
  }
  const normDir = posix.normalize(trimmed).replace(/\/+$/, "");
  if (normDir === "" || normDir === "." || normDir === ".." || normDir.startsWith("../")) {
    throw overrideConfigError(
      `override "dir" "${rawDir}" for target "${target}" cannot be the project root or escape the project folder`,
      target,
    );
  }
  let absDir: string;
  try {
    absDir = resolveInsideProject(project, normDir, "overrides");
  } catch (error) {
    const found = problemsOf(error);
    if (found.length > 0) {
      throw new ProblemError(
        error instanceof Error ? error.message : String(error),
        found.map((p) => ({ ...p, code: "overrides", target })),
      );
    }
    throw error;
  }
  if (isAssetsOrAncestor(project, absDir)) {
    throw overrideConfigError(
      `override "dir" "${rawDir}" for target "${target}" cannot be the project root, the base assets directory, or a parent of "${problemFile(project, project.assetsDir)}"`,
      target,
    );
  }
  return { normDir, absDir };
}

/** Parses and merges `@takten/build/overrides` blocks for all targets on `project`. */
export function resolveAllTargetOverrides(
  project: Project,
): Readonly<Partial<Record<PlatformTarget, ResolvedTargetOverrides>>> {
  const blocks = project.config.plugins.filter((entry) => entry.use === OVERRIDES_PLUGIN_USE);
  if (blocks.length === 0) return {};

  const merged: Partial<
    Record<
      PlatformTarget,
      { dir?: string | undefined; absDir?: string | undefined; aliases: Record<string, string> }
    >
  > = {};

  for (const block of blocks) {
    let parsed: OverridesConfig;
    try {
      parsed = decodeConfig(block.config);
    } catch (cause) {
      throw overrideConfigError(cause instanceof Error ? cause.message : String(cause));
    }
    for (const target of PLATFORM_TARGETS) {
      const cfg = parsed[target];
      if (!cfg) continue;
      const slot = merged[target] ?? { aliases: {} };
      if (cfg.dir !== undefined) {
        if (slot.dir !== undefined) {
          throw overrideConfigError(`duplicate override "dir" for target "${target}"`, target);
        }
        const { normDir, absDir } = resolveValidatedOverrideDir(project, cfg.dir, target);
        slot.dir = normDir;
        slot.absDir = absDir;
      }
      for (const [rawFrom, rawTo] of Object.entries(cfg.aliases)) {
        const from = normalizeRelAsset(rawFrom);
        const to = normalizeRelAsset(rawTo);
        if (Object.hasOwn(slot.aliases, from)) {
          throw overrideConfigError(
            `duplicate compliance alias "${from}" for target "${target}"`,
            target,
          );
        }
        slot.aliases[from] = to;
      }
      merged[target] = slot;
    }
  }

  const out: Partial<Record<PlatformTarget, ResolvedTargetOverrides>> = {};
  for (const target of PLATFORM_TARGETS) {
    const slot = merged[target];
    if (!slot) continue;
    out[target] = {
      ...(slot.dir !== undefined && {
        dir: slot.dir,
        absDir: slot.absDir,
      }),
      aliases: slot.aliases,
    };
  }
  return out;
}

/**
 * Validated override directories (resolved + realpath when existing) that must never be scanned as base assets.
 * Never returns `project.root`, `project.assetsDir`, or any ancestor of `project.assetsDir`, so malformed configs
 * cannot wipe `scanAssets(project)` before build/audit checks report the error.
 */
export function overrideExcludedDirs(project: Project): readonly string[] {
  let all: Readonly<Partial<Record<PlatformTarget, ResolvedTargetOverrides>>>;
  try {
    all = resolveAllTargetOverrides(project);
  } catch {
    return [];
  }
  const dirs = new Set<string>();
  for (const cfg of Object.values(all)) {
    if (!cfg?.absDir || isAssetsOrAncestor(project, cfg.absDir)) continue;
    dirs.add(cfg.absDir);
    if (existsSync(cfg.absDir)) {
      try {
        const realDir = realpathSync(cfg.absDir);
        if (!isAssetsOrAncestor(project, realDir)) dirs.add(realDir);
      } catch {
        // Unreadable or broken symlink; handled during validation.
      }
    }
  }
  return [...dirs];
}

export function isInsideAnyDir(candidate: string, dirs: readonly string[]): boolean {
  return dirs.some((dir) => candidate === dir || candidate.startsWith(`${dir}${sep}`));
}

/** Override directories supply replacement asset bytes, never additional project documents. */
export function listDocumentInputs(
  project: Project,
  suffix?: RegExp,
  onUnreadable?: (problems: readonly Problem[]) => void,
): string[] {
  const dirs = overrideExcludedDirs(project);
  return listProjectFiles(project.root, suffix, onUnreadable).filter(
    (file) => !isInsideAnyDir(join(project.root, file), dirs),
  );
}

function scanOverrideFiles(
  project: Project,
  absDir: string,
  target: PlatformTarget,
): { readonly files: Map<string, string>; readonly problems: Problem[] } {
  const files = new Map<string, string>();
  const problems: Problem[] = [];
  const visit = (folder: string) => {
    let entries: Dirent[];
    try {
      entries = readdirSync(join(absDir, folder), { withFileTypes: true });
    } catch (cause) {
      problems.push({
        severity: "error",
        code: "overrides",
        target,
        file: problemFile(project, join(absDir, folder)),
        message: `cannot read override directory: ${cause instanceof Error ? cause.message : String(cause)}`,
      });
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const rel = folder + entry.name;
      const abs = join(absDir, rel);
      if (entry.isSymbolicLink()) {
        problems.push({
          severity: "error",
          code: "overrides",
          target,
          file: problemFile(project, abs),
          message: `override file "${problemFile(project, abs)}" cannot be a symlink`,
        });
        continue;
      }
      if (entry.isDirectory()) {
        visit(`${rel}/`);
      } else if (entry.isFile()) {
        files.set(rel, abs);
      }
    }
  };
  visit("");
  return { files, problems };
}

/**
 * Validates override directories (no missing dir, no root/assets overlap, no symlinks, no orphan override files)
 * and compliance alias mappings (no duplicate/self/chained aliases, source and target must exist in base assets).
 */
export function validateTargetOverrides(
  project: Project,
  baseAssetPaths: ReadonlySet<string>,
  onlyTarget?: PlatformTarget,
): Problem[] {
  let all: Readonly<Partial<Record<PlatformTarget, ResolvedTargetOverrides>>>;
  try {
    all = resolveAllTargetOverrides(project);
  } catch (error) {
    const found = problemsOf(error);
    if (found.length > 0) {
      return found.filter(
        (p) => onlyTarget === undefined || p.target === undefined || p.target === onlyTarget,
      );
    }
    throw error;
  }

  const problems: Problem[] = [];
  const targets = onlyTarget ? [onlyTarget] : PLATFORM_TARGETS;

  for (const target of targets) {
    const cfg = all[target];
    if (!cfg) continue;

    if (cfg.dir !== undefined) {
      try {
        const absDir = cfg.absDir ?? resolveInsideProject(project, cfg.dir, "overrides");
        if (!existsSync(absDir) || !statSync(absDir).isDirectory()) {
          problems.push({
            severity: "error",
            code: "overrides",
            target,
            file: "takten.json",
            path: "/plugins",
            message: `override directory "${cfg.dir}" for target "${target}" does not exist`,
          });
        } else {
          const { files, problems: scanProblems } = scanOverrideFiles(project, absDir, target);
          problems.push(...scanProblems);
          for (const [rel, absFile] of [...files].sort(([a], [b]) =>
            a < b ? -1 : a > b ? 1 : 0,
          )) {
            if (!baseAssetPaths.has(rel)) {
              const relInProject = problemFile(project, absFile);
              problems.push({
                severity: "error",
                code: "overrides",
                target,
                file: relInProject,
                message: `orphan override "${relInProject}": "${rel}" does not exist in ${problemFile(project, project.assetsDir)}`,
              });
            }
          }
        }
      } catch (error) {
        const found = problemsOf(error);
        if (found.length > 0) {
          problems.push(...found.map((p) => ({ ...p, code: "overrides", target })));
        } else {
          throw error;
        }
      }
    }

    const { aliases } = cfg;
    for (const [from, to] of Object.entries(aliases).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    )) {
      if (from === to) {
        problems.push({
          severity: "error",
          code: "overrides",
          target,
          file: "takten.json",
          path: "/plugins",
          message: `compliance alias "${from}" -> "${to}" for target "${target}" maps an asset to itself`,
        });
        continue;
      }
      if (Object.hasOwn(aliases, to)) {
        problems.push({
          severity: "error",
          code: "overrides",
          target,
          file: "takten.json",
          path: "/plugins",
          message: `chained compliance alias "${from}" -> "${to}" -> "${aliases[to]}" for target "${target}"; point "${from}" directly at the final asset`,
        });
      }
      if (!baseAssetPaths.has(from)) {
        problems.push({
          severity: "error",
          code: "overrides",
          target,
          file: "takten.json",
          path: "/plugins",
          message: `compliance alias source "${from}" for target "${target}" does not exist in ${problemFile(project, project.assetsDir)}`,
        });
      }
      if (!baseAssetPaths.has(to)) {
        problems.push({
          severity: "error",
          code: "overrides",
          target,
          file: "takten.json",
          path: "/plugins",
          message: `compliance alias target "${to}" (mapped from "${from}" for target "${target}") does not exist in ${problemFile(project, project.assetsDir)}`,
        });
      }
    }
  }

  return problems;
}

/**
 * Resolves each base asset for `target` using priority:
 * `<overrideDir>/<path>` > `aliases[path]` > `<assetsDir>/<path>`.
 */
export function resolveAssetsForTarget(
  project: Project,
  target: PlatformTarget,
  baseAssets: readonly Asset[],
): Asset[] {
  const cfg = resolveAllTargetOverrides(project)[target];
  if (!cfg) return [...baseAssets];

  let overrideFiles = new Map<string, string>();
  if (cfg.dir !== undefined) {
    const absDir = cfg.absDir ?? resolveInsideProject(project, cfg.dir, "overrides");
    if (existsSync(absDir) && statSync(absDir).isDirectory()) {
      overrideFiles = scanOverrideFiles(project, absDir, target).files;
    }
  }

  const baseByPath = new Map(baseAssets.map((asset) => [asset.path, asset.file]));
  return baseAssets.map((asset) => {
    const direct = overrideFiles.get(asset.path);
    if (direct !== undefined) {
      return { path: asset.path, file: direct, bytes: Bun.file(direct).size };
    }
    const aliasTarget = cfg.aliases[asset.path];
    if (aliasTarget !== undefined) {
      const targetFile = overrideFiles.get(aliasTarget) ?? baseByPath.get(aliasTarget);
      if (targetFile !== undefined) {
        return { path: asset.path, file: targetFile, bytes: Bun.file(targetFile).size };
      }
    }
    return asset;
  });
}

/** Base asset paths that serve as active compliance alias targets for referred source assets. */
export function referredAliasTargets(
  project: Project,
  isPathReferred: (assetPath: string) => boolean,
): ReadonlySet<string> {
  let all: Readonly<Partial<Record<PlatformTarget, ResolvedTargetOverrides>>>;
  try {
    all = resolveAllTargetOverrides(project);
  } catch {
    return new Set();
  }
  const used = new Set<string>();
  for (const cfg of Object.values(all)) {
    if (!cfg) continue;
    for (const [from, to] of Object.entries(cfg.aliases)) {
      if (isPathReferred(from)) used.add(to);
    }
  }
  return used;
}
