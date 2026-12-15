import { logger } from "@takten/log";
import { Deferred, Duration, Effect, Queue, Result, Schema } from "effect";

import { decodeServiceMessage, ServiceMessage, ShellMessage } from "../protocol";
import type { Session } from "./windows";

const log = logger("desktop");

export class ServiceError extends Schema.TaggedError<ServiceError>()("ServiceError", {
  problem: Schema.String,
}) {
  override get message(): string {
    return this.problem;
  }
}

/** What a service sends while it runs. */
export type ServiceReport = Exclude<ServiceMessage, { readonly _tag: "Ready" | "Lost" }>;

export interface Service {
  readonly session: Session;
  readonly reports: Queue.Dequeue<ServiceReport>;
  send(message: ShellMessage): void;
  /** Calls `listener` in the moment the service turns out to be gone, or now if it already is. */
  onStopped(listener: () => void): void;
}

const encode = Schema.encodeSync(ShellMessage);

/** Ends a process and everything it started, which shares its process group. */
const endGroup = (child: Bun.Subprocess) => {
  if (process.platform === "win32") return child.kill("SIGKILL");
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch (error) {
    // Nothing of it is left. macOS says EPERM while it still knows the processes.
    if (!["ESRCH", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
};

/**
 * Starts an editor service and waits until it says where it is. The service has to end itself when its channel to the
 * shell closes; with the scope it gets two seconds for that. It is gone for the shell as soon as it exits, closes the
 * channel or reports that its session is lost.
 */
export const startService = Effect.fn("startService")(function* (
  command: readonly [string, ...string[]],
  { cwd, within = Duration.minutes(1) }: { cwd: string; within?: Duration.Duration },
) {
  const ready = yield* Deferred.make<Session, ServiceError>();
  const reports = yield* Queue.unbounded<ServiceReport>();
  const error = (problem: string) =>
    new ServiceError({
      problem: `the editor service did not start: ${problem} (${command.join(" ")})`,
    });

  const listeners: (() => void)[] = [];
  let gone = false;
  let connected = true;
  const stop = (reason: string) => {
    if (gone) return;
    gone = true;
    log.info("the editor service is gone: {reason}", { reason });
    Deferred.doneUnsafe(ready, Effect.fail(error(reason)));
    for (const listener of listeners) listener();
  };

  const receive = (input: unknown) => {
    const decoded = decodeServiceMessage(input);
    if (Result.isFailure(decoded)) {
      log.warn("refused a message of the editor service: invalid protocol message");
      return;
    }
    const message = decoded.success;
    if (message._tag === "Lost") return stop("its session is lost");
    if (message._tag !== "Ready") return void Queue.offerUnsafe(reports, message);
    const session = { origin: new URL(message.url).origin, token: message.token };
    if (!Deferred.doneUnsafe(ready, Effect.succeed(session))) {
      log.warn("refused a second address from the editor service");
    }
  };

  const child = yield* Effect.acquireRelease(
    Effect.try({
      // `ChildProcessSpawner` has no channel for messages, and project code can write to the standard output.
      try: () =>
        Bun.spawn([...command], {
          cwd,
          stdio: ["ignore", "inherit", "inherit"],
          serialization: "json",
          ipc: receive,
          onDisconnect: () => {
            connected = false;
            stop("its channel closed");
          },
          onExit: (_, exitCode, signal) =>
            stop(`it ended with ${signal ?? `exit code ${exitCode}`}`),
          detached: true,
        }),
      catch: (cause) => error(String(cause)),
    }),
    (child) =>
      Effect.gen(function* () {
        if (connected) child.disconnect();
        yield* Effect.promise(() => child.exited).pipe(Effect.timeoutOption("2 seconds"));
        endGroup(child);
        yield* Effect.promise(() => child.exited);
      }),
  );

  const session = yield* Deferred.await(ready).pipe(
    Effect.timeoutOrElse({
      duration: within,
      orElse: () => Effect.fail(error(`it gave no address in ${Duration.format(within)}`)),
    }),
  );
  const service: Service = {
    session,
    reports,
    send: (message) => child.send(encode(message)),
    onStopped: (listener) => {
      if (gone) listener();
      else listeners.push(listener);
    },
  };
  return service;
});
