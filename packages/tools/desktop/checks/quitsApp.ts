// Starts with the shell's runtime, says which Bun it has, and quits.
import { Effect } from "effect";

import { startApp } from "../src/shell/app";
import { electrobun } from "../src/shell/electrobun";
import { Native } from "../src/shell/native";

startApp(
  electrobun,
  Effect.gen(function* () {
    const native = yield* Native;
    yield* Effect.addFinalizer(() => Effect.sync(() => console.log("RELEASED")));
    console.log(`STARTED with Bun ${Bun.version}`);
    native.quit(0);
    yield* Effect.never;
  }),
);
