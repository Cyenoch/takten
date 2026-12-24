import { Cause, Deferred, Duration, Effect, Exit, Fiber, Scope } from "effect";

/** Each is a page with the whole game in it. */
export const MAX_OPEN = 4;

interface ScopedRunEntry<T> {
  readonly run: T;
  readonly scope: Scope.Closeable;
  timer: Fiber.Fiber<void, never>;
}

/**
 * Effect `Scope`-backed runs with idle auto-close timers and a full shutdown barrier:
 * `closeAll()` waits for every active run, in-flight `start()`, manual `close()`, and in-flight
 * idle close before returning, and propagates the first close failure after draining all handles.
 */
export class ScopedRuns<T> {
  private readonly runs = new Map<string, ScopedRunEntry<T>>();
  private readonly opening = new Set<Deferred.Deferred<void>>();
  private readonly closing = new Set<Deferred.Deferred<Exit.Exit<void, unknown>>>();
  private readonly closeFailures: Cause.Cause<unknown>[] = [];
  private started = 0;
  private closed = false;

  constructor(
    private readonly idleMs: number,
    private readonly prefix = "run",
    private readonly formatMissingError?: (name: string) => string,
  ) {}

  start(
    open:
      | Effect.Effect<T, unknown, Scope.Scope>
      | ((name: string) => Effect.Effect<T, unknown, Scope.Scope>),
  ): Effect.Effect<string, unknown> {
    return Effect.gen({ self: this }, function* () {
      if (this.closed) return yield* Effect.fail(new Error("[run] server is closing"));
      if (this.runs.size + this.opening.size + this.closing.size >= MAX_OPEN) {
        const names = [...this.runs.keys()].join(", ");
        return yield* Effect.fail(
          new Error(`[run] ${names} are open, which is the most; close one first`),
        );
      }

      const openDone = Deferred.makeUnsafe<void>();
      this.opening.add(openDone);
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen({ self: this }, function* () {
          const runScope = yield* Scope.make();
          const name = this.prefix + "-" + ++this.started;
          const work = typeof open === "function" ? Effect.suspend(() => open(name)) : open;
          const exit = yield* Effect.exit(
            restore(work.pipe(Effect.provideService(Scope.Scope, runScope))),
          );
          if (Exit.isFailure(exit)) {
            yield* Scope.close(runScope, exit).pipe(Effect.ignore);
            return yield* Effect.failCause(exit.cause);
          }
          if (this.closed) {
            const closeExit = yield* Effect.exit(Scope.close(runScope, Exit.void));
            if (Exit.isFailure(closeExit)) {
              this.closeFailures.push(closeExit.cause);
            }
            return yield* Effect.fail(new Error("[run] server is closing"));
          }
          const timer = yield* this.scheduleIdleClose(name);
          this.runs.set(name, { run: exit.value, scope: runScope, timer });
          return name;
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              this.opening.delete(openDone);
              Deferred.doneUnsafe(openDone, Exit.void);
            }),
          ),
        ),
      );
    });
  }

  /** Also restarts the idle timer for `name`. */
  get(name: string): Effect.Effect<T, Error> {
    return Effect.gen({ self: this }, function* () {
      const entry = yield* this.find(name);
      yield* Fiber.interrupt(entry.timer);
      if (this.runs.get(name) !== entry) {
        return yield* Effect.fail(this.missingError(name));
      }
      entry.timer = yield* this.scheduleIdleClose(name);
      return entry.run;
    });
  }

  close(name: string, options?: { readonly ifOpen: true }): Effect.Effect<void, unknown> {
    return Effect.gen({ self: this }, function* () {
      if (options?.ifOpen && !this.runs.has(name)) return;
      const entry = yield* this.find(name);
      this.runs.delete(name);
      const exit = yield* this.closeEntry(entry, true);
      if (Exit.isFailure(exit)) {
        return yield* Effect.failCause(exit.cause);
      }
    });
  }

  closeAll(): Effect.Effect<void, unknown> {
    return Effect.gen({ self: this }, function* () {
      this.closed = true;
      let firstCause: Cause.Cause<unknown> | undefined;
      const recordCause = (cause: Cause.Cause<unknown>) => {
        if (firstCause === undefined) firstCause = cause;
      };

      while (this.runs.size > 0 || this.opening.size > 0 || this.closing.size > 0) {
        const entries: ScopedRunEntry<T>[] = [];
        for (const [name, entry] of this.runs) {
          this.runs.delete(name);
          entries.push(entry);
        }
        const pendingOpen = Array.from(this.opening);
        const pendingClose = Array.from(this.closing);

        const closeEntryEffects = entries.map((entry) =>
          this.closeEntry(entry, true).pipe(
            Effect.tap((exit) =>
              Effect.sync(() => {
                if (Exit.isFailure(exit)) recordCause(exit.cause);
              }),
            ),
            Effect.asVoid,
          ),
        );
        const waitOpenEffects = pendingOpen.map((done) => Deferred.await(done));
        const waitCloseEffects = pendingClose.map((done) =>
          Deferred.await(done).pipe(
            Effect.tap((exit) =>
              Effect.sync(() => {
                if (Exit.isFailure(exit)) recordCause(exit.cause);
              }),
            ),
            Effect.asVoid,
          ),
        );

        yield* Effect.all([...closeEntryEffects, ...waitOpenEffects, ...waitCloseEffects], {
          concurrency: "unbounded",
        });
      }

      if (this.closeFailures.length > 0) {
        for (const cause of this.closeFailures) recordCause(cause);
        this.closeFailures.length = 0;
      }
      if (firstCause !== undefined) {
        return yield* Effect.failCause(firstCause);
      }
    });
  }

  private missingError(name: string): Error {
    if (this.formatMissingError) return new Error(this.formatMissingError(name));
    if (this.prefix !== "run")
      return new Error("[replay] unknown, closed or expired inspection handle");
    const open = [...this.runs.keys()].join(", ") || "none";
    return new Error(
      `[run] there is no ${name}; open: ${open}. Runs close after ${this.idleMs / 60_000} minutes without use`,
    );
  }

  private find(name: string): Effect.Effect<ScopedRunEntry<T>, Error> {
    const entry = this.runs.get(name);
    if (entry) return Effect.succeed(entry);
    return Effect.fail(this.missingError(name));
  }

  private closeEntry(
    entry: ScopedRunEntry<T>,
    interruptTimer: boolean,
  ): Effect.Effect<Exit.Exit<void, unknown>> {
    return Effect.uninterruptible(
      Effect.gen({ self: this }, function* () {
        const done = Deferred.makeUnsafe<Exit.Exit<void, unknown>>();
        this.closing.add(done);
        if (interruptTimer) {
          yield* Fiber.interrupt(entry.timer);
        }
        const exit = yield* Effect.exit(Scope.close(entry.scope, Exit.void));
        if (this.closed && Exit.isFailure(exit)) {
          this.closeFailures.push(exit.cause);
        }
        this.closing.delete(done);
        Deferred.doneUnsafe(done, Exit.succeed(exit));
        return exit;
      }),
    );
  }

  private scheduleIdleClose(name: string): Effect.Effect<Fiber.Fiber<void, never>> {
    return Effect.sleep(Duration.millis(this.idleMs)).pipe(
      Effect.andThen(
        Effect.gen({ self: this }, function* () {
          const entry = this.runs.get(name);
          if (!entry) return;
          this.runs.delete(name);
          yield* this.closeEntry(entry, false);
        }),
      ),
      Effect.forkDetach,
    );
  }
}
