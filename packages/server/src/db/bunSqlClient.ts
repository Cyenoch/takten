import { logger } from "@takten/log";
import { SQL } from "bun";
import { Effect, Exit, Layer, Option, Predicate, Redacted, Scope, Semaphore, Stream } from "effect";
import { Reactivity } from "effect/reactivity";
import { SqlClient, SqlConnection, SqlError, Statement } from "effect/sql";

import { bunDrivers } from "./bunDrivers";
import { type DbDialect, toSqlError } from "./classifyError";
import { decodePgNonNegSafeIntMs } from "./int8";
import {
  type CondemnableWrapper,
  DbPoolHealth,
  type DbPoolHealthService,
  type DbPoolHealthSnapshot,
  type PoolReleaseDefectEntry,
  RawConnSymbol,
  TaktenDbMeta,
  type TaktenDbMetaService,
  condemnActiveTransactionConnection,
  condemnedConns,
  dbNowMsFragment,
  destroyFnByConn,
  destroyInFlightByConn,
  isConnCondemned,
  isConnMarkedDestroyed,
  markConnCondemnedSync,
  scheduleDestroyDirtyReservedConnection,
  selectDbNowMs,
} from "./meta";
import { makeCompilerPg } from "./pgCompiler";

export {
  type CondemnableWrapper,
  DbPoolHealth,
  type DbPoolHealthService,
  type DbPoolHealthSnapshot,
  type PoolReleaseDefectEntry,
  TaktenDbMeta,
  type TaktenDbMetaService,
  condemnActiveTransactionConnection,
  dbNowMsFragment,
  isConnCondemned,
  isConnMarkedDestroyed,
  markConnCondemnedSync,
  scheduleDestroyDirtyReservedConnection,
  selectDbNowMs,
};

const log = logger("server");

export interface BunSqlQueryLike<T = unknown> extends PromiseLike<T> {
  cancel?: () => unknown;
  values?: () => PromiseLike<ReadonlyArray<ReadonlyArray<unknown>>>;
  simple?: () => PromiseLike<T>;
}

export interface BunSqlReservedDriverHandle {
  unsafe: (sqlText: string, params?: ReadonlyArray<unknown>) => BunSqlQueryLike<ArrayLike<unknown>>;
  release: () => Promise<void>;
  close: (options?: { timeout?: number }) => Promise<void>;
}

export interface BunSqlDriverAdapter {
  readonly unsafe: (
    sqlText: string,
    params?: ReadonlyArray<unknown>,
  ) => BunSqlQueryLike<ArrayLike<unknown>>;
  readonly reserve?: (options?: { signal?: AbortSignal }) => Promise<BunSqlReservedDriverHandle>;
  readonly close: (options?: { timeout?: number }) => Promise<void>;
}

export interface BunSqlClientConfig {
  readonly dialect?: DbDialect;
  readonly url?: Redacted.Redacted<string> | string;
  readonly maxConnections?: number;
  readonly idleTimeoutSeconds?: number;
  readonly connectionTimeoutSeconds?: number;
  readonly reserveTimeoutMs?: number;
  readonly releaseTimeoutMs?: number;
  readonly maxReserveWaiters?: number;
  readonly bigint?: boolean;
  readonly transformQueryNames?: (str: string) => string;
  readonly transformResultNames?: (str: string) => string;
  /** Test seam for deterministic pool/interruption/condemnation verification without live Postgres. */
  readonly driverOverride?: BunSqlDriverAdapter;
  /** Test seam for deterministic server-side `db_now_ms()` clock progression on SQLite. */
  readonly testDbNowMs?: () => number;
}

function inferDialect(rawUrl: string | undefined, explicit?: DbDialect): DbDialect {
  if (explicit !== undefined) {
    return explicit;
  }
  if (rawUrl === undefined || rawUrl === ":memory:") {
    return "sqlite";
  }
  const lower = rawUrl.toLowerCase();
  if (lower.startsWith("postgres://") || lower.startsWith("postgresql://")) {
    return "pg";
  }
  if (
    lower.startsWith("sqlite:") ||
    lower.startsWith("file:") ||
    lower.endsWith(".db") ||
    lower.endsWith(".sqlite")
  ) {
    return "sqlite";
  }
  return "pg";
}

function unwrapUrl(url: Redacted.Redacted<string> | string | undefined): string | undefined {
  if (url === undefined) {
    return undefined;
  }
  return typeof url === "string" ? url : Redacted.value(url);
}

function withPromiseDeadline<T>(
  promiseFactory: () => Promise<T>,
  timeoutMs: number,
  timeoutMessage: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      reject(new Error(timeoutMessage));
    }, timeoutMs);
    (timer as { unref?: () => void }).unref?.();
    promiseFactory().then(
      (val) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function makeConnectionFromHandle(
  handle: {
    unsafe: (
      sqlText: string,
      params?: ReadonlyArray<unknown>,
    ) => BunSqlQueryLike<ArrayLike<unknown>>;
  },
  dialect: DbDialect,
  rawIdentity: object,
): SqlConnection.Connection & CondemnableWrapper {
  const runQuery = <T>(
    operation: string,
    startQuery: () => BunSqlQueryLike<T>,
    condemnOnError = false,
  ): Effect.Effect<T, SqlError.SqlError> =>
    Effect.callback<T, SqlError.SqlError>((resume) => {
      let settled = false;
      let query: BunSqlQueryLike<T>;
      try {
        query = startQuery();
      } catch (err) {
        settled = true;
        if (condemnOnError && dialect === "pg") {
          markConnCondemnedSync(rawIdentity);
        }
        resume(Effect.fail(toSqlError(dialect, err, operation)));
        return;
      }

      query.then(
        (result) => {
          if (settled) return;
          settled = true;
          resume(Effect.succeed(result));
        },
        (err) => {
          if (settled) return;
          settled = true;
          if (condemnOnError && dialect === "pg") {
            markConnCondemnedSync(rawIdentity);
          }
          resume(Effect.fail(toSqlError(dialect, err, operation)));
        },
      );

      return Effect.sync(() => {
        if (!settled) {
          settled = true;
          if (dialect === "pg") {
            markConnCondemnedSync(rawIdentity);
          }
          try {
            query.cancel?.();
          } catch {
            // Query cancellation is best-effort; connection is condemned on PG.
          }
        }
      });
    });

  const executeImpl = (
    sqlText: string,
    params: ReadonlyArray<unknown>,
    transformRows: (<A extends object>(row: ReadonlyArray<A>) => ReadonlyArray<A>) | undefined,
    unprepared: boolean,
  ): Effect.Effect<ReadonlyArray<any>, SqlError.SqlError> => {
    const upperTrimmed = sqlText.trim().toUpperCase();
    const isTxControl = upperTrimmed === "COMMIT" || upperTrimmed === "ROLLBACK";
    return Effect.map(
      runQuery(
        unprepared ? "executeUnprepared" : "execute",
        () => {
          if (unprepared && params.length === 0) {
            const q = handle.unsafe(sqlText);
            return (q.simple ? q.simple() : q) as BunSqlQueryLike<ArrayLike<unknown>>;
          }
          return handle.unsafe(sqlText, params);
        },
        isTxControl,
      ),
      (rawResult) => {
        const rows = Array.from(rawResult) as Array<any>;
        return transformRows ? transformRows(rows) : rows;
      },
    );
  };

  const executeValuesImpl = (
    sqlText: string,
    params: ReadonlyArray<unknown>,
    unprepared: boolean,
  ): Effect.Effect<ReadonlyArray<ReadonlyArray<unknown>>, SqlError.SqlError> => {
    let usedNativeValues = false;
    return Effect.map(
      runQuery("executeValues", () => {
        const q =
          unprepared && params.length === 0
            ? handle.unsafe(sqlText)
            : handle.unsafe(sqlText, params);
        if (typeof q.values === "function") {
          usedNativeValues = true;
          return q.values() as BunSqlQueryLike<ArrayLike<unknown>>;
        }
        return q;
      }),
      (rawResult) => {
        const rows = Array.from(rawResult);
        if (usedNativeValues) {
          return rows as ReadonlyArray<ReadonlyArray<unknown>>;
        }
        return rows.map((r) =>
          typeof r === "object" && r !== null ? Object.values(r as Record<string, unknown>) : [r],
        );
      },
    );
  };

  return {
    [RawConnSymbol]: rawIdentity,
    execute: (sqlText, params, transformRows) => executeImpl(sqlText, params, transformRows, false),
    executeUnprepared: (sqlText, params, transformRows) =>
      executeImpl(sqlText, params, transformRows, true),
    executeRaw: (sqlText, params) =>
      runQuery("executeRaw", () =>
        params.length === 0 ? handle.unsafe(sqlText) : handle.unsafe(sqlText, params),
      ),
    executeValues: (sqlText, params) => executeValuesImpl(sqlText, params, false),
    executeValuesUnprepared: (sqlText, params) => executeValuesImpl(sqlText, params, true),
    executeStream: (sqlText, params, transformRows) =>
      Stream.fromIterableEffect(executeImpl(sqlText, params, transformRows, false)),
  };
}

export interface BunSqlBundle {
  readonly sql: SqlClient.SqlClient;
  readonly meta: TaktenDbMetaService;
  readonly health: DbPoolHealthService;
}

// Effect executes a Bun batch one statement at a time. A nested transaction
// gives the batch its own savepoint even if the caller handles the error.
function useAtomicBatches(sql: SqlClient.SqlClient): void {
  const execute = sql.batch;
  const batch: SqlClient.SqlClient["batch"] = (statements) => {
    const run = execute(statements);
    return statements.length < 2 ? run : sql.withTransaction(run);
  };
  Object.assign(sql, { batch });
}

const MAX_DEFECT_ENTRIES = 64;

export const createBunSqlClient = (
  config: BunSqlClientConfig = {},
): Effect.Effect<BunSqlBundle, SqlError.SqlError, Scope.Scope | Reactivity.Reactivity> =>
  Effect.gen(function* () {
    const rawUrl = unwrapUrl(config.url);
    const dialect = inferDialect(rawUrl, config.dialect);
    const reserveTimeoutMs = config.reserveTimeoutMs ?? 3_000;
    const releaseTimeoutMs = config.releaseTimeoutMs ?? 2_000;
    const maxReserveWaiters = config.maxReserveWaiters ?? 128;

    let poolClosed = false;
    let waitingCount = 0;
    let checkedOutCount = 0;
    let leakedOrFailedReleases = 0;
    const defects: Array<PoolReleaseDefectEntry> = [];
    const poolAbortController = new AbortController();
    const activeDestroys = new Set<Promise<void>>();

    const recordReleaseDefect = (reason: string, err: unknown) => {
      leakedOrFailedReleases += 1;
      const detail = err instanceof Error ? err.message : String(err);
      if (defects.length >= MAX_DEFECT_ENTRIES) {
        defects.shift();
      }
      defects.push({
        atMs: Date.now(),
        reason,
        detail,
      });
      log.error("sql pool connection release/destroy defect", {
        dialect,
        reason,
        detail,
        leakedOrFailedReleases,
      });
    };

    const schedulePoolDestroyDirtyReservedConnection = (
      conn: BunSqlReservedDriverHandle,
      reason: string,
    ): Promise<void> => {
      markConnCondemnedSync(conn);
      const existing = destroyInFlightByConn.get(conn);
      if (existing !== undefined) {
        return existing;
      }
      const p = withPromiseDeadline(
        () => conn.close({ timeout: 0 }),
        releaseTimeoutMs,
        `Reserved SQL close({ timeout: 0 }) timed out after ${releaseTimeoutMs}ms (${reason})`,
      )
        .catch((err) => {
          recordReleaseDefect(reason, err);
        })
        .finally(() => {
          activeDestroys.delete(p);
        });
      destroyInFlightByConn.set(conn, p);
      activeDestroys.add(p);
      return p;
    };

    const destroyDirtyReservedConnection = (
      conn: BunSqlReservedDriverHandle,
      reason: string,
    ): Effect.Effect<void> =>
      Effect.promise(() => schedulePoolDestroyDirtyReservedConnection(conn, reason));

    const releaseCleanOrCondemnedConnection = (
      conn: BunSqlReservedDriverHandle,
    ): Effect.Effect<void> =>
      Effect.suspend(() => {
        checkedOutCount = Math.max(0, checkedOutCount - 1);
        if (condemnedConns.has(conn) || destroyInFlightByConn.has(conn)) {
          return destroyDirtyReservedConnection(conn, "condemned");
        }
        return Effect.promise(() =>
          withPromiseDeadline(
            () => conn.release(),
            releaseTimeoutMs,
            `Reserved SQL release() timed out after ${releaseTimeoutMs}ms`,
          ).catch((err) => {
            recordReleaseDefect("release_failed", err);
            return schedulePoolDestroyDirtyReservedConnection(conn, "release_fallback_destroy");
          }),
        );
      });

    let postgres: SQL | undefined;
    const driver: BunSqlDriverAdapter = yield* Effect.try({
      try: () => {
        if (config.driverOverride !== undefined) {
          return config.driverOverride;
        }
        if (dialect === "sqlite") {
          // Bun's SQLite adapter takes a filename. Strip the scheme of absolute SQLite URLs.
          const filename = rawUrl?.replace(/^sqlite:\/\/(?=\/)/i, "") ?? ":memory:";
          const instance = new SQL({
            adapter: "sqlite",
            filename,
            bigint: config.bigint ?? true,
          });
          return {
            unsafe: (sqlText, params) =>
              params !== undefined
                ? (instance.unsafe(sqlText, params as unknown[]) as unknown as BunSqlQueryLike<
                    ArrayLike<unknown>
                  >)
                : (instance.unsafe(sqlText) as unknown as BunSqlQueryLike<ArrayLike<unknown>>),
            close: (opts) => instance.close(opts),
          };
        }
        const instance = new SQL({
          adapter: "postgres",
          ...(rawUrl !== undefined && { url: rawUrl }),
          max: config.maxConnections ?? 20,
          idleTimeout: config.idleTimeoutSeconds ?? 30,
          connectionTimeout: config.connectionTimeoutSeconds ?? 5,
          ...(config.bigint !== undefined && { bigint: config.bigint }),
        });
        postgres = instance;
        return {
          unsafe: (sqlText, params) =>
            params !== undefined
              ? (instance.unsafe(sqlText, params as unknown[]) as unknown as BunSqlQueryLike<
                  ArrayLike<unknown>
                >)
              : (instance.unsafe(sqlText) as unknown as BunSqlQueryLike<ArrayLike<unknown>>),
          reserve: (opts) =>
            instance.reserve(opts) as unknown as Promise<BunSqlReservedDriverHandle>,
          close: (opts) => instance.close(opts),
        };
      },
      catch: (cause) => toSqlError(dialect, cause, "open"),
    });

    // Register outer Scope finalizer: abort pending reserves immediately in LIFO shutdown order,
    // wait for in-flight destroys, then close underlying Bun.SQL driver.
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        poolClosed = true;
        poolAbortController.abort(new Error("SQL pool shutting down"));
        if (activeDestroys.size > 0) {
          await Promise.allSettled(Array.from(activeDestroys));
        }
        try {
          await withPromiseDeadline(
            () => driver.close({ timeout: 5 }),
            6_000,
            "SQL pool close timed out",
          );
        } catch (err) {
          recordReleaseDefect("pool_close_failed", err);
        }
      }),
    );

    const health: DbPoolHealthService = {
      isHealthy: () => !poolClosed && leakedOrFailedReleases === 0,
      snapshot: () => ({
        dialect,
        poolClosed,
        waitingCount,
        checkedOutCount,
        leakedOrFailedReleases,
        defects: defects.slice(),
      }),
    };

    const meta: TaktenDbMetaService = {
      dialect,
      supportsInteractiveTransactions: true,
      ...(config.testDbNowMs !== undefined && { testDbNowMs: config.testDbNowMs }),
    };

    const transformRows = config.transformResultNames
      ? Statement.defaultTransforms(config.transformResultNames).array
      : undefined;

    if (dialect === "sqlite") {
      const singleConn = makeConnectionFromHandle(driver, "sqlite", driver);

      // Enforce and assert required SQLite runtime PRAGMAs on startup.
      yield* singleConn.executeUnprepared("PRAGMA foreign_keys = ON", [], undefined);
      yield* singleConn.executeUnprepared("PRAGMA recursive_triggers = ON", [], undefined);
      yield* singleConn.executeUnprepared("PRAGMA busy_timeout = 5000", [], undefined);

      const fkRows = yield* singleConn.executeUnprepared("PRAGMA foreign_keys", [], undefined);
      const rtRows = yield* singleConn.executeUnprepared(
        "PRAGMA recursive_triggers",
        [],
        undefined,
      );
      const foreignKeys = (fkRows[0] as { readonly foreign_keys?: unknown } | undefined)
        ?.foreign_keys;
      const fkEnabled = decodePgNonNegSafeIntMs(foreignKeys ?? 0, "foreign_keys");
      const rtEnabled = decodePgNonNegSafeIntMs(
        (rtRows[0] as { readonly recursive_triggers?: unknown } | undefined)?.recursive_triggers ??
          0,
        "recursive_triggers",
      );
      if (fkEnabled !== 1 || rtEnabled !== 1) {
        return yield* new SqlError.SqlError({
          reason: new SqlError.ConnectionError({
            cause: { fkEnabled, rtEnabled },
            message: `SQLite required PRAGMAs failed verification (foreign_keys=${fkEnabled}, recursive_triggers=${rtEnabled})`,
            operation: "pragma_verify",
          }),
        });
      }

      const semaphore = Semaphore.makeUnsafe(1);
      const baseSqlite = SqlClient.makeSqliteAcquirers({
        connection: Effect.suspend(() =>
          poolClosed
            ? Effect.fail(
                new SqlError.SqlError({
                  reason: new SqlError.ConnectionError({
                    cause: undefined,
                    message: "SQLite client is closed",
                    operation: "acquire",
                  }),
                }),
              )
            : Effect.succeed(singleConn),
        ),
        semaphore,
      });

      const withBoundedWait = <A, E, R>(
        eff: Effect.Effect<A, E | SqlError.SqlError, R>,
      ): Effect.Effect<A, E | SqlError.SqlError, R> =>
        Effect.suspend(() => {
          if (poolClosed) {
            return Effect.fail(
              new SqlError.SqlError({
                reason: new SqlError.ConnectionError({
                  cause: undefined,
                  message: "SQLite client is closed",
                  operation: "acquire",
                }),
              }),
            );
          }
          if (waitingCount >= maxReserveWaiters) {
            return Effect.fail(
              new SqlError.SqlError({
                reason: new SqlError.LockTimeoutError({
                  cause: undefined,
                  message: `SQLite waiter queue full (maxReserveWaiters=${maxReserveWaiters})`,
                  operation: "acquire",
                }),
              }),
            );
          }
          return eff;
        });

      const boundedSqliteLease: Effect.Effect<
        SqlConnection.Connection,
        SqlError.SqlError,
        Scope.Scope
      > = withBoundedWait(
        Effect.gen(function* () {
          waitingCount += 1;
          const acquiredExit = yield* Effect.exit(
            Effect.timeoutOption(baseSqlite.acquirer, reserveTimeoutMs),
          ).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                waitingCount = Math.max(0, waitingCount - 1);
              }),
            ),
          );
          if (!Exit.isSuccess(acquiredExit)) {
            return yield* Exit.failCause(acquiredExit.cause);
          }
          if (Option.isNone(acquiredExit.value)) {
            return yield* new SqlError.SqlError({
              reason: new SqlError.LockTimeoutError({
                cause: undefined,
                message: `SQLite connection acquire timed out after ${reserveTimeoutMs}ms`,
                operation: "acquire",
              }),
            });
          }
          checkedOutCount += 1;
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              checkedOutCount = Math.max(0, checkedOutCount - 1);
            }),
          );
          return acquiredExit.value.value;
        }),
      );

      const sql = yield* SqlClient.make({
        acquirer: boundedSqliteLease,
        transactionAcquirer: boundedSqliteLease,
        compiler: Statement.makeCompilerSqlite(config.transformQueryNames),
        driver: "bun-sqlite",
        spanAttributes: [["db.system.name", "sqlite"]],
        beginTransaction: "BEGIN IMMEDIATE",
        savepoint: (name) => `SAVEPOINT ${name}`,
        releaseSavepoint: (name) => `RELEASE SAVEPOINT ${name}`,
        rollbackSavepoint: (name) => `ROLLBACK TO SAVEPOINT ${name}`,
        onCommitFailure: baseSqlite.onCommitFailure,
        transformRows,
      });

      useAtomicBatches(sql);
      // The existing integer PRAGMA also reports the active driver's read mode, including snapshots.
      bunDrivers.set(sql.transactionService, {
        dialect,
        safeIntegers: typeof foreignKeys === "bigint",
      });
      return { sql, meta, health };
    }

    // PostgreSQL pooled connection checkout with single top-level Effect.uninterruptibleMask,
    // independent reserveTimeoutMs, late-arrival destruction, and Scope.addFinalizer RAII.
    const checkoutReservedConnection: Effect.Effect<
      SqlConnection.Connection,
      SqlError.SqlError,
      Scope.Scope
    > = Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        if (poolClosed) {
          return yield* new SqlError.SqlError({
            reason: new SqlError.ConnectionError({
              cause: undefined,
              message: "SQL pool is closed",
              operation: "reserve",
            }),
          });
        }
        if (driver.reserve === undefined) {
          return yield* new SqlError.SqlError({
            reason: new SqlError.ConnectionError({
              cause: undefined,
              message: "PostgreSQL driver does not support connection reservation",
              operation: "reserve",
            }),
          });
        }
        if (waitingCount >= maxReserveWaiters) {
          return yield* new SqlError.SqlError({
            reason: new SqlError.LockTimeoutError({
              cause: undefined,
              message: `SQL reserve waiter queue full (maxReserveWaiters=${maxReserveWaiters})`,
              operation: "reserve",
            }),
          });
        }

        const reserveFn = driver.reserve;
        let acquiredConn: BunSqlReservedDriverHandle | undefined;
        waitingCount += 1;

        const exit = yield* Effect.exit(
          restore(
            Effect.callback<BunSqlReservedDriverHandle, SqlError.SqlError>((resume) => {
              let settled = false;
              const attemptAbort = new AbortController();

              const onPoolAbort = () => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                attemptAbort.abort(new Error("SQL pool shutting down"));
                resume(
                  Effect.fail(
                    new SqlError.SqlError({
                      reason: new SqlError.ConnectionError({
                        cause: poolAbortController.signal.reason,
                        message: "SQL pool shut down while waiting for connection",
                        operation: "reserve",
                      }),
                    }),
                  ),
                );
              };

              if (poolAbortController.signal.aborted || poolClosed) {
                settled = true;
                resume(
                  Effect.fail(
                    new SqlError.SqlError({
                      reason: new SqlError.ConnectionError({
                        cause: poolAbortController.signal.reason,
                        message: "SQL pool is closed",
                        operation: "reserve",
                      }),
                    }),
                  ),
                );
                return;
              }

              poolAbortController.signal.addEventListener("abort", onPoolAbort, { once: true });

              const cleanupListeners = () => {
                clearTimeout(timer);
                poolAbortController.signal.removeEventListener("abort", onPoolAbort);
              };

              const timer = setTimeout(() => {
                if (settled) return;
                settled = true;
                cleanupListeners();
                attemptAbort.abort(new Error(`SQL reserve timed out after ${reserveTimeoutMs}ms`));
                resume(
                  Effect.fail(
                    new SqlError.SqlError({
                      reason: new SqlError.LockTimeoutError({
                        cause: undefined,
                        message: `SQL reserve timed out after ${reserveTimeoutMs}ms`,
                        operation: "reserve",
                      }),
                    }),
                  ),
                );
              }, reserveTimeoutMs);
              (timer as { unref?: () => void }).unref?.();

              reserveFn({ signal: attemptAbort.signal }).then(
                (conn) => {
                  if (settled || poolClosed) {
                    void schedulePoolDestroyDirtyReservedConnection(
                      conn,
                      poolClosed
                        ? "late_reserve_pool_closed"
                        : "late_reserve_after_cancel_or_timeout",
                    );
                    return;
                  }
                  settled = true;
                  cleanupListeners();
                  acquiredConn = conn;
                  resume(Effect.succeed(conn));
                },
                (err) => {
                  if (settled) return;
                  settled = true;
                  cleanupListeners();
                  resume(Effect.fail(toSqlError("pg", err, "reserve")));
                },
              );

              return Effect.sync(() => {
                if (!settled) {
                  settled = true;
                  cleanupListeners();
                  attemptAbort.abort(new Error("Fiber interrupted while reserving SQL connection"));
                }
              });
            }),
          ),
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              waitingCount = Math.max(0, waitingCount - 1);
            }),
          ),
        );

        if (!Exit.isSuccess(exit)) {
          if (acquiredConn !== undefined) {
            checkedOutCount += 1;
            yield* releaseCleanOrCondemnedConnection(acquiredConn);
          }
          return yield* Exit.failCause(exit.cause);
        }

        const conn = exit.value;
        checkedOutCount += 1;
        const destroyHandle = (reason: string) =>
          schedulePoolDestroyDirtyReservedConnection(conn, reason);
        destroyFnByConn.set(conn, destroyHandle);
        const scope = yield* Scope.Scope;
        yield* Scope.addFinalizer(scope, releaseCleanOrCondemnedConnection(conn));

        const wrapped = makeConnectionFromHandle(conn, "pg", conn);
        destroyFnByConn.set(wrapped, destroyHandle);
        return wrapped;
      }),
    );

    const borrower: SqlConnection.Borrower = (f) =>
      Effect.scoped(Effect.flatMap(checkoutReservedConnection, f));

    const sql = yield* SqlClient.make({
      acquirer: checkoutReservedConnection,
      borrower,
      transactionAcquirer: checkoutReservedConnection,
      compiler: makeCompilerPg(config.transformQueryNames),
      driver: "bun-postgres",
      spanAttributes: [["db.system.name", "postgresql"]],
      beginTransaction: "BEGIN",
      savepoint: (name) => `SAVEPOINT ${name}`,
      releaseSavepoint: (name) => `RELEASE SAVEPOINT ${name}`,
      rollbackSavepoint: (name) => `ROLLBACK TO SAVEPOINT ${name}`,
      commit: (conn) =>
        Effect.gen(function* () {
          const result = yield* conn.executeRaw("COMMIT", []).pipe(
            Effect.tapError(() =>
              Effect.sync(() => {
                markConnCondemnedSync(conn);
              }),
            ),
          );
          // PostgreSQL accepts COMMIT on an aborted transaction but reports ROLLBACK.
          if (Predicate.hasProperty(result, "command") && result.command === "ROLLBACK") {
            return yield* toSqlError(
              "pg",
              new Error("PostgreSQL rolled back an aborted transaction"),
              "commit",
            );
          }
        }),
      transformRows,
    });

    useAtomicBatches(sql);
    if (postgres) bunDrivers.set(sql.transactionService, { dialect, pool: postgres });
    return { sql, meta, health };
  });

export const bunSqlClientLayer = (
  config: BunSqlClientConfig = {},
): Layer.Layer<SqlClient.SqlClient | TaktenDbMeta | DbPoolHealth, SqlError.SqlError> =>
  Layer.unwrap(
    Effect.map(createBunSqlClient(config), ({ sql, meta, health }) =>
      Layer.mergeAll(
        Layer.succeed(SqlClient.SqlClient, sql),
        Layer.succeed(TaktenDbMeta, meta),
        Layer.succeed(DbPoolHealth, health),
      ),
    ),
  ).pipe(Layer.provide(Reactivity.layer));
