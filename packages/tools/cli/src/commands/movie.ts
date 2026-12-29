import { AssetsServiceKey, BuildServiceKey } from "@takten/build";
import { exportMovie, MOVIE_DEFAULTS } from "@takten/build/play";
import {
  CliRegistryService,
  CliUsageError,
  definePlugin,
  jsonFlag,
  optionalDirArg,
  reserveStdout,
  ServerServiceKey,
  ToolHostKey,
  wholeNumberFlag,
} from "@takten/tools-host";
import { Effect, Layer, Option } from "effect";
import { Command, Flag } from "effect/cli";

import { answerText } from "../answer";
import { openSnapshot, runReceipt, selectedInput, snapshotFlags } from "../snapshot";

export const movieCommand = definePlugin({
  name: "command-movie",
  requires: [CliRegistryService, ToolHostKey, BuildServiceKey, AssetsServiceKey, ServerServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const cli = yield* CliRegistryService;
        const host = yield* ToolHostKey;
        const command = Command.make(
          "movie",
          {
            ...snapshotFlags,
            dir: optionalDirArg(),
            sequence: Flag.String("sequence").pipe(
              Flag.withDescription("Project-relative spatial .timeline.json file"),
            ),
            out: Flag.String("out").pipe(Flag.withDescription("New output .mp4 file")),
            size: Flag.String("size").pipe(
              Flag.withDescription("Even output dimensions as WxH"),
              Flag.withDefault(`${MOVIE_DEFAULTS.width}x${MOVIE_DEFAULTS.height}`),
            ),
            fps: wholeNumberFlag("fps", {
              min: 1,
              max: 120,
              description:
                "Output frames per second (default: 30 or the sequence step rate, whichever is lower)",
            }).pipe(Flag.optional),
            seed: wholeNumberFlag("seed", {
              max: 0xffffffff,
              default: MOVIE_DEFAULTS.seed,
              description: "Deterministic RNG seed",
            }),
            json: jsonFlag,
          },
          ({ dir, sequence, size, source, expectedRevision, seed, fps, out, json }) =>
            Effect.gen(function* () {
              const dimensions = /^([1-9]\d{0,3})x([1-9]\d{0,3})$/.exec(size);
              if (!dimensions)
                return yield* new CliUsageError({ message: "--size expects WxH, e.g. 1920x1080" });
              const print = reserveStdout();
              yield* host.project.open(Option.getOrElse(dir, () => "."));
              const view = yield* openSnapshot(host, selectedInput(source, expectedRevision));
              const movie = yield* exportMovie(view.host, {
                file: sequence,
                out,
                seed,
                ...(Option.isSome(fps) && { fps: fps.value }),
                width: Number(dimensions[1]),
                height: Number(dimensions[2]),
              });
              if (json) {
                print(
                  answerText({
                    problems: [],
                    result: { ...runReceipt(view.receipt, "web-dev", seed), ...movie },
                  }),
                );
              } else {
                print(
                  `${movie.frames} frames at ${movie.fps} fps with stereo sound in ${movie.path}`,
                );
              }
            }).pipe(Effect.scoped),
        ).pipe(
          Command.withDescription("export a spatial timeline with game audio to MP4 using FFmpeg"),
        );
        yield* cli.register(command, "command-movie");
      }),
    ),
});
