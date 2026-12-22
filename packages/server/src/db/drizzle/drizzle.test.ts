import { expect, test } from "bun:test";
import { defineRelations, eq, sql } from "drizzle-orm";
import { createInsertSchema } from "drizzle-orm/effect-schema";
import * as pg from "drizzle-orm/pg-core";
import { integer, numeric, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Effect, Exit, Schema } from "effect";
import { SqlClient } from "effect/sql";

import { bunSqlClientLayer, sqliteMemorySnapshotLayer } from "../bun";
import { isUniqueViolation } from "../classifyError";
import { runMigrations } from "../migrator";
import { withAdminTestDatabase } from "../tests/database";
import { drizzlePostgres } from "./postgres";
import { d1Batch, drizzleSqlError, drizzleSqlite } from "./sqlite";

const players = sqliteTable("players", { id: integer().primaryKey(), name: text().notNull() });
const saves = sqliteTable("saves", {
  playerId: integer("player_id").notNull(),
  active: integer({ mode: "boolean" }).notNull(),
  saved: integer({ mode: "timestamp_ms" }).notNull(),
  data: text({ mode: "json" }).$type<{ level: number }>().notNull(),
  coins: numeric({ mode: "bigint" }).notNull(),
});
const relations = defineRelations({ players, saves }, (r) => ({
  players: { saves: r.many.saves({ from: r.players.id, to: r.saves.playerId }) },
}));

test("SQLite maps declared columns, prepared joins and relations on the migrated client", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* runMigrations([
        {
          version: 1,
          name: "players",
          sql: `CREATE TABLE players(id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE saves(player_id INTEGER, active INTEGER, saved INTEGER, data TEXT, coins NUMERIC);`,
        },
      ]);
      const client = yield* SqlClient.SqlClient;
      const db = yield* drizzleSqlite({ relations });
      const player = yield* Schema.decodeUnknownEffect(createInsertSchema(players))({
        id: 1,
        name: "Mira's",
      });
      const insert = client`INSERT INTO players VALUES (${player.id}, ${player.name})`;
      yield* Effect.flip(client.batch([insert, insert]));
      yield* client.withTransaction(Effect.flip(client.batch([insert, insert])));
      expect(yield* db.select().from(players)).toEqual([]);
      yield* insert;
      const save = {
        playerId: 1,
        active: true,
        saved: new Date(1234567890123),
        data: { level: 4 },
        coins: 9007199254740993n,
      };
      expect(yield* db.insert(saves).values(save).returning()).toEqual([save]);
      const join = db
        .select({ id: players.id, owner: saves.playerId, data: saves.data })
        .from(players)
        .innerJoin(saves, eq(players.id, saves.playerId))
        .where(eq(players.name, sql.placeholder("name")))
        .prepare();
      expect(yield* join.execute({ name: player.name })).toEqual([
        { id: 1, owner: 1, data: save.data },
      ]);
      const row = yield* db.query.players.findFirst({
        with: { saves: { columns: { active: true, saved: true } } },
      });
      expect(row).toEqual({
        id: 1,
        name: player.name,
        saves: [{ active: true, saved: save.saved }],
      });
      const duplicate = yield* Effect.flip(db.insert(players).values(player));
      expect(duplicate.params).toBeUndefined();
      expect(isUniqueViolation(drizzleSqlError(duplicate))).toBe(true);
      expect((yield* Effect.flip(d1Batch([])))._tag).toBe("SqlError");
      expect((yield* Effect.flip(drizzlePostgres()))._tag).toBe("SqlError");
    }).pipe(Effect.provide(bunSqlClientLayer())),
  );
});

test("snapshot writes retain the SQLite change count and exact inserted row ID", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* SqlClient.SqlClient;
      yield* client`CREATE TABLE players(id INTEGER PRIMARY KEY, name TEXT NOT NULL)`;
      const db = yield* drizzleSqlite();
      const result = yield* db.insert(players).values({ id: 42, name: "Mira" });
      expect(result).toMatchObject({ count: 1, lastInsertRowid: 42n });
    }).pipe(Effect.provide(sqliteMemorySnapshotLayer())),
  );
});

test("SQLite rejects lossy integer reads at Drizzle acquisition while plain SQL stays usable", async () => {
  for (const layer of [
    bunSqlClientLayer({ bigint: false }),
    sqliteMemorySnapshotLayer({ bigint: false }),
  ]) {
    await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* SqlClient.SqlClient;
        const failure = yield* Effect.flip(drizzleSqlite());
        expect(failure.message).toContain("bigint: true");
        expect(yield* client`SELECT 1 AS value`).toEqual([{ value: 1 }]);
      }).pipe(Effect.provide(layer)),
    );
  }
});

test("SQLite shares savepoints and rolls back interrupted work across SQL and Drizzle", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* SqlClient.SqlClient;
      const db = yield* drizzleSqlite();
      yield* client`CREATE TABLE players(id INTEGER PRIMARY KEY, name TEXT)`;
      yield* client.withTransaction(
        Effect.gen(function* () {
          yield* db.insert(players).values({ id: 1, name: "first" });
          const rollback = yield* Effect.flip(
            db.transaction((tx) =>
              Effect.gen(function* () {
                yield* client`INSERT INTO players VALUES (2, 'second')`;
                expect(yield* tx.$count(players)).toBe(2);
                return yield* tx.rollback();
              }),
            ),
          );
          expect(rollback._tag).toBe("EffectTransactionRollbackError");
        }),
      );
      const exit = yield* Effect.exit(
        db.transaction((tx) =>
          Effect.gen(function* () {
            yield* client`DELETE FROM players`;
            yield* tx.insert(players).values({ id: 3, name: "third" });
            return yield* Effect.interrupt;
          }),
        ),
      );
      expect(Exit.hasInterrupts(exit)).toBe(true);
      expect(yield* db.select().from(players)).toEqual([{ id: 1, name: "first" }]);
    }).pipe(Effect.provide(bunSqlClientLayer())),
  );
});

const pgUrl = process.env.TAKTEN_TEST_PG_URL;
test.skipIf(!pgUrl)(
  "Bun PostgreSQL codecs, transaction options and mixed rollback on a single connection",
  async () => {
    const items = pg.pgTable("items", {
      id: pg.bigint({ mode: "bigint" }).primaryKey(),
      flags: pg.integer().array().notNull(),
      data: pg.jsonb().$type<{ name: string }>().notNull(),
      created: pg.timestamp({ withTimezone: true }).notNull(),
    });
    await withAdminTestDatabase(pgUrl, "drizzle", async (url) => {
      await Effect.runPromise(
        Effect.gen(function* () {
          const client = yield* SqlClient.SqlClient;
          const db = yield* drizzlePostgres({ relations: defineRelations({ items }) });
          yield* client`CREATE TABLE items(id BIGINT PRIMARY KEY, flags INTEGER[], data JSONB, created TIMESTAMPTZ)`;
          const item = {
            id: 9007199254740993n,
            flags: [1, 2],
            data: { name: "Mira's" },
            created: new Date(1234567890123),
          };
          yield* db.transaction(
            (tx) =>
              Effect.gen(function* () {
                const [row] = yield* client`show transaction_isolation`;
                expect(row?.transaction_isolation).toBe("serializable");
                expect(yield* tx.insert(items).values(item).returning()).toEqual([item]);
                yield* Effect.flip(
                  tx.transaction((nested) =>
                    Effect.gen(function* () {
                      yield* client`DELETE FROM items`;
                      return yield* nested.rollback();
                    }),
                  ),
                );
              }),
            { isolationLevel: "serializable" },
          );
          expect(yield* db.query.items.findFirst()).toEqual(item);
          let notified = false;
          const failedCommit = yield* Effect.result(
            db.transaction((tx) =>
              Effect.gen(function* () {
                yield* client.afterCommit(
                  Effect.sync(() => {
                    notified = true;
                  }),
                );
                yield* tx.delete(items);
                yield* client`INSERT INTO items (id) VALUES (1)`;
                yield* Effect.flip(client`INSERT INTO items (id) VALUES (1)`);
              }),
            ),
          );
          expect(notified).toBe(false);
          expect(failedCommit._tag).toBe("Failure");
          expect(yield* db.select().from(items)).toEqual([item]);

          const insert = client`INSERT INTO items (id) VALUES (2)`;
          yield* Effect.flip(client.batch([insert, insert]));
          expect(yield* db.select().from(items)).toEqual([item]);
          const aborted = yield* Effect.exit(
            client.withTransaction(
              Effect.gen(function* () {
                yield* client.batch([insert, client`DELETE FROM items`]);
                return yield* Effect.interrupt;
              }),
            ),
          );
          expect(Exit.hasInterrupts(aborted)).toBe(true);
          expect(yield* db.select().from(items).where(eq(items.id, item.id))).toEqual([item]);
        }).pipe(Effect.provide(bunSqlClientLayer({ url, maxConnections: 1 }))),
      );
    });
  },
);
