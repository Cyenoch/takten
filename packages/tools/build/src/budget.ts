import { join } from "node:path";
import { miniGameConfig, problemFile, type MiniGameTarget, type Project } from "@takten/tools-host";

import { scanAssets } from "./assets";
import { resolveCodeSubpackages } from "./subpackages";

export interface OutputFile {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
  /** The asset it was made from. */
  readonly asset?: string;
}

const LISTED_FILES = 15;

export function formatBytes(bytes: number): string {
  return `${bytes.toLocaleString("en-US")} B`;
}

export function totalBytes(files: readonly OutputFile[]): number {
  return files.reduce((sum, file) => sum + file.bytes, 0);
}

/** One line per file, largest first. */
export function formatBreakdown(files: readonly OutputFile[]): string {
  const sorted = [...files].sort((a, b) => b.bytes - a.bytes || (a.path < b.path ? -1 : 1));
  const lines = sorted.slice(0, LISTED_FILES).map((f) => `  ${formatBytes(f.bytes)}  ${f.path}`);
  const rest = sorted.slice(LISTED_FILES);
  if (rest.length > 0)
    lines.push(`  ${formatBytes(totalBytes(rest))}  in ${rest.length} more files`);
  return lines.join("\n");
}

const subpackageOf = ({ path }: OutputFile): string | null =>
  /^subpackages\/([^/]+)\//.exec(path)?.[1] ?? null;

export const mainPackage = (files: readonly OutputFile[]): OutputFile[] =>
  files.filter((file) => subpackageOf(file) === null);

/** The total, followed by the size of each package if there is more than one. */
export function formatPackages(files: readonly OutputFile[]): string {
  const names = new Set(files.map(subpackageOf));
  const total = formatBytes(totalBytes(files));
  if (names.size === 1) return total;
  const sizes = [...names].map((name) => {
    const own = files.filter((file) => subpackageOf(file) === name);
    return `${name ?? "main"} ${formatBytes(totalBytes(own))}`;
  });
  return `${total} (${sizes.join(", ")})`;
}

export type Package = "main" | "total" | (string & {});
type CorePackage = "main" | "total";
type Sizes = Readonly<Record<CorePackage, number>>;

/** The documents do not say what they mean by "M". This is the larger reading, so that no build the host takes fails. */
const MIB = 1024 * 1024;

/** Read in December 2026. Only the tool that uploads a game has the final word. */
const LIMITS: Readonly<Record<MiniGameTarget, Sizes & { readonly source: string }>> = {
  wechat: {
    main: 4 * MIB,
    total: 30 * MIB,
    source:
      "https://developers.weixin.qq.com/minigame/dev/guide/base-ability/subPackage/useSubPackage.html",
  },
  douyin: {
    main: 4 * MIB,
    total: 20 * MIB,
    source:
      "https://developer.open-douyin.com/docs/resource/zh-CN/mini-game/develop/guide/dev-guide/bytedance-mini-game",
  },
};

function limitsOf(project: Project, target: MiniGameTarget, hasCodeSubpackages: boolean): Sizes {
  const { limits } = miniGameConfig(project, target);
  const total = limits.total ?? LIMITS[target].total;
  // Douyin limits the main package only for games that have others.
  const alone =
    target === "douyin" &&
    !hasCodeSubpackages &&
    Object.values(project.config.subpackages).every((subpackage) => subpackage.remote);
  return { main: limits.main ?? (alone ? total : LIMITS[target].main), total };
}

export interface PackageSize {
  readonly package: Package;
  readonly files: readonly OutputFile[];
  readonly used: number;
  /** The project's own target, from `budgets` (undefined for local subpackages without a configured budget). */
  readonly budget?: number | undefined;
  /** The host's or configured per-subpackage limit. */
  readonly limit: number;
}

/** The main package, each local subpackage, and all of them together, next to configured budgets and limits. */
export function packageSizes(
  project: Project,
  target: MiniGameTarget,
  files: readonly OutputFile[],
): PackageSize[] {
  const { budgets } = miniGameConfig(project, target);
  const subCfg = resolveCodeSubpackages(project);
  const limits = limitsOf(project, target, Object.keys(subCfg.entries).length > 0);
  const localNames = [
    ...new Set([
      ...Object.entries(project.config.subpackages)
        .filter(([, cfg]) => !cfg.remote)
        .map(([name]) => name),
      ...Object.keys(subCfg.entries),
      ...files.flatMap((file) => {
        const name = subpackageOf(file);
        return name === null ? [] : [name];
      }),
    ]),
  ].sort();

  const mainFiles = mainPackage(files);
  const subSizes: PackageSize[] = localNames.map((name) => {
    const ownFiles = files.filter((file) => subpackageOf(file) === name);
    const subBudget = subCfg.budgets[name];
    return {
      package: name,
      files: ownFiles,
      used: totalBytes(ownFiles),
      ...(subBudget !== undefined && { budget: subBudget }),
      limit: subCfg.limits[name] ?? limits.total,
    };
  });

  return [
    {
      package: "main",
      files: mainFiles,
      used: totalBytes(mainFiles),
      budget: budgets.main,
      limit: limits.main,
    },
    ...subSizes,
    {
      package: "total",
      files,
      used: totalBytes(files),
      budget: budgets.total,
      limit: limits.total,
    },
  ];
}

const compare = (used: number, allowed: number): string =>
  `${formatBytes(allowed)}, ${formatBytes(Math.abs(allowed - used))} ${used > allowed ? "over" : "left"}`;

/** E.g. `main package 5,000 B (budget 4,000 B, 1,000 B over; wechat limit 9,000 B, 4,000 B left)`. */
export function formatPackageSize(size: PackageSize, target: MiniGameTarget): string {
  const { used, budget, limit } = size;
  const what =
    size.package === "main"
      ? "main package"
      : size.package === "total"
        ? "all packages"
        : `subpackage "${size.package}"`;
  if (budget === undefined) {
    return `${what} ${formatBytes(used)} (${target} limit ${compare(used, limit)})`;
  }
  return `${what} ${formatBytes(used)} (budget ${compare(used, budget)}; ${target} limit ${compare(used, limit)})`;
}

/**
 * Over the host's limit is an error and over the project's own budget a warning, each with the largest files. `file` is
 * the largest asset.
 */
export function sizeProblems(
  project: Project,
  target: MiniGameTarget,
  files: readonly OutputFile[],
) {
  const subCfg = resolveCodeSubpackages(project);
  // Others are generated, e.g. atlas pages.
  const scanned = new Set(scanAssets(project).map(({ path }) => path));
  return packageSizes(project, target, files).flatMap((size) => {
    const isCore = size.package === "main" || size.package === "total";
    const hasLimit = isCore || Object.hasOwn(subCfg.limits, size.package);
    const hasBudget = size.budget !== undefined;
    const isError = hasLimit && size.used > size.limit;
    const isWarning = !isError && hasBudget && size.used > size.budget!;
    if (!isError && !isWarning) return [];
    const reason = isError
      ? isCore
        ? `${target} does not accept this: ${LIMITS[target].source}`
        : "more than the subpackage limit in @takten/build/subpackages"
      : isCore
        ? `more than the project wants, see targets.${target}.budgets`
        : "more than the project wants, see @takten/build/subpackages budgets";
    const [largest] = size.files
      .filter(({ asset }) => asset !== undefined && scanned.has(asset))
      .sort((a, b) => b.bytes - a.bytes);
    return [
      {
        severity: isError ? ("error" as const) : ("warning" as const),
        ...(largest?.asset === undefined
          ? {}
          : { file: problemFile(project, join(project.assetsDir, largest.asset)) }),
        message: `${formatPackageSize(size, target)}: ${reason}\n${formatBreakdown(size.files)}`,
      },
    ];
  });
}
