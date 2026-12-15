import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Effect, Layer, Option } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { FetchHttpClient } from "effect/http";

import { CACHE } from "../src/toolchain/cache";
import {
  build,
  pruneDesktopReleases,
  readDesktopApp,
  setup,
  sweepStaleSandboxes,
} from "../src/toolchain/hutch";

const setupCommand = Command.make("setup", {}, () => setup(CACHE)).pipe(
  Command.withDescription("Download the toolchain and compare it with hutch-digests.json"),
);

const buildCommand = Command.make(
  "build",
  {
    project: Argument.Directory("project", { mustExist: true }),
    env: Flag.Literals("env", ["dev", "stable"]).pipe(Flag.withDefault("dev")),
  },
  ({ project, env }) =>
    readDesktopApp(project).pipe(
      Effect.flatMap((app) => build(project, app, env, CACHE)),
      Effect.map(({ bundle, artifacts }) => {
        for (const path of [bundle, ...artifacts]) console.log(path);
      }),
    ),
).pipe(
  Command.withDescription("Build a desktop program without a network, and print what it made"),
);

const cleanCommand = Command.make(
  "clean",
  { project: Argument.Directory("project", { mustExist: true }).pipe(Argument.optional) },
  ({ project }) =>
    Effect.gen(function* () {
      const swept = yield* sweepStaleSandboxes();
      console.log(`Removed ${swept.length} stale desktop build sandbox(es).`);
      if (Option.isNone(project)) return;
      const removed = yield* pruneDesktopReleases(project.value);
      console.log(`Removed ${removed.length} old build(s) of ${project.value}:`);
      for (const path of removed) console.log(`  ${path}`);
    }),
).pipe(
  Command.withDescription(
    "Remove crash-left build sandboxes whose leases are free; with <project>, also every build of its channels except the current and the previous one",
  ),
);

Command.make("hutch").pipe(
  Command.withSubcommands([setupCommand, buildCommand, cleanCommand]),
  Command.run({ version: "0.1.0" }),
  Effect.provide(Layer.merge(BunServices.layer, FetchHttpClient.layer)),
  BunRuntime.runMain,
);
