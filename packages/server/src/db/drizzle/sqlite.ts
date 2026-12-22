import { type AnyRelations, type EmptyRelations, type Query, fillPlaceholders } from "drizzle-orm";
import { bunSqlSQLiteCodecs } from "drizzle-orm/bun-sql/sqlite/codecs";
import type { BunSQLiteRunResult } from "drizzle-orm/bun-sql/sqlite/session";
import { EffectLogger, type EffectLoggerShape } from "drizzle-orm/effect-core";
import { effectD1Codecs } from "drizzle-orm/effect-d1/codecs";
import type { RunnableQuery } from "drizzle-orm/runnable-query";
import { SQLiteDialect } from "drizzle-orm/sqlite-core";
import {
  type EffectDrizzleSQLiteConfig,
  SQLiteEffectDatabase,
  SQLiteEffectPreparedQuery,
  SQLiteEffectSession,
  SQLiteEffectTransaction,
} from "drizzle-orm/sqlite-core/effect";
import type { PreparedQueryConfig, SQLiteExecuteMethod } from "drizzle-orm/sqlite-core/session";
import { Effect } from "effect";
import { SqlClient, type SqlError } from "effect/sql";

import type { CfD1Result } from "../../cloudflare/types";
import { bunDrivers } from "../bunDrivers";
import { toSqlError } from "../classifyError";
import { type QueryEffect, querySqlError } from "./shared";

type RunResult = BunSQLiteRunResult | CfD1Result;
type Transaction<R extends AnyRelations> = SQLiteEffectTransaction<QueryEffect, RunResult, R>;

class Session<R extends AnyRelations> extends SQLiteEffectSession<RunResult, QueryEffect, R> {
  constructor(
    dialect: SQLiteDialect,
    private readonly client: SqlClient.SqlClient,
    private readonly relations: R,
    private readonly logger: EffectLoggerShape,
  ) {
    super(dialect);
  }

  override prepareQuery<T extends PreparedQueryConfig>(
    query: Query,
    mode: "arrays" | "objects" | "raw",
    _prepare: boolean,
    method?: SQLiteExecuteMethod,
    mapper?: (rows: unknown[]) => unknown,
  ) {
    const all = (params: unknown[]) => {
      const statement = this.client.unsafe(query.sql, params);
      return mode === "arrays" ? statement.values : statement.withoutTransform;
    };
    return new SQLiteEffectPreparedQuery<T, QueryEffect>(
      method,
      {
        all,
        get: (params) => Effect.map(all(params), (rows) => rows[0]),
        run: (params) => this.client.unsafe(query.sql, params).raw,
      },
      query,
      mapper,
      mode,
      this.logger,
      false,
    );
  }

  override transaction<A, E, Env>(
    body: (tx: Transaction<R>) => Effect.Effect<A, E, Env>,
  ): Effect.Effect<A, E | SqlError.SqlError, Env> {
    if (this.client.driver === "cloudflare-d1") {
      return Effect.fail(
        toSqlError(
          "sqlite",
          new Error("D1 requires an atomic batch instead of an interactive transaction"),
          "drizzle.transaction",
        ),
      );
    }
    return this.client.withTransaction(
      Effect.suspend(() => body(new Tx(this.dialect, this, this.relations))),
    );
  }
}

class Tx<R extends AnyRelations> extends SQLiteEffectTransaction<QueryEffect, RunResult, R> {}

export const drizzleSqlError = querySqlError("sqlite");

/** Uses the current Bun SQLite or Cloudflare D1 client. */
export function drizzleSqlite<R extends AnyRelations = EmptyRelations>(
  config: Pick<EffectDrizzleSQLiteConfig<R>, "relations" | "codecs"> & {
    logger?: EffectLoggerShape;
  } = {},
) {
  return Effect.gen(function* () {
    const client = yield* SqlClient.SqlClient;
    const d1 = client.driver === "cloudflare-d1";
    const driver = bunDrivers.get(client.transactionService);
    if (!d1 && driver?.dialect !== "sqlite") {
      return yield* Effect.fail(
        toSqlError(
          "sqlite",
          new Error(`Expected Bun SQLite or D1, got ${client.driver}`),
          "drizzleSqlite",
        ),
      );
    }
    if (driver?.dialect === "sqlite" && !driver.safeIntegers) {
      return yield* Effect.fail(
        toSqlError(
          "sqlite",
          new Error("Drizzle requires Bun SQLite with bigint: true to preserve 64-bit integers"),
          "drizzleSqlite",
        ),
      );
    }
    const dialect = new SQLiteDialect({
      codecs: config.codecs ?? (d1 ? effectD1Codecs : bunSqlSQLiteCodecs),
    });
    const relations = config.relations ?? ({} as R);
    const logger = config.logger ?? (yield* EffectLogger.make);
    const session = new Session(dialect, client, relations, logger);
    return new SQLiteEffectDatabase<QueryEffect, RunResult, R>(dialect, session, relations, d1);
  });
}

/** Execute bound SQLite builders in a single D1 batch. D1 returns raw, named columns. */
export const d1Batch = Effect.fn("Drizzle.d1Batch")(function* (
  queries: readonly (RunnableQuery<unknown, "sqlite"> & { toSQL(): Query })[],
  placeholders: Record<string, unknown> = {},
) {
  const client = yield* SqlClient.SqlClient;
  if (client.driver !== "cloudflare-d1") {
    return yield* Effect.fail(
      toSqlError("sqlite", new Error(`Expected D1, got ${client.driver}`), "d1Batch"),
    );
  }
  const sql = client.withoutTransforms();
  const statements = queries.map((builder) => {
    const query = builder.toSQL();
    return sql.unsafe<Record<string, unknown>>(
      query.sql,
      fillPlaceholders(query.params, placeholders),
    );
  });
  return yield* sql.batch(statements);
});
