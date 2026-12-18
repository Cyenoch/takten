import { Console as NodeConsole } from "node:console";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { configureLogging, consoleSink } from "@takten/log";
import { cliExitCode, cliProblemsOf, configFile } from "@takten/tools-host";
import { Cause, Effect, Exit, Option } from "effect";

import { answerText, enrichJsonErrorLine, nextActionsForProblems, wantsJsonOutput } from "./answer";
import { runMain } from "./runMain";
import { createToolsEffect } from "./tools";

// Standard output is for results, so that scripts can read them. Logs go to standard error through a
// console of their own: Bun paints everything `console.error` prints red, whatever its level.
configureLogging({
  level: "info",
  sinks: [
    consoleSink({ console: new NodeConsole({ stdout: process.stderr, stderr: process.stderr }) }),
  ],
});

const cliVersion = (() => {
  try {
    const pkg = JSON.parse(readFileSync(join(import.meta.dir, "../package.json"), "utf8")) as {
      readonly version?: unknown;
    };
    return typeof pkg.version === "string" ? pkg.version : "0.1.0-alpha.1";
  } catch {
    return "0.1.0-alpha.1";
  }
})();

// Commands send the console of the game elsewhere via `reserveStdout()`.
const { log: printStdout } = console;

const runCli = (args: readonly string[]) =>
  Effect.scoped(
    Effect.gen(function* () {
      const host = yield* createToolsEffect();
      const [name] = args;
      const wantsHelp = name === undefined || name === "help" || name === "--help" || name === "-h";
      const known = name !== undefined && Option.isSome(yield* host.cli.find(name));
      // Plugins of the project in the current folder can add commands.
      if ((wantsHelp || !known) && existsSync(configFile("."))) {
        yield* host.project.open(".");
      }
      return yield* host.cli.run(args, {
        version: cliVersion,
        colors: false,
        json: wantsJsonOutput(args),
        print: (line) => {
          printStdout(enrichJsonErrorLine(args, line));
        },
      });
    }),
  );

const args = process.argv.slice(2);
const program = Effect.gen(function* () {
  const exit = yield* Effect.exit(runCli(args));
  if (Exit.isSuccess(exit)) {
    return exit.value;
  }
  if (Cause.hasInterruptsOnly(exit.cause)) {
    return yield* Effect.failCause(exit.cause);
  }
  const error = Option.getOrElse(Cause.findErrorOption(exit.cause), () => Cause.squash(exit.cause));
  const code = cliExitCode(error);
  if (wantsJsonOutput(args)) {
    const problems = cliProblemsOf(error);
    const next_actions = nextActionsForProblems(args, problems);
    printStdout(answerText({ problems, next_actions }));
  } else {
    const known = error instanceof Error && error.message.startsWith("[");
    console.error(known ? error.message : error);
  }
  return code;
}).pipe(Effect.provide(BunServices.layer));

runMain(program, { disableErrorReporting: true });
