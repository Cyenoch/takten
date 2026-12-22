import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";

import { SqliteSnapshotController, sqliteMemorySnapshotLayer } from "./bun";
import {
  composeMigrations,
  createLedgerAccount,
  getAccountBalance,
  ledgerMigration,
  postTransfer,
  runMigrations,
} from "./index";

describe("@takten/server/db SqliteSnapshotController", () => {
  test("supports nonlinear seek/restore across ledger transfers (0 -> 100 -> 70) with zero-sum conservation", async () => {
    const layer = sqliteMemorySnapshotLayer();

    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const snapshots = yield* SqliteSnapshotController;

        yield* runMigrations(composeMigrations(ledgerMigration));
        yield* createLedgerAccount({
          accountId: "treasury",
          currency: "coins",
          allowNegative: true,
        });
        yield* createLedgerAccount({
          accountId: "player:1",
          currency: "coins",
          allowNegative: false,
        });

        // Step 20: balance 0
        const snap20 = snapshots.capture();
        expect((yield* getAccountBalance("player:1")).balance).toBe(0n);

        // Step 40: award 100 -> balance 100
        yield* postTransfer({
          idempotencyKey: "reward-step-40",
          currency: "coins",
          kind: "quest_reward",
          legs: [
            { accountId: "treasury", amount: -100n },
            { accountId: "player:1", amount: 100n },
          ],
        });
        const snap40 = snapshots.capture();
        expect((yield* getAccountBalance("player:1")).balance).toBe(100n);

        // Step 80: spend 30 -> balance 70
        yield* postTransfer({
          idempotencyKey: "spend-step-80",
          currency: "coins",
          kind: "shop_buy",
          legs: [
            { accountId: "player:1", amount: -30n },
            { accountId: "treasury", amount: 30n },
          ],
        });
        const snap80 = snapshots.capture();
        expect((yield* getAccountBalance("player:1")).balance).toBe(70n);

        const assertZeroSum = Effect.gen(function* () {
          const p = (yield* getAccountBalance("player:1")).balance;
          const t = (yield* getAccountBalance("treasury")).balance;
          expect(p + t).toBe(0n);
          const rows = yield* sql<{ readonly net: unknown }>`
            SELECT COALESCE(SUM(amount), 0) AS net FROM ledger_entries
          `;
          expect(BigInt(String(rows[0]?.net ?? 0))).toBe(0n);
        });

        // Nonlinear seeks: 20 -> 50(40) -> 90(80) -> 20
        snapshots.restore(snap20);
        expect((yield* getAccountBalance("player:1")).balance).toBe(0n);
        yield* assertZeroSum;

        snapshots.restore(snap40);
        expect((yield* getAccountBalance("player:1")).balance).toBe(100n);
        yield* assertZeroSum;

        snapshots.restore(snap80);
        expect((yield* getAccountBalance("player:1")).balance).toBe(70n);
        yield* assertZeroSum;

        // Branch isolation: mutating after restoring snap20 never mutates snap40 or snap80
        snapshots.restore(snap20);
        yield* postTransfer({
          idempotencyKey: "branch-b-reward",
          currency: "coins",
          kind: "quest_reward",
          legs: [
            { accountId: "treasury", amount: -555n },
            { accountId: "player:1", amount: 555n },
          ],
        });
        expect((yield* getAccountBalance("player:1")).balance).toBe(555n);

        snapshots.restore(snap80);
        expect((yield* getAccountBalance("player:1")).balance).toBe(70n);
      }).pipe(Effect.provide(layer)),
    );
  });

  test("enforces PRAGMA foreign_keys = ON and recursive_triggers = ON after restore(bytes)", async () => {
    const layer = sqliteMemorySnapshotLayer();

    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const snapshots = yield* SqliteSnapshotController;

        yield* sql.unsafe(`
          CREATE TABLE guilds (id TEXT PRIMARY KEY);
          CREATE TABLE guild_members (
            id TEXT PRIMARY KEY,
            guild_id TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE
          );
          CREATE TABLE rec_counter (n INTEGER NOT NULL);
          INSERT INTO rec_counter (n) VALUES (0);
          CREATE TRIGGER trg_rec AFTER UPDATE ON rec_counter WHEN NEW.n < 3
          BEGIN
            UPDATE rec_counter SET n = NEW.n + 1;
          END;
        `);
        yield* sql`INSERT INTO guilds (id) VALUES ('g1')`;
        yield* sql`INSERT INTO guild_members (id, guild_id) VALUES ('m1', 'g1')`;

        const snap = snapshots.capture();

        // Delete parent, then restore -> both rows & PRAGMAs are active on the new :memory: Database
        yield* sql`DELETE FROM guilds WHERE id = 'g1'`;
        expect(yield* sql`SELECT id FROM guild_members`).toHaveLength(0);

        snapshots.restore(snap);

        const fkRows = yield* sql.unsafe<{ readonly foreign_keys: unknown }>("PRAGMA foreign_keys");
        const rtRows = yield* sql.unsafe<{ readonly recursive_triggers: unknown }>(
          "PRAGMA recursive_triggers",
        );
        expect(Number(fkRows[0]?.foreign_keys)).toBe(1);
        expect(Number(rtRows[0]?.recursive_triggers)).toBe(1);

        // Foreign key cascade works after restore
        expect(yield* sql`SELECT id FROM guild_members`).toHaveLength(1);
        yield* sql`DELETE FROM guilds WHERE id = 'g1'`;
        expect(yield* sql`SELECT id FROM guild_members`).toHaveLength(0);

        // Foreign key insert rejection works after restore
        const badFkExit = yield* Effect.exit(
          sql`INSERT INTO guild_members (id, guild_id) VALUES ('m2', 'missing-guild')`,
        );
        expect(badFkExit._tag).toBe("Failure");

        // Recursive trigger works after restore (updates 0 -> 1 -> 2 -> 3)
        yield* sql`UPDATE rec_counter SET n = 1`;
        const counterRows = yield* sql<{ readonly n: unknown }>`SELECT n FROM rec_counter`;
        expect(Number(counterRows[0]?.n)).toBe(3);
      }).pipe(Effect.provide(layer)),
    );
  });

  test("lazy incremental serialization skips serialize() on read-only paths, isolates caller buffer mutations, and tracks persistent PRAGMA & rollback changes (MF-2, MF-3)", async () => {
    const layer = sqliteMemorySnapshotLayer();

    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const snapshots = yield* SqliteSnapshotController;

        yield* sql.unsafe("CREATE TABLE items (id TEXT PRIMARY KEY, qty INTEGER NOT NULL)");
        yield* sql`INSERT INTO items (id, qty) VALUES ('sword', 1)`;

        const snap1 = snapshots.capture();
        const baselineCount = snapshots.serializeCount();
        expect(baselineCount).toBe(1);

        // Read-only queries must NOT trigger re-serialization
        const rows = yield* sql<{ readonly id: string; readonly qty: unknown }>`
          SELECT id, qty FROM items
        `;
        expect(rows).toHaveLength(1);

        const snap2 = snapshots.capture();
        expect(snapshots.serializeCount()).toBe(baselineCount);
        expect(snap2).toEqual(snap1);

        // Mutating caller-returned buffer must NOT corrupt internal snapshot cache (MF-2)
        const originalFirstByte = snap1[0]!;
        snap1[0] = 0xff;
        const snapAfterTamper = snapshots.capture();
        expect(snapshots.serializeCount()).toBe(baselineCount);
        expect(snapAfterTamper[0]).toBe(originalFirstByte);

        // Mutating caller-passed buffer after restore() must NOT corrupt cached snapshot (MF-2)
        const callerOwned = snap2.slice();
        snapshots.restore(callerOwned);
        callerOwned[0] = 0xaa;
        const snapAfterRestore = snapshots.capture();
        expect(snapshots.serializeCount()).toBe(baselineCount);
        expect(snapAfterRestore[0]).toBe(originalFirstByte);

        // Persistent PRAGMA mutations (user_version, application_id) must invalidate cache (MF-3)
        yield* sql.unsafe("PRAGMA user_version = 77");
        const snapUv = snapshots.capture();
        expect(snapshots.serializeCount()).toBe(baselineCount + 1);

        yield* sql.unsafe("PRAGMA application_id = 123456");
        const snapAppId = snapshots.capture();
        expect(snapshots.serializeCount()).toBe(baselineCount + 2);

        snapshots.restore(snapUv);
        const uvRows = yield* sql.unsafe<{ readonly user_version: unknown }>("PRAGMA user_version");
        expect(Number(uvRows[0]?.user_version)).toBe(77);
        const appIdBefore = yield* sql.unsafe<{ readonly application_id: unknown }>(
          "PRAGMA application_id",
        );
        expect(Number(appIdBefore[0]?.application_id)).toBe(0);

        snapshots.restore(snapAppId);
        const appIdAfter = yield* sql.unsafe<{ readonly application_id: unknown }>(
          "PRAGMA application_id",
        );
        expect(Number(appIdAfter[0]?.application_id)).toBe(123456);

        // DML write invalidates and creates a new snapshot
        yield* sql`UPDATE items SET qty = 2 WHERE id = 'sword'`;
        const snap3 = snapshots.capture();
        expect(snapshots.serializeCount()).toBe(baselineCount + 3);
        expect(snap3).not.toEqual(snap2);

        // DDL change without DML also invalidates
        yield* sql.unsafe("CREATE TABLE extra (id TEXT PRIMARY KEY)");
        const snap4 = snapshots.capture();
        expect(snapshots.serializeCount()).toBe(baselineCount + 4);
        expect(snap4).not.toEqual(snap3);

        // Rolled-back transaction leaves snapshot logically consistent without corrupting DB
        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* sql`UPDATE items SET qty = 99 WHERE id = 'sword'`;
              expect(() => snapshots.capture()).toThrow("transaction");
              expect(() => snapshots.restore(snap4)).toThrow("transaction");
              return yield* Effect.fail("rollback");
            }),
          )
          .pipe(Effect.ignore);
        const afterRollbackSnap = snapshots.capture();
        snapshots.restore(afterRollbackSnap);
        const qtyRows = yield* sql<{ readonly qty: unknown }>`
          SELECT qty FROM items WHERE id = 'sword'
        `;
        expect(Number(qtyRows[0]?.qty)).toBe(2);
      }).pipe(Effect.provide(layer)),
    );
  });

  test("restore() validates snapshot integrity atomically before discarding healthy database on corrupt bytes (MF-1)", async () => {
    const layer = sqliteMemorySnapshotLayer();

    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const snapshots = yield* SqliteSnapshotController;

        yield* sql.unsafe("CREATE TABLE ledger (id TEXT PRIMARY KEY, coins INTEGER NOT NULL)");
        yield* sql`INSERT INTO ledger (id, coins) VALUES ('p1', 420)`;
        const healthySnap = snapshots.capture();

        // 1. Random garbage bytes fail restore() while preserving healthy currentDb
        expect(() => snapshots.restore(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]))).toThrow();
        const rowsAfterGarbage = yield* sql<{ readonly coins: unknown }>`
          SELECT coins FROM ledger WHERE id = 'p1'
        `;
        expect(Number(rowsAfterGarbage[0]?.coins)).toBe(420);

        // 2. Valid 100-byte SQLite header + corrupted page body fails restore() while preserving healthy currentDb
        const corruptBody = healthySnap.slice();
        corruptBody.fill(0xff, 100, Math.min(corruptBody.byteLength, 256));
        expect(() => snapshots.restore(corruptBody)).toThrow();
        const rowsAfterCorruptBody = yield* sql<{ readonly coins: unknown }>`
          SELECT coins FROM ledger WHERE id = 'p1'
        `;
        expect(Number(rowsAfterCorruptBody[0]?.coins)).toBe(420);

        // Writes still succeed on the preserved healthy database
        yield* sql`UPDATE ledger SET coins = 500 WHERE id = 'p1'`;
        const rowsAfterWrite = yield* sql<{ readonly coins: unknown }>`
          SELECT coins FROM ledger WHERE id = 'p1'
        `;
        expect(Number(rowsAfterWrite[0]?.coins)).toBe(500);
      }).pipe(Effect.provide(layer)),
    );
  });
});
