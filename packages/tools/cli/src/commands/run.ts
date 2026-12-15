import { AssetsServiceKey, BuildServiceKey, runHeadless, syncTestHeadless } from "@takten/build";
import {
  CliExitError,
  CliRegistryService,
  CliUsageError,
  definePlugin,
  jsonFlag,
  optionalDirArg,
  reserveStdout,
  ToolHostKey,
  wholeNumberFlag,
} from "@takten/tools-host";
import { Effect, Layer, Option } from "effect";
import { Command, Flag } from "effect/cli";

import { answer, hashText, nextActionsForProblems } from "../answer";
import { assertNoFolderEffect } from "../files";

export const runCommand = definePlugin({
  name: "command-run",
  requires: [CliRegistryService, ToolHostKey, BuildServiceKey, AssetsServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const cli = yield* CliRegistryService;
        const host = yield* ToolHostKey;
        const command = Command.make(
          "run",
          {
            dir: optionalDirArg(),
            steps: wholeNumberFlag("steps", {
              max: 0xffffffff,
              description: "Number of simulation steps to run",
            }),
            seed: wholeNumberFlag("seed", {
              max: 0xffffffff,
              description: "Deterministic RNG seed",
            }).pipe(Flag.optional),
            scene: Flag.String("scene").pipe(
              Flag.withDescription("Start scene file"),
              Flag.optional,
            ),
            record: Flag.String("record").pipe(
              Flag.withDescription("Write recording to file"),
              Flag.optional,
            ),
            synctest: wholeNumberFlag("synctest", {
              min: 1,
              max: 60,
              description: "Rollback depth to verify",
            }).pipe(Flag.optional),
            inputScript: Flag.String("input-script").pipe(
              Flag.withDescription(
                "Project-relative sync-test script with a default (app, step) => void export",
              ),
              Flag.optional,
            ),
            // The only mode so far; accepted so scripts can already say what they mean.
            headless: Flag.Boolean("headless").pipe(
              Flag.withDescription("Run without a screen (default)"),
              Flag.withDefault(false),
            ),
            json: jsonFlag,
          },
          ({ dir, steps, seed, scene, record, synctest, inputScript, json }) =>
            Effect.gen(function* () {
              const depth = Option.getOrElse(synctest, () => 0);
              const recordPath = Option.getOrUndefined(record);
              const script = Option.getOrUndefined(inputScript);
              if (script !== undefined && depth === 0) {
                return yield* new CliUsageError({ message: "--input-script requires --synctest" });
              }
              if (depth > 0 && recordPath !== undefined) {
                return yield* new CliUsageError({
                  message: "--synctest runs steps more than once, which --record cannot record",
                });
              }
              if (recordPath !== undefined) {
                yield* assertNoFolderEffect("--record", recordPath);
              }
              const print = reserveStdout();
              yield* host.project.open(Option.getOrElse(dir, () => "."));
              const seedValue = Option.getOrUndefined(seed);
              const sceneValue = Option.getOrUndefined(scene);

              const finish = (
                { steps: step, hash }: { steps: number; hash: number },
                fault?: string,
              ) => {
                const result = { steps: step, hash: hashText(hash) };
                if (fault === undefined) {
                  return answer(print, json, { problems: [], result }, [
                    `step ${step} hash ${result.hash}`,
                  ]);
                }
                const problem = { severity: "error", code: "synctest", message: fault } as const;
                const next_actions = json
                  ? nextActionsForProblems(["run", Option.getOrElse(dir, () => ".")], [problem])
                  : undefined;
                return answer(print, json, {
                  problems: [problem],
                  result,
                  ...(next_actions !== undefined ? { next_actions } : {}),
                });
              };

              if (depth > 0) {
                const { fault, ...result } = yield* syncTestHeadless(host, {
                  steps,
                  depth,
                  seed: seedValue,
                  scene: sceneValue,
                  inputScript: script,
                });
                const code = finish(result, fault);
                if (code !== 0) return yield* new CliExitError({ code, message: "" });
                return;
              }

              const result = yield* runHeadless(host, {
                steps,
                seed: seedValue,
                scene: sceneValue,
                record: recordPath !== undefined,
              });
              if (result.recording && recordPath !== undefined) {
                yield* Effect.tryPromise({
                  try: () => Bun.write(recordPath, result.recording!),
                  catch: (error) => error,
                });
              }
              const code = finish(result);
              if (code !== 0) return yield* new CliExitError({ code, message: "" });
            }),
        ).pipe(
          Command.withDescription("simulate N steps without a screen and print the state hash"),
        );

        yield* cli.register(command, "command-run");
      }),
    ),
});
