import { Effect, Schema } from "effect";
import { SqlClient, SqlError, Statement } from "effect/sql";

import { decodePgPositiveBigInt, MAX_PG_BIGINT } from "./int8";

const SAFE_SQL_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export class CasConflictError extends Schema.TaggedError<CasConflictError>()("CasConflictError", {
  table: Schema.String,
  id: Schema.String,
  expected: Schema.String,
  detail: Schema.String,
}) {
  override get message(): string {
    return `[server/db/cas] conflict on ${this.table}(${this.id}) expected=${this.expected}: ${this.detail}`;
  }
}

export class CasInvalidInputError extends Schema.TaggedError<CasInvalidInputError>()(
  "CasInvalidInputError",
  {
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `[server/db/cas] invalid input: ${this.detail}`;
  }
}

function assertSafeIdentifier(ident: string, label: string): void {
  if (!SAFE_SQL_IDENT_RE.test(ident)) {
    throw new CasInvalidInputError({
      detail: `Unsafe SQL identifier for ${label}: "${ident}"`,
    });
  }
}

function buildSetClauses(
  sql: SqlClient.SqlClient,
  updates: Readonly<Record<string, unknown>>,
  reservedColumns: ReadonlySet<string>,
): ReadonlyArray<Statement.Fragment> {
  const entries = Object.entries(updates).filter(([, v]) => v !== undefined);
  const clauses: Array<Statement.Fragment> = [];
  for (const [col, val] of entries) {
    assertSafeIdentifier(col, "update column");
    if (reservedColumns.has(col)) {
      throw new CasInvalidInputError({
        detail: `Column "${col}" is managed by CAS and cannot be passed in updates`,
      });
    }
    clauses.push(sql`${sql(col)} = ${val}`);
  }
  return clauses;
}

export interface CasIncrementVersionInput {
  readonly table: string;
  readonly idColumn?: string;
  readonly id: string;
  readonly versionColumn?: string;
  readonly expectedVersion: bigint;
  readonly updates?: Readonly<Record<string, unknown>>;
}

export interface CasIncrementVersionResult {
  readonly nextVersion: bigint;
}

/**
 * Monotonic positive `BIGINT` version compare-and-swap (`SET version = version + 1 WHERE id = ? AND version = ?`).
 */
export const casIncrementVersion = Effect.fn("TaktenDb.casIncrementVersion")(function* (
  input: CasIncrementVersionInput,
): Effect.fn.Return<
  CasIncrementVersionResult,
  CasConflictError | CasInvalidInputError | SqlError.SqlError,
  SqlClient.SqlClient
> {
  const sql = (yield* SqlClient.SqlClient).withoutTransforms();
  const idColumn = input.idColumn ?? "id";
  const versionColumn = input.versionColumn ?? "version";

  if (input.expectedVersion < 1n || input.expectedVersion >= MAX_PG_BIGINT) {
    return yield* new CasInvalidInputError({
      detail: `expectedVersion must be positive and incrementable as a signed BIGINT, got ${input.expectedVersion}`,
    });
  }

  const fragments = yield* Effect.try({
    try: () => {
      assertSafeIdentifier(input.table, "table");
      assertSafeIdentifier(idColumn, "idColumn");
      assertSafeIdentifier(versionColumn, "versionColumn");
      const extraClauses = buildSetClauses(
        sql,
        input.updates ?? {},
        new Set([idColumn, versionColumn]),
      );
      return [...extraClauses, sql`${sql(versionColumn)} = ${sql(versionColumn)} + 1`];
    },
    catch: (err) =>
      err instanceof CasInvalidInputError ? err : new CasInvalidInputError({ detail: String(err) }),
  });

  const rows = yield* sql<{ readonly next_version: unknown }>`
    UPDATE ${sql(input.table)}
    SET ${Statement.csv(fragments)}
    WHERE ${sql(idColumn)} = ${input.id}
      AND ${sql(versionColumn)} = ${input.expectedVersion}
    RETURNING CAST(${sql(versionColumn)} AS TEXT) AS next_version
  `;

  const row = rows[0];
  if (!row) {
    return yield* new CasConflictError({
      table: input.table,
      id: input.id,
      expected: input.expectedVersion.toString(10),
      detail: "Row missing or version changed concurrently",
    });
  }

  const nextVersion = decodePgPositiveBigInt(row.next_version, versionColumn);
  return { nextVersion };
});

export interface CasRevisionTokenInput {
  readonly table: string;
  readonly idColumn?: string;
  readonly id: string;
  readonly revisionColumn?: string;
  readonly expectedRevision: string;
  readonly nextRevision: string;
  readonly updates?: Readonly<Record<string, unknown>>;
}

export interface CasRevisionTokenResult {
  readonly nextRevision: string;
}

/**
 * Opaque revision/ETag token compare-and-swap (`SET revision = nextRevision WHERE id = ? AND revision = expectedRevision`).
 * Enforces `nextRevision !== expectedRevision` to prevent ABA hazards.
 */
export const casRevisionToken = Effect.fn("TaktenDb.casRevisionToken")(function* (
  input: CasRevisionTokenInput,
): Effect.fn.Return<
  CasRevisionTokenResult,
  CasConflictError | CasInvalidInputError | SqlError.SqlError,
  SqlClient.SqlClient
> {
  const sql = (yield* SqlClient.SqlClient).withoutTransforms();
  const idColumn = input.idColumn ?? "id";
  const revisionColumn = input.revisionColumn ?? "revision";

  if (input.expectedRevision.length === 0 || input.nextRevision.length === 0) {
    return yield* new CasInvalidInputError({
      detail: "expectedRevision and nextRevision must be non-empty strings",
    });
  }
  if (input.expectedRevision === input.nextRevision) {
    return yield* new CasInvalidInputError({
      detail: "nextRevision must differ from expectedRevision to prevent ABA races",
    });
  }

  const fragments = yield* Effect.try({
    try: () => {
      assertSafeIdentifier(input.table, "table");
      assertSafeIdentifier(idColumn, "idColumn");
      assertSafeIdentifier(revisionColumn, "revisionColumn");
      const extraClauses = buildSetClauses(
        sql,
        input.updates ?? {},
        new Set([idColumn, revisionColumn]),
      );
      return [...extraClauses, sql`${sql(revisionColumn)} = ${input.nextRevision}`];
    },
    catch: (err) =>
      err instanceof CasInvalidInputError ? err : new CasInvalidInputError({ detail: String(err) }),
  });

  const rows = yield* sql<{ readonly next_revision: string }>`
    UPDATE ${sql(input.table)}
    SET ${Statement.csv(fragments)}
    WHERE ${sql(idColumn)} = ${input.id}
      AND ${sql(revisionColumn)} = ${input.expectedRevision}
    RETURNING ${sql(revisionColumn)} AS next_revision
  `;

  const row = rows[0];
  if (!row) {
    return yield* new CasConflictError({
      table: input.table,
      id: input.id,
      expected: input.expectedRevision,
      detail: "Row missing or revision token changed concurrently",
    });
  }

  return { nextRevision: row.next_revision };
});
