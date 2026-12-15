import { Context, Effect, Layer, Option, Schema, type Scope } from "effect";

import { DuplicateRegistrationError, ScopedRegistry } from "../effectRegistry";
import { ProjectNotOpenError, ProjectServiceKey } from "../effectProject";
import { compareCodeUnit } from "../pathPolicy";
import type { Project } from "../project";
import { BUILTIN_LINT_RULES } from "./builtinRules";
import { loadLintContext } from "./projectData";
import { LintRuleValidationError, normalizeLintDiagnostic, sortLintDiagnostics } from "./rule";
import type {
  AnyLintRule,
  LintCheckResult,
  LintContext,
  LintDiagnostic,
  LintFixHandlerResult,
  LintFixResult,
  LintScope,
} from "./types";

/** Raised when a registered lint rule fails during `check` or `fix`. */
export class LintExecutionError extends Schema.TaggedError<LintExecutionError>()(
  "LintExecutionError",
  {
    ruleId: Schema.String,
    scope: Schema.Literals(["scene", "prefab", "tables", "project"]),
    phase: Schema.Literals(["check", "fix"]),
    cause: Schema.Defect(),
    message: Schema.String,
  },
) {}

export type LintServiceError =
  LintRuleValidationError | LintExecutionError | DuplicateRegistrationError | ProjectNotOpenError;

export interface LintRunOptions {
  /** Restrict execution to specific scopes. Defaults to all scopes. */
  readonly scopes?: readonly LintScope[];
  /** Restrict execution to specific rule IDs. */
  readonly ruleIds?: readonly string[];
  /** Apply `rule.fix` automatically for diagnostics whose rule provides a `fix` handler. */
  readonly fix?: boolean;
}

export interface LintAppliedFix {
  readonly diagnostic: LintDiagnostic;
  readonly result: LintFixResult;
}

export interface LintRunResult {
  readonly diagnostics: readonly LintDiagnostic[];
  readonly appliedFixes: readonly LintAppliedFix[];
  readonly rulesRun: readonly string[];
}

export interface LintServiceOptions {
  readonly includeBuiltins?: boolean;
}

export interface LintServiceShape {
  /** Registers a `defineLintRule` into the scoped registry for the lifetime of the caller's `Scope`. */
  readonly register: (
    rule: AnyLintRule,
    owner?: string,
  ) => Effect.Effect<void, DuplicateRegistrationError, Scope.Scope>;
  /** Registers multiple lint rules into the scoped registry for the lifetime of the caller's `Scope`. */
  readonly registerAll: (
    rules: readonly AnyLintRule[],
    owner?: string,
  ) => Effect.Effect<void, DuplicateRegistrationError, Scope.Scope>;
  /** Lists all currently registered lint rules sorted deterministically by `id`. */
  readonly rules: () => Effect.Effect<readonly AnyLintRule[]>;
  /** Runs registered rules against an explicit `LintContext`. */
  readonly lintContext: (
    context: LintContext,
    options?: LintRunOptions,
  ) => Effect.Effect<LintRunResult, LintRuleValidationError | LintExecutionError>;
  /** Loads project content (`Project | string`, or currently open `ProjectServiceKey.current`) and runs all rules. */
  readonly run: (
    projectOrDir?: Project | string,
    options?: LintRunOptions,
  ) => Effect.Effect<
    LintRunResult,
    LintRuleValidationError | LintExecutionError | ProjectNotOpenError
  >;
  /** Applies `rule.fix` for each diagnostic whose registered rule provides a `fix` handler. */
  readonly applyFixes: (
    diagnostics: readonly LintDiagnostic[],
    context: LintContext,
  ) => Effect.Effect<readonly LintAppliedFix[], LintExecutionError>;
}

function resolveCheckResult(
  rule: AnyLintRule,
  result: LintCheckResult,
): Effect.Effect<readonly LintDiagnostic[], LintRuleValidationError | LintExecutionError> {
  const toEffect = Effect.isEffect(result)
    ? result
    : result instanceof Promise
      ? Effect.tryPromise({
          try: () => result,
          catch: (cause) => cause,
        })
      : Effect.succeed(result);

  return toEffect.pipe(
    Effect.mapError((cause) =>
      cause instanceof LintRuleValidationError
        ? cause
        : new LintExecutionError({
            ruleId: rule.id,
            scope: rule.scope,
            phase: "check",
            cause,
            message: `[lint] rule "${rule.id}" (${rule.scope}) failed during check: ${cause instanceof Error ? cause.message : String(cause)}`,
          }),
    ),
    Effect.flatMap((findings) =>
      Effect.try({
        try: () => {
          if (!Array.isArray(findings)) {
            throw new LintRuleValidationError({
              ruleId: rule.id,
              message: `[lint] rule "${rule.id}" check() must return an array of findings`,
            });
          }
          return findings.map((finding) => normalizeLintDiagnostic(rule, finding));
        },
        catch: (error) =>
          error instanceof LintRuleValidationError
            ? error
            : new LintRuleValidationError({
                ruleId: rule.id,
                message: `[lint] rule "${rule.id}" emitted invalid findings: ${error instanceof Error ? error.message : String(error)}`,
              }),
      }),
    ),
  );
}

function normalizeFixResult(rule: AnyLintRule, raw: LintFixResult | boolean | void): LintFixResult {
  if (raw === undefined) {
    return { applied: true, description: `Applied fix from rule "${rule.id}"` };
  }
  if (typeof raw === "boolean") {
    return { applied: raw, description: `Applied fix from rule "${rule.id}"` };
  }
  return raw;
}

function resolveFixResult(
  rule: AnyLintRule,
  result: LintFixHandlerResult,
): Effect.Effect<LintFixResult, LintExecutionError> {
  const toEffect = Effect.isEffect(result)
    ? result
    : result instanceof Promise
      ? Effect.tryPromise({
          try: () => result,
          catch: (cause) => cause,
        })
      : Effect.succeed(result);

  return toEffect.pipe(
    Effect.map((raw) => normalizeFixResult(rule, raw)),
    Effect.mapError(
      (cause) =>
        new LintExecutionError({
          ruleId: rule.id,
          scope: rule.scope,
          phase: "fix",
          cause,
          message: `[lint] rule "${rule.id}" (${rule.scope}) failed during fix: ${cause instanceof Error ? cause.message : String(cause)}`,
        }),
    ),
  );
}

/**
 * Effect-native content lint service backed by `ScopedRegistry<string, AnyLintRule>`.
 * Built-in rules and project plugin `defineLintRule` contributions share one registry and diagnostic envelope.
 */
export class LintServiceKey extends Context.Service<LintServiceKey, LintServiceShape>()(
  "@takten/tools-host/LintService",
) {
  static makeLayer(options?: LintServiceOptions): Layer.Layer<LintServiceKey> {
    const includeBuiltins = options?.includeBuiltins ?? true;

    return Layer.effect(
      LintServiceKey,
      Effect.gen(function* () {
        const registry = new ScopedRegistry<string, AnyLintRule>("lint rule");
        const layerProjectService = Option.getOrUndefined(
          yield* Effect.serviceOption(ProjectServiceKey),
        );

        const register: LintServiceShape["register"] = (rule, owner = "plugin") =>
          registry.add(rule.id, rule, owner);

        const registerAll: LintServiceShape["registerAll"] = (rules, owner = "plugin") =>
          Effect.forEach(rules, (rule) => register(rule, owner), { discard: true });

        if (includeBuiltins) {
          yield* registerAll(BUILTIN_LINT_RULES, "takten").pipe(Effect.orDie);
        }

        const sortedRules = (): readonly AnyLintRule[] =>
          registry
            .entries()
            .map(([, rule]) => rule)
            .sort((a, b) => compareCodeUnit(a.id, b.id));

        const rules: LintServiceShape["rules"] = () => Effect.sync(sortedRules);

        const applyFixes: LintServiceShape["applyFixes"] = Effect.fn("LintService.applyFixes")(
          function* (
            diagnostics: readonly LintDiagnostic[],
            context: LintContext,
          ): Effect.fn.Return<readonly LintAppliedFix[], LintExecutionError> {
            const appliedFixes: LintAppliedFix[] = [];
            for (const diagnostic of diagnostics) {
              const rule = registry.get(diagnostic.ruleId);
              if (!rule?.fix) continue;
              const rawResult = yield* Effect.try({
                try: () => rule.fix!(diagnostic, context),
                catch: (cause) =>
                  new LintExecutionError({
                    ruleId: rule.id,
                    scope: rule.scope,
                    phase: "fix",
                    cause,
                    message: `[lint] rule "${rule.id}" (${rule.scope}) threw synchronously during fix: ${cause instanceof Error ? cause.message : String(cause)}`,
                  }),
              });
              const result = yield* resolveFixResult(rule, rawResult);
              appliedFixes.push({ diagnostic, result });
            }
            return appliedFixes;
          },
        );

        const lintContext: LintServiceShape["lintContext"] = Effect.fn("LintService.lintContext")(
          function* (
            context: LintContext,
            runOptions?: LintRunOptions,
          ): Effect.fn.Return<LintRunResult, LintRuleValidationError | LintExecutionError> {
            const scopeFilter = runOptions?.scopes ? new Set(runOptions.scopes) : undefined;
            const idFilter = runOptions?.ruleIds ? new Set(runOptions.ruleIds) : undefined;

            const activeRules = sortedRules().filter((rule) => {
              if (scopeFilter !== undefined && !scopeFilter.has(rule.scope)) return false;
              if (idFilter !== undefined && !idFilter.has(rule.id)) return false;
              return true;
            });

            const collected: LintDiagnostic[] = [];
            const rulesRun: string[] = [];

            for (const rule of activeRules) {
              rulesRun.push(rule.id);
              const rawCheck = yield* Effect.try({
                try: () => rule.check(context),
                catch: (cause) =>
                  new LintExecutionError({
                    ruleId: rule.id,
                    scope: rule.scope,
                    phase: "check",
                    cause,
                    message: `[lint] rule "${rule.id}" (${rule.scope}) threw synchronously during check: ${cause instanceof Error ? cause.message : String(cause)}`,
                  }),
              });
              const diagnostics = yield* resolveCheckResult(rule, rawCheck);
              collected.push(...diagnostics);
            }

            const sorted = sortLintDiagnostics(collected);
            const appliedFixes = runOptions?.fix === true ? yield* applyFixes(sorted, context) : [];

            return {
              diagnostics: sorted,
              appliedFixes,
              rulesRun,
            };
          },
        );

        const run: LintServiceShape["run"] = Effect.fn("LintService.run")(function* (
          projectOrDir?: Project | string,
          runOptions?: LintRunOptions,
        ): Effect.fn.Return<
          LintRunResult,
          LintRuleValidationError | LintExecutionError | ProjectNotOpenError
        > {
          let target: Project | string | undefined = projectOrDir;
          if (target === undefined) {
            const projSvc =
              Option.getOrUndefined(yield* Effect.serviceOption(ProjectServiceKey)) ??
              layerProjectService;
            if (!projSvc) {
              return yield* new ProjectNotOpenError({
                message: "[lint] no project passed and ProjectServiceKey is not available",
              });
            }
            target = yield* projSvc.current;
          }

          const context = yield* loadLintContext(target).pipe(
            Effect.mapError(
              (cause) =>
                new LintExecutionError({
                  ruleId: "takten/context-loader",
                  scope: "project",
                  phase: "check",
                  cause,
                  message: `[lint] failed to load project lint context: ${cause instanceof Error ? cause.message : String(cause)}`,
                }),
            ),
          );
          return yield* lintContext(context, runOptions);
        });

        return LintServiceKey.of({
          register,
          registerAll,
          rules,
          lintContext,
          run,
          applyFixes,
        });
      }),
    );
  }

  static readonly layer: Layer.Layer<LintServiceKey> = LintServiceKey.makeLayer();
}
