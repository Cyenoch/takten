import { describe, expect, test } from "bun:test";
import { Context, Deferred, Effect, Exit, Fiber, Layer, Scope, Schema } from "effect";
import { SqlClient, SqlError } from "effect/sql";

import {
  MAX_PG_BIGINT,
  MAX_UINT64,
  PositivePgBigIntStringFromBigInt,
  PositiveUint64StringFromBigInt,
  decodePositivePgBigIntString,
  decodePositiveUint64String,
  encodePositiveUint64String,
} from "../u64Codec";
import { type BunSqlReservedDriverHandle, bunSqlClientLayer } from "./bun";
import {
  CasConflictError,
  CasInvalidInputError,
  DbPoolHealth,
  IdempotencyConfigError,
  IdempotencyKeyArchivedError,
  IdempotencyPayloadMismatchError,
  LedgerIdempotencyConflictError,
  LedgerInsufficientFundsError,
  LedgerUnbalancedError,
  MigrationBadStateError,
  MigrationGapError,
  MigrationSyntaxError,
  MigrationTamperedError,
  PgInt8DecodeError,
  SignedEnvelopeExpiredError,
  casIncrementVersion,
  casRevisionToken,
  condemnActiveTransactionConnection,
  createLedgerAccount,
  decodePgNonNegSafeIntMs,
  decodePgPositiveBigInt,
  decodePgPositiveSafeIntMs,
  decodePgSignedBigInt,
  executeIdempotent,
  getAccountBalance,
  idempotencyMigration,
  ledgerMigration,
  postTransfer,
  runMigrations,
  scanAndSplitSqlMigration,
  settleMatch,
  sweepIdempotencyRecords,
} from "./index";

describe("@takten/server/db & u64/int8 codecs", () => {
  test("u64 and pg-int8 codecs enforce canonical positive decimal strings and exact bounds", () => {
    expect(decodePositiveUint64String("1")).toBe(1n);
    expect(decodePositiveUint64String(MAX_UINT64.toString(10))).toBe(MAX_UINT64);
    expect(encodePositiveUint64String(MAX_UINT64)).toBe("18446744073709551615");

    for (const bad of [
      "0",
      "01",
      "+1",
      "-1",
      " 1",
      "1 ",
      "1e3",
      "0x10",
      "18446744073709551616",
      "",
    ]) {
      expect(() => decodePositiveUint64String(bad)).toThrow();
    }
    expect(() => encodePositiveUint64String(0n)).toThrow();
    expect(() => encodePositiveUint64String(MAX_UINT64 + 1n)).toThrow();

    expect(Schema.decodeUnknownSync(PositiveUint64StringFromBigInt)("18446744073709551615")).toBe(
      MAX_UINT64,
    );
    expect(Schema.encodeSync(PositivePgBigIntStringFromBigInt)(MAX_PG_BIGINT)).toBe(
      "9223372036854775807",
    );
    expect(() => decodePositivePgBigIntString("9223372036854775808")).toThrow();

    // Dual-mode PG int8 decoders
    expect(decodePgPositiveBigInt("9223372036854775807")).toBe(MAX_PG_BIGINT);
    expect(decodePgPositiveBigInt(MAX_PG_BIGINT)).toBe(MAX_PG_BIGINT);
    expect(decodePgPositiveBigInt(42)).toBe(42n);
    expect(() => decodePgPositiveBigInt(0)).toThrow(PgInt8DecodeError);
    expect(() => decodePgPositiveBigInt(Number.MAX_SAFE_INTEGER + 1)).toThrow(PgInt8DecodeError);

    expect(decodePgSignedBigInt("-9223372036854775808")).toBe(-9_223_372_036_854_775_808n);
    expect(decodePgSignedBigInt("0")).toBe(0n);
    expect(() => decodePgSignedBigInt("-0")).toThrow(PgInt8DecodeError);

    expect(decodePgPositiveSafeIntMs("1700000000000")).toBe(1_700_000_000_000);
    expect(() => decodePgPositiveSafeIntMs("0")).toThrow(PgInt8DecodeError);
    expect(() => decodePgPositiveSafeIntMs("9007199254740992")).toThrow(PgInt8DecodeError);
    expect(decodePgNonNegSafeIntMs(0n)).toBe(0);
  });

  test("sqlScanner blocks comment-smuggled COMMIT, non-portable constructs, and SQLite ROLLBACK traps while preserving compound triggers", () => {
    expect(() => scanAndSplitSqlMigration("SET TRANSACTION READ ONLY", "pg")).toThrow(
      MigrationSyntaxError,
    );
    // Smuggled COMMIT via PG-vs-SQLite nested block comment mismatch
    const smuggled = "/* outer /* inner */ COMMIT; -- */ CREATE TABLE x (id INT);";
    expect(() => scanAndSplitSqlMigration(smuggled, "portable")).toThrow(MigrationSyntaxError);
    expect(() => scanAndSplitSqlMigration(smuggled, "sqlite")).toThrow(MigrationSyntaxError);
    // On PG, nested comments are valid, so COMMIT is inside the outer comment
    const pgStmts = scanAndSplitSqlMigration(smuggled, "pg");
    expect(pgStmts).toHaveLength(1);

    // SQLite transaction-destroying conflict clauses are rejected
    expect(() =>
      scanAndSplitSqlMigration(
        "CREATE TABLE t (id TEXT PRIMARY KEY ON CONFLICT ROLLBACK);",
        "sqlite",
      ),
    ).toThrow(MigrationSyntaxError);
    expect(() =>
      scanAndSplitSqlMigration("INSERT OR ROLLBACK INTO t VALUES ('a');", "sqlite"),
    ).toThrow(MigrationSyntaxError);
    expect(() =>
      scanAndSplitSqlMigration(
        "CREATE TRIGGER tr BEFORE DELETE ON t BEGIN SELECT RAISE(ROLLBACK, 'no'); END;",
        "sqlite",
      ),
    ).toThrow(MigrationSyntaxError);

    // Compound trigger with internal CASE ... END and multiple semicolons stays 1 statement
    const triggerSql = `
      CREATE TABLE items (id TEXT PRIMARY KEY, qty INT NOT NULL);
      CREATE TRIGGER trg_items_guard
      BEFORE UPDATE ON items
      BEGIN
        SELECT CASE WHEN NEW.qty < 0 THEN RAISE(ABORT, 'neg') ELSE 1 END;
        SELECT 1;
      END;
      CREATE INDEX idx_items_qty ON items (qty);
    `;
    const split = scanAndSplitSqlMigration(triggerSql, "sqlite");
    expect(split).toHaveLength(3);
  });

  test("Migrator verifies checksums, detects tampering and gaps, and runs idempotently on SQLite :memory:", async () => {
    const v1 = {
      version: 1,
      name: "create_players",
      sql: "CREATE TABLE players (id TEXT PRIMARY KEY, coins BIGINT NOT NULL DEFAULT 0);",
    };
    const v2 = {
      version: 2,
      name: "add_players_idx",
      sql: "CREATE INDEX idx_players_coins ON players (coins);",
    };

    const program = Effect.gen(function* () {
      for (const space of ["\u00a0", "\ufeff"]) {
        const script = v1.sql + space + "COMMIT; INSERT INTO missing_table VALUES (1);";
        const error = yield* Effect.flip(runMigrations([{ ...v1, sql: script }]));
        expect(error).toBeInstanceOf(MigrationSyntaxError);
      }
      for (const pg of [
        "SET LOCAL transaction_read_only = on;",
        "SET SESSION default_transaction_read_only = on;",
        "-- note\rCOMMIT\nWORK;",
        "-- empty",
      ]) {
        const error = yield* Effect.flip(runMigrations([{ ...v1, sql: { pg, sqlite: v1.sql } }]));
        expect(error).toBeInstanceOf(MigrationSyntaxError);
      }
      const first = yield* runMigrations([v1, v2]);
      expect(first).toEqual({ appliedVersions: [1, 2], totalVersions: 2 });

      const second = yield* runMigrations([v1, v2]);
      expect(second).toEqual({ appliedVersions: [], totalVersions: 2 });

      // Tampering with v1 SQL fails closed with MigrationTamperedError
      const tamperedExit = yield* Effect.exit(
        runMigrations([{ ...v1, sql: "CREATE TABLE players (id TEXT PRIMARY KEY);" }, v2]),
      );
      expect(Exit.isFailure(tamperedExit)).toBe(true);
      if (Exit.isFailure(tamperedExit)) {
        const err = tamperedExit.cause.reasons[0];
        expect(err?._tag === "Fail" && err.error instanceof MigrationTamperedError).toBe(true);
      }

      // Binary older than DB fails with MigrationBadStateError
      const behindExit = yield* Effect.exit(runMigrations([v1]));
      expect(Exit.isFailure(behindExit)).toBe(true);
      if (Exit.isFailure(behindExit)) {
        const err = behindExit.cause.reasons[0];
        expect(err?._tag === "Fail" && err.error instanceof MigrationBadStateError).toBe(true);
      }

      // Corrupting DB history to introduce a gap fails with MigrationGapError
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DELETE FROM takten_migration_checksums WHERE version = 1`;
      const gapExit = yield* Effect.exit(runMigrations([v1, v2]));
      expect(Exit.isFailure(gapExit)).toBe(true);
      if (Exit.isFailure(gapExit)) {
        const err = gapExit.cause.reasons[0];
        expect(err?._tag === "Fail" && err.error instanceof MigrationGapError).toBe(true);
      }
    });

    await Effect.runPromise(program.pipe(Effect.provide(bunSqlClientLayer({ dialect: "sqlite" }))));
  });

  test("BunSqlClient PG pool enforces reserveTimeoutMs, destroys late & condemned connections, and flips DbPoolHealth on release failure", async () => {
    let releasedCount = 0;
    let closedDirtyCount = 0;
    let failNextRelease = false;
    let pendingLateResolve: ((conn: BunSqlReservedDriverHandle) => void) | undefined;
    let mode: "normal" | "hang" = "normal";

    const makeFakeHandle = (): BunSqlReservedDriverHandle => ({
      unsafe: (_sqlText) =>
        Promise.resolve(Object.assign([{ ok: 1 }], { count: 1, affectedRows: 0 })),
      release: async () => {
        if (failNextRelease) {
          failNextRelease = false;
          throw new Error("simulated socket broken on release");
        }
        releasedCount += 1;
      },
      close: async () => {
        closedDirtyCount += 1;
      },
    });

    const layer = bunSqlClientLayer({
      dialect: "pg",
      reserveTimeoutMs: 40,
      releaseTimeoutMs: 100,
      driverOverride: {
        unsafe: () => Promise.resolve([]),
        reserve: () => {
          if (mode === "hang") {
            return new Promise<BunSqlReservedDriverHandle>((resolve) => {
              pendingLateResolve = resolve;
            });
          }
          return Promise.resolve(makeFakeHandle());
        },
        close: async () => {},
      },
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const health = yield* DbPoolHealth;

        // 1. Clean query checks out and releases cleanly
        const rows = yield* sql<{ readonly ok: number }>`SELECT 1 AS ok`;
        expect(rows[0]?.ok).toBe(1);
        expect(releasedCount).toBe(1);
        expect(closedDirtyCount).toBe(0);
        expect(health.isHealthy()).toBe(true);

        // 2. Condemned transaction connection destroys via close({ timeout: 0 }) instead of release()
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`SELECT 1 AS ok`;
            const marked = yield* condemnActiveTransactionConnection(sql);
            expect(marked).toBe(true);
          }),
        );
        expect(closedDirtyCount).toBe(1);
        expect(releasedCount).toBe(1);

        // 3. Reserve timeout aborts wait AND late arrival after timeout is destroyed immediately
        mode = "hang";
        const timeoutExit = yield* Effect.exit(sql`SELECT 1 AS ok`);
        expect(Exit.isFailure(timeoutExit)).toBe(true);
        if (Exit.isFailure(timeoutExit)) {
          const reason = timeoutExit.cause.reasons[0];
          expect(
            reason?._tag === "Fail" &&
              SqlError.isSqlError(reason.error) &&
              reason.error.reason._tag === "LockTimeoutError",
          ).toBe(true);
        }
        expect(pendingLateResolve).toBeDefined();
        pendingLateResolve!(makeFakeHandle());
        yield* Effect.promise(() => expect.poll(() => closedDirtyCount, { interval: 5 }).toBe(2));
        expect(health.isHealthy()).toBe(true);

        // 4. Failed release() records defect and flips DbPoolHealth to unhealthy
        mode = "normal";
        failNextRelease = true;
        yield* sql`SELECT 1 AS ok`;
        expect(health.isHealthy()).toBe(false);
        expect(health.snapshot().leakedOrFailedReleases).toBe(1);
        expect(closedDirtyCount).toBe(3);
      }).pipe(Effect.provide(layer)),
    );

    // 5. Outer Scope close aborts queued reserve() waiters immediately via poolAbortController
    let scopeWaiterAborted = false;
    const reserveEntered = Deferred.makeUnsafe<void>();
    await Effect.runPromise(
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const bundleLayer = bunSqlClientLayer({
          dialect: "pg",
          reserveTimeoutMs: 5_000,
          driverOverride: {
            unsafe: () => Promise.resolve([]),
            reserve: ({ signal } = {}) =>
              new Promise<BunSqlReservedDriverHandle>((_resolve, reject) => {
                signal?.addEventListener(
                  "abort",
                  () => {
                    scopeWaiterAborted = true;
                    reject(signal.reason ?? new Error("aborted"));
                  },
                  { once: true },
                );
                Deferred.doneUnsafe(reserveEntered, Effect.void);
              }),
            close: async () => {},
          },
        });
        const ctx = yield* Layer.buildWithScope(bundleLayer, scope);
        const sql = Context.get(ctx, SqlClient.SqlClient);
        const waiterFiber = yield* Effect.forkChild(sql`SELECT 1`);
        yield* Deferred.await(reserveEntered);
        yield* Scope.close(scope, Exit.void);
        const waiterExit = yield* Fiber.await(waiterFiber);
        expect(Exit.isFailure(waiterExit)).toBe(true);
        expect(scopeWaiterAborted).toBe(true);
      }),
    );
  });

  test("CAS increment version and revision token serialize concurrent updates and block ABA", async () => {
    const setupMigration = {
      version: 1,
      name: "cas_docs",
      sql: `
        CREATE TABLE cas_docs (
          id TEXT PRIMARY KEY,
          version BIGINT NOT NULL,
          revision TEXT NOT NULL,
          payload TEXT NOT NULL
        );
      `,
    };

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* runMigrations([setupMigration]);
        yield* runMigrations([setupMigration]);
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO cas_docs (id, version, revision, payload)
          VALUES ('doc-1', 1, 'rev-1', 'initial')
        `;

        // 10 concurrent fibers racing on expectedVersion = 1n
        const exits = yield* Effect.forEach(
          Array.from({ length: 10 }, (_, idx) => idx),
          (idx) =>
            Effect.exit(
              casIncrementVersion({
                table: "cas_docs",
                id: "doc-1",
                expectedVersion: 1n,
                updates: { payload: `writer-${idx}` },
              }),
            ),
          { concurrency: "unbounded" },
        );

        const winners = exits.filter(Exit.isSuccess);
        const conflicts = exits.filter(
          (e) =>
            Exit.isFailure(e) &&
            e.cause.reasons[0]?._tag === "Fail" &&
            e.cause.reasons[0].error instanceof CasConflictError,
        );
        expect(winners).toHaveLength(1);
        expect(winners[0]?.value.nextVersion).toBe(2n);
        expect(conflicts).toHaveLength(9);

        // Revision token CAS rejects identical expected/next revision (ABA guard)
        const abaExit = yield* Effect.exit(
          casRevisionToken({
            table: "cas_docs",
            id: "doc-1",
            expectedRevision: "rev-1",
            nextRevision: "rev-1",
          }),
        );
        expect(
          Exit.isFailure(abaExit) &&
            abaExit.cause.reasons[0]?._tag === "Fail" &&
            abaExit.cause.reasons[0].error instanceof CasInvalidInputError,
        ).toBe(true);

        const revRes = yield* casRevisionToken({
          table: "cas_docs",
          id: "doc-1",
          expectedRevision: "rev-1",
          nextRevision: "rev-2",
          updates: { payload: "rev2-body" },
        });
        expect(revRes.nextRevision).toBe("rev-2");
        yield* sql`UPDATE cas_docs SET version = ${MAX_PG_BIGINT}`;
        const overflow = yield* Effect.flip(
          casIncrementVersion({
            table: "cas_docs",
            id: "doc-1",
            expectedVersion: MAX_PG_BIGINT,
          }),
        );
        expect(overflow).toBeInstanceOf(CasInvalidInputError);
        expect(yield* sql`SELECT version AS stored_version FROM cas_docs`).toEqual([
          { STORED_VERSION: MAX_PG_BIGINT },
        ]);
      }).pipe(
        Effect.provide(
          bunSqlClientLayer({
            dialect: "sqlite",
            transformResultNames: (name) => name.toUpperCase(),
          }),
        ),
      ),
    );
  });

  test("a purged key cannot be completed by its previous execution on the same worker", async () => {
    let now = 1_700_000_000_000;
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* runMigrations([idempotencyMigration]);
        const run = <E>(effect: Effect.Effect<string, E>) =>
          executeIdempotent({
            mode: "signed_envelope_ttl",
            scope: "webhook",
            key: "k",
            ownerId: "worker",
            principal: "player",
            payloadCanonical: "{}",
            envelopeIssuedAtMs: now,
            policy: { idempotencyTtlMs: 20_000, maxSignedEnvelopeAgeMs: 10_000, maxClockSkewMs: 0 },
            encodeResult: (s) => s,
            decodeResult: (s) => s,
            effect,
          });
        const started = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<string>();
        const first = yield* run(
          Effect.andThen(Deferred.succeed(started, undefined), Deferred.await(resume)),
        ).pipe(Effect.flip, Effect.forkChild);
        yield* Deferred.await(started);
        now += 21_000;
        expect((yield* sweepIdempotencyRecords()).purgedSignedTtl).toBe(1);
        const second = yield* run(
          Effect.gen(function* () {
            yield* Deferred.succeed(resume, "first");
            expect((yield* Fiber.join(first))._tag).toBe("IdempotencyLeaseLostError");
            return "second";
          }),
        );
        expect(second.value).toBe("second");
        expect((yield* run(Effect.die("unexpected execution"))).value).toBe("second");
      }).pipe(Effect.provide(bunSqlClientLayer({ testDbNowMs: () => now }))),
    );
  });

  test("Idempotency enforces permanent_key archival tombstone vs signed_envelope_ttl window", async () => {
    let fakeNowMs = 1_700_000_000_000;
    let sideEffects = 0;

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* runMigrations([idempotencyMigration]);

        const first = yield* executeIdempotent({
          mode: "permanent_key",
          scope: "shop.buy",
          key: "k-1",
          principal: "player-1",
          payloadCanonical: '{"sku":"egg_gold"}',
          ownerId: "srv-1",
          archiveAfterMs: 60_000,
          encodeResult: JSON.stringify,
          decodeResult: (s) => JSON.parse(s) as { readonly orderId: string },
          effect: Effect.sync(() => {
            sideEffects += 1;
            return { orderId: "ord-100" };
          }),
        });
        expect(first).toEqual({
          value: { orderId: "ord-100" },
          replayed: false,
          leaseEpoch: 1n,
        });
        expect(sideEffects).toBe(1);

        // Exact replay returns cached receipt without re-running side effect
        const replayed = yield* executeIdempotent({
          mode: "permanent_key",
          scope: "shop.buy",
          key: "k-1",
          principal: "player-1",
          payloadCanonical: '{"sku":"egg_gold"}',
          ownerId: "srv-1",
          archiveAfterMs: 60_000,
          encodeResult: JSON.stringify,
          decodeResult: (s) => JSON.parse(s) as { readonly orderId: string },
          effect: Effect.sync(() => {
            sideEffects += 1;
            return { orderId: "ord-999" };
          }),
        });
        expect(replayed).toEqual({
          value: { orderId: "ord-100" },
          replayed: true,
          leaseEpoch: 1n,
        });
        expect(sideEffects).toBe(1);

        // Mutated payload under same key fails with IdempotencyPayloadMismatchError
        const mismatchExit = yield* Effect.exit(
          executeIdempotent({
            mode: "permanent_key",
            scope: "shop.buy",
            key: "k-1",
            principal: "player-1",
            payloadCanonical: '{"sku":"egg_diamond"}',
            ownerId: "srv-1",
            encodeResult: JSON.stringify,
            decodeResult: (s) => JSON.parse(s) as { readonly orderId: string },
            effect: Effect.succeed({ orderId: "ord-bad" }),
          }),
        );
        expect(
          Exit.isFailure(mismatchExit) &&
            mismatchExit.cause.reasons[0]?._tag === "Fail" &&
            mismatchExit.cause.reasons[0].error instanceof IdempotencyPayloadMismatchError,
        ).toBe(true);

        // Advance clock past archiveAfterMs and run sweeper: permanent_key becomes archived, NEVER deleted!
        fakeNowMs += 120_000;
        const swept = yield* sweepIdempotencyRecords();
        expect(swept).toEqual({ archivedPermanent: 1, purgedSignedTtl: 0 });

        const archivedReplay = yield* Effect.exit(
          executeIdempotent({
            mode: "permanent_key",
            scope: "shop.buy",
            key: "k-1",
            principal: "player-1",
            payloadCanonical: '{"sku":"egg_gold"}',
            ownerId: "srv-1",
            encodeResult: JSON.stringify,
            decodeResult: (s) => JSON.parse(s) as { readonly orderId: string },
            effect: Effect.sync(() => {
              sideEffects += 1;
              return { orderId: "ord-reexecuted" };
            }),
          }),
        );
        expect(
          Exit.isFailure(archivedReplay) &&
            archivedReplay.cause.reasons[0]?._tag === "Fail" &&
            archivedReplay.cause.reasons[0].error instanceof IdempotencyKeyArchivedError,
        ).toBe(true);
        expect(sideEffects).toBe(1);

        // signed_envelope_ttl policy invariant check
        const badPolicyExit = yield* Effect.exit(
          executeIdempotent({
            mode: "signed_envelope_ttl",
            scope: "webhook",
            key: "wh-1",
            principal: "wechat",
            payloadCanonical: "{}",
            ownerId: "srv-1",
            envelopeIssuedAtMs: fakeNowMs,
            policy: {
              idempotencyTtlMs: 300_000,
              maxSignedEnvelopeAgeMs: 200_000,
              maxClockSkewMs: 30_000,
            },
            encodeResult: JSON.stringify,
            decodeResult: JSON.parse,
            effect: Effect.succeed({ ok: true }),
          }),
        );
        expect(
          Exit.isFailure(badPolicyExit) &&
            badPolicyExit.cause.reasons[0]?._tag === "Fail" &&
            badPolicyExit.cause.reasons[0].error instanceof IdempotencyConfigError,
        ).toBe(true);

        // Expired signed envelope rejected before claim
        const expiredEnvelopeExit = yield* Effect.exit(
          executeIdempotent({
            mode: "signed_envelope_ttl",
            scope: "webhook",
            key: "wh-2",
            principal: "wechat",
            payloadCanonical: "{}",
            ownerId: "srv-1",
            envelopeIssuedAtMs: fakeNowMs - 400_000,
            policy: {
              idempotencyTtlMs: 700_000,
              maxSignedEnvelopeAgeMs: 300_000,
              maxClockSkewMs: 30_000,
            },
            encodeResult: JSON.stringify,
            decodeResult: JSON.parse,
            effect: Effect.succeed({ ok: true }),
          }),
        );
        expect(
          Exit.isFailure(expiredEnvelopeExit) &&
            expiredEnvelopeExit.cause.reasons[0]?._tag === "Fail" &&
            expiredEnvelopeExit.cause.reasons[0].error instanceof SignedEnvelopeExpiredError,
        ).toBe(true);
      }).pipe(
        Effect.provide(
          bunSqlClientLayer({
            dialect: "sqlite",
            testDbNowMs: () => fakeNowMs,
          }),
        ),
      ),
    );
  });

  test("BigInt 3-table ledger catches 2^53 float-precision attack, enforces append-only triggers (including INSERT OR REPLACE), and runs 3-step settleMatch", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* runMigrations([idempotencyMigration, ledgerMigration]);
        const sql = yield* SqlClient.SqlClient;

        yield* createLedgerAccount({
          accountId: "treasury",
          currency: "COIN",
          allowNegative: true,
          initialBalance: 0n,
        });
        yield* createLedgerAccount({
          accountId: "alice",
          currency: "COIN",
          initialBalance: 100n,
        });
        yield* createLedgerAccount({
          accountId: "bob",
          currency: "COIN",
          initialBalance: 0n,
        });

        // 1. Classic IEEE-754 float trap: (2^53 - 1) + 2 - 2^53 === 0 in float64, but +1n in BigInt!
        const floatTrapExit = yield* Effect.exit(
          postTransfer({
            idempotencyKey: "trap-1",
            currency: "COIN",
            kind: "exploit",
            legs: [
              { accountId: "alice", amount: 9_007_199_254_740_991n },
              { accountId: "bob", amount: 2n },
              { accountId: "treasury", amount: -9_007_199_254_740_992n },
            ],
          }),
        );
        expect(
          Exit.isFailure(floatTrapExit) &&
            floatTrapExit.cause.reasons[0]?._tag === "Fail" &&
            floatTrapExit.cause.reasons[0].error instanceof LedgerUnbalancedError &&
            floatTrapExit.cause.reasons[0].error.netSum === 1n,
        ).toBe(true);

        // 2. Concurrent spend race: 5 concurrent transfers of 40n from Alice (balance 100n) -> at most 2 succeed!
        const spendExits = yield* Effect.forEach(
          [1, 2, 3, 4, 5],
          (i) =>
            Effect.exit(
              postTransfer({
                idempotencyKey: `spend-${i}`,
                currency: "COIN",
                kind: "wager",
                legs: [
                  { accountId: "alice", amount: -40n },
                  { accountId: "bob", amount: 40n },
                ],
              }),
            ),
          { concurrency: "unbounded" },
        );
        const spendSuccesses = spendExits.filter(Exit.isSuccess);
        const insufficient = spendExits.filter(
          (e) =>
            Exit.isFailure(e) &&
            e.cause.reasons[0]?._tag === "Fail" &&
            e.cause.reasons[0].error instanceof LedgerInsufficientFundsError,
        );
        expect(spendSuccesses).toHaveLength(2);
        expect(insufficient).toHaveLength(3);

        const aliceBal = yield* getAccountBalance("alice");
        const bobBal = yield* getAccountBalance("bob");
        expect(aliceBal.balance).toBe(20n);
        expect(bobBal.balance).toBe(80n);

        // 3. Idempotency conflict if same key reused with different amount
        const conflictExit = yield* Effect.exit(
          postTransfer({
            idempotencyKey: "spend-1",
            currency: "COIN",
            kind: "wager",
            legs: [
              { accountId: "alice", amount: -10n },
              { accountId: "bob", amount: 10n },
            ],
          }),
        );
        expect(
          Exit.isFailure(conflictExit) &&
            conflictExit.cause.reasons[0]?._tag === "Fail" &&
            conflictExit.cause.reasons[0].error instanceof LedgerIdempotencyConflictError,
        ).toBe(true);

        // 4. Append-only triggers block UPDATE, DELETE, AND INSERT OR REPLACE (via recursive_triggers + RAISE(ABORT))
        // while preserving an outer transaction when guarded by nested withTransaction (SAVEPOINT)!
        const firstEntryId = spendSuccesses[0]!.value.entries[0]!.entryId;
        const firstTxId = spendSuccesses[0]!.value.txId;

        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* createLedgerAccount({
              accountId: "charlie",
              currency: "COIN",
              initialBalance: 55n,
            });

            const updateAttempt = yield* Effect.exit(
              sql.withTransaction(
                sql`UPDATE ledger_entries SET amount = 999 WHERE entry_id = ${firstEntryId}`,
              ),
            );
            expect(Exit.isFailure(updateAttempt)).toBe(true);

            const deleteAttempt = yield* Effect.exit(
              sql.withTransaction(sql`DELETE FROM ledger_transactions WHERE tx_id = ${firstTxId}`),
            );
            expect(Exit.isFailure(deleteAttempt)).toBe(true);

            const replaceAttempt = yield* Effect.exit(
              sql.withTransaction(
                sql`
                  INSERT OR REPLACE INTO ledger_entries (entry_id, tx_id, account_id, seq, amount, balance_after, created_at_ms)
                  VALUES (${firstEntryId}, ${firstTxId}, 'alice', 0, 999, 999, 1700000000000)
                `,
              ),
            );
            expect(Exit.isFailure(replaceAttempt)).toBe(true);
          }),
        );

        // Outer transaction work ('charlie') survived because RAISE(ABORT) only rolled back the savepoint!
        const charlieBal = yield* getAccountBalance("charlie");
        expect(charlieBal.balance).toBe(55n);

        // 5. 3-step immediate-FK-safe settleMatch + idempotent replay
        const settled1 = yield* settleMatch({
          matchId: "match-42",
          currency: "COIN",
          legs: [
            { accountId: "treasury", amount: -100n },
            { accountId: "alice", amount: 100n },
          ],
          metadata: { winner: "alice" },
        });
        expect(settled1.replayed).toBe(false);

        const settled2 = yield* settleMatch({
          matchId: "match-42",
          currency: "COIN",
          legs: [
            { accountId: "treasury", amount: -100n },
            { accountId: "alice", amount: 100n },
          ],
          metadata: { winner: "alice" },
        });
        expect(settled2.replayed).toBe(true);
        expect(settled2.ledgerTxId).toBe(settled1.ledgerTxId);

        // Global ledger sum across all entries is strictly 0n
        const sumRows = yield* sql<{ readonly total: unknown }>`
          SELECT COALESCE(SUM(amount), 0) AS total FROM ledger_entries
        `;
        expect(decodePgSignedBigInt(sumRows[0]?.total, "total")).toBe(0n);
      }).pipe(Effect.provide(bunSqlClientLayer({ dialect: "sqlite" }))),
    );
  });
});
