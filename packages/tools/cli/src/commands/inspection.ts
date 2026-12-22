import { AssetsServiceKey, BuildServiceKey } from "@takten/build";
import { explainInput, impactInput } from "@takten/session";
import {
  CliRegistryService,
  definePlugin,
  jsonFlag,
  optionalDirArg,
  reserveStdout,
  ToolHostKey,
} from "@takten/tools-host";
import { Effect, Layer, Option, Schema } from "effect";
import { Argument, Command } from "effect/cli";

import { answer } from "../answer";
import { readInputEffect } from "../files";
import { selectedInput, snapshotFlags } from "../snapshot";

export const inspectionCommand = definePlugin({
  name: "command-inspection",
  requires: [CliRegistryService, ToolHostKey, BuildServiceKey, AssetsServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const cli = yield* CliRegistryService;
        const host = yield* ToolHostKey;
        for (const type of ["explain", "impact"] as const) {
          const command = Command.make(
            type,
            {
              ...snapshotFlags,
              request: Argument.String("request").pipe(
                Argument.withDescription("JSON request file or - for standard input"),
              ),
              dir: optionalDirArg(),
              json: jsonFlag,
            },
            ({ request, dir, json, source, expectedRevision }) =>
              Effect.gen(function* () {
                const text =
                  request === "-"
                    ? yield* Effect.tryPromise({
                        try: () => Bun.stdin.text(),
                        catch: (cause) => cause,
                      })
                    : new TextDecoder().decode(yield* readInputEffect(request));
                const options = { onExcessProperty: "error" as const };
                const selection = selectedInput(source, expectedRevision);
                const strict = selection.expectedRevision
                  ? { expectedRevision: selection.expectedRevision }
                  : {};
                const payload =
                  type === "explain"
                    ? {
                        type,
                        ...(yield* Schema.decodeUnknownEffect(Schema.fromJsonString(explainInput))(
                          text,
                          options,
                        )),
                        ...strict,
                      }
                    : {
                        type,
                        ...(yield* Schema.decodeUnknownEffect(Schema.fromJsonString(impactInput))(
                          text,
                          options,
                        )),
                        ...strict,
                      };
                const print = reserveStdout();
                yield* host.project.open(Option.getOrElse(dir, () => "."));
                const { withSession } = yield* Effect.tryPromise({
                  try: () => import("../editing"),
                  catch: (cause) => cause,
                });
                const result = yield* withSession(
                  host,
                  ({ client }) => client.request(payload),
                  selection,
                );
                answer(print, json, { problems: [], result }, [JSON.stringify(result, null, 2)]);
              }),
          ).pipe(
            Command.withDescription(
              type === "explain"
                ? "trace a field to its sources and permitted commands"
                : "preview effective scene changes for a command batch",
            ),
          );
          yield* cli.register(command, "command-inspection");
        }
      }),
    ),
});
