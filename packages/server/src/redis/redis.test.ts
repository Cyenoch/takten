import { describe, expect, test } from "bun:test";
import { Deferred, Effect, Exit, Schema } from "effect";
import { Redis } from "effect/persistence";

import { inMemoryRedisLayer } from "../testing";
import {
  RedisLockNotAcquiredError,
  acquireRedisLock,
  checkRedisRateLimit,
  leaderboardPlayerStanding,
  leaderboardSubmitScore,
  leaderboardTopN,
  redisCacheDelete,
  redisCacheGet,
  redisCacheSet,
  subscribeRedisResilient,
  withRedisLock,
} from "./index";

describe("@takten/server/redis", () => {
  test("Typed cache, ZSET leaderboard (GT/LT), rate limiter, fenced distributed lock, and resilient PubSub", async () => {
    let nowMs = 1_700_000_000_000;
    const { layer, state } = inMemoryRedisLayer({ nowMs: () => nowMs });

    const ProfileSchema = Schema.Struct({
      playerId: Schema.String,
      mmr: Schema.Int,
    });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          // 1. Typed Cache + TTL
          yield* redisCacheSet("profile:p1", ProfileSchema, { playerId: "p1", mmr: 1500 }, 5_000);
          const hit = yield* redisCacheGet("profile:p1", ProfileSchema);
          expect(hit).toEqual({ playerId: "p1", mmr: 1500 });

          nowMs += 6_000;
          const expired = yield* redisCacheGet("profile:p1", ProfileSchema);
          expect(expired).toBeUndefined();

          yield* redisCacheSet("profile:p2", ProfileSchema, { playerId: "p2", mmr: 1800 }, 5_000);
          expect(yield* redisCacheDelete("profile:p2")).toBe(1);
          expect(yield* redisCacheGet("profile:p2", ProfileSchema)).toBeUndefined();

          // 2. Leaderboard higher_is_better (GT keeps best score!)
          yield* leaderboardSubmitScore({ key: "lb:season1", member: "alice", score: 120 });
          yield* leaderboardSubmitScore({ key: "lb:season1", member: "bob", score: 250 });
          yield* leaderboardSubmitScore({ key: "lb:season1", member: "alice", score: 90 }); // lower -> ignored!
          yield* leaderboardSubmitScore({ key: "lb:season1", member: "charlie", score: 180 });

          const top = yield* leaderboardTopN({ key: "lb:season1", limit: 3 });
          expect(top).toEqual([
            { member: "bob", score: 250, rank: 1 },
            { member: "charlie", score: 180, rank: 2 },
            { member: "alice", score: 120, rank: 3 },
          ]);

          const aliceStanding = yield* leaderboardPlayerStanding({
            key: "lb:season1",
            member: "alice",
          });
          expect(aliceStanding).toEqual({ member: "alice", score: 120, rank: 3 });

          // 3. Atomic window rate limiter
          const r1 = yield* checkRedisRateLimit({ key: "rl:ip1", maxRequests: 2, windowMs: 1_000 });
          const r2 = yield* checkRedisRateLimit({ key: "rl:ip1", maxRequests: 2, windowMs: 1_000 });
          const r3 = yield* checkRedisRateLimit({ key: "rl:ip1", maxRequests: 2, windowMs: 1_000 });
          expect(r1.allowed).toBe(true);
          expect(r2.allowed).toBe(true);
          expect(r3.allowed).toBe(false);
          expect(r3.retryAfterMs).toBeGreaterThan(0);

          // 4. Distributed lock fenced by unique token
          const lockA = yield* acquireRedisLock({ key: "lock:match:1", ttlMs: 5_000 });
          const rivalExit = yield* Effect.exit(
            acquireRedisLock({ key: "lock:match:1", ttlMs: 5_000 }),
          );
          expect(
            Exit.isFailure(rivalExit) &&
              rivalExit.cause.reasons[0]?._tag === "Fail" &&
              rivalExit.cause.reasons[0].error instanceof RedisLockNotAcquiredError,
          ).toBe(true);

          // Expire lockA and let lockB acquire; stale lockA.release MUST NOT delete lockB!
          nowMs += 6_000;
          const lockB = yield* acquireRedisLock({ key: "lock:match:1", ttlMs: 5_000 });
          expect(yield* lockA.release).toBe(false);
          expect(yield* lockB.renew(10_000)).toBe(true);
          expect(yield* lockB.release).toBe(true);

          const ranWithLock = yield* withRedisLock({ key: "lock:match:2", ttlMs: 5_000 }, () =>
            Effect.succeed("protected"),
          );
          expect(ranWithLock).toBe("protected");

          // 5. Resilient PubSub
          const gotMsg = Deferred.makeUnsafe<string>();
          yield* subscribeRedisResilient({
            channel: "takten:auth:revoked",
            onMessage: (m) => Deferred.succeed(gotMsg, m.message).pipe(Effect.asVoid),
          });
          yield* Effect.promise(() =>
            expect
              .poll(() => state.subscribers.get("takten:auth:revoked")?.size ?? 0, { interval: 5 })
              .toBeGreaterThan(0),
          );
          const redis = yield* Redis.Redis;
          yield* redis.send("PUBLISH", "takten:auth:revoked", "ses_999");
          expect(yield* Deferred.await(gotMsg)).toBe("ses_999");
        }).pipe(Effect.provide(layer)),
      ),
    );
  });
});
