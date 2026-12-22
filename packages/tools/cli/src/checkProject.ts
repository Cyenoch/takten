import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  AuditServiceKey,
  BuildServiceKey,
  detectStaleTypes,
  MigrationDiscoveryError,
  MigrationSqlForbiddenError,
  MigrationSqlSyntaxError,
  replayHeadless,
} from "@takten/build";
import {
  ProblemError,
  problemFile,
  problemsOf,
  type Problem,
  type Project,
  type ToolHost,
} from "@takten/tools-host";
import { Effect } from "effect";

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
}

/**
 * Everything that can be said about a project without a person: its documents, the checks of every build and of
 * `takten audit`, its types, and whether its recordings still play the same.
 */
export function checkProject(
  host: ToolHost,
  options?: CheckProjectOptions,
): Effect.Effect<Problem[], unknown> {
  return Effect.gen(function* () {
    const audit = yield* host.service(AuditServiceKey);
    const build = yield* host.service(BuildServiceKey);
    const project = yield* host.project.current;
    const initialFreshness = detectStaleTypes(project);
    const problems = yield* audit.run(
      options?.ignoreUnusedAssets?.length
        ? { ignoreUnusedAssets: options.ignoreUnusedAssets }
        : undefined,
    );

    const pushUniqueProblem = (problem: Problem) => {
      if (!problems.some((existing) => Bun.deepEquals(existing, problem))) {
        problems.push(problem);
      }
    };

    let ensureTypesFailed = false;
    let documentCompileFailed = false;
    let documentSchemaHadErrors = false;
    if (options?.frozenTypes) {
      if (!initialFreshness.fresh) {
        const firstInput = initialFreshness.staleInputs.find((item) => item !== ".takten/");
        problems.push({
          severity: "error",
          code: "types",
          message: initialFreshness.reason!,
          ...(firstInput !== undefined ? { file: firstInput } : {}),
          fix: "Run `takten types` to regenerate.",
        });
      }
    } else {
      const documentProblemsInEnsureTypes: Problem[] = [];
      // Release `stage()` inside `audit.run()` never mutates disk `.takten/`; refresh dev types before running `tsc`.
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
                pushUniqueProblem(problem);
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
        pushUniqueProblem(problem);
      }

      const postFreshness = detectStaleTypes(project);
      if (
        (ensureTypesFailed || documentProblemsInEnsureTypes.length > 0) &&
        !initialFreshness.fresh &&
        !initialFreshness.missing
      ) {
        if (!postFreshness.fresh && postFreshness.staleInputs.some((item) => item !== ".takten/")) {
          const firstInput = postFreshness.staleInputs.find((item) => item !== ".takten/");
          pushUniqueProblem({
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
        problems.push({
          severity: "info",
          code: "types",
          message: formatRegeneratedNotice(
            initialFreshness.staleInputs,
            initialFreshness.staleOutputs,
          ),
        });
      }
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
    if (!broken) {
      const recProblems = yield* recordingProblems(host, project.root);
      return sortProblemsBySeverity([...problems, ...recProblems]);
    }
    if (existsSync(join(project.root, RECORDINGS))) {
      problems.push({
        severity: "info",
        code: "recording",
        message: "not played because of the errors above",
        file: RECORDINGS,
      });
    }
    return sortProblemsBySeverity(problems);
  });
}
