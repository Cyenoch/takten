import { BuildServiceKey, detectStaleTypes } from "@takten/build";
import {
  CliExitError,
  CliRegistryService,
  definePlugin,
  formatProblem,
  jsonFlag,
  optionalDirArg,
  reserveStdout,
  ToolHostKey,
  type Problem,
} from "@takten/tools-host";
import { Effect, Layer, Option } from "effect";
import { Command, Flag } from "effect/cli";

import { answer, nextActionsForProblems } from "../answer";

export const typesCommand = definePlugin({
  name: "command-types",
  requires: [CliRegistryService, ToolHostKey, BuildServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const cli = yield* CliRegistryService;
        const host = yield* ToolHostKey;
        const build = yield* BuildServiceKey;
        const command = Command.make(
          "types",
          {
            dir: optionalDirArg(),
            check: Flag.Boolean("check").pipe(
              Flag.withDescription(
                "Check whether .takten generated types match current project inputs without modifying files",
              ),
              Flag.withDefault(false),
            ),
            json: jsonFlag,
          },
          ({ dir, check, json }) =>
            Effect.gen(function* () {
              const projectDir = Option.getOrElse(dir, () => ".");
              const project = yield* host.project.open(projectDir);
              const print = check || json ? reserveStdout() : console.error;
              const problems: Problem[] = [];
              if (!check) {
                // A failed import can still leave useful types for repairing the project.
                yield* build.generate((refused) => {
                  if (json) problems.push(...refused);
                  else console.error(refused.map(formatProblem).join("\n"));
                });
              }
              // A competing writer may own publication. Report what the next tsc will see.
              const status = detectStaleTypes(project);
              if (!status.fresh) {
                const file = status.staleInputs.find((item) => item !== ".takten/");
                problems.push({
                  severity: "error",
                  code: "types",
                  message: status.reason!,
                  ...(file !== undefined ? { file } : {}),
                  fix: "Run `takten types` to regenerate.",
                });
              }
              const next_actions = json
                ? nextActionsForProblems(["types", projectDir], problems)
                : undefined;
              const code = answer(
                print,
                json,
                {
                  problems,
                  result: check
                    ? {
                        fresh: status.fresh,
                        missing: status.missing,
                        staleInputs: status.staleInputs,
                        staleOutputs: status.staleOutputs,
                      }
                    : { generated: status.fresh },
                  ...(next_actions !== undefined ? { next_actions } : {}),
                },
                check && status.fresh ? ["Generated types in .takten/ are up to date."] : [],
              );
              if (code !== 0) return yield* new CliExitError({ code, message: "" });
            }),
        ).pipe(Command.withDescription("write .takten, which tsc needs in a fresh clone"));

        yield* cli.register(command, "command-types");
      }),
    ),
});
