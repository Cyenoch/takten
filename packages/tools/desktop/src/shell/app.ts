import { configureLogging, consoleSink, logger } from "@takten/log";
import { logLayer } from "@takten/log/effect";
import { Cause, Context, Effect, Exit, Layer, ManagedRuntime, type Scope } from "effect";

import { Native } from "./native";
import { UsedPorts } from "./serviceWindow";

const log = logger("desktop");

/** Asynchronous guard run before releasing the app on quit; returning `false` cancels quitting. */
export type QuitCheck = Effect.Effect<boolean>;

/** Per-app registry of quit confirmation checks (e.g. unsaved document prompts across open windows). */
export class QuitChecks extends Context.Reference<Set<QuitCheck>>("@takten/desktop/QuitChecks", {
  defaultValue: () => new Set(),
}) {}

/**
 * Runs a desktop program: the one `ManagedRuntime` of its process. Electrobun decides when the process ends, so quitting
 * is held back until any registered `QuitChecks` approve and everything `program` opened is released. If `program` fails,
 * the process ends with exit code 1.
 */
export function startApp<E>(
  native: Native["Service"],
  program: Effect.Effect<void, E, Native | Scope.Scope>,
): void {
  configureLogging({ level: "info", sinks: [consoleSink()] });
  const quitChecks = new Set<QuitCheck>();
  let state: "running" | "confirming" | "releasing" | "released" = "running";

  const releaseAndQuit = (exitCode: number) => {
    state = "releasing";
    const end = () => {
      state = "released";
      native.quit(exitCode);
    };
    // Defer off any running fiber so `dispose()` does not exempt it from interruption and finalizer cleanup.
    queueMicrotask(() => {
      runtime.dispose().then(end, (cause: unknown) => {
        log.error("not everything could be released: {cause}", { cause });
        end();
      });
    });
  };

  const leave = (exitCode: number, force = false) => {
    if (force) {
      if (state === "releasing" || state === "released") return;
      releaseAndQuit(exitCode);
      return;
    }
    if (state !== "running") return;
    if (quitChecks.size === 0) {
      releaseAndQuit(exitCode);
      return;
    }
    state = "confirming";
    const checks = [...quitChecks];
    runtime
      .runFork(
        Effect.gen(function* () {
          for (const check of checks) {
            const approved = yield* check;
            if (!approved) return false;
          }
          return true;
        }),
      )
      .addObserver((exit) => {
        if (state !== "confirming") return;
        if (Exit.isSuccess(exit) && exit.value) {
          releaseAndQuit(exitCode);
          return;
        }
        if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) {
          log.error("quit confirmation failed: {cause}", { cause: Cause.pretty(exit.cause) });
        }
        state = "running";
      });
  };

  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      Layer.succeed(Native, Native.of({ ...native, quit: (code) => leave(code, false) })),
      Layer.succeed(QuitChecks, quitChecks),
      Layer.succeed(UsedPorts, new Map()),
      logLayer,
    ),
  );
  native.onBeforeQuit(() => {
    if (state === "released") return true;
    leave(0, false);
    return false;
  });
  runtime.runFork(Effect.scoped(program)).addObserver((exit) => {
    if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) return;
    log.error("the program failed: {cause}", { cause: Cause.pretty(exit.cause) });
    leave(1, true);
  });
}
