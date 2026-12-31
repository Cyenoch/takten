import { AssetsServiceKey, BuildServiceKey } from "@takten/build";
import { modelTools, runModelTool, modelError } from "@takten/media/model-tools";
import { saveScope } from "@takten/session";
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
import { activeLayers } from "../modelLayers";
import { selectedInput, snapshotFlags } from "../snapshot";
import { withSession } from "../editing";

const requestFlags = {
  request: Argument.String("request").pipe(
    Argument.withDescription("JSON request file or - for standard input"),
  ),
  dir: optionalDirArg(),
  json: jsonFlag,
};
const readRequest = Effect.fn("Models.readRequest")(function* (request: string) {
  const text =
    request === "-"
      ? yield* Effect.tryPromise({ try: () => Bun.stdin.text(), catch: modelError })
      : new TextDecoder().decode(yield* readInputEffect(request));
  return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.JsonObject))(text).pipe(
    Effect.mapError(modelError),
  );
});

export const modelsCommand = definePlugin({
  name: "command-models",
  requires: [CliRegistryService, ToolHostKey, BuildServiceKey, AssetsServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const cli = yield* CliRegistryService;
        const host = yield* ToolHostKey;
        for (const family of ["voxel", "motion", "collision"] as const) {
          const subcommand = (action: "inspect" | "preview" | "export" | "accept" | "bake") => {
            const tool = modelTools.find((item) => item.name === family + "." + action)!;
            return Command.make(
              action,
              { ...requestFlags, ...snapshotFlags },
              ({ request, dir, json, source, expectedRevision }) =>
                Effect.gen(function* () {
                  const print = reserveStdout();
                  const input = yield* readRequest(request);
                  yield* host.project.open(Option.getOrElse(dir, () => "."));
                  const { result } = yield* runModelTool(
                    host,
                    tool,
                    { ...input, ...selectedInput(source, expectedRevision) },
                    { publishImages: true, activeLayers: activeLayers(host) },
                  );
                  answer(print, json, { problems: [], result }, [JSON.stringify(result, null, 2)]);
                }),
            ).pipe(Command.withDescription(tool.description));
          };
          yield* cli.register(
            Command.make(family).pipe(
              Command.withDescription(
                family === "collision"
                  ? "Review and accept collision geometry."
                  : "Inspect, preview and export " +
                      family +
                      " assets. Use inspect with topic schema for the request catalog.",
              ),
              Command.withSubcommands([
                subcommand("inspect"),
                subcommand("preview"),
                subcommand(family === "collision" ? "accept" : "export"),
                ...(family === "motion" ? [subcommand("bake")] : []),
              ]),
            ),
            "command-models",
          );
        }
        const list = Command.make(
          "list",
          { dir: optionalDirArg(), json: jsonFlag, ...snapshotFlags },
          ({ dir, json, source, expectedRevision }) =>
            Effect.gen(function* () {
              const print = reserveStdout();
              yield* host.project.open(Option.getOrElse(dir, () => "."));
              const selection = selectedInput(source, expectedRevision);
              const result = yield* withSession(
                host,
                ({ client }) =>
                  client.request({
                    type: "list",
                    ...(selection.expectedRevision && {
                      expectedRevision: selection.expectedRevision,
                    }),
                  }),
                { ...selection, pinUntilClose: true },
              );
              answer(print, json, { problems: [], result }, [JSON.stringify(result, null, 2)]);
            }),
        ).pipe(
          Command.withDescription(
            "Review editable files, unsaved changes, conflicts and contributors at one revision.",
          ),
        );
        yield* cli.register(list, "command-models");
        const save = Command.make("save", requestFlags, ({ request, dir, json }) =>
          Effect.gen(function* () {
            const print = reserveStdout();
            const scope = yield* Schema.decodeUnknownEffect(saveScope)(
              yield* readRequest(request),
              { onExcessProperty: "error" },
            ).pipe(Effect.mapError(modelError));
            yield* host.project.open(Option.getOrElse(dir, () => "."));
            const result = yield* withSession(
              host,
              ({ client }) => client.request({ type: "save", ...scope }),
              { source: "session" },
            );
            answer(print, json, { problems: [], result }, [JSON.stringify(result, null, 2)]);
          }),
        ).pipe(
          Command.withDescription(
            "Save reviewed Editor files with expectedRevision and shared contributors.",
          ),
        );
        yield* cli.register(save, "command-models");
      }),
    ),
});
