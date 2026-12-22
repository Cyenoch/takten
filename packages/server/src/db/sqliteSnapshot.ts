import { Database, type SQLQueryBindings } from "bun:sqlite";
import { Context, Effect, Layer } from "effect";
import type { SqlClient, SqlError } from "effect/sql";

import {
  type BunSqlClientConfig,
  type BunSqlDriverAdapter,
  type BunSqlQueryLike,
  type DbPoolHealth,
  type TaktenDbMeta,
  bunSqlClientLayer,
} from "./bunSqlClient";

export interface SqliteSnapshotControllerService {
  /**
   * Captures a defensively isolated `Uint8Array` snapshot of the active `:memory:` SQLite database.
   * Skips calling `db.serialize()` whenever the database write & persistent PRAGMA fingerprint
   * has not changed since the last capture/restore.
   */
  readonly capture: () => Uint8Array;
  /**
   * Atomically deserializes and validates `bytes` into an independent `:memory:` `Database`,
   * enforces `PRAGMA foreign_keys = ON; PRAGMA recursive_triggers = ON;`, and switches
   * the paired `SqlClient` to target the new instance only after validation succeeds.
   */
  readonly restore: (bytes: Uint8Array) => void;
  /** Returns cumulative `total_changes()` on the active `:memory:` `Database`. */
  readonly totalChanges: () => number;
  /** Returns the cumulative number of `db.serialize()` calls performed by this controller. */
  readonly serializeCount: () => number;
  /** Returns the currently active `bun:sqlite` `Database` instance. */
  readonly database: () => Database;
}

export class SqliteSnapshotController extends Context.Service<
  SqliteSnapshotController,
  SqliteSnapshotControllerService
>()("@takten/server/db/SqliteSnapshotController") {}

export interface MemorySqliteControllerHandle {
  readonly controller: SqliteSnapshotControllerService;
  readonly driverOverride: BunSqlDriverAdapter;
}

interface SqliteFingerprint {
  readonly totalChanges: number;
  readonly schemaVersion: number;
  readonly userVersion: number;
  readonly applicationId: number;
  readonly pageCount: number;
  readonly freelistCount: number;
}

function readTotalChanges(db: Database): number {
  const row = db.query<{ readonly tc: number | bigint }, []>("SELECT total_changes() AS tc").get();
  return Number(row?.tc ?? 0);
}

function readPragmaInt(db: Database, pragma: string): number {
  const row = db.query<Record<string, number | bigint | undefined>, []>(`PRAGMA ${pragma}`).get();
  return Number(row?.[pragma] ?? 0);
}

function readDbFingerprint(db: Database): SqliteFingerprint {
  return {
    totalChanges: readTotalChanges(db),
    schemaVersion: readPragmaInt(db, "schema_version"),
    userVersion: readPragmaInt(db, "user_version"),
    applicationId: readPragmaInt(db, "application_id"),
    pageCount: readPragmaInt(db, "page_count"),
    freelistCount: readPragmaInt(db, "freelist_count"),
  };
}

function fingerprintsEqual(a: SqliteFingerprint | undefined, b: SqliteFingerprint): boolean {
  return (
    a !== undefined &&
    a.totalChanges === b.totalChanges &&
    a.schemaVersion === b.schemaVersion &&
    a.userVersion === b.userVersion &&
    a.applicationId === b.applicationId &&
    a.pageCount === b.pageCount &&
    a.freelistCount === b.freelistCount
  );
}

function verifyDatabaseIntegrity(db: Database): void {
  const check = db
    .query<{ readonly quick_check?: string }, []>("PRAGMA quick_check(1)")
    .get()?.quick_check;
  if (check !== "ok") {
    throw new Error(
      `[server/db/sqliteSnapshot] restored SQLite snapshot failed quick_check (${String(check)})`,
    );
  }
  db.query<{ readonly cnt: number | bigint }, []>(
    "SELECT count(*) AS cnt FROM sqlite_master",
  ).get();
}

function configureAndVerifyPragmas(db: Database): void {
  db.run("PRAGMA foreign_keys = ON; PRAGMA recursive_triggers = ON; PRAGMA busy_timeout = 5000;");
  const fk = readPragmaInt(db, "foreign_keys");
  const rt = readPragmaInt(db, "recursive_triggers");
  if (fk !== 1 || rt !== 1) {
    throw new Error(
      `[server/db/sqliteSnapshot] required SQLite PRAGMAs failed verification (foreign_keys=${fk}, recursive_triggers=${rt})`,
    );
  }
}

function makeLazyQuery(
  getDb: () => Database,
  isClosed: () => boolean,
  sqlText: string,
  params?: ReadonlyArray<unknown>,
): BunSqlQueryLike<ArrayLike<unknown>> {
  const execute = (): Array<unknown> => {
    if (isClosed()) {
      throw new Error("[server/db/sqliteSnapshot] SQLite snapshot database is closed");
    }
    const db = getDb();
    const bindings = (params ?? []) as ReadonlyArray<SQLQueryBindings>;
    if (!sqlText.trim()) return [];
    const stmt = db.prepare(sqlText);
    try {
      if (stmt.reader) return stmt.all(...bindings);
      // Database.run accepts unbound scripts containing multiple statements.
      const result = bindings.length ? stmt.run(...bindings) : db.run(sqlText);
      return Object.assign([], { count: result.changes, lastInsertRowid: result.lastInsertRowid });
    } finally {
      stmt.finalize();
    }
  };

  const executeValues = (): ReadonlyArray<ReadonlyArray<unknown>> => {
    if (isClosed()) {
      throw new Error("[server/db/sqliteSnapshot] SQLite snapshot database is closed");
    }
    const db = getDb();
    const bindings = (params ?? []) as ReadonlyArray<SQLQueryBindings>;
    const stmt = db.prepare(sqlText);
    try {
      return stmt.values(...bindings);
    } finally {
      stmt.finalize();
    }
  };

  let mode: "default" | "values" = "default";
  const promise: Promise<Array<unknown>> = Promise.resolve().then(() =>
    mode === "values" ? (executeValues() as Array<unknown>) : execute(),
  );

  return Object.assign(promise, {
    simple: () => promise,
    values: () => {
      mode = "values";
      return promise as unknown as Promise<ReadonlyArray<ReadonlyArray<unknown>>>;
    },
  });
}

/**
 * Creates a `:memory:` `bun:sqlite` controller + `BunSqlDriverAdapter` supporting
 * lazy incremental `db.serialize()` snapshots and `Database.deserialize()` rollbacks.
 */
export function createMemorySqliteSnapshotController(
  options: { readonly bigint?: boolean } = {},
): MemorySqliteControllerHandle {
  const safeIntegers = options.bigint ?? true;
  let closed = false;
  let currentDb = new Database(":memory:", { strict: true, safeIntegers });
  configureAndVerifyPragmas(currentDb);

  let lastCapturedDb: Database | undefined;
  let lastCapturedFingerprint: SqliteFingerprint | undefined;
  let lastCapturedBytes: Uint8Array | undefined;
  let totalSerializations = 0;

  const assertOpen = (): void => {
    if (closed) {
      throw new Error("[server/db/sqliteSnapshot] SQLite snapshot controller is closed");
    }
  };

  const assertIdle = (): void => {
    assertOpen();
    if (currentDb.inTransaction) {
      throw new Error(
        "[server/db/sqliteSnapshot] Cannot capture or restore during an open transaction",
      );
    }
  };

  const controller: SqliteSnapshotControllerService = {
    capture(): Uint8Array {
      assertIdle();
      const fp = readDbFingerprint(currentDb);
      if (
        lastCapturedBytes !== undefined &&
        lastCapturedDb === currentDb &&
        fingerprintsEqual(lastCapturedFingerprint, fp)
      ) {
        return lastCapturedBytes.slice();
      }
      const raw = currentDb.serialize();
      totalSerializations += 1;
      const owned = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength).slice();
      lastCapturedDb = currentDb;
      lastCapturedFingerprint = fp;
      lastCapturedBytes = owned;
      return owned.slice();
    },

    restore(bytes: Uint8Array): void {
      assertIdle();
      if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
        throw new Error(
          "[server/db/sqliteSnapshot] restore requires a non-empty Uint8Array SQLite snapshot",
        );
      }
      const owned = bytes.slice();
      const nextDb = Database.deserialize(owned, { strict: true, safeIntegers });
      let nextFingerprint: SqliteFingerprint;
      try {
        verifyDatabaseIntegrity(nextDb);
        configureAndVerifyPragmas(nextDb);
        nextFingerprint = readDbFingerprint(nextDb);
      } catch (err) {
        nextDb.close(false);
        throw err;
      }

      const prevDb = currentDb;
      currentDb = nextDb;
      prevDb.close(false);

      lastCapturedDb = nextDb;
      lastCapturedFingerprint = nextFingerprint;
      lastCapturedBytes = owned;
    },

    totalChanges(): number {
      assertOpen();
      return readTotalChanges(currentDb);
    },

    serializeCount(): number {
      assertOpen();
      return totalSerializations;
    },

    database(): Database {
      assertOpen();
      return currentDb;
    },
  };

  const driverOverride: BunSqlDriverAdapter = {
    unsafe: (sqlText, params) =>
      makeLazyQuery(
        () => currentDb,
        () => closed,
        sqlText,
        params,
      ),
    close: async () => {
      if (closed) return;
      closed = true;
      currentDb.close(false);
    },
  };

  return { controller, driverOverride };
}

export type SqliteMemorySnapshotConfig = Omit<
  BunSqlClientConfig,
  "dialect" | "url" | "driverOverride"
>;

/**
 * Provides `SqlClient.SqlClient`, `TaktenDbMeta`, `DbPoolHealth`, and `SqliteSnapshotController`
 * backed by a single `:memory:` `bun:sqlite` instance that supports timeline `capture()` / `restore(bytes)`.
 */
export function sqliteMemorySnapshotLayer(
  config: SqliteMemorySnapshotConfig = {},
): Layer.Layer<
  SqlClient.SqlClient | TaktenDbMeta | DbPoolHealth | SqliteSnapshotController,
  SqlError.SqlError
> {
  return Layer.unwrap(
    Effect.sync(() => {
      const { controller, driverOverride } = createMemorySqliteSnapshotController(
        config.bigint !== undefined ? { bigint: config.bigint } : {},
      );
      const sqlLayer = bunSqlClientLayer({
        ...config,
        dialect: "sqlite",
        url: ":memory:",
        driverOverride,
      });
      return Layer.merge(sqlLayer, Layer.succeed(SqliteSnapshotController, controller));
    }),
  );
}
