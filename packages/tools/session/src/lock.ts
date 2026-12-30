import { Database } from "bun:sqlite";
import { Effect, Exit } from "effect";

import { engineFile } from "./address";

const RETRY_MS = 25;

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal === undefined) return Bun.sleep(ms);
  if (signal.aborted)
    return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Waits until no other process reads or writes the documents of the project, and keeps it so until the returned function is
 * called. SQLite holds the lock of the system for it, which a crash cannot leave behind.
 */
export async function lockProject(
  root: string,
  timeoutMs = 30_000,
  signal?: AbortSignal,
  domain: "session" | "imports" = "session",
): Promise<() => void> {
  if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
  const database = new Database(await engineFile(root, domain + ".lock"), { create: true });
  const end = performance.now() + timeoutMs;
  try {
    for (;;) {
      if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
      try {
        database.run("BEGIN EXCLUSIVE");
        if (signal?.aborted) {
          throw signal.reason ?? new DOMException("Aborted", "AbortError");
        }
        return () => database.close();
      } catch (error) {
        if ((error as { readonly code?: string }).code !== "SQLITE_BUSY") throw error;
        if (performance.now() >= end) {
          const message = `[session] another process has been editing ${root} for ${timeoutMs / 1000} s`;
          throw new Error(message, { cause: error });
        }
      }
      await sleepAbortable(RETRY_MS, signal);
    }
  } catch (error) {
    database.close();
    throw error;
  }
}

/**
 * Effect-native project lock that stops polling immediately on fiber interruption and closes its SQLite
 * connection uninterruptibly on any non-success exit so no orphan exclusive lock can ever leak.
 */
export function lockProjectEffect(
  root: string,
  timeoutMs = 30_000,
): Effect.Effect<() => void, unknown> {
  return Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const lockPath = yield* restore(
        Effect.tryPromise({
          try: () => engineFile(root, "session.lock"),
          catch: (cause) => cause,
        }),
      );
      const database = new Database(lockPath, { create: true });
      const end = performance.now() + timeoutMs;

      return yield* Effect.gen(function* () {
        for (;;) {
          const busy = yield* Effect.try({
            try: () => {
              database.run("BEGIN EXCLUSIVE");
              return false;
            },
            catch: (error) => error,
          }).pipe(
            Effect.catchIf(
              (error) => (error as { readonly code?: string }).code === "SQLITE_BUSY",
              (error) => {
                if (performance.now() >= end) {
                  const message = `[session] another process has been editing ${root} for ${timeoutMs / 1000} s`;
                  return Effect.fail(new Error(message, { cause: error }));
                }
                return Effect.succeed(true);
              },
            ),
          );
          if (!busy) return () => database.close();
          yield* restore(Effect.sleep(`${RETRY_MS} millis`));
        }
      }).pipe(
        Effect.onExit((exit) =>
          Exit.isSuccess(exit) ? Effect.void : Effect.sync(() => database.close()),
        ),
      );
    }),
  );
}
