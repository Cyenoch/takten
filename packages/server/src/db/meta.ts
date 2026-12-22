import { Context, Effect, Option } from "effect";
import { SqlClient, SqlError, type Statement } from "effect/sql";

import type { DbDialect } from "./classifyError";
import { decodePgPositiveSafeIntMs } from "./int8";

export const RawConnSymbol = Symbol.for("@takten/server/db/RawConn");
export const condemnedConns = new WeakSet<object>();
export const destroyInFlightByConn = new WeakMap<object, Promise<void>>();
export const destroyFnByConn = new WeakMap<object, (reason: string) => Promise<void>>();

export interface CondemnableWrapper {
  readonly [RawConnSymbol]?: object;
}

/**
 * Synchronously marks a reserved SQL connection (or its `SqlConnection.Connection` wrapper)
 * as condemned so that when its enclosing scope closes, the pool destroys it instead of
 * returning a dirty connection to the pool.
 */
export function markConnCondemnedSync(target: object | undefined): boolean {
  if (target === undefined || target === null) {
    return false;
  }
  const raw = (target as CondemnableWrapper)[RawConnSymbol] ?? target;
  condemnedConns.add(raw);
  condemnedConns.add(target);
  return true;
}

export function isConnCondemned(target: object | undefined): boolean {
  if (target === undefined || target === null) {
    return false;
  }
  const raw = (target as CondemnableWrapper)[RawConnSymbol] ?? target;
  return condemnedConns.has(raw) || condemnedConns.has(target);
}

export function isConnMarkedDestroyed(target: object | undefined): boolean {
  if (target === undefined || target === null) {
    return false;
  }
  const raw = (target as CondemnableWrapper)[RawConnSymbol] ?? target;
  return destroyInFlightByConn.has(raw) || destroyInFlightByConn.has(target);
}

/**
 * Synchronously marks a reserved SQL connection as condemned and eagerly initiates a single
 * deduplicated `conn.close({ timeout: 0 })` via the owning pool's `destroyInFlightByConn` map.
 * Safe to invoke directly from native `setTimeout` / `AbortController` callbacks.
 */
export function scheduleDestroyDirtyReservedConnection(
  target: object | undefined,
  reason = "condemned",
): Promise<void> {
  if (target === undefined || target === null) {
    return Promise.resolve();
  }
  markConnCondemnedSync(target);
  const raw = (target as CondemnableWrapper)[RawConnSymbol] ?? target;
  const existing = destroyInFlightByConn.get(raw) ?? destroyInFlightByConn.get(target);
  if (existing !== undefined) {
    return existing;
  }
  const destroyFn = destroyFnByConn.get(raw) ?? destroyFnByConn.get(target);
  if (destroyFn !== undefined) {
    return destroyFn(reason);
  }
  const closeMaybe = (raw as { close?: (opts?: { timeout?: number }) => Promise<void> }).close;
  if (typeof closeMaybe === "function") {
    const p = Promise.resolve()
      .then(() => closeMaybe.call(raw, { timeout: 0 }))
      .catch(() => {});
    destroyInFlightByConn.set(raw, p);
    destroyInFlightByConn.set(target, p);
    return p;
  }
  return Promise.resolve();
}

/**
 * Marks the active transaction connection in the current Fiber context (if any) as condemned.
 */
export const condemnActiveTransactionConnection = (
  sql: SqlClient.SqlClient,
): Effect.Effect<boolean> =>
  Effect.map(Effect.serviceOption(sql.transactionService), (opt) =>
    Option.isSome(opt) ? markConnCondemnedSync(opt.value[0]) : false,
  );

export interface PoolReleaseDefectEntry {
  readonly atMs: number;
  readonly reason: string;
  readonly detail: string;
}

export interface DbPoolHealthSnapshot {
  readonly dialect: DbDialect;
  readonly poolClosed: boolean;
  readonly waitingCount: number;
  readonly checkedOutCount: number;
  readonly leakedOrFailedReleases: number;
  readonly defects: ReadonlyArray<PoolReleaseDefectEntry>;
}

export interface DbPoolHealthService {
  readonly isHealthy: () => boolean;
  readonly snapshot: () => DbPoolHealthSnapshot;
}

export class DbPoolHealth extends Context.Service<DbPoolHealth, DbPoolHealthService>()(
  "@takten/server/db/DbPoolHealth",
) {}

export interface TaktenDbMetaService {
  readonly dialect: DbDialect;
  /**
   * Whether the underlying SQL driver supports real interactive ACID `BEGIN`/`COMMIT`/`ROLLBACK`
   * transactions across multiple round-trips (`true` for PostgreSQL and Bun SQLite, `false` for Cloudflare D1).
   */
  readonly supportsInteractiveTransactions: boolean;
  readonly testDbNowMs?: (() => number) | undefined;
}

export class TaktenDbMeta extends Context.Service<TaktenDbMeta, TaktenDbMetaService>()(
  "@takten/server/db/TaktenDbMeta",
) {}

/**
 * Returns a SQL fragment evaluating server-side millisecond wall-clock time inside the active query.
 * On PostgreSQL: `(EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT`.
 * On SQLite: `CAST((unixepoch('subsec') * 1000) AS INTEGER)` (or bound test clock override).
 */
export function dbNowMsFragment(
  sql: SqlClient.SqlClient,
  meta: TaktenDbMetaService,
): Statement.Fragment {
  if (meta.testDbNowMs !== undefined) {
    const now = meta.testDbNowMs();
    return sql`${now}`;
  }
  if (meta.dialect === "pg") {
    return sql.unsafe("(EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT");
  }
  return sql.unsafe("CAST((unixepoch('subsec') * 1000) AS INTEGER)");
}

/**
 * Samples post-lock database millisecond timestamp on the current connection/transaction.
 */
export const selectDbNowMs = (
  sql: SqlClient.SqlClient,
  meta: TaktenDbMetaService,
): Effect.Effect<number, SqlError.SqlError> =>
  Effect.flatMap(
    sql<{ readonly now_ms: unknown }>`SELECT ${dbNowMsFragment(sql, meta)} AS now_ms`
      .withoutTransform,
    (rows) => {
      const row = rows[0];
      if (!row) {
        return Effect.fail(
          new SqlError.SqlError({
            reason: new SqlError.UnknownError({
              cause: undefined,
              message: "selectDbNowMs returned zero rows",
              operation: "selectDbNowMs",
            }),
          }),
        );
      }
      try {
        return Effect.succeed(decodePgPositiveSafeIntMs(row.now_ms, "now_ms"));
      } catch (cause) {
        return Effect.fail(
          new SqlError.SqlError({
            reason: new SqlError.UnknownError({
              cause,
              message: cause instanceof Error ? cause.message : String(cause),
              operation: "selectDbNowMs",
            }),
          }),
        );
      }
    },
  );
