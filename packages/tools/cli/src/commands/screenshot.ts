import { statSync } from "node:fs";
import { stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  AssetsServiceKey,
  BuildServiceKey,
  captureScreenshot,
  isScreenshotScenarioPath,
  loadScreenshotScenario,
} from "@takten/build";
import {
  CliRegistryService,
  CliUsageError,
  definePlugin,
  jsonFlag,
  reserveStdout,
  ServerServiceKey,
  ToolHostKey,
  wholeNumberFlag,
} from "@takten/tools-host";
import { Effect, Layer, Option } from "effect";
import { Argument, Command, Flag } from "effect/cli";

import { openSnapshot, selectedInput, snapshotFlags, runReceipt } from "../snapshot";
import { sceneFlag } from "../sceneSelection";

import { answerText } from "../answer";
import { assertNoFolderEffect } from "../files";

function assertNoNul(flag: string, value: string | undefined): Effect.Effect<void, CliUsageError> {
  if (value !== undefined && value.includes("\0")) {
    return Effect.fail(new CliUsageError({ message: `${flag} must not contain NUL bytes` }));
  }
  return Effect.void;
}

function isExistingFile(filePath: string): boolean {
  try {
    return statSync(resolve(process.cwd(), filePath)).isFile();
  } catch {
    return false;
  }
}

function assertDirIfExists(flag: string, dirPath: string): Effect.Effect<void, unknown> {
  return Effect.gen(function* () {
    const st = yield* Effect.tryPromise({
      try: async () => {
        try {
          return await stat(resolve(process.cwd(), dirPath));
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "ENOENT" || code === "ENOTDIR") return undefined;
          throw error;
        }
      },
      catch: (error) => error,
    });
    if (st !== undefined && !st.isDirectory()) {
      return yield* new CliUsageError({ message: `${flag}: ${dirPath} is not a directory` });
    }
  });
}

function resolveTargets(options: {
  readonly targetArg: string | undefined;
  readonly dirArg: string | undefined;
  readonly projectFlag: string | undefined;
  readonly scriptFlag: string | undefined;
}): Effect.Effect<
  { readonly projectDir: string; readonly scenarioPath: string | undefined },
  CliUsageError
> {
  const { targetArg, dirArg, projectFlag, scriptFlag } = options;
  const targetIsScript =
    targetArg !== undefined && (isScreenshotScenarioPath(targetArg) || isExistingFile(targetArg));

  if (targetIsScript) {
    if (scriptFlag !== undefined) {
      return Effect.fail(
        new CliUsageError({
          message: "scenario script specified both positionally and via --script",
        }),
      );
    }
    if (dirArg !== undefined && projectFlag !== undefined) {
      return Effect.fail(
        new CliUsageError({
          message: "project directory specified both positionally and via --project",
        }),
      );
    }
    return Effect.succeed({
      projectDir: projectFlag ?? dirArg ?? ".",
      scenarioPath: targetArg,
    });
  }

  if (dirArg !== undefined) {
    if (scriptFlag !== undefined) {
      return Effect.fail(
        new CliUsageError({
          message: "scenario script specified both positionally and via --script",
        }),
      );
    }
    if (projectFlag !== undefined) {
      return Effect.fail(
        new CliUsageError({
          message: "project directory specified both positionally and via --project",
        }),
      );
    }
    return Effect.succeed({
      projectDir: targetArg ?? ".",
      scenarioPath: dirArg,
    });
  }

  if (targetArg !== undefined && projectFlag !== undefined) {
    return Effect.fail(
      new CliUsageError({
        message: "project directory specified both positionally and via --project",
      }),
    );
  }
  return Effect.succeed({
    projectDir: projectFlag ?? targetArg ?? ".",
    scenarioPath: scriptFlag,
  });
}

export const screenshotCommand = definePlugin({
  name: "command-screenshot",
  requires: [CliRegistryService, ToolHostKey, BuildServiceKey, AssetsServiceKey, ServerServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const cli = yield* CliRegistryService;
        const host = yield* ToolHostKey;
        const command = Command.make(
          "screenshot",
          {
            ...snapshotFlags,
            json: jsonFlag,
            target: Argument.String("target").pipe(
              Argument.withDescription(
                "Project directory or TypeScript/JavaScript scenario script (.ts/.mts/.js/.mjs)",
              ),
              Argument.optional,
            ),
            dir: Argument.String("dir").pipe(
              Argument.withDescription(
                "Project directory (when first argument is a scenario script) or scenario script",
              ),
              Argument.optional,
            ),
            project: Flag.String("project").pipe(
              Flag.withDescription("Project directory (defaults to current working directory)"),
              Flag.optional,
            ),
            script: Flag.String("script").pipe(
              Flag.withDescription(
                "TypeScript/JavaScript screenshot scenario script (.ts/.mts/.js/.mjs)",
              ),
              Flag.optional,
            ),
            out: Flag.String("out").pipe(
              Flag.withDescription("Output PNG file (required unless scenario calls game.shot())"),
              Flag.optional,
            ),
            outDir: Flag.String("out-dir").pipe(
              Flag.withDescription(
                "Base directory for scenario game.shot() outputs (default: dirname(--out) or current directory)",
              ),
              Flag.optional,
            ),
            step: wholeNumberFlag("step", {
              max: 0xffffffff,
              description: "Simulation step to capture (default: 0, or end of scenario)",
            }).pipe(Flag.optional),
            seed: wholeNumberFlag("seed", {
              max: 0xffffffff,
              description: "Deterministic RNG seed",
            }).pipe(Flag.optional),
            scene: sceneFlag,
            size: Flag.String("size").pipe(
              Flag.withDescription("Viewport size as WxH"),
              Flag.withDefault("1280x720"),
            ),
          },
          ({
            source,
            expectedRevision,
            json,
            target,
            dir,
            project,
            script,
            out,
            outDir,
            step,
            seed,
            scene,
            size,
          }) =>
            Effect.gen(function* () {
              const targetArg = Option.getOrUndefined(target);
              const dirArg = Option.getOrUndefined(dir);
              const projectFlag = Option.getOrUndefined(project);
              const scriptFlag = Option.getOrUndefined(script);
              const outFlag = Option.getOrUndefined(out);
              const outDirFlag = Option.getOrUndefined(outDir);

              yield* assertNoNul("target", targetArg);
              yield* assertNoNul("dir", dirArg);
              yield* assertNoNul("--project", projectFlag);
              yield* assertNoNul("--script", scriptFlag);
              yield* assertNoNul("--out", outFlag);
              yield* assertNoNul("--out-dir", outDirFlag);

              const { projectDir, scenarioPath } = yield* resolveTargets({
                targetArg,
                dirArg,
                projectFlag,
                scriptFlag,
              });

              const matched = /^([1-9]\d{0,3})x([1-9]\d{0,3})$/.exec(size);
              if (!matched) {
                return yield* new CliUsageError({
                  message: `--size must be like 1280x720, not "${size}"`,
                });
              }
              if (scenarioPath === undefined && outFlag === undefined) {
                return yield* new CliUsageError({
                  message: "--out is required unless running a screenshot scenario script",
                });
              }

              let resolvedOut: string | undefined;
              if (outFlag !== undefined) {
                yield* assertNoFolderEffect("--out", outFlag);
                resolvedOut = resolve(process.cwd(), outFlag);
              }
              if (outDirFlag !== undefined) {
                yield* assertDirIfExists("--out-dir", outDirFlag);
              }
              const baseOutDir =
                outDirFlag !== undefined
                  ? resolve(process.cwd(), outDirFlag)
                  : resolvedOut !== undefined
                    ? dirname(resolvedOut)
                    : process.cwd();

              const print = reserveStdout();
              const opened = yield* host.project.open(projectDir);
              const view = yield* openSnapshot(host, selectedInput(source, expectedRevision));
              let scenario;
              if (scenarioPath !== undefined) {
                const local = relative(opened.root, resolve(scenarioPath));
                const snapshot = yield* view.host.project.current;
                const file =
                  isAbsolute(local) || local.startsWith("..")
                    ? scenarioPath
                    : join(snapshot.root, local);
                scenario = yield* Effect.tryPromise({
                  try: () => loadScreenshotScenario(file),
                  catch: (error) => error,
                });
              }
              const [width, height] = [Number(matched[1]), Number(matched[2])];
              const result = yield* captureScreenshot(view.host, {
                step: Option.getOrUndefined(step),
                seed: Option.getOrUndefined(seed),
                scene: Option.getOrUndefined(scene),
                width,
                height,
                outDir: baseOutDir,
                scenario,
                captureFinal: resolvedOut !== undefined,
              });

              if (resolvedOut === undefined && result.checkpoints.length === 0) {
                return yield* new CliUsageError({
                  message:
                    "screenshot scenario finished without calling game.shot(...) and no --out was specified",
                });
              }

              for (const checkpoint of result.checkpoints) {
                if (!json) print(`step ${checkpoint.step} in ${checkpoint.path}`);
              }
              if (resolvedOut !== undefined && outFlag !== undefined) {
                yield* Effect.tryPromise({
                  try: () => Bun.write(resolvedOut, result.bytes),
                  catch: (error) => error,
                });
                if (!json) print(`step ${result.step} in ${outFlag}`);
              }
              if (json) {
                print(
                  answerText({
                    problems: [],
                    result: {
                      ...runReceipt(view.receipt, "web-dev", Option.getOrUndefined(seed)),
                      launch: result.state.launch,
                      hash: result.state.hash,
                      presentationRevision: result.state.presentationRevision,
                      cameras: result.cameras,
                      step: result.step,
                      out: outFlag,
                      checkpoints: result.checkpoints.map(
                        ({ step, path, hash, cameras, presentationRevision }) => ({
                          presentationRevision,
                          step,
                          path,
                          hash,
                          cameras,
                        }),
                      ),
                    },
                  }),
                );
              }
            }).pipe(Effect.scoped),
        ).pipe(Command.withDescription("save a picture of the game or run a scenario script"));

        yield* cli.register(command, "command-screenshot");
      }),
    ),
});
