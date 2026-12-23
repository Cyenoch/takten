import { AssetsServiceKey, BuildServiceKey, inspectionQuery } from "@takten/build";
import {
  CliExitError,
  CliRegistryService,
  definePlugin,
  jsonFlag,
  optionalDirArg,
  reserveStdout,
  ToolHostKey,
} from "@takten/tools-host";
import { Effect, Layer, Option, Schema } from "effect";
import { Argument, Command, Flag } from "effect/cli";

import { answer } from "../answer";
import { openInspection } from "../replayInspection";
import { selectedInput, snapshotFlags } from "../snapshot";

export const replayInspectCommand = definePlugin({
  name: "command-replay-inspect",
  requires: [CliRegistryService, ToolHostKey, BuildServiceKey, AssetsServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const cli = yield* CliRegistryService;
        const host = yield* ToolHostKey;
        const command = Command.make(
          "replay-inspect",
          {
            recording: Argument.String("recording").pipe(
              Argument.withDescription("Recording, .takten-repro or problem report file"),
            ),
            dir: optionalDirArg(),
            ...snapshotFlags,
            query: Flag.String("query").pipe(
              Flag.withDescription(
                'JSON operation (open, seek, compare, events, history, motion.layers, physics3d.inspect, navigation3d.inspect or verify), e.g. {"op":"seek","step":12}',
              ),
              Flag.withDefault('{"op":"open"}'),
            ),
            json: jsonFlag,
          },
          ({ recording, dir, source, expectedRevision, query, json }) =>
            Effect.scoped(
              Effect.gen(function* () {
                const print = reserveStdout();
                const operation = yield* Schema.decodeUnknownEffect(
                  Schema.fromJsonString(inspectionQuery),
                )(query, { onExcessProperty: "error" });
                yield* host.project.open(Option.getOrElse(dir, () => "."));
                const inspection = yield* openInspection(
                  host,
                  recording,
                  selectedInput(source, expectedRevision),
                  "cli",
                );
                const result = yield* inspection.query(operation);
                const problem = {
                  severity: "error",
                  code: "recording",
                  message: result.summary,
                } as const;
                const code = answer(
                  print,
                  json,
                  { problems: result.passed ? [] : [problem], result },
                  json ? [] : [JSON.stringify(result, null, 2)],
                );
                if (code !== 0) return yield* new CliExitError({ code, message: "" });
              }),
            ),
        ).pipe(
          Command.withDescription(
            "inspect an isolated replay or verify an explicit candidate assertion",
          ),
        );
        yield* cli.register(command, "command-replay-inspect");
      }),
    ),
});
