import { inspectVfxFrames, vfxInspectionSchema } from "@takten/editor";
import {
  CliRegistryService,
  definePlugin,
  jsonFlag,
  optionalDirArg,
  reserveStdout,
  ToolHostKey,
  type ToolHost,
} from "@takten/tools-host";
import { Effect, Layer, Option, Schema } from "effect";
import { Argument, Command } from "effect/cli";
import { answer } from "../answer";
import { readInputEffect } from "../files";
import { openSnapshot, selectedInput, snapshotFields, snapshotFlags } from "../snapshot";

export const inspectionInput = Schema.Struct({ ...vfxInspectionSchema.fields, ...snapshotFields });
export const inspectEffect = Effect.fn("Tools.inspectEffect")(function* (
  host: ToolHost,
  { source, expectedRevision, ...request }: typeof inspectionInput.Type,
) {
  const snapshot = yield* openSnapshot(host, {
    ...(source && { source }),
    ...(expectedRevision && { expectedRevision }),
  });
  return yield* inspectVfxFrames(snapshot, request);
}, Effect.scoped);

export const inspectDescription =
  "Sample a .vfx.json file at ordered local times (0–10 seconds). Supply a trace, camera, visible layers or a logical particle. Set rendered for PNG frames. Uses the accepted session when attached, otherwise disk.";
export const vfxInspectCommand = definePlugin({
  name: "command-vfx-inspect",
  requires: [CliRegistryService, ToolHostKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const cli = yield* CliRegistryService;
        const host = yield* ToolHostKey;
        const command = Command.make(
          "vfx-inspect",
          {
            request: Argument.String("request").pipe(
              Argument.withDescription("JSON request file or - for standard input"),
            ),
            dir: optionalDirArg(),
            json: jsonFlag,
            ...snapshotFlags,
          },
          ({ request, dir, json, source, expectedRevision }) =>
            Effect.gen(function* () {
              const print = reserveStdout();
              const text =
                request === "-"
                  ? yield* Effect.tryPromise({
                      try: () => Bun.stdin.text(),
                      catch: (cause) => cause,
                    })
                  : new TextDecoder().decode(yield* readInputEffect(request));
              const input = yield* Schema.decodeUnknownEffect(
                Schema.fromJsonString(inspectionInput),
              )(text, { onExcessProperty: "error" });
              yield* host.project.open(Option.getOrElse(dir, () => "."));
              const result = yield* inspectEffect(host, {
                ...input,
                ...selectedInput(source, expectedRevision),
              });
              answer(print, json, { problems: [], result }, [JSON.stringify(result, null, 2)]);
            }),
        ).pipe(Command.withDescription(inspectDescription));
        yield* cli.register(command, "command-vfx-inspect");
      }),
    ),
});
