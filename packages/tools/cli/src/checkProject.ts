import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  AuditServiceKey,
  BuildServiceKey,
  detectStaleTypes,
  MigrationDiscoveryError,
  MigrationSqlForbiddenError,
  MigrationSqlSyntaxError,
  pageTargetFiles,
  replayHeadless,
  type AuditReport,
  type AuditTarget,
  type FeatureCheck,
  type IncompleteTarget,
  type PagedFilesResult,
  type SelectableAuditTarget,
  type TargetBudgetReport,
} from "@takten/build";
import {
  CliUsageError,
  PLATFORM_TARGETS,
  ProblemError,
  problemFile,
  problemsOf,
  type Problem,
  type Project,
  type ToolHost,
} from "@takten/tools-host";
import { Effect } from "effect";

import { gameSourceProblems } from "./gameSource";
import { sortProblemsBySeverity } from "./answer";

const TSC = join(dirname(Bun.resolveSync("typescript/package.json", import.meta.dir)), "bin/tsc");

/** E.g. `src/main.ts(3,7): error TS2322: ...`, or without a place. Lines that start with a space go on with it. */
const TYPE_ERROR = /^(?:(.+?)\((\d+),(\d+)\): )?error (TS\d+): (.*)$/;

/** "Do you need to change your target library?" */
const NEWER_LIBRARY = "TS2550";

async function typeProblems(
  project: Project,
  config: string,
  signal: AbortSignal,
): Promise<Problem[]> {
  const child = Bun.spawn([process.execPath, TSC, "-p", config, "--noEmit", "--pretty", "false"], {
    cwd: project.root,
    signal,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  const problems: Problem[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const found = TYPE_ERROR.exec(line);
    const last = problems.at(-1);
    if (found) {
      const [, file, row, column, id, message] = found;
      problems.push({
        severity: "error",
        code: "types",
        message: `${message} (${id})`,
        ...(id === NEWER_LIBRARY && { fix: "write it in another way: old phones do not have it" }),
        ...(file === undefined
          ? {}
          : {
              file: problemFile(project, resolve(project.root, file)),
              line: Number(row),
              column: Number(column),
            }),
      });
    } else if (last && line.startsWith(" ")) {
      problems[problems.length - 1] = { ...last, message: `${last.message}\n${line}` };
    }
  }
  if (code !== 0 && problems.length === 0) {
    throw new Error(`[types] tsc ended with ${code}:\n${stdout}${stderr}`);
  }
  return problems;
}

/** The project's own, plus the strict `.takten/tsconfig.game.json` and `.takten/tsconfig.server.json` gates. */
function typeConfigs({ root, config }: Project): string[] {
  const pick = (own: string, generated: string) =>
    existsSync(join(root, own)) ? join(root, own) : join(root, ".takten", generated);
  return [
    pick("tsconfig.json", "tsconfig.json"),
    join(root, ".takten/tsconfig.game.json"),
    ...(config.server !== undefined ? [join(root, ".takten/tsconfig.server.json")] : []),
    ...(existsSync(join(root, "plugins"))
      ? [pick("plugins/tsconfig.json", "tsconfig.plugins.json")]
      : []),
    ...(existsSync(join(root, "scripts/tsconfig.json"))
      ? [join(root, "scripts/tsconfig.json")]
      : []),
  ];
}

const RECORDINGS = "recordings";

/** Each has to end in the state it was recorded with. */
function recordingProblems(host: ToolHost, root: string): Effect.Effect<Problem[], never> {
  return Effect.gen(function* () {
    if (!existsSync(join(root, RECORDINGS))) return [];
    const problems: Problem[] = [];
    const files = new Bun.Glob(`${RECORDINGS}/**/*`).scanSync({ cwd: root, onlyFiles: true });
    for (const path of [...files].sort()) {
      const file = path.replaceAll("\\", "/");
      const entry = yield* Effect.gen(function* () {
        const bytes = yield* Effect.tryPromise({
          try: () => Bun.file(join(root, path)).bytes(),
          catch: (error) => error,
        });
        const { diverged, summary } = yield* replayHeadless(host, bytes);
        if (!diverged) return [] as Problem[];
        return [
          {
            severity: "error" as const,
            code: "recording",
            message: summary,
            file,
            fix: "record it again if the game is meant to play differently now",
          },
        ];
      }).pipe(
        Effect.catch((error) =>
          Effect.succeed(problemsOf(error).map((problem) => ({ file, ...problem }))),
        ),
      );
      problems.push(...entry);
    }
    return problems;
  });
}

const formatCheckList = (items: readonly string[], limit = 5): string =>
  items.length <= limit
    ? items.join(", ")
    : `${items.slice(0, limit).join(", ")} (+${items.length - limit} more)`;

function formatRegeneratedNotice(
  staleInputs: readonly string[],
  staleOutputs: readonly string[],
): string {
  const parts: string[] = [];
  if (staleInputs.length > 0) parts.push(`${formatCheckList(staleInputs)} changed`);
  if (staleOutputs.length > 0)
    parts.push(`${formatCheckList(staleOutputs)} changed or was missing`);
  const detail = parts.join(" and ");
  return detail.length > 0
    ? `Generated types in .takten/ were out of date because ${detail}; regenerated.`
    : "Generated types in .takten/ were out of date; regenerated.";
}

export interface CheckProjectOptions {
  /** When true, fail if `.takten/` generated types are out of date instead of regenerating them. */
  readonly frozenTypes?: boolean;
  /** Asset globs ignored by `unreferenced-assets` during this run. */
  readonly ignoreUnusedAssets?: readonly string[];
  /** Explicit target subset to audit (defaults to `web` plus declared targets in `takten.json`). */
  readonly targets?: readonly SelectableAuditTarget[];
  /** Pinned project revision from the caller's snapshot. */
  readonly revision?: string;
}

export interface CheckProjectReport extends AuditReport {
  readonly problems: Problem[];
}

export const auditTargetHelp = `Target(s) to audit: ${PLATFORM_TARGETS.join(", ")} (repeatable or comma-separated)`;

/** Parses repeatable or comma-separated target flags into validated selectable audit targets. */
export function parseAuditTargets(values: readonly string[]): SelectableAuditTarget[] {
  const out: SelectableAuditTarget[] = [];
  for (const raw of values) {
    for (const part of raw.split(",")) {
      const name = part.trim().toLowerCase();
      if (name === "") continue;
      const target = PLATFORM_TARGETS.find((candidate) => candidate === name);
      if (!target) {
        throw new CliUsageError({
          message: `Invalid audit target "${part.trim()}"; expected one of: ${PLATFORM_TARGETS.join(", ")}`,
        });
      }
      if (!out.includes(target)) out.push(target);
    }
  }
  return out;
}

const BOUNDED_TOP_FILES = 5;

export interface BoundedTargetSummary {
  readonly target: AuditTarget;
  readonly revision: string;
  readonly sizes: TargetBudgetReport["sizes"];
  readonly estimates: TargetBudgetReport["estimates"];
  readonly remote?: TargetBudgetReport["remote"];
  readonly topFiles: TargetBudgetReport["files"];
  readonly totalFiles: number;
  readonly issues: TargetBudgetReport["issues"];
}

export interface BoundedFeaturePlan {
  readonly prediction?: AuditReport["featurePlans"][number]["prediction"];
  readonly target: AuditTarget;
  readonly plugins: readonly string[];
  readonly authoring: readonly string[];
  readonly services: Readonly<Record<string, string>>;
  readonly importCount: number;
  readonly packageImports: readonly string[];
  readonly subpackages: readonly string[];
  readonly simulationFingerprint: string;
}

const BOUNDED_PACKAGE_IMPORTS = 20;

/** Projects per-target reports into a bounded machine-readable payload for CLI `--json` and MCP responses. */
export function summarizeTargetReports(
  report: Pick<
    AuditReport,
    "revision" | "targets" | "reports" | "incomplete" | "featurePlans" | "featureChecks"
  >,
  paging?: {
    readonly filesTarget?: SelectableAuditTarget;
    readonly cursor?: string;
    readonly limit?: number;
    readonly expectedRevision?: string;
  },
): {
  readonly revision: string;
  readonly targets: readonly SelectableAuditTarget[];
  readonly reports: readonly BoundedTargetSummary[];
  readonly incomplete: readonly IncompleteTarget[];
  readonly featurePlans: readonly BoundedFeaturePlan[];
  readonly featureChecks: readonly FeatureCheck[];
  readonly filesPage?: PagedFilesResult;
} {
  const boundedReports: BoundedTargetSummary[] = report.reports.map((entry) => ({
    target: entry.target,
    revision: entry.revision,
    sizes: entry.sizes,
    estimates: entry.estimates,
    ...(entry.remote && { remote: entry.remote }),
    topFiles: entry.files.slice(0, BOUNDED_TOP_FILES),
    totalFiles: entry.files.length,
    issues: entry.issues,
  }));
  const boundedPlans: BoundedFeaturePlan[] = report.featurePlans.map((plan) => ({
    target: plan.target,
    plugins: plan.plugins,
    authoring: plan.authoring,
    services: plan.services,
    importCount: plan.imports.length,
    packageImports: plan.imports
      .filter((spec) => !spec.startsWith("."))
      .slice(0, BOUNDED_PACKAGE_IMPORTS),
    subpackages: plan.subpackages,
    ...(plan.prediction && { prediction: plan.prediction }),
    simulationFingerprint: plan.simulationFingerprint,
  }));
  let filesPage: PagedFilesResult | undefined;
  if (paging?.filesTarget !== undefined) {
    const matched = report.reports.find((r) => r.target === paging.filesTarget);
    if (matched) {
      filesPage = pageTargetFiles(matched, {
        ...(paging.cursor !== undefined ? { cursor: paging.cursor } : {}),
        ...(paging.limit !== undefined ? { limit: paging.limit } : {}),
        ...(paging.expectedRevision !== undefined
          ? { expectedRevision: paging.expectedRevision }
          : {}),
      });
    }
  }
  return {
    revision: report.revision,
    targets: report.targets,
    reports: boundedReports,
    incomplete: report.incomplete,
    featurePlans: boundedPlans,
    featureChecks: report.featureChecks,
    ...(filesPage !== undefined ? { filesPage } : {}),
  };
}

/** Formats concise per-target status lines for human-readable CLI summaries. */
export function formatTargetSummaryLines(
  report: Pick<AuditReport, "reports" | "incomplete">,
): string[] {
  const lines: string[] = [];
  for (const entry of report.reports) {
    const main = entry.sizes.find((s) => s.package === "main");
    const total = entry.sizes.find((s) => s.package === "total");
    const errors = entry.issues.filter((i) => i.severity === "error").length;
    const warnings = entry.issues.filter((i) => i.severity === "warning").length;
    const fmt = (s?: { used: number; limit?: number }) =>
      s === undefined
        ? "n/a"
        : s.limit !== undefined
          ? `${s.used.toLocaleString("en-US")} / ${s.limit.toLocaleString("en-US")} B`
          : `${s.used.toLocaleString("en-US")} B`;
    const remote = entry.remote ? `, cold download ${fmt({ used: entry.remote.coldBytes })}` : "";
    lines.push(
      `target ${entry.target}: main ${fmt(main)}, total ${fmt(total)}${remote}, ${errors} error(s), ${warnings} warning(s)`,
    );
  }
  for (const item of report.incomplete) {
    lines.push(`target ${item.target}: INCOMPLETE (${item.reason})`);
  }
  return lines;
}

/**
 * Everything that can be said about a project without a person, including per-target budget reports,
 * feature plans/checks, and incomplete targets.
 */
export function checkProjectReport(
  host: ToolHost,
  options?: CheckProjectOptions,
): Effect.Effect<CheckProjectReport, unknown> {
  return Effect.gen(function* () {
    const audit = yield* host.service(AuditServiceKey);
    const build = yield* host.service(BuildServiceKey);
    const project = yield* host.project.current;
    const initialFreshness = detectStaleTypes(project);
    const generatedProblems: Problem[] = [];

    let ensureTypesFailed = false;
    let documentCompileFailed = false;
    let documentSchemaHadErrors = false;
    if (options?.frozenTypes) {
      if (!initialFreshness.fresh) {
        const firstInput = initialFreshness.staleInputs.find((item) => item !== ".takten/");
        generatedProblems.push({
          severity: "error",
          code: "types",
          message: initialFreshness.reason!,
          ...(firstInput !== undefined ? { file: firstInput } : {}),
          fix: "Run `takten types` to regenerate.",
        });
      }
    } else {
      const documentProblemsInEnsureTypes: Problem[] = [];
      // Both Bun AOT during native staging and tsc read the generated project configuration.
      yield* build
        .ensureTypes(undefined, undefined, undefined, (docProblems) => {
          documentProblemsInEnsureTypes.push(...docProblems);
        })
        .pipe(
          Effect.catch((error) =>
            Effect.gen(function* () {
              if (
                !(error instanceof ProblemError) &&
                !(error instanceof MigrationSqlForbiddenError) &&
                !(error instanceof MigrationSqlSyntaxError) &&
                !(error instanceof MigrationDiscoveryError)
              ) {
                return yield* Effect.fail(error);
              }
              ensureTypesFailed = true;
              for (const problem of problemsOf(error)) {
                if (problem.code === "document") documentSchemaHadErrors = true;
                if (problem.code === "document" || problem.code === "bundle") {
                  documentCompileFailed = true;
                }
                generatedProblems.push(problem);
              }
              // Still ensure tsconfigs exist so `tsc` can report type errors alongside schema/module errors.
              yield* build.ensureTypes(undefined, new Set(["configs", "assets"]));
            }),
          ),
        );
      for (const problem of documentProblemsInEnsureTypes) {
        if (problem.code === "document") documentSchemaHadErrors = true;
        if (problem.code === "document" || problem.code === "bundle") {
          documentCompileFailed = true;
        }
        generatedProblems.push(problem);
      }

      const postFreshness = detectStaleTypes(project);
      if (
        (ensureTypesFailed || documentProblemsInEnsureTypes.length > 0) &&
        !initialFreshness.fresh &&
        !initialFreshness.missing
      ) {
        if (!postFreshness.fresh && postFreshness.staleInputs.some((item) => item !== ".takten/")) {
          const firstInput = postFreshness.staleInputs.find((item) => item !== ".takten/");
          generatedProblems.push({
            severity: "error",
            code: "types",
            message: postFreshness.reason!,
            ...(firstInput !== undefined ? { file: firstInput } : {}),
            fix: "Run `takten types` to regenerate.",
          });
        }
      } else if (
        !ensureTypesFailed &&
        documentProblemsInEnsureTypes.length === 0 &&
        !initialFreshness.fresh &&
        !initialFreshness.missing &&
        postFreshness.fresh
      ) {
        generatedProblems.push({
          severity: "info",
          code: "types",
          message: formatRegeneratedNotice(
            initialFreshness.staleInputs,
            initialFreshness.staleOutputs,
          ),
        });
      }
    }

    const auditReport = yield* audit.runReport({
      ...(options?.ignoreUnusedAssets?.length
        ? { ignoreUnusedAssets: options.ignoreUnusedAssets }
        : {}),
      ...(options?.targets?.length ? { targets: options.targets } : {}),
      ...(options?.revision !== undefined ? { revision: options.revision } : {}),
    });
    const problems = [...auditReport.problems];
    for (const problem of generatedProblems) {
      const duplicate = problems.some((existing) =>
        problem.code === "room-region"
          ? existing.code === problem.code && existing.path === problem.path
          : Bun.deepEquals(existing, problem),
      );
      if (!duplicate) problems.push(problem);
    }

    const missingGeneratedTypes =
      Boolean(options?.frozenTypes) &&
      (initialFreshness.missing || typeConfigs(project).some((config) => !existsSync(config)));
    if (missingGeneratedTypes) {
      problems.push({
        severity: "info",
        code: "types",
        message:
          "Typecheck skipped because generated .takten/ types are missing. Run `takten types` and re-run `takten check --frozen`.",
      });
    } else {
      const types = yield* Effect.tryPromise({
        try: (signal) =>
          Promise.all(typeConfigs(project).map((config) => typeProblems(project, config, signal))),
        catch: (error) => error,
      });
      // What ships is in two of them.
      const different = new Map(types.flat().map((problem) => [JSON.stringify(problem), problem]));
      problems.push(...different.values());
      const config = join(project.root, ".takten/tsconfig.game.json");
      if (existsSync(config))
        problems.push(
          ...(yield* Effect.tryPromise({
            try: () => gameSourceProblems(project, config),
            catch: (error) => error,
          })),
        );
    }

    const bundleErrors = problems.filter((p) => p.severity === "error" && p.code === "bundle");
    if (bundleErrors.length > 0) {
      const hadStagedBuild = problems.some((p) => p.code === "sizes");
      if (!hadStagedBuild) {
        const message = options?.frozenTypes
          ? "Scene validation and build-stage scene checks were skipped because bundling project code failed (see [bundle] error). Fix the bundle error and run `takten check` again."
          : documentSchemaHadErrors
            ? "Scene schemas failed validation (see [document] errors), and build-stage scene checks (scene-assets, message-keys, unreferenced-assets) were skipped because bundling project code failed. Fix the errors and run `takten check` again."
            : documentCompileFailed
              ? "Scene validation skipped: bundling project code failed (see [bundle] error). Fix the bundle error and run `takten check` again."
              : "Scene schemas validated, but build-stage scene checks (scene-assets, message-keys, unreferenced-assets) were skipped because bundling project code failed. Fix the [bundle] error and run `takten check` again.";
        problems.push({
          severity: "info",
          code: "document",
          message,
        });
      } else {
        const failedTargets = bundleErrors
          .map((p) => p.target)
          .filter((t): t is string => t !== undefined);
        const scope =
          failedTargets.length > 0 ? ` for ${[...new Set(failedTargets)].join(", ")}` : "";
        problems.push({
          severity: "info",
          code: "document",
          message: `Build-stage scene checks${scope} were skipped due to [bundle] errors; passing targets were checked.`,
        });
      }
    }

    const broken = problems.some(({ severity, code }) => severity === "error" && code !== "types");
    const finalProblems = !broken
      ? sortProblemsBySeverity([...problems, ...(yield* recordingProblems(host, project.root))])
      : (() => {
          if (existsSync(join(project.root, RECORDINGS))) {
            problems.push({
              severity: "info",
              code: "recording",
              message: "not played because of the errors above",
              file: RECORDINGS,
            });
          }
          return sortProblemsBySeverity(problems);
        })();
    return {
      ...auditReport,
      problems: finalProblems,
    };
  });
}

/**
 * Everything that can be said about a project without a person: its documents, the checks of every build and of
 * `takten audit`, its types, and whether its recordings still play the same.
 */
export function checkProject(
  host: ToolHost,
  options?: CheckProjectOptions,
): Effect.Effect<Problem[], unknown> {
  return Effect.map(checkProjectReport(host, options), (report) => report.problems);
}
