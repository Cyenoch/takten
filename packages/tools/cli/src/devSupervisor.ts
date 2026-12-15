import { logger } from "@takten/log";
import { Effect } from "effect";

const CHILD_PORT = "TAKTEN_DEV_CHILD_PORT";
export const ENGINE_RESTART_EXIT = 75;

/** The parent supplies the bound port on subsequent starts, including when the user requested port zero. */
export const devChildPort = (): number | undefined => {
  const port = process.env[CHILD_PORT];
  return process.send && port !== undefined ? Number(port) : undefined;
};

export function superviseDev(args: readonly string[]): Effect.Effect<number, unknown> {
  return Effect.gen(function* () {
    let port = 0;
    let restarting = false;
    for (;;) {
      let listening = false;
      const code = yield* Effect.acquireUseRelease(
        Effect.try({
          try: () =>
            Bun.spawn([process.execPath, process.argv[1]!, ...args], {
              stdin: "inherit",
              stdout: "inherit",
              stderr: "inherit",
              env: { ...process.env, [CHILD_PORT]: String(port) },
              ipc(message: unknown) {
                if (
                  typeof message === "number" &&
                  Number.isInteger(message) &&
                  message > 0 &&
                  message <= 65535
                ) {
                  port = message;
                  listening = true;
                }
              },
            }),
          catch: (error) => error,
        }),
        (child) => Effect.promise(() => child.exited),
        (child) =>
          Effect.promise(async () => {
            if (child.exitCode !== null || child.signalCode !== null) return;
            child.kill("SIGTERM");
            using _timeout = setTimeout(() => child.kill("SIGKILL"), 5_000);
            await child.exited;
          }),
      );
      if (listening && code === ENGINE_RESTART_EXIT) {
        restarting = true;
        continue;
      }
      if (restarting && code !== 0) {
        logger("dev").error("Automatic restart failed. Fix the error and run `takten dev` again.");
      }
      return code;
    }
  });
}
