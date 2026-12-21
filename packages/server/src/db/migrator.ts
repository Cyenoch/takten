import { Effect, Schema } from "effect";
import { SqlClient, SqlError } from "effect/sql";

import { sha256Hex } from "../crypto";
import { TaktenDbMeta, dbNowMsFragment } from "./meta";
import type { DbDialect } from "./classifyError";
import { decodePgPositiveSafeIntMs } from "./int8";
import {
  type MigrationDialect,
  MigrationSyntaxError,
  scanAndSplitSqlMigration,
} from "./sqlScanner";

export interface MigrationDefinition {
  readonly version: number;
  readonly name: string;
  readonly sql:
    | string
    | {
        readonly pg: string;
        readonly sqlite: string;
      };
  readonly dialect?: MigrationDialect;
}

export class MigrationTamperedError extends Schema.TaggedError<MigrationTamperedError>()(
  "MigrationTamperedError",
  {
    version: Schema.Int,
    name: Schema.String,
    expectedChecksum: Schema.String,
    actualChecksum: Schema.String,
  },
) {
  override get message(): string {
    return `[server/db/migrator] migration ${this.version} (${this.name}) checksum mismatch: recorded=${this.actualChecksum}, current=${this.expectedChecksum}`;
  }
}

export class MigrationGapError extends Schema.TaggedError<MigrationGapError>()(
  "MigrationGapError",
  {
    expectedVersion: Schema.Int,
    actualVersion: Schema.Int,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `[server/db/migrator] non-contiguous migration history (expected v${this.expectedVersion}, saw v${this.actualVersion}): ${this.detail}`;
  }
}

export class MigrationBadStateError extends Schema.TaggedError<MigrationBadStateError>()(
  "MigrationBadStateError",
  {
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `[server/db/migrator] bad migration state: ${this.detail}`;
  }
}

export type MigrationError =
  | MigrationSyntaxError
  | MigrationTamperedError
  | MigrationGapError
  | MigrationBadStateError
  | SqlError.SqlError;

export interface MigrationRunResult {
  readonly appliedVersions: ReadonlyArray<number>;
  readonly totalVersions: number;
}

// Fixed deterministic int8 key for PostgreSQL advisory lock ('TAKT_MIG').
const PG_MIGRATION_ADVISORY_LOCK_KEY = 6_072_886_718_259_544_391n;

function normalizeLineEndings(s: string): string {
  return s.replace(/\r\n/g, "\n").trim();
}

/**
 * Composes subsystem `MigrationDefinition` items into a contiguous `1..N` sequence
 * preserving deterministic declaration order.
 */
export function composeMigrations(
  ...items: ReadonlyArray<MigrationDefinition | ReadonlyArray<MigrationDefinition>>
): ReadonlyArray<MigrationDefinition> {
  const flat: Array<MigrationDefinition> = [];
  for (const item of items) {
    if (Array.isArray(item)) {
      flat.push(...item);
    } else {
      flat.push(item as MigrationDefinition);
    }
  }
  return flat.map((m, idx) => ({
    ...m,
    version: idx + 1,
  }));
}

export function computeMigrationChecksum(migration: MigrationDefinition): string {
  const body =
    typeof migration.sql === "string"
      ? `portable:\n${normalizeLineEndings(migration.sql)}`
      : `pg:\n${normalizeLineEndings(migration.sql.pg)}\n---\nsqlite:\n${normalizeLineEndings(migration.sql.sqlite)}`;
  return sha256Hex(`v${migration.version}:${migration.name}\n${body}`);
}

interface PreparedMigration {
  readonly version: number;
  readonly name: string;
  readonly checksum: string;
  readonly statements: ReadonlyArray<string>;
}

function prepareMigrationsForDialect(
  migrations: ReadonlyArray<MigrationDefinition>,
  activeDialect: DbDialect,
): Effect.Effect<ReadonlyArray<PreparedMigration>, MigrationError> {
  return Effect.try({
    try: () => {
      const sorted = [...migrations].sort((a, b) => a.version - b.version);
      const prepared: Array<PreparedMigration> = [];

      for (let i = 0; i < sorted.length; i += 1) {
        const m = sorted[i]!;
        const expectedVersion = i + 1;
        if (!Number.isSafeInteger(m.version) || m.version < 1) {
          throw new MigrationBadStateError({
            detail: `Migration version must be a positive integer, got ${m.version}`,
          });
        }
        if (m.version !== expectedVersion) {
          throw new MigrationGapError({
            expectedVersion,
            actualVersion: m.version,
            detail:
              "Local migration definitions must start at 1 and increment by 1 without gaps or duplicates",
          });
        }
        if (m.name.trim().length === 0) {
          throw new MigrationBadStateError({
            detail: `Migration v${m.version} must have a non-empty name`,
          });
        }

        let statements: ReadonlyArray<string>;
        if (typeof m.sql === "string") {
          const targetScanDialect: MigrationDialect = m.dialect ?? "portable";
          if (targetScanDialect !== "portable" && targetScanDialect !== activeDialect) {
            throw new MigrationBadStateError({
              detail: `Migration v${m.version} (${m.name}) requires dialect "${targetScanDialect}", active dialect is "${activeDialect}"`,
            });
          }
          statements = scanAndSplitSqlMigration(m.sql, targetScanDialect, {
            version: m.version,
            name: m.name,
          });
        } else {
          // Validate BOTH dialect branches up front so syntax errors never hide in the unexecuted dialect!
          const pgStatements = scanAndSplitSqlMigration(m.sql.pg, "pg", {
            version: m.version,
            name: m.name,
          });
          const sqliteStatements = scanAndSplitSqlMigration(m.sql.sqlite, "sqlite", {
            version: m.version,
            name: m.name,
          });
          statements = activeDialect === "pg" ? pgStatements : sqliteStatements;
        }

        if (statements.length === 0) {
          throw new MigrationSyntaxError({
            version: m.version,
            name: m.name,
            reason: "Migration contains zero executable SQL statements",
          });
        }

        prepared.push({
          version: m.version,
          name: m.name,
          checksum: computeMigrationChecksum(m),
          statements,
        });
      }

      return prepared;
    },
    catch: (err) => {
      if (
        err instanceof MigrationSyntaxError ||
        err instanceof MigrationGapError ||
        err instanceof MigrationBadStateError ||
        err instanceof MigrationTamperedError
      ) {
        return err;
      }
      return new MigrationBadStateError({
        detail: err instanceof Error ? err.message : String(err),
      });
    },
  });
}

interface ChecksumRow {
  readonly version: unknown;
  readonly name: string;
  readonly checksum: string;
  readonly applied_at_ms: unknown;
}

/**
 * Runs deterministic, checksum-verified database migrations under an exclusive
 * serialization lock (`pg_advisory_xact_lock` on PostgreSQL, `BEGIN EXCLUSIVE` on SQLite).
 */
export const runMigrations = Effect.fn("TaktenDb.runMigrations")(function* (
  migrations: ReadonlyArray<MigrationDefinition>,
): Effect.fn.Return<MigrationRunResult, MigrationError, SqlClient.SqlClient | TaktenDbMeta> {
  const sql = yield* SqlClient.SqlClient;
  const meta = yield* TaktenDbMeta;
  const prepared = yield* prepareMigrationsForDialect(migrations, meta.dialect);

  const txEffect = sql.withTransaction(
    Effect.gen(function* () {
      if (meta.dialect === "pg") {
        yield* sql`SELECT pg_advisory_xact_lock(${PG_MIGRATION_ADVISORY_LOCK_KEY})`;
      }

      yield* sql.unsafe(`
        CREATE TABLE IF NOT EXISTS takten_migration_checksums (
          version INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          checksum TEXT NOT NULL,
          applied_at_ms BIGINT NOT NULL
        )
      `);

      const existingRows = yield* sql<ChecksumRow>`
        SELECT version, name, checksum, applied_at_ms
        FROM takten_migration_checksums
        ORDER BY version ASC
      `;

      if (existingRows.length > prepared.length) {
        return yield* new MigrationBadStateError({
          detail: `Database has ${existingRows.length} applied migrations, binary only knows ${prepared.length}`,
        });
      }

      for (let i = 0; i < existingRows.length; i += 1) {
        const row = existingRows[i]!;
        const expected = prepared[i]!;
        const rowVersion = decodePgPositiveSafeIntMs(row.version, "version");
        // Also validate applied_at_ms is a valid positive timestamp
        decodePgPositiveSafeIntMs(row.applied_at_ms, "applied_at_ms");

        if (rowVersion !== expected.version) {
          return yield* new MigrationGapError({
            expectedVersion: expected.version,
            actualVersion: rowVersion,
            detail: "Applied migration table has missing or out-of-order version rows",
          });
        }
        if (row.checksum !== expected.checksum || row.name !== expected.name) {
          return yield* new MigrationTamperedError({
            version: expected.version,
            name: expected.name,
            expectedChecksum: expected.checksum,
            actualChecksum: `${row.name}:${row.checksum}`,
          });
        }
      }

      const appliedVersions: Array<number> = [];
      if (!meta.supportsInteractiveTransactions) {
        if (existingRows.length < prepared.length) {
          const batchStatements: Array<ReturnType<typeof sql.unsafe>> = [];
          for (let i = existingRows.length; i < prepared.length; i += 1) {
            const m = prepared[i]!;
            for (const stmtText of m.statements) {
              batchStatements.push(sql.unsafe(stmtText));
            }
            batchStatements.push(
              sql`
                INSERT INTO takten_migration_checksums (version, name, checksum, applied_at_ms)
                VALUES (${m.version}, ${m.name}, ${m.checksum}, ${dbNowMsFragment(sql, meta)})
              `,
            );
            appliedVersions.push(m.version);
          }
          // Execute all pending DDL + checksum inserts in one atomic D1 db.batch([...]) transaction
          // so any mid-migration failure rolls back completely instead of leaving half-applied DDL.
          yield* sql.batch(batchStatements);
        }
      } else {
        for (let i = existingRows.length; i < prepared.length; i += 1) {
          const m = prepared[i]!;
          for (const stmtText of m.statements) {
            yield* sql.unsafe(stmtText);
          }
          yield* sql`
            INSERT INTO takten_migration_checksums (version, name, checksum, applied_at_ms)
            VALUES (${m.version}, ${m.name}, ${m.checksum}, ${dbNowMsFragment(sql, meta)})
          `;
          appliedVersions.push(m.version);
        }
      }

      // Post-check alignment before COMMIT
      const finalRows = yield* sql<ChecksumRow>`
        SELECT version, name, checksum, applied_at_ms
        FROM takten_migration_checksums
        ORDER BY version ASC
      `;
      if (finalRows.length !== prepared.length) {
        return yield* new MigrationBadStateError({
          detail: `Post-migration count mismatch: expected ${prepared.length}, got ${finalRows.length}`,
        });
      }
      for (let i = 0; i < prepared.length; i += 1) {
        const row = finalRows[i]!;
        const expected = prepared[i]!;
        const rowVersion = decodePgPositiveSafeIntMs(row.version, "version");
        if (
          rowVersion !== expected.version ||
          row.checksum !== expected.checksum ||
          row.name !== expected.name
        ) {
          return yield* new MigrationBadStateError({
            detail: `Post-migration verification failed at version ${expected.version}`,
          });
        }
      }

      return {
        appliedVersions,
        totalVersions: prepared.length,
      };
    }),
  );

  if (meta.dialect === "sqlite") {
    return yield* Effect.provideService(txEffect, SqlClient.BeginTransaction, "BEGIN EXCLUSIVE");
  }
  return yield* txEffect;
});
