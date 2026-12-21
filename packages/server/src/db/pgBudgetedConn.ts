import { Duration, Effect, Exit, Fiber, Scope } from "effect";
import { type SqlClient, type SqlConnection, SqlError } from "effect/sql";

import { decodePgNonNegSafeIntMs } from "./int8";
import {
  type TaktenDbMetaService,
  isConnCondemned,
  isConnMarkedDestroyed,
  scheduleDestroyDirtyReservedConnection,
} from "./meta";

/**
 * Races an Effect against a strict millisecond budget on a detached worker fiber so non-interruptible
 * network hangs cannot stall the caller; invokes `onAbort` synchronously on timeout or interruption.
 */
export function runNonBlockingDeadline<A, E>(options: {
  readonly eff: Effect.Effect<A, E>;
  readonly budgetMs: number;
  readonly onAbort?: (reason: "timeout" | "interrupted") => void;
}): Effect.Effect<
  { readonly _tag: "done"; readonly exit: Exit.Exit<A, E> } | { readonly _tag: "timeout" }
> {
  const budgetMs = Math.max(1, Math.floor(options.budgetMs));
  return Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const workerFiber = yield* Effect.forkDetach(options.eff);
      let completed = false;
      const raceResult = yield* restore(
        Effect.raceFirst(
          Fiber.await(workerFiber).pipe(
            Effect.map((exit) => {
              completed = true;
              return { _tag: "done" as const, exit };
            }),
          ),
          Effect.sleep(Duration.millis(budgetMs)).pipe(Effect.as({ _tag: "timeout" as const })),
        ),
      ).pipe(
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            if (completed) return;
            completed = true;
            options.onAbort?.("interrupted");
            workerFiber.interruptUnsafe();
          }),
        ),
      );

      if (raceResult._tag === "timeout") {
        options.onAbort?.("timeout");
        workerFiber.interruptUnsafe();
      }
      return raceResult;
    }),
  );
}

/**
 * Reserves a dedicated PostgreSQL connection bounded by a local monotonic timeout (`budgetMs`)
 * and server-side `statement_timeout`. Condemns and destroys dirty/timed-out connections instead
 * of returning them to the pool; resets `statement_timeout` cleanly on healthy completion.
 */
export function runPgBudgetedConn<A, E>(options: {
  readonly sql: SqlClient.SqlClient;
  readonly meta: TaktenDbMetaService;
  readonly budgetMs: number;
  readonly deadlineEpochMs: number | undefined;
  readonly reasonPrefix: string;
  readonly work: (conn: SqlConnection.Connection) => Effect.Effect<A, E>;
}): Effect.Effect<A, E | SqlError.SqlError> {
  return Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const budgetMs = Math.max(1, Math.floor(options.budgetMs));
      const connScope = yield* Scope.make();
      let conn: SqlConnection.Connection | undefined;
      let quarantined = false;

      const runner = Effect.gen(function* () {
        const reserved = yield* Scope.provide(options.sql.reserve, connScope);
        conn = reserved;
        if (quarantined) {
          void scheduleDestroyDirtyReservedConnection(
            reserved,
            `${options.reasonPrefix}_late_reserve`,
          );
          return yield* new SqlError.SqlError({
            reason: new SqlError.LockTimeoutError({
              cause: undefined,
              message: `${options.reasonPrefix} quarantined on late reserve`,
              operation: options.reasonPrefix,
            }),
          });
        }

        if (options.meta.dialect === "pg" && options.deadlineEpochMs !== undefined) {
          const preRows = yield* reserved.execute(
            `SELECT GREATEST($1::BIGINT - (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT, 0) AS remaining_ms,
                    set_config('statement_timeout', LEAST(GREATEST($1::BIGINT - (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT, 1), 5000)::TEXT || 'ms', false)`,
            [options.deadlineEpochMs],
            undefined,
          );
          const preRow = preRows[0] as { readonly remaining_ms?: unknown } | undefined;
          const remainingMs = decodePgNonNegSafeIntMs(preRow?.remaining_ms ?? 0, "remaining_ms");
          if (remainingMs <= 0) {
            return yield* new SqlError.SqlError({
              reason: new SqlError.LockTimeoutError({
                cause: { code: "57014" },
                message: `${options.reasonPrefix} remaining_ms <= 0`,
                operation: options.reasonPrefix,
              }),
            });
          }
        } else if (options.meta.dialect === "pg") {
          yield* reserved.execute(
            `SELECT set_config('statement_timeout', $1::TEXT || 'ms', false)`,
            [Math.min(5_000, budgetMs)],
            undefined,
          );
        }

        return yield* options.work(reserved);
      });

      const raceExit = yield* Effect.exit(
        restore(
          runNonBlockingDeadline({
            eff: runner,
            budgetMs,
            onAbort: (reason) => {
              quarantined = true;
              if (conn !== undefined) {
                void scheduleDestroyDirtyReservedConnection(
                  conn,
                  `${options.reasonPrefix}_${reason}`,
                );
              }
            },
          }),
        ),
      );

      const workExit: Exit.Exit<A, E | SqlError.SqlError> = !Exit.isSuccess(raceExit)
        ? Exit.failCause(raceExit.cause)
        : raceExit.value._tag === "timeout"
          ? Exit.fail(
              new SqlError.SqlError({
                reason: new SqlError.LockTimeoutError({
                  cause: { code: "57014" },
                  message: `${options.reasonPrefix} exceeded ${budgetMs}ms local deadline`,
                  operation: options.reasonPrefix,
                }),
              }),
            )
          : raceExit.value.exit;

      // Uninterruptible cleanup: RESET statement_timeout if healthy, else single deduplicated dirty close.
      if (conn !== undefined) {
        if (
          options.meta.dialect === "pg" &&
          Exit.isSuccess(workExit) &&
          !quarantined &&
          !isConnCondemned(conn) &&
          !isConnMarkedDestroyed(conn)
        ) {
          const resetExit = yield* Effect.exit(
            conn.executeUnprepared("RESET statement_timeout", [], undefined),
          );
          if (Exit.isFailure(resetExit)) {
            yield* Effect.promise(() =>
              scheduleDestroyDirtyReservedConnection(conn!, `${options.reasonPrefix}_reset_failed`),
            );
          }
        } else if (options.meta.dialect === "pg" && (Exit.isFailure(workExit) || quarantined)) {
          yield* Effect.promise(() =>
            scheduleDestroyDirtyReservedConnection(conn!, `${options.reasonPrefix}_dirty`),
          );
        }
      }

      yield* Scope.close(connScope, Exit.void);
      return yield* workExit;
    }),
  );
}
