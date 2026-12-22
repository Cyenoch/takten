import type { AnyRelations, EmptyRelations, Query } from "drizzle-orm";
import { bunSqlPgCodecs } from "drizzle-orm/bun-sql/postgres/codecs";
import type { BunSQLQueryResultHKT } from "drizzle-orm/bun-sql/postgres/session";
import { EffectLogger, type EffectLoggerShape } from "drizzle-orm/effect-core";
import { PgDialect } from "drizzle-orm/pg-core";
import {
  type EffectDrizzlePgConfig,
  PgEffectDatabase,
  PgEffectPreparedQuery,
  PgEffectSession,
  PgEffectTransaction,
} from "drizzle-orm/pg-core/effect";
import type { PgTransactionConfig, PreparedQueryConfig } from "drizzle-orm/pg-core/session";
import { Effect } from "effect";
import { SqlClient, type SqlError } from "effect/sql";

import { bunDrivers } from "../bunDrivers";
import { toSqlError } from "../classifyError";
import { type QueryEffect, querySqlError } from "./shared";

type Transaction<R extends AnyRelations> = PgEffectTransaction<
  QueryEffect,
  BunSQLQueryResultHKT,
  R
>;

class Session<R extends AnyRelations> extends PgEffectSession<
  QueryEffect,
  BunSQLQueryResultHKT,
  R
> {
  constructor(
    dialect: PgDialect,
    private readonly client: SqlClient.SqlClient,
    private readonly relations: R,
    private readonly logger: EffectLoggerShape,
  ) {
    super(dialect);
  }

  override prepareQuery<T extends PreparedQueryConfig>(
    query: Query,
    mode: "arrays" | "objects" | "raw" | "call",
    _name: string | boolean,
    mapper?: (rows: unknown[]) => unknown,
  ) {
    return new PgEffectPreparedQuery<T, QueryEffect>(
      (params) => {
        const statement = this.client.unsafe(query.sql, params);
        if (mode === "arrays") return statement.values;
        if (mode === "raw") return statement.raw;
        return statement.withoutTransform;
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
    config?: PgTransactionConfig,
  ): Effect.Effect<A, E | SqlError.SqlError, Env> {
    return this.client.withTransaction(
      Effect.gen({ self: this }, function* () {
        const tx = new Tx(this.dialect, this, this.relations);
        if (config) yield* tx.setTransaction(config).pipe(Effect.mapError(drizzleSqlError));
        return yield* body(tx);
      }),
    );
  }
}

class Tx<R extends AnyRelations> extends PgEffectTransaction<QueryEffect, BunSQLQueryResultHKT, R> {
  override transaction<A, E, Env>(body: (tx: Transaction<R>) => Effect.Effect<A, E, Env>) {
    return this._.session.transaction(body);
  }
}

export const drizzleSqlError = querySqlError("pg");

/** Uses the active Takten PostgreSQL pool, including its JSON parameter encoder. */
export function drizzlePostgres<R extends AnyRelations = EmptyRelations>(
  config: Pick<EffectDrizzlePgConfig<R>, "relations" | "codecs"> & {
    logger?: EffectLoggerShape;
  } = {},
) {
  return Effect.gen(function* () {
    const client = yield* SqlClient.SqlClient;
    const driver = bunDrivers.get(client.transactionService);
    if (driver?.dialect !== "pg") {
      return yield* Effect.fail(
        toSqlError(
          "pg",
          new Error(`Expected Takten Bun PostgreSQL, got ${client.driver}`),
          "drizzlePostgres",
        ),
      );
    }
    const dialect = new PgDialect({ codecs: config.codecs ?? bunSqlPgCodecs(driver.pool) });
    const relations = config.relations ?? ({} as R);
    const logger = config.logger ?? (yield* EffectLogger.make);
    const session = new Session(dialect, client, relations, logger);
    return new PgEffectDatabase<QueryEffect, BunSQLQueryResultHKT, R>(dialect, session, relations);
  });
}
