import {
  AssetsServiceKey,
  BuildServiceKey,
  runHeadless,
  syncTestHeadless,
  type HeadlessRun,
} from "@takten/build";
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

import { openSnapshot, selectedInput, snapshotFlags, runReceipt } from "../snapshot";
import { sceneFlag } from "../sceneSelection";
import { defaultSteps, maxSteps, modes, playtest, playtestDescription } from "../playtest";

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
        yield* cli.register(
          Command.make(
            "playtest",
            {
              ...snapshotFlags,
              dir: optionalDirArg(),
              json: jsonFlag,
              mode: Flag.Literals("mode", modes).pipe(Flag.withDefault("search")),
              budget: wholeNumberFlag("budget", { max: maxSteps, default: defaultSteps }),
              target: Flag.String("target").pipe(Flag.optional),
              claim: wholeNumberFlag("claim", { min: 1, max: maxSteps }).pipe(Flag.optional),
            },
            ({ dir, json, source, expectedRevision, mode, budget, target, claim }) =>
              Effect.gen(function* () {
                const print = reserveStdout();
                yield* host.project.open(Option.getOrElse(dir, () => "."));
                const result = yield* playtest(host, {
                  ...selectedInput(source, expectedRevision),
                  mode,
                  budget,
                  ...(Option.isSome(target) && { target: target.value }),
                  ...(Option.isSome(claim) && { claim: claim.value }),
                });
                answer(print, json, { problems: [], result }, [JSON.stringify(result, null, 2)]);
              }),
          ).pipe(Command.withDescription(playtestDescription)),
          "command-run",
        );
        const command = Command.make(
          "run",
          {
            ...snapshotFlags,
            dir: optionalDirArg(),
            steps: wholeNumberFlag("steps", {
              max: 0xffffffff,
              description: "Number of simulation steps to run",
            }),
            seed: wholeNumberFlag("seed", {
              max: 0xffffffff,
              description: "Deterministic RNG seed",
            }).pipe(Flag.optional),
            scene: sceneFlag,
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
          ({
            source,
            expectedRevision,
            dir,
            steps,
            seed,
            scene,
            record,
            synctest,
            inputScript,
            json,
          }) =>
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
              const view = yield* openSnapshot(host, selectedInput(source, expectedRevision));
              const seedValue = Option.getOrUndefined(seed);
              const sceneValue = Option.getOrUndefined(scene);

              const finish = (
                { steps: step, hash, launch, initialHash }: HeadlessRun,
                fault?: string,
              ) => {
                const result = {
                  ...runReceipt(view.receipt, "headless", seedValue),
                  steps: step,
                  hash: hashText(hash),
                  initialHash: hashText(initialHash),
                  launch,
                };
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
                const { fault, ...result } = yield* syncTestHeadless(view.host, {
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

              const result = yield* runHeadless(view.host, {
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
            }).pipe(Effect.scoped),
        ).pipe(
          Command.withDescription("simulate N steps without a screen and print the state hash"),
        );

        yield* cli.register(command, "command-run");
      }),
    ),
});
