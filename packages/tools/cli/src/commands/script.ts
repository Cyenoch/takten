import { AssetsServiceKey, BuildServiceKey } from "@takten/build";
import { scriptPlan } from "@takten/session";
import {
  CliRegistryService,
  CliUsageError,
  definePlugin,
  jsonFlag,
  optionalDirArg,
  reserveStdout,
  ToolHostKey,
} from "@takten/tools-host";
import { Effect, Layer, Option, Schema } from "effect";
import { Argument, Command, Flag } from "effect/cli";

import { answer } from "../answer";
import { readInputEffect } from "../files";
import { selectedInput, snapshotFlags } from "../snapshot";

export const trustScriptsFlag = Flag.Boolean("trust-scripts").pipe(
  Flag.withDescription("Allow local TypeScript authoring scripts in this trusted project"),
  Flag.withDefault(false),
);

const reviewed = Schema.Union([
  scriptPlan,
  Schema.Struct({
    ok: Schema.Literal(true),
    problems: Schema.Array(Schema.Json),
    result: scriptPlan,
  }),
]);

export const scriptCommand = definePlugin({
  name: "command-script",
  requires: [CliRegistryService, ToolHostKey, BuildServiceKey, AssetsServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const cli = yield* CliRegistryService;
        const host = yield* ToolHostKey;
        const command = Command.make(
          "script",
          {
            ...snapshotFlags,
            request: Argument.String("request").pipe(
              Argument.withDescription("JSON input or reviewed plan file, or - for standard input"),
            ),
            dir: optionalDirArg(),
            trustScripts: trustScriptsFlag,
            apply: Flag.Boolean("apply").pipe(
              Flag.withDescription("Commit a previously reviewed plan"),
              Flag.withDefault(false),
            ),
            json: jsonFlag,
          },
          ({ request, dir, trustScripts, apply, json, source, expectedRevision }) =>
            Effect.gen(function* () {
              if (!trustScripts)
                return yield* new CliUsageError({
                  message: "Project scripts require --trust-scripts",
                });
              const text =
                request === "-"
                  ? yield* Effect.tryPromise({
                      try: () => Bun.stdin.text(),
                      catch: (cause) => cause,
                    })
                  : new TextDecoder().decode(yield* readInputEffect(request));
              const { applyScript, previewScript, scriptPreviewInput } = yield* Effect.tryPromise({
                try: () => import("../editing"),
                catch: (cause) => cause,
              });
              const selection = selectedInput(source, expectedRevision);
              const strict = { onExcessProperty: "error" as const };
              const payload = apply
                ? yield* Schema.decodeUnknownEffect(Schema.fromJsonString(reviewed))(text, strict)
                : yield* Schema.decodeUnknownEffect(Schema.fromJsonString(scriptPreviewInput))(
                    text,
                    strict,
                  );
              const print = reserveStdout();
              yield* host.project.open(Option.getOrElse(dir, () => "."));
              const result =
                "script" in payload
                  ? yield* previewScript(host, { ...payload, ...selection })
                  : yield* applyScript(
                      host,
                      "result" in payload ? payload.result : payload,
                      selection,
                    );
              answer(print, json, { problems: [], result }, [JSON.stringify(result, null, 2)]);
            }),
        ).pipe(
          Command.withDescription(
            "Preview a trusted script or apply its reviewed source and revision. Disk previews are read-only while the Editor is open.",
          ),
        );
        yield* cli.register(command, "command-script");
      }),
    ),
});
