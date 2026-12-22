# `@takten/server`

Standalone authoritative game server and bundled Effect `HttpApi` server for Takten fullstack games.

## Entry Points

- `@takten/server` — Authoritative room simulation host and `createBundledServer`.
- `@takten/server/auth`, `@takten/server/cache`, `@takten/server/db`, `@takten/server/redis`, `@takten/server/rpc`, `@takten/server/split`, `@takten/server/storage`, `@takten/server/testing` — Server subsystems and test helpers.

## Typed server queries with Drizzle

Install the optional peer in the game project with `bun add drizzle-orm@1.0.0-rc.6 --exact`. Keep tables and queries under `src/server/`. Use the same Drizzle version for schema declarations and the server adapter. The ordinary SQL, API and game runtime entry points work without this peer.

| Host               | Provide once                                                            | Acquire inside the store layer                                                    |
| ------------------ | ----------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Bun SQLite         | `bunSqlClientLayer({ dialect: "sqlite" })` from `@takten/server/db/bun` | `yield* drizzleSqlite({ relations })` from `@takten/server/db/drizzle/sqlite`     |
| Cloudflare Workers | `d1SqlClientLayer(env.DB)` from `@takten/server/cloudflare`             | The same SQLite factory and schema                                                |
| Bun PostgreSQL     | `bunSqlClientLayer({ dialect: "pg", url })`                             | `yield* drizzlePostgres({ relations })` from `@takten/server/db/drizzle/postgres` |

Takten supplies the connection, transaction scope and cancellation through Effect SQL. Drizzle supplies the query builders, result mappers and driver codecs. Its standalone Effect drivers require their own driver services. Opening another pool would split the transaction. Both factories take optional `relations`, `codecs` and an Effect logger. A mismatched client fails acquisition with `SqlError`.

### Define the schema and query it

For a new project, put this schema in `src/server/schema.ts`. Match the existing names, nullability, keys and storage modes when adopting a database. Use `pgTable` and PostgreSQL columns for a PostgreSQL schema.

```ts
import { defineRelations } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const players = sqliteTable("players", {
  id: integer().primaryKey(),
  name: text().notNull(),
  active: integer({ mode: "boolean" }).notNull(),
});
export const saves = sqliteTable("saves", {
  playerId: integer("player_id").notNull(),
  slot: text().notNull(),
});
export const relations = defineRelations({ players, saves }, (r) => ({
  players: { saves: r.many.saves({ from: r.players.id, to: r.saves.playerId }) },
}));
```

After migrations, construct the store once inside the SQL layer's scope. A query is an Effect. Use `yield*`, including for joins, returning writes and prepared executions.

```ts
import { drizzleSqlite } from "@takten/server/db/drizzle/sqlite";
import { eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import { players, relations } from "./schema";

export const makePlayers = Effect.gen(function* () {
  const db = yield* drizzleSqlite({ relations });
  const lookup = db
    .select({ name: players.name })
    .from(players)
    .where(eq(players.id, sql.placeholder("id")))
    .prepare();

  return {
    name: (id: number) => lookup.execute({ id }),
    profile: (id: number) =>
      db.query.players.findFirst({
        where: { id },
        columns: { name: true, active: true },
        with: { saves: { columns: { slot: true } } },
      }),
  };
});
```

Use `typeof players.$inferSelect` and `typeof players.$inferInsert` for complete rows. Let projections infer their own results. At a server input boundary, `createInsertSchema(players)` from `drizzle-orm/effect-schema` works with `Schema.decodeUnknownEffect`. Keep authentication, field allowlists and portable HTTP/RPC schemas separate from database records. Bind values through builders or tagged SQL. Reserve raw SQL for trusted syntax and specialized operations such as existing compare-and-swap statements.

SQLite integers decode to numbers in ordinary integer columns. Drizzle requires Bun SQLite's default `bigint: true` and fails acquisition with `SqlError` if integer reads lose precision. Use `numeric({ mode: "bigint" })` for exact 64-bit integers on Bun SQLite, or `bigint({ mode: "bigint" })` on PostgreSQL. Store exact values beyond the safe integer range as decimal **text** on D1. Use explicit text or JSON-safe strings for large values on the wire.

### Transactions, errors and D1 batches

On Bun, `db.transaction` and `SqlClient.withTransaction` share the current transaction. Nesting uses savepoints. Keep work in the calling fiber, return failures to trigger rollback and use `return yield* tx.rollback()` to abort explicitly.

```ts
import { drizzlePostgres } from "@takten/server/db/drizzle/postgres";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { players } from "./schema.pg";

export const register = (name: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const db = yield* drizzlePostgres();
    return yield* db.transaction((tx) =>
      Effect.gen(function* () {
        const [player] = yield* tx.insert(players).values({ name, active: true }).returning();
        if (!player) return yield* tx.rollback();
        yield* sql`INSERT INTO saves (player_id, slot) VALUES (${player.id}, ${"main"})`;
        return player;
      }),
    );
  });
```

Query execution failures carry `EffectDrizzleQueryError`. Both entry points export `drizzleSqlError` for `Effect.mapError(drizzleSqlError)` on individual queries when the store contract uses `SqlError`. Transaction control can itself fail with `SqlError`. Bound parameters are omitted from the Drizzle error's params field. A custom logger receives values, so restrict its output to safe fields. Keep codec and programming defects visible. Interruption propagates through Effect SQL. Cancellation of work already submitted to a remote database depends on the driver.

Bun SQLite and PostgreSQL execute multi-statement batches atomically on the current connection. Inside an existing transaction, each batch uses a savepoint. To recover from a statement failure and continue, wrap the fallible operation in a nested transaction and handle the failure outside that savepoint. Catching it inside the aborted transaction leaves PostgreSQL unable to commit. Takten reports the rollback as a `SqlError` and discards `afterCommit` callbacks.

For partial profile changes, pass only supplied fields to Drizzle `.set()` or Effect SQL `sql.update()`. Use one `UPDATE ... RETURNING` statement. Omit unchanged fields and bind `null` to clear a nullable field. Engine queries use physical names even when applications configure name transforms.

D1 rejects interactive Drizzle transactions before the callback runs. Use a single conditional statement for dependent updates. For a fixed set of operations, import `d1Batch` from the SQLite entry point and run it under the same D1 layer.

```ts
yield *
  d1Batch([
    db.insert(players).values({ id, name, active: true }),
    db.insert(saves).values({ playerId: id, slot: "main" }),
  ]);
```

The optional second argument binds named placeholders across the batch. Each result contains raw rows keyed by database column names. Use separate typed selects for mapped results or duplicate join column names. A failed statement rolls back the entire D1 batch. Local serialization with `sql.withTransaction` on D1 cannot roll back earlier statements.

### Publishing objects and business records

Pass `insertBusinessPointer: { table: "posters", values: { id, player_id: playerId, object_key: id } }` to `putStream` or `commitUploadWithBusinessPointerInTx`. Use trusted physical table and column names and bind the row values. The server claims a verification lease, checks the immutable bytes and publishes the object and row together. A rejected or skipped insert preserves the previous object. On D1, the business row is inserted first. Use a deferred foreign key if it references the new logical object.

After checking ownership, call ``deleteLogicalObject(id, { table: "posters", where: sql`object_key = ${id} AND player_id = ${playerId}` })`` to remove the pointer alongside the tombstone. On Bun SQLite and PostgreSQL, `updateBusinessPointer` can run arbitrary Effect SQL within the publishing transaction. D1 rejects this callback before claiming the attempt. Match a unique business row. A skipped delete returns `false` and leaves the object active.

Use a dedicated `objects/` prefix per database. Cleanup removes expired uploads and unindexed objects after the grace period. Failed multipart aborts retain their upload ID for the next sweep. Run `startStorageSweepersScoped()` in the Bun server scope or run `runMultipartSweepOnce` and `runObjectOrphanSweepOnce` in a Worker [scheduled handler](https://developers.cloudflare.com/workers/runtime-apis/handlers/scheduled/) with a Cron Trigger. For a scheduled Worker, set `singlePage: true` on both passes and persist the object scan’s `nextStartAfter` as the next invocation’s `startAfter`. Clear the cursor at the end of the prefix. Size the pages for the [D1 invocation budget](https://developers.cloudflare.com/d1/platform/limits/).

### Leases and editor checkpoints

A pending idempotency lease belongs to one execution. Completion after its deadline or after signed-key retention expires fails with `IdempotencyLeaseLostError`. Keep external effects independently idempotent. Permanent keys retain their archival tombstones.

Capture and restore editor checkpoints between SQLite transactions. Both operations fail while a transaction is open. For portable write results, use `.returning()`. The editor snapshot driver exposes the SQLite change count and last inserted row ID on plain writes. Driver-specific command tags vary by runtime.

### Generate and apply migrations

Takten owns the ordered SQL history and checksums. Build and runtime share the scanner and checksum algorithm. Each dialect branch must contain executable statements. Leave transaction control and isolation settings to the migrator. Concurrent D1 starters accept a competing migration only after verifying the complete ordered history. Drizzle Kit can generate candidate SQL offline. Install it locally so the CLI resolves the project's ORM.

```sh
bun add --dev drizzle-kit@1.0.0-rc.6 --exact
bun run drizzle-kit generate --dialect sqlite --schema ./src/server/schema.ts --out ./db/kit/sqlite --name saves
bun run drizzle-kit generate --dialect postgresql --schema ./src/server/schema.pg.ts --out ./db/kit/pg --name saves
```

1. Run the commands for the dialects you maintain. Keep Kit snapshots and generated directories outside `db/migrations`. For existing tables establish a matching baseline snapshot first and discard the initial create statements for tables already deployed.
2. Review each generated `migration.sql`, including defaults, constraints and destructive operations. Copy the approved statements into the next contiguous version. Use `0001_saves.sql` for portable SQL or a matched `0001_saves.sqlite.sql` and `0001_saves.pg.sql` pair. Keep transaction control with Takten. Preserve every applied file and its order, including subsystem migrations.
3. Run `bun run takten types` in a project with a configured server and a local Takten CLI. Import `migrations` from `@project/migrations.gen` and call `yield* runMigrations(composeMigrations(...migrations))` from `@takten/server/db` before serving requests. Include any existing subsystem migrations in their original positions. Use Takten alone to apply changes. Kit push, Kit migrate and a second migration journal can diverge from the checksummed history.
4. Verify both a fresh database and an upgrade from the previous version on each target. The server build bundles the reviewed migrations. Deploy schema changes compatible with running servers and use a new forward migration for corrections.

See the [Drizzle release notes](https://github.com/drizzle-team/drizzle-orm/releases/tag/v1.0.0-rc.6), [Kit generation guide](https://orm.drizzle.team/docs/drizzle-kit-generate) and [D1 batch contract](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch).
