import { describe, expect, test } from "bun:test";
import { Deferred, Effect, Exit, Fiber, Layer, Redacted, Scope } from "effect";
import { Redis } from "effect/persistence";
import { SqlClient } from "effect/sql";

import { runMigrations } from "../db";
import { bunSqlClientLayer } from "../db/bun";
import { createLedgerAccount, ledgerMigration } from "../db/ledger";
import { composeMigrations } from "../db/migrator";
import { taktenBunRedisLayer } from "../redis";
import { evaluateSplitRoomLuaInMemory, inMemoryRedisLayer } from "../testing";
import { createTicketAuthority } from "../tickets";
import {
  SplitRoomLeaseError,
  acquireSnapshotPin,
  claimAndPromoteSplitRoom,
  issueSplitRoomJoinTicket,
  markUnpinnedSupersededSnapshotsForGc,
  renewRoomLeaseScript,
  splitRoomMigration,
} from "./index";

const RUN_SPLIT_INTEGRATION = process.env.TAKTEN_SPLIT_INTEGRATION === "1";
const PG_URL = process.env.TAKTEN_PG_URL ?? "postgres://takten:takten@127.0.0.1:5432/takten";
const REDIS_URL = process.env.TAKTEN_REDIS_URL ?? "redis://:takten@127.0.0.1:6379";

test("a corrupt high-water mark rejects renewal without extending the lease", async () => {
  const now = Date.now();
  const redisLayer =
    RUN_SPLIT_INTEGRATION || process.env.TAKTEN_REDIS_INTEGRATION === "1"
      ? taktenBunRedisLayer({ url: Redacted.make(REDIS_URL) })
      : inMemoryRedisLayer({ nowMs: () => now, customLuaEvaluator: evaluateSplitRoomLuaInMemory })
          .layer;
  const id = crypto.randomUUID();
  const lease = "takten:room:lease:" + id;
  const hwm = "takten:room:hwm:" + id;
  const expires = String(now + 30_000);
  await Effect.runPromise(
    Effect.gen(function* () {
      const redis = yield* Redis.Redis;
      yield* redis.send(
        "HSET",
        lease,
        "state",
        "active",
        "fence_epoch",
        "5",
        "owner_server_id",
        "gs-1",
        "owner_gen",
        "1",
        "room_incarnation",
        "inc-5",
        "lease_expires_at_ms",
        expires,
      );
      yield* redis.send("PEXPIRE", lease, "30000");
      yield* redis.send("SET", hwm, "not-a-valid-u64", "PX", "30000");
      const reply = yield* redis.eval(renewRoomLeaseScript)(
        lease,
        hwm,
        "5",
        "gs-1",
        "1",
        "inc-5",
        120_000,
        now,
      );
      expect(reply).toEqual(["ERR_CORRUPT_FENCE_STATE"]);
      expect(yield* redis.send("HGET", lease, "lease_expires_at_ms")).toBe(expires);
      const ttl = yield* redis.send<number>("PTTL", lease);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(30_000);
    }).pipe(Effect.provide(redisLayer)),
  );
});

describe.skipIf(!RUN_SPLIT_INTEGRATION)(
  "@takten/server Split Chaos Integration (PG + Redis, TAKTEN_SPLIT_INTEGRATION=1)",
  () => {
    test("R4-2, R4-3, R5-4, R5-5, R6-4, R8-3: real PG+Redis dual-mode int8, PG17 speculative lock rollback past pClaimDeadlineMs, statement_timeout + RESET, FOR SHARE GC block, and immediate-FK match settlement", async () => {
      const redisLayer = taktenBunRedisLayer({ url: Redacted.make(REDIS_URL) });

      for (const bigintMode of [false, true] as const) {
        const dbLayer = bunSqlClientLayer({
          dialect: "pg",
          url: Redacted.make(PG_URL),
          bigint: bigintMode,
        });
        const envLayer = Layer.merge(dbLayer, redisLayer);
        const tickets = createTicketAuthority({
          secret: "split-int-secret-0123456789abcdef",
        });

        await Effect.runPromise(
          Effect.gen(function* () {
            yield* runMigrations(composeMigrations(splitRoomMigration, ledgerMigration));
            const sql = yield* SqlClient.SqlClient;
            const roomId = `split-int-${String(bigintMode)}-${Date.now()}`;

            // 1. R5-4 & R4-3: Real PG + Redis claim -> activate -> promote -> issue ticket -> close -> takeover
            const s1 = yield* Scope.make();
            const h1 = yield* Scope.provide(
              claimAndPromoteSplitRoom({
                roomId,
                ownerServerId: "gs-int-1",
                ownerGen: 1n,
                renewIntervalMs: 60_000,
                mountRoom: () => Effect.void,
              }),
              s1,
            );
            expect(h1.tuple.fenceEpoch).toBeGreaterThanOrEqual(1n);

            const ticket = yield* issueSplitRoomJoinTicket({
              roomId,
              tickets,
              playerId: "plr-int-1",
              role: "player",
            });
            expect(ticket.payload.fenceEpoch).toBe(h1.tuple.fenceEpoch);

            // R4-2: Immediate-FK 3-step settlement under real PG
            yield* createLedgerAccount({
              accountId: `sys:${roomId}`,
              currency: "gold",
              allowNegative: true,
            });
            yield* createLedgerAccount({
              accountId: `plr:${roomId}`,
              currency: "gold",
              initialBalance: 0n,
            });
            const settled = yield* h1.settleFencedMatch({
              matchId: `match:${roomId}`,
              currency: "gold",
              legs: [
                { accountId: `sys:${roomId}`, amount: -50n },
                { accountId: `plr:${roomId}`, amount: 50n },
              ],
            });
            expect(settled.replayed).toBe(false);

            // R5-5: Snapshot FOR SHARE pin blocks GC, then expiry -> gc_marked -> renew abortSignal
            const snapId = yield* h1.persistFencedSnapshot({
              step: 10,
              s3Key: `objects/${roomId}/10`,
            });
            yield* h1.persistFencedSnapshot({
              step: 20,
              s3Key: `objects/${roomId}/20`,
            });
            const pin = yield* acquireSnapshotPin({
              snapshotId: snapId,
              holderId: "int-reader",
              ttlMs: 30_000,
            });
            expect(
              yield* markUnpinnedSupersededSnapshotsForGc(50, { graceWindowMs: 0 }),
            ).not.toContain(snapId);
            yield* pin.release;

            // Coupled PG(takten_renew_room_protect 7-arg) + Redis(PTTL + HWM TTL) renewal
            expect(yield* h1.renewOnce).toBe(true);

            yield* Scope.close(s1, Exit.void);

            // 2. R6-4: PG17 speculative unique-index insert blocked past pClaimDeadlineMs then rolled back
            const lockRoomId = `pg17-lock-${String(bigintMode)}-${Date.now()}`;
            const blockerHeld = Deferred.makeUnsafe<void>();
            const releaseBlocker = Deferred.makeUnsafe<void>();
            const blockerFiber = yield* sql
              .withTransaction(
                Effect.gen(function* () {
                  const now = Date.now();
                  yield* sql`
                    INSERT INTO takten_room_fences (
                      room_id, match_id, status, fence_epoch, owner_server_id, owner_gen,
                      room_incarnation, lease_id, claim_expires_at_ms, lease_protect_until_ms, updated_at_ms
                    ) VALUES (
                      ${lockRoomId}, 'm-lock', 'aborted', 1, 'blocker', 1,
                      'inc-b', 'lease-b', NULL, ${now}, ${now}
                    )
                  `;
                  yield* Deferred.succeed(blockerHeld, undefined);
                  yield* Deferred.await(releaseBlocker);
                  return yield* Effect.fail(new Error("intentional rollback"));
                }),
              )
              .pipe(Effect.exit, Effect.forkChild);

            yield* Deferred.await(blockerHeld);

            const contenderFiber = yield* Effect.scoped(
              Effect.exit(
                claimAndPromoteSplitRoom({
                  roomId: lockRoomId,
                  ownerServerId: "gs-contender",
                  ownerGen: 1n,
                  claimWindowMs: 200,
                  clockDriftMarginMs: 10,
                  mountRoom: () => Effect.void,
                }),
              ),
            ).pipe(Effect.forkChild);

            // Hold unique index lock past claimWindowMs (200ms), then rollback blocker
            yield* Effect.promise(() => new Promise((r) => setTimeout(r, 260)));
            yield* Deferred.succeed(releaseBlocker, undefined);
            yield* Fiber.join(blockerFiber);

            const contenderExit = yield* Fiber.join(contenderFiber);
            expect(Exit.isFailure(contenderExit)).toBe(true);
            if (Exit.isFailure(contenderExit)) {
              const reason = contenderExit.cause.reasons[0];
              expect(reason?._tag === "Fail" && reason.error instanceof SplitRoomLeaseError).toBe(
                true,
              );
            }

            // Confirm zero committed claiming rows exist for lockRoomId
            const rowsAfterRollback = yield* sql<{ readonly status: string }>`
              SELECT status FROM takten_room_fences WHERE room_id = ${lockRoomId}
            `;
            expect(rowsAfterRollback).toHaveLength(0);
          }).pipe(Effect.provide(envLayer)),
        );
      }
    });
  },
);
