import type { EffectDrizzleQueryError, QueryEffectHKTBase } from "drizzle-orm/effect-core";
import { Cause } from "effect";

import { type DbDialect, toSqlError } from "../classifyError";

export interface QueryEffect extends QueryEffectHKTBase {
  readonly error: EffectDrizzleQueryError;
  readonly context: never;
}

/** Restore the original classified failure at a service boundary that exposes SqlError. */
export const querySqlError = (dialect: DbDialect) => (error: EffectDrizzleQueryError) =>
  toSqlError(
    dialect,
    Cause.isCause(error.cause) ? Cause.squash(error.cause) : error.cause,
    "drizzle",
  );
