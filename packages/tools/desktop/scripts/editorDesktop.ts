import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Effect, Layer, Option } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { FetchHttpClient } from "effect/http";

import { buildEditorDesktop, launchEditorDesktop } from "../src/toolchain/editorDesktop";

const envFlag = Flag.Literals("env", ["dev", "stable"]).pipe(
  Flag.withDefault("dev"),
  Flag.withDescription("Desktop build channel (dev or stable)"),
);

const buildCommand = Command.make("build", { env: envFlag }, ({ env }) =>
  buildEditorDesktop({ env }).pipe(
    Effect.map(({ appBundle, editorServiceJs }) => {
      console.log(appBundle);
      console.log(`editor-service ready: ${editorServiceJs}`);
    }),
  ),
).pipe(Command.withDescription("Build the desktop editor bundle offline and print its .app path"));

const launchCommand = Command.make(
  "launch",
  {
    projectDir: Argument.String("projectDir").pipe(
      Argument.optional,
      Argument.withDescription("Optional game project directory to open"),
    ),
    rebuild: Flag.Boolean("rebuild").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Force a clean offline rebuild before launching"),
    ),
    env: envFlag,
  },
  ({ projectDir, rebuild, env }) =>
    launchEditorDesktop({
      env,
      rebuild,
      ...(Option.isSome(projectDir) && { projectDir: projectDir.value }),
    }).pipe(
      Effect.map(({ built, projectDir: openedDir }) => {
        console.log(
          `${built.rebuilt ? "Built and launched" : "Launched"} ${built.appBundle}${openedDir ? ` (${openedDir})` : ""}`,
        );
      }),
    ),
).pipe(
  Command.withDescription(
    "Ensure the desktop editor bundle is up to date and launch the native window",
  ),
);

Command.make("editor-desktop").pipe(
  Command.withSubcommands([buildCommand, launchCommand]),
  Command.run({ version: "0.1.0" }),
  Effect.provide(Layer.merge(BunServices.layer, FetchHttpClient.layer)),
  BunRuntime.runMain,
);
