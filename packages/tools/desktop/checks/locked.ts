// Plan check S4: a locked page cannot reach the shell. `bun locked.ts --phase A`.
import { BunRuntime } from "@effect/platform-bun";
import { Effect, FileSystem } from "effect";
import { Command, Flag } from "effect/cli";

import { CACHE } from "../src/toolchain/cache";
import { setup } from "../src/toolchain/hutch";
import { buildCheckApp, checkFolder, expectThat, passed, runProgram, services } from "./support";

const phaseA = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  yield* setup(CACHE);
  const project = `${yield* checkFolder}/locked`;
  const { program, bundle } = yield* buildCheckApp({
    name: "locked",
    env: "dev",
    project,
    cache: CACHE,
  });
  // What a packaged page can read and a locked one must not.
  const [resources] = yield* Effect.promise(() =>
    Array.fromAsync(
      new Bun.Glob("**/Resources/app").scan({ cwd: bundle, absolute: true, onlyFiles: false }),
    ),
  );
  if (!resources) return yield* Effect.fail(new Error(`no Resources/app in ${bundle}`));
  yield* fs.makeDirectory(`${resources}/views/game`, { recursive: true });
  yield* fs.writeFileString(
    `${resources}/views/game/index.html`,
    "<!doctype html><title>PACKAGED</title>",
  );

  const { exitCode, output } = yield* runProgram(program, [], {
    ENGINE_CHECKS: import.meta.dir,
  }).pipe(Effect.timeout("8 minutes"));
  const lines = output.split("\n");
  for (const line of lines) if (line.startsWith("CHECK ")) yield* passed(line.slice(6));
  yield* expectThat(
    "the program ended well",
    exitCode === 0 && lines.includes("CHECK all done"),
    output.slice(output.lastIndexOf("the program failed")),
  );
  const refused = lines.filter((line) => line.includes("refused a message"));
  yield* expectThat(
    "3 each of the 4 bad messages was refused and logged",
    refused.length === 4,
    refused,
  );
  yield* expectThat("no token is in the program's log", !/token-[0-9a-f]{8}-/.test(output));
  const { output: processes } = yield* runProgram("ps", ["-axo", "pid=,command="]);
  const left = processes
    .split("\n")
    .filter((line) => line.includes(project) || line.includes("checks/testService.ts"));
  yield* expectThat("no process is left", left.length === 0, left);
});

Command.make("locked", { phase: Flag.Literals("phase", ["A"]) }, () =>
  phaseA.pipe(Effect.scoped),
).pipe(Command.run({ version: "0.1.0" }), Effect.provide(services), BunRuntime.runMain);
