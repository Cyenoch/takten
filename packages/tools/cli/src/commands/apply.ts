import { AssetsServiceKey, BuildServiceKey } from "@takten/build";
import {
  cliExitCode,
  CliExitError,
  cliProblemsOf,
  CliRegistryService,
  definePlugin,
  jsonFlag,
  optionalDirArg,
  reserveStdout,
  ToolHostKey,
} from "@takten/tools-host";
import { Effect, Layer, Option, Result, Schema } from "effect";
import { Argument, Command, Flag } from "effect/cli";

import { answer, answerText, nextActionsForProblems, type NextAction } from "../answer";
import { readInputEffect } from "../files";
import { selectedInput, snapshotFlags } from "../snapshot";
import { quoteShellArg } from "./new";

function buildApplyNextActions(
  editArg: string,
  dir: Option.Option<string>,
  options: {
    readonly dryRun: boolean;
    readonly source?: "disk" | "session";
    readonly revision?: string;
    readonly idempotencyKey?: string;
    readonly replay?: boolean;
  },
): NextAction[] {
  const projectDir = Option.getOrElse(dir, () => ".");
  const suffix = projectDir === "." ? "" : ` ${quoteShellArg(projectDir)}`;
  const keyArg =
    options.idempotencyKey !== undefined
      ? ` --idempotency-key ${quoteShellArg(options.idempotencyKey)}`
      : "";
  const actions: NextAction[] = [];
  if (options.dryRun && !options.replay) {
    const condition = options.revision
      ? ` --source ${options.source} --expected-revision ${quoteShellArg(options.revision)}`
      : "";
    actions.push({
      command: `takten apply ${quoteShellArg(editArg)}${suffix}${keyArg}${condition} --json`,
      description: "Commit the previewed edit atomically",
    });
  }
  actions.push({
    command: `takten query scene.bounds${suffix} --json`,
    description: "Inspect updated entity bounds and coordinates",
  });
  actions.push({
    command: `takten check${suffix} --json`,
    description: "Verify types, scene validation, assets, and recordings",
  });
  return actions;
}

export const applyCommand = definePlugin({
  name: "command-apply",
  requires: [CliRegistryService, ToolHostKey, BuildServiceKey, AssetsServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const cli = yield* CliRegistryService;
        const host = yield* ToolHostKey;
        const command = Command.make(
          "apply",
          {
            ...snapshotFlags,
            edit: Argument.String("edit").pipe(
              Argument.withDescription("Edit JSON file path or - for standard input"),
            ),
            dir: optionalDirArg(),
            dryRun: Flag.Boolean("dry-run").pipe(
              Flag.withDescription(
                "Validate and preview entity/component diffs without modifying files or session",
              ),
              Flag.withDefault(false),
            ),
            idempotencyKey: Flag.String("idempotency-key").pipe(
              Flag.withDescription(
                "Bounded idempotency key to deduplicate retries and reject conflicts",
              ),
              Flag.optional,
            ),
            json: jsonFlag,
          },
          ({ edit, dir, dryRun, idempotencyKey, json, source, expectedRevision }) =>
            Effect.gen(function* () {
              const {
                applyEdit,
                describeEdit,
                dryRunEdit,
                editSchema,
                importAgain,
                importProject,
              } = yield* Effect.tryPromise({
                try: () => import("../editing"),
                catch: (error) => error,
              });
              const name = edit === "-" ? "standard input" : edit;
              const text =
                edit === "-"
                  ? yield* Effect.tryPromise({
                      try: () => Bun.stdin.text(),
                      catch: (error) => error,
                    })
                  : new TextDecoder().decode(yield* readInputEffect(name));
              let parsed: unknown;
              try {
                parsed = JSON.parse(text);
              } catch (cause) {
                return yield* Effect.fail(
                  new Error(`[apply] ${name} is not JSON: ${(cause as Error).message}`, { cause }),
                );
              }
              const print = reserveStdout();
              const rawDryRun =
                typeof parsed === "object" &&
                parsed !== null &&
                !Array.isArray(parsed) &&
                (parsed as { readonly dryRun?: unknown }).dryRun === true;
              const preDryRun = dryRun || rawDryRun;
              const preEmitJson = json || (preDryRun && !process.stdout.isTTY);

              yield* Effect.gen(function* () {
                yield* host.project.open(Option.getOrElse(dir, () => "."));
                const decoded = Schema.decodeUnknownResult(editSchema)(parsed, {
                  errors: "all",
                  onExcessProperty: "error",
                });
                if (Result.isFailure(decoded)) {
                  return yield* Effect.fail(
                    new Error(`[apply] ${name} is not an edit:\n${decoded.failure.message}`),
                  );
                }

                const effectiveDryRun = dryRun || decoded.success.dryRun === true;
                const effectiveKey =
                  Option.getOrUndefined(idempotencyKey) ?? decoded.success.idempotencyKey;
                if (effectiveKey !== undefined && effectiveKey.trim().length === 0) {
                  return yield* Effect.fail(
                    new Error("[apply] INVALID_INPUT: idempotencyKey must not be empty"),
                  );
                }
                const editPayload = {
                  ...decoded.success,
                  ...selectedInput(source, expectedRevision),
                  dryRun: effectiveDryRun,
                  ...(effectiveKey !== undefined ? { idempotencyKey: effectiveKey } : {}),
                };
                const emitJson = json || (effectiveDryRun && !process.stdout.isTTY);

                if (effectiveDryRun) {
                  const preview = yield* dryRunEdit(host, editPayload);
                  const next_actions = buildApplyNextActions(edit, dir, {
                    dryRun: true,
                    revision: preview.revision,
                    source: preview.source,
                    idempotencyKey: effectiveKey,
                    replay: preview.replay,
                  });
                  const summary = preview.replay
                    ? "dry-run: idempotent replay (0 changes)"
                    : `dry-run: ${preview.entities.length} entities, ${preview.ops.length} ops (${preview.source} ${preview.revision})`;
                  answer(print, emitJson, { problems: [], result: preview, next_actions }, [
                    summary,
                  ]);
                  return;
                }

                const refused = yield* importProject(host);
                const applied = yield* applyEdit(host, editPayload);
                if (emitJson) {
                  const importFollowup = refused.length > 0 ? yield* importAgain(host) : undefined;
                  const next_actions = buildApplyNextActions(edit, dir, {
                    dryRun: false,
                    idempotencyKey: effectiveKey,
                    replay: applied.replay,
                  });
                  answer(print, true, {
                    problems: [],
                    result: {
                      ...applied,
                      ...(importFollowup !== undefined ? { importFollowup } : {}),
                    },
                    next_actions,
                  });
                  return;
                }

                print(describeEdit(applied));
                if (refused.length > 0) print(yield* importAgain(host));
              }).pipe(
                Effect.catch((error) => {
                  if (!json && preEmitJson) {
                    const problems = cliProblemsOf(error);
                    const dirVal = Option.getOrUndefined(dir);
                    const actionArgs = [
                      "apply",
                      ...(preDryRun ? ["--dry-run"] : []),
                      edit,
                      ...(dirVal !== undefined ? [dirVal] : []),
                    ];
                    const next_actions = nextActionsForProblems(actionArgs, problems, {
                      dryRun: preDryRun,
                    });
                    print(answerText({ problems, next_actions }));
                    return Effect.fail(new CliExitError({ message: "", code: cliExitCode(error) }));
                  }
                  return Effect.fail(error);
                }),
              );
            }),
        ).pipe(Command.withDescription("run editing commands on scenes and prefabs"));

        yield* cli.register(command, "command-apply");
      }),
    ),
});
