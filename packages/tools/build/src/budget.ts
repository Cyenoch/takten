import { join } from "node:path";
import { miniGameConfig, problemFile, type MiniGameTarget, type Project } from "@takten/tools-host";

import { groupRemoteNames, scanAssets, type RemoteFile } from "./assets";
import { localSubpackages, resolveCodeSubpackages } from "./subpackages";

export interface OutputFile {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
  /** The asset it was made from. */
  readonly asset?: string;
}

const LISTED_FILES = 15;
export const NEAR_MAIN_LIMIT_PERCENT = 85;
export const TOP_CONTRIBUTORS_LIMIT = 5;

export function formatBytes(bytes: number): string {
  return `${bytes.toLocaleString("en-US")} B`;
}

export function totalBytes(files: readonly OutputFile[]): number {
  return files.reduce((sum, file) => sum + file.bytes, 0);
}

/** Files ordered deterministically by bytes descending, then path ascending. */
export function topContributors<T extends Pick<OutputFile, "bytes" | "path">>(
  files: readonly T[],
  limit = TOP_CONTRIBUTORS_LIMIT,
): T[] {
  return [...files]
    .sort((a, b) => b.bytes - a.bytes || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .slice(0, limit);
}

export interface RemoteBudget {
  readonly coldBytes: number;
  readonly totalFiles: number;
  readonly groups: readonly { readonly package: string; readonly coldBytes: number }[];
}

/** A device with an empty cache downloads each published name once, even across groups. */
export function remoteBudget(files: readonly RemoteFile[]): RemoteBudget {
  const sizes = new Map(files.map(({ name, content }) => [name, content.byteLength]));
  const groups = groupRemoteNames(files);
  return {
    coldBytes: [...sizes.values()].reduce((sum, bytes) => sum + bytes, 0),
    totalFiles: sizes.size,
    groups: [...groups.keys()].sort().map((name) => ({
      package: name,
      coldBytes: [...groups.get(name)!].reduce((sum, file) => sum + sizes.get(file)!, 0),
    })),
  };
}

/** One line per file, largest first. */
export function formatBreakdown(files: readonly OutputFile[], limit = LISTED_FILES): string {
  const sorted = [...files].sort(
    (a, b) => b.bytes - a.bytes || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
  );
  const lines = sorted.slice(0, limit).map((f) => `  ${formatBytes(f.bytes)}  ${f.path}`);
  const rest = sorted.slice(limit);
  if (rest.length > 0)
    lines.push(`  ${formatBytes(totalBytes(rest))}  in ${rest.length} more files`);
  return lines.join("\n");
}

/** Returns the local subpackage name for a staged file path, or `null` for main-package files. */
export const subpackageNameOf = ({ path }: Pick<OutputFile, "path">): string | null =>
  /^subpackages\/([^/]+)\//.exec(path)?.[1] ?? null;

export const mainPackage = (files: readonly OutputFile[]): OutputFile[] =>
  files.filter((file) => subpackageNameOf(file) === null);

/** The total, followed by the size of each package if there is more than one. */
export function formatPackages(files: readonly OutputFile[]): string {
  const names = new Set(files.map(subpackageNameOf));
  const total = formatBytes(totalBytes(files));
  if (names.size === 1) return total;
  const sizes = [...names].map((name) => {
    const own = files.filter((file) => subpackageNameOf(file) === name);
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

function limitsOf(project: Project, target: MiniGameTarget): Sizes {
  const { limits } = miniGameConfig(project, target);
  const total = limits.total ?? LIMITS[target].total;
  return { main: limits.main ?? LIMITS[target].main, total };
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
  const localNames = localSubpackages(project, target, subCfg).sort();
  const limits = limitsOf(project, target);
  const mainFiles = mainPackage(files);
  const subSizes: PackageSize[] = localNames.map((name) => {
    const ownFiles = files.filter((file) => subpackageNameOf(file) === name);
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

export interface WebPackageSize {
  readonly package: Package;
  readonly files: readonly OutputFile[];
  readonly used: number;
  readonly budget?: number | undefined;
}

/** Main, each subpackage present in the output, and total byte accounting for Web builds against optional `targets.web.budgets`. */
export function webPackageSizes(project: Project, files: readonly OutputFile[]): WebPackageSize[] {
  const budgets = project.config.targets.web?.budgets;
  const subCfg = resolveCodeSubpackages(project);
  const subNames = [
    ...new Set(files.map(subpackageNameOf).filter((name): name is string => name !== null)),
  ].sort();
  const mainFiles = mainPackage(files);
  const subSizes: WebPackageSize[] = subNames.map((name) => {
    const ownFiles = files.filter((file) => subpackageNameOf(file) === name);
    const subBudget = subCfg.budgets[name];
    return {
      package: name,
      files: ownFiles,
      used: totalBytes(ownFiles),
      ...(subBudget !== undefined && { budget: subBudget }),
    };
  });
  return [
    {
      package: "main",
      files: mainFiles,
      used: totalBytes(mainFiles),
      budget: budgets?.main,
    },
    ...subSizes,
    {
      package: "total",
      files,
      used: totalBytes(files),
      budget: budgets?.total,
    },
  ];
}

export interface BudgetSizeRow {
  readonly package: string;
  readonly used: number;
  readonly budget?: number;
  readonly limit?: number;
}

export interface BudgetDiagnostic {
  readonly code: "HostLimitExceeded" | "ProjectBudgetExceeded" | "NearMainLimit" | "UnknownPackage";
  readonly severity: "error" | "warning";
  readonly target: MiniGameTarget | "web";
  readonly package: string;
  readonly files: readonly OutputFile[];
  readonly file?: string;
  readonly field: string;
  readonly detail: string;
  readonly problemMessage: string;
  readonly required: number;
  readonly available: number;
}

/**
 * Single canonical source of truth for mini-game and web package size accounting and threshold evaluation.
 * Enforces single-charge reconciliation (`sum(main + subpackages) === total`), exact equality pass, +1 byte failure,
 * independent project-budget warnings, and exact-integer >=85% main-package utilization warnings.
 */
export function evaluateBudgetSizes(
  project: Project,
  target: MiniGameTarget | "web" | "native",
  files: readonly OutputFile[],
): { readonly sizes: BudgetSizeRow[]; readonly diagnostics: BudgetDiagnostic[] } {
  if (target === "native") {
    // The executable and all of its resources ship together.
    const used = totalBytes(files);
    return {
      sizes: [
        { package: "main", used },
        { package: "total", used },
      ],
      diagnostics: [],
    };
  }
  const scanned = new Set(scanAssets(project).map(({ path }) => path));
  const largestAssetProp = (pkgFiles: readonly OutputFile[]) => {
    const [largest] = pkgFiles
      .filter(({ asset }) => asset !== undefined && scanned.has(asset))
      .sort((a, b) => b.bytes - a.bytes);
    return largest?.asset === undefined
      ? {}
      : { file: problemFile(project, join(project.assetsDir, largest.asset)) };
  };

  const sizes: BudgetSizeRow[] = [];
  const diagnostics: BudgetDiagnostic[] = [];

  if (target === "web") {
    for (const size of webPackageSizes(project, files)) {
      sizes.push({
        package: size.package,
        used: size.used,
        ...(size.budget !== undefined && { budget: size.budget }),
      });
      if (size.budget !== undefined && size.used > size.budget) {
        const isCore = size.package === "main" || size.package === "total";
        const what =
          size.package === "main"
            ? "main package"
            : size.package === "total"
              ? "all packages"
              : `subpackage "${size.package}"`;
        const where = isCore ? "targets.web.budgets" : "@takten/build/subpackages budgets";
        const top = topContributors(size.files, TOP_CONTRIBUTORS_LIMIT);
        diagnostics.push({
          code: "ProjectBudgetExceeded",
          severity: "warning",
          target,
          package: size.package,
          files: size.files,
          ...largestAssetProp(size.files),
          field: `sizes.${size.package}`,
          detail: `${target} ${size.package} package uses ${formatBytes(size.used)}, exceeding project budget ${formatBytes(size.budget)} by ${formatBytes(size.used - size.budget)}`,
          problemMessage: `${what} ${formatBytes(size.used)} (budget ${compare(size.used, size.budget)}): more than the project wants, see ${where}\n${formatBreakdown(top, TOP_CONTRIBUTORS_LIMIT)}`,
          required: size.used,
          available: size.budget,
        });
      }
    }
  } else {
    const subCfg = resolveCodeSubpackages(project);
    for (const size of packageSizes(project, target, files)) {
      const isCore = size.package === "main" || size.package === "total";
      const hasLimit = isCore || Object.hasOwn(subCfg.limits, size.package);
      const hasBudget = size.budget !== undefined;
      const isError = hasLimit && size.used > size.limit;
      const isBudgetWarning = !isError && hasBudget && size.used > size.budget!;
      const isNearMainWarning =
        size.package === "main" &&
        hasLimit &&
        !isError &&
        size.used * 100 >= size.limit * NEAR_MAIN_LIMIT_PERCENT;
      sizes.push({
        package: size.package,
        used: size.used,
        ...(hasBudget && { budget: size.budget }),
        ...(hasLimit && { limit: size.limit }),
      });

      const fileProp = largestAssetProp(size.files);
      if (isError) {
        const top = topContributors(size.files, TOP_CONTRIBUTORS_LIMIT);
        const topText = top.map((f) => `${f.path} (${formatBytes(f.bytes)})`).join(", ");
        const reason = isCore
          ? `${target} does not accept this: ${LIMITS[target].source}`
          : "more than the subpackage limit in @takten/build/subpackages";
        diagnostics.push({
          code: "HostLimitExceeded",
          severity: "error",
          target,
          package: size.package,
          files: size.files,
          ...fileProp,
          field: `sizes.${size.package}`,
          detail: `${target} ${size.package} package uses ${formatBytes(size.used)}, exceeding hard limit ${formatBytes(size.limit)} by ${formatBytes(size.used - size.limit)}. Top contributors: ${topText}`,
          problemMessage: `${formatPackageSize(size, target)}: ${reason}\n${formatBreakdown(size.files)}`,
          required: size.used,
          available: size.limit,
        });
      } else if (isBudgetWarning) {
        const reason = isCore
          ? `more than the project wants, see targets.${target}.budgets`
          : "more than the project wants, see @takten/build/subpackages budgets";
        diagnostics.push({
          code: "ProjectBudgetExceeded",
          severity: "warning",
          target,
          package: size.package,
          files: size.files,
          ...fileProp,
          field: `sizes.${size.package}`,
          detail: `${target} ${size.package} package uses ${formatBytes(size.used)}, exceeding project budget ${formatBytes(size.budget!)} by ${formatBytes(size.used - size.budget!)}`,
          problemMessage: `${formatPackageSize(size, target)}: ${reason}\n${formatBreakdown(size.files)}`,
          required: size.used,
          available: size.budget!,
        });
      }
      if (isNearMainWarning) {
        const pct = ((size.used / size.limit) * 100).toFixed(1);
        const top = topContributors(size.files, TOP_CONTRIBUTORS_LIMIT);
        const topText = top.map((f) => `${f.path} (${formatBytes(f.bytes)})`).join(", ");
        diagnostics.push({
          code: "NearMainLimit",
          severity: "warning",
          target,
          package: size.package,
          files: size.files,
          ...fileProp,
          field: "sizes.main",
          detail: `${target} main package is at ${pct}% of hard limit (${formatBytes(size.used)} / ${formatBytes(size.limit)}). Top contributors: ${topText}`,
          problemMessage: `main package is at ${pct}% of ${target} limit (${formatBytes(size.used)} / ${formatBytes(size.limit)}); top contributors:\n${formatBreakdown(top, TOP_CONTRIBUTORS_LIMIT)}`,
          required: size.used,
          available: size.limit,
        });
      }
    }
  }

  const totalCheck = totalBytes(files);
  const packageSum = sizes.filter((s) => s.package !== "total").reduce((sum, s) => sum + s.used, 0);
  if (sizes.some((s) => s.package === "total") && packageSum !== totalCheck) {
    diagnostics.push({
      code: "UnknownPackage",
      severity: "error",
      target,
      package: "total",
      files,
      field: "sizes.total",
      detail: `package rollup ${formatBytes(packageSum)} does not reconcile with total release bytes ${formatBytes(totalCheck)}`,
      problemMessage: `package rollup ${formatBytes(packageSum)} does not reconcile with total release bytes ${formatBytes(totalCheck)}`,
      required: totalCheck,
      available: packageSum,
    });
  }

  return { sizes, diagnostics };
}

/** Emits project-budget warnings for Web builds when `targets.web.budgets` is exceeded. (`UnknownPackage` is emitted once by `build.stage()`.) */
export function webSizeProblems(project: Project, files: readonly OutputFile[]) {
  return evaluateBudgetSizes(project, "web", files)
    .diagnostics.filter((d) => d.code !== "UnknownPackage")
    .map((d) => ({
      severity: d.severity,
      ...(d.file !== undefined ? { file: d.file } : {}),
      message: d.problemMessage,
    }));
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
 * Over the host's limit is an error, over the project's own budget a warning, and >=85% main utilization emits a
 * warning listing the five largest contributing files (or all if fewer). `file` is the largest asset.
 */
export function sizeProblems(
  project: Project,
  target: MiniGameTarget,
  files: readonly OutputFile[],
) {
  return evaluateBudgetSizes(project, target, files)
    .diagnostics.filter((d) => d.code !== "UnknownPackage")
    .map((d) => ({
      severity: d.severity,
      ...(d.file !== undefined ? { file: d.file } : {}),
      message: d.problemMessage,
    }));
}
