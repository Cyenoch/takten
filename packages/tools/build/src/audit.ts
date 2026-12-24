import { compileRoomManifest } from "./roomManifest";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  definePlugin,
  isMiniGameTarget,
  matchesAny,
  PLATFORM_TARGETS,
  platformOf,
  problemFile,
  problemsOf,
  ProjectServiceKey,
  ScopedRegistry,
  temporaryFolderScoped,
  type DuplicateRegistrationError,
  type Problem,
  type Project,
} from "@takten/tools-host";
import { Cause, Context, Effect, FileSystem, Layer, Option, type Scope } from "effect";

import { scanAssets, type Asset } from "./assets";
import {
  formatBreakdown,
  formatBytes,
  formatPackages,
  formatPackageSize,
  packageSizes,
} from "./budget";
import { BuildServiceKey, readAppid, type BuildOutput } from "./build";
import { referredAliasTargets, validateTargetOverrides } from "./overrides";
import { isReferred, referringTexts, sourceFiles } from "./references";
import { savedBuildInputs } from "./snapshot";
import {
  buildFeatureChecks,
  buildFeaturePlan,
  buildTargetBudgetReport,
  toAuditTarget,
  type AuditReport,
  type FeatureCheck,
  type FeaturePlan,
  type IncompleteTarget,
  type TargetBudgetReport,
} from "./targetAudit";

export type SelectableAuditTarget = "web" | "wechat" | "douyin";

export interface UnusedAssetRule {
  readonly ignoreUnusedAssets?: readonly string[];
  readonly unusedAssetSeverity?: "info" | "warning";
}

export interface AuditRunOptions {
  readonly ignoreUnusedAssets?: readonly string[];
  /** Explicit target subset to audit (defaults to `web` plus declared mini games/native in `takten.json`). */
  readonly targets?: readonly SelectableAuditTarget[];
  /** Optional pinned project revision from the caller's snapshot. */
  readonly revision?: string;
}

export interface AuditInput {
  readonly project: Project;
  readonly assets: readonly Asset[];
  /** Fresh builds, in a temporary folder, of the web and every mini game in `takten.json`. */
  readonly builds: readonly BuildOutput[];
  readonly unusedAssetRule?: UnusedAssetRule;
}

export type AuditCheck = (
  input: AuditInput,
) =>
  | Promise<readonly Omit<Problem, "code">[]>
  | Effect.Effect<readonly Omit<Problem, "code">[], unknown>;

function normalizeIgnorePattern(pattern: string): string {
  return pattern.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");
}

const unreferencedAssets: AuditCheck = async ({ project, assets, builds, unusedAssetRule }) => {
  const scenes = builds.flatMap((build) => Object.entries(build.scenes));
  // Every project has one, so it is broken or there is no build. What refers to an asset is then not known.
  if (scenes.length === 0) return [];
  const tableFiles = project.config.tables
    ? [
        ...new Bun.Glob(`${project.config.tables.dir.replace(/\/+$/, "")}/*.csv`).scanSync({
          cwd: project.root,
        }),
      ].map((file) => join(project.root, file))
    : [];
  const texts = referringTexts([
    ...sourceFiles(project),
    ...assets.map((a) => a.file),
    ...tableFiles,
  ]);
  for (const [file, data] of scenes) texts.set(file, JSON.stringify(data));
  const included = new Set(builds.flatMap(({ configured }) => configured.includedEffects ?? []));
  const used = (asset: Asset) => included.has(asset.path) || isReferred(asset, texts);
  const byPath = new Map(assets.map((asset) => [asset.path, asset]));
  const aliasTargets = referredAliasTargets(project, (assetPath) => {
    const src = byPath.get(assetPath);
    return src !== undefined && used(src);
  });
  const ignorePatterns = (unusedAssetRule?.ignoreUnusedAssets ?? [])
    .map(normalizeIgnorePattern)
    .filter((pattern) => pattern.length > 0);
  const severity = unusedAssetRule?.unusedAssetSeverity ?? "info";
  return assets
    .filter((a) => {
      if (aliasTargets.has(a.path) || used(a)) return false;
      if (ignorePatterns.length === 0) return true;
      const relFile = problemFile(project, a.file);
      return !matchesAny(ignorePatterns, a.path) && !matchesAny(ignorePatterns, relFile);
    })
    .map((a) => ({
      severity,
      file: problemFile(project, a.file),
      message: `${formatBytes(a.bytes)} that no source, scene or asset file refers to by "${a.path}"; a path put together at runtime is not seen`,
    }));
};

const overridesAudit: AuditCheck = async ({ project, assets }) =>
  validateTargetOverrides(project, new Set(assets.map(({ path }) => path))).map(
    ({ code: _code, ...rest }) => rest,
  );

const sizes: AuditCheck = async ({ project, builds }) =>
  builds.map(({ target, files }) => {
    const platform = platformOf(target);
    const packages = isMiniGameTarget(platform)
      ? packageSizes(project, platform, files).map((size) => formatPackageSize(size, platform))
      : [];
    return {
      severity: "info" as const,
      target,
      message: [formatPackages(files), ...packages, formatBreakdown(files)].join("\n"),
    };
  });

export interface AuditServiceShape {
  readonly check: (
    name: string,
    check: AuditCheck,
    owner?: string,
  ) => Effect.Effect<void, DuplicateRegistrationError, Scope.Scope>;
  readonly configureUnusedAssets: (
    name: string,
    rule: UnusedAssetRule,
    owner?: string,
  ) => Effect.Effect<void, DuplicateRegistrationError, Scope.Scope>;
  readonly run: (options?: AuditRunOptions) => Effect.Effect<Problem[], unknown>;
  readonly runReport: (options?: AuditRunOptions) => Effect.Effect<AuditReport, unknown>;
}

export type AuditService = AuditServiceShape;

/** Looks for problems in the open project. The checks of the build are part of it. */
export class AuditServiceKey extends Context.Service<AuditServiceKey, AuditServiceShape>()(
  "@takten/build/AuditService",
) {}

export const auditServicePlugin = definePlugin({
  name: "audit",
  requires: [ProjectServiceKey, BuildServiceKey],
  provides: [AuditServiceKey],
  layer: () =>
    Layer.effect(
      AuditServiceKey,
      Effect.gen(function* () {
        const projectService = yield* ProjectServiceKey;
        const buildService = yield* BuildServiceKey;
        const fs = Option.getOrUndefined(yield* Effect.serviceOption(FileSystem.FileSystem));
        const checks = new ScopedRegistry<string, AuditCheck>("audit check");
        const unusedAssetRules = new ScopedRegistry<string, UnusedAssetRule>("unused asset rule");

        const acquireTempDir = (): Effect.Effect<string, unknown, Scope.Scope> =>
          fs
            ? temporaryFolderScoped("engine-audit-").pipe(
                Effect.provideService(FileSystem.FileSystem, fs),
              )
            : Effect.acquireRelease(
                Effect.tryPromise({
                  try: () => mkdtemp(join(tmpdir(), "engine-audit-")),
                  catch: (cause) => cause,
                }),
                (dir) =>
                  Effect.promise(() => rm(dir, { recursive: true, force: true })).pipe(
                    Effect.ignore,
                  ),
              );

        const runReport = (options?: AuditRunOptions): Effect.Effect<AuditReport, unknown> =>
          Effect.scoped(
            Effect.gen(function* () {
              const project = yield* projectService.current;
              const revision =
                options?.revision ??
                (yield* Effect.try({
                  try: () => savedBuildInputs(project).receipt.revision,
                  catch: (cause) => cause,
                }));
              const tempDir = yield* acquireTempDir();
              const builds: BuildOutput[] = [];
              const findings: Problem[] = [];
              const reports: TargetBudgetReport[] = [];
              const incomplete: IncompleteTarget[] = [];
              const featurePlans: FeaturePlan[] = [];
              const featureChecks: FeatureCheck[] = [];
              /** What concerns the whole project is found again for every target. */
              const add = (problems: readonly Problem[]) =>
                findings.push(
                  ...problems.filter((p) => !findings.some((f) => Bun.deepEquals(f, p))),
                );
              const requestedTargets: readonly (typeof PLATFORM_TARGETS)[number][] =
                options?.targets && options.targets.length > 0
                  ? [...new Set(options.targets)]
                  : PLATFORM_TARGETS.filter(
                      (target) => target === "web" || Boolean(project.config.targets[target]),
                    );
              const reportedTargets: SelectableAuditTarget[] = requestedTargets.filter(
                (t): t is SelectableAuditTarget => t === "web" || t === "wechat" || t === "douyin",
              );

              for (const target of requestedTargets) {
                const dir = join(tempDir, target);
                yield* Effect.tryPromise({
                  try: () => mkdir(dir),
                  catch: (cause) => cause,
                });
                const staged = yield* Effect.exit(
                  Effect.gen(function* () {
                    const appid = yield* Effect.tryPromise({
                      try: () => readAppid(join(project.root, "dist", target)),
                      catch: (cause) => cause,
                    });
                    return yield* buildService.stage(target, dir, { previousAppid: appid });
                  }),
                );
                if (staged._tag === "Success") {
                  builds.push(staged.value);
                  const regional: Problem[] = [];
                  compileRoomManifest(project, target, regional);
                  add(regional.map((p) => ({ ...p, currentRevision: revision })));
                  const { prediction } = staged.value.configured;
                  if (prediction) {
                    for (const role of ["host", "client"] as const) {
                      const p = prediction[role];
                      add([
                        {
                          code: "prediction",
                          severity: "info",
                          target,
                          file: prediction.file,
                          path: "/prediction/" + role,
                          currentRevision: revision,
                          message:
                            role +
                            " " +
                            p.fingerprint +
                            " · " +
                            p.remotePlayers +
                            " remote players (" +
                            (p.remotePlayers + 1) +
                            " host slots) · " +
                            p.stepRate +
                            "/" +
                            p.snapshotRate +
                            " Hz · bytes: command " +
                            p.commandBytes +
                            ", self " +
                            p.selfBytes +
                            ", components [" +
                            p.componentBytes +
                            "], outcomes [" +
                            p.eventBytes +
                            "], max input " +
                            p.maxInputBytes +
                            ", snapshot " +
                            p.snapshotBytes +
                            ", max record " +
                            p.maxRecordBytes,
                        },
                      ]);
                    }
                  }
                  add([...staged.value.warnings, ...staged.value.problems]);
                  const report = staged.value.budgetReport
                    ? { ...staged.value.budgetReport, revision }
                    : yield* Effect.tryPromise({
                        try: () => buildTargetBudgetReport(staged.value, revision),
                        catch: (cause) => cause,
                      });
                  reports.push(report);
                  featurePlans.push(staged.value.featurePlan ?? buildFeaturePlan(staged.value));
                  featureChecks.push(
                    ...(staged.value.featureChecks ?? buildFeatureChecks(staged.value)),
                  );
                } else {
                  // One broken target should not hide what the checks find in the others.
                  const targetProblems = problemsOf(Cause.squash(staged.cause)).map((problem) =>
                    problem.target !== undefined ? problem : { ...problem, target },
                  );
                  add(
                    targetProblems.map((p) =>
                      project.config.server?.prediction || p.code === "room-region"
                        ? { ...p, currentRevision: revision }
                        : p,
                    ),
                  );
                  incomplete.push({
                    target: toAuditTarget(target),
                    reason: targetProblems[0]?.message ?? `staging failed for target "${target}"`,
                    problems: targetProblems,
                  });
                }
              }
              const ignorePatterns: string[] = [...(options?.ignoreUnusedAssets ?? [])];
              let unusedAssetSeverity: "info" | "warning" = "info";
              for (const [, rule] of unusedAssetRules.entries()) {
                if (rule.ignoreUnusedAssets) ignorePatterns.push(...rule.ignoreUnusedAssets);
                if (rule.unusedAssetSeverity === "warning") unusedAssetSeverity = "warning";
              }
              const input: AuditInput = {
                project,
                assets: scanAssets(project),
                builds,
                unusedAssetRule: {
                  ignoreUnusedAssets: ignorePatterns,
                  unusedAssetSeverity,
                },
              };
              for (const [name, check] of checks.entries()) {
                const raw = check(input);
                const found = Effect.isEffect(raw)
                  ? yield* raw
                  : yield* Effect.tryPromise({ try: () => raw, catch: (cause) => cause });
                add(found.map((finding) => ({ code: name, ...finding })));
              }
              return {
                revision,
                targets: reportedTargets,
                reports,
                incomplete,
                featurePlans,
                featureChecks,
                problems: findings,
              };
            }),
          );

        return {
          check: (name, check, owner = "audit") => checks.add(name, check, owner),
          configureUnusedAssets: (name, rule, owner = "audit") =>
            unusedAssetRules.add(name, rule, owner),
          runReport,
          run: (options) => Effect.map(runReport(options), (report) => [...report.problems]),
        };
      }),
    ),
});

export const auditChecks = definePlugin({
  name: "audit-checks",
  requires: [AuditServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const audit = yield* AuditServiceKey;
        yield* audit.check("overrides", overridesAudit, "audit-checks");
        yield* audit.check("unreferenced-assets", unreferencedAssets, "audit-checks");
        yield* audit.check("sizes", sizes, "audit-checks");
      }),
    ),
});
