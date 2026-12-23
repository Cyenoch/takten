import { AssetsServiceKey, BuildServiceKey } from "@takten/build";
import { runVfxBake, vfxBakeRequest, type VfxBakeRequest } from "@takten/editor/vfx-bake";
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
import { withSession } from "../editing";
import { readInputEffect } from "../files";
import {
  openSnapshot,
  resolveSource,
  savedInputs,
  selectedInput,
  snapshotFlags,
} from "../snapshot";

export const bakeVfx = Effect.fn("CLI.bakeVfx")(function* (host: ToolHost, input: VfxBakeRequest) {
  const { root } = yield* host.project.current;
  const source = yield* resolveSource(root, input.source);
  return yield* runVfxBake(root, input, {
    source,
    snapshot: openSnapshot(host, { source, expectedRevision: input.expectedRevision }),
    verify: (expectedRevision) =>
      source === "session"
        ? withSession(host, ({ client }) => client.request({ type: "list", expectedRevision }), {
            source,
          })
        : savedInputs(host, { source, expectedRevision }),
    publish: (request) =>
      withSession(host, ({ client }) => client.request({ type: "publishBake", input: request }), {
        source,
        pinUntilClose: true,
      }),
  });
});

export const vfxBakeDescription =
  "Compare WebGL2 or WebGPU frames with atlas playback over black and white. Export the reviewed bytes by repeating the request with accept {candidateHash, expectedRevision, idempotencyKey}.";
export const vfxBakeCommand = definePlugin({
  name: "command-vfx-bake",
  requires: [CliRegistryService, ToolHostKey, BuildServiceKey, AssetsServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const cli = yield* CliRegistryService;
        const host = yield* ToolHostKey;
        const command = Command.make(
          "vfx-bake",
          {
            request: Argument.String("request").pipe(
              Argument.withDescription("JSON request file or - for standard input"),
            ),
            ...snapshotFlags,
            dir: optionalDirArg(),
            json: jsonFlag,
          },
          ({ source, expectedRevision, request, dir, json }) =>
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
                Schema.fromJsonString(vfxBakeRequest),
              )(text, { onExcessProperty: "error" });
              yield* host.project.open(Option.getOrElse(dir, () => "."));
              const result = yield* bakeVfx(host, {
                ...input,
                ...selectedInput(source, expectedRevision),
              });
              const lines =
                result.status === "review"
                  ? [
                      `${result.times.length} frames, ${result.readbackBytes} readback bytes, ${result.pageCount} pages, ${result.bytes} PNG bytes`,
                      `Review ${result.candidateHash} at revision ${result.revision}`,
                      result.generation,
                      ...result.consumers.map((file) => "Used by " + file),
                    ]
                  : ["Published " + result.generation];
              answer(print, json, { problems: [], result }, [...lines, result.manifest]);
            }),
        ).pipe(Command.withDescription(vfxBakeDescription));
        yield* cli.register(command, "command-vfx-bake");
      }),
    ),
});
