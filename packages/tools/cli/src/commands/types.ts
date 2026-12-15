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
              if (check) {
                const print = reserveStdout();
                const status = detectStaleTypes(project);
                const firstInput = status.staleInputs.find((item) => item !== ".takten/");
                const problems: Problem[] = status.fresh
                  ? []
                  : [
                      {
                        severity: "error",
                        code: "types",
                        message: status.reason!,
                        ...(firstInput !== undefined ? { file: firstInput } : {}),
                        fix: "Run `takten types` to regenerate.",
                      },
                    ];
                const next_actions = json
                  ? nextActionsForProblems(["types", projectDir], problems)
                  : undefined;
                const code = answer(
                  print,
                  json,
                  {
                    problems,
                    result: {
                      fresh: status.fresh,
                      missing: status.missing,
                      staleInputs: status.staleInputs,
                      staleOutputs: status.staleOutputs,
                    },
                    ...(next_actions !== undefined ? { next_actions } : {}),
                  },
                  status.fresh ? ["Generated types in .takten/ are up to date."] : [],
                );
                if (code !== 0) return yield* new CliExitError({ code, message: "" });
                return;
              }

              const refused: Problem[] = [];
              const print = json ? reserveStdout() : undefined;
              // The types do not depend on it, and who repairs it may need them.
              yield* build.generate((problems) => {
                refused.push(...problems);
                if (!json) console.error(problems.map(formatProblem).join("\n"));
              });
              if (print !== undefined) {
                const code = answer(print, true, {
                  problems: refused,
                  result: { generated: true },
                });
                if (code !== 0) return yield* new CliExitError({ code, message: "" });
              }
            }),
        ).pipe(Command.withDescription("write .takten, which tsc needs in a fresh clone"));

        yield* cli.register(command, "command-types");
      }),
    ),
});
