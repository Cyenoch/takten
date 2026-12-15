import { AssetsServiceKey, BuildServiceKey, replayHeadless } from "@takten/build";
import {
  CliExitError,
  CliRegistryService,
  definePlugin,
  jsonFlag,
  optionalDirArg,
  reserveStdout,
  ToolHostKey,
} from "@takten/tools-host";
import { Effect, Layer, Option } from "effect";
import { Argument, Command, Flag } from "effect/cli";

import { answer, nextActionsForProblems } from "../answer";
import { readInputEffect } from "../files";

export const replayCommand = definePlugin({
  name: "command-replay",
  requires: [CliRegistryService, ToolHostKey, BuildServiceKey, AssetsServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const cli = yield* CliRegistryService;
        const host = yield* ToolHostKey;
        const command = Command.make(
          "replay",
          {
            recording: Argument.String("recording").pipe(
              Argument.withDescription("Recording or problem report file"),
            ),
            dir: optionalDirArg(),
            scene: Flag.String("scene").pipe(Flag.withDescription("Scene file"), Flag.optional),
            json: jsonFlag,
          },
          ({ recording, dir, scene, json }) =>
            Effect.gen(function* () {
              const bytes = yield* readInputEffect(recording);
              const print = reserveStdout();
              yield* host.project.open(Option.getOrElse(dir, () => "."));
              const { diverged, summary } = yield* replayHeadless(host, bytes, {
                scene: Option.getOrUndefined(scene),
              });
              if (!json) {
                print(summary);
                if (diverged) return yield* new CliExitError({ code: 1, message: "" });
                return;
              }
              const problem = { severity: "error", code: "recording", message: summary } as const;
              const problems = diverged ? [problem] : [];
              const next_actions = nextActionsForProblems(
                ["replay", recording, Option.getOrElse(dir, () => ".")],
                problems,
              );
              const code = answer(print, true, {
                problems,
                result: { diverged, summary },
                ...(next_actions.length > 0 ? { next_actions } : {}),
              });
              if (code !== 0) return yield* new CliExitError({ code, message: "" });
            }),
        ).pipe(
          Command.withDescription(
            "play a recording or problem report and say where the game differs",
          ),
        );

        yield* cli.register(command, "command-replay");
      }),
    ),
});
