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
import { Argument, Command } from "effect/cli";

import { openSnapshot, selectedInput, snapshotFlags } from "../snapshot";
import { sceneFlag } from "../sceneSelection";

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
            ...snapshotFlags,
            recording: Argument.String("recording").pipe(
              Argument.withDescription("Recording, .takten-repro or problem report file"),
            ),
            dir: optionalDirArg(),
            scene: sceneFlag,
            json: jsonFlag,
          },
          ({ recording, dir, scene, json, source, expectedRevision }) =>
            Effect.gen(function* () {
              const bytes = yield* readInputEffect(recording);
              const print = reserveStdout();
              yield* host.project.open(Option.getOrElse(dir, () => "."));
              const view = yield* openSnapshot(host, selectedInput(source, expectedRevision));
              const result = yield* replayHeadless(view.host, bytes, {
                scene: Option.getOrUndefined(scene),
              });
              const { diverged, summary } = result;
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
                result: { ...view.receipt, ...result },
                ...(next_actions.length > 0 ? { next_actions } : {}),
              });
              if (code !== 0) return yield* new CliExitError({ code, message: "" });
            }).pipe(Effect.scoped),
        ).pipe(
          Command.withDescription(
            "play a recording or problem report and say where the game differs",
          ),
        );

        yield* cli.register(command, "command-replay");
      }),
    ),
});
