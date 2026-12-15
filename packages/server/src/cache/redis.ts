import { Clock, Effect, Layer } from "effect";
import { Redis } from "effect/persistence";

import {
  RedisLockNotAcquiredError,
  acquireRedisLock,
  parseLeaderboardReply,
  releaseLockScript,
  renewLockScript,
} from "../redis";
import {
  CacheError,
  DistributedLock,
  KeyValueStore,
  LeaderboardStore,
  LockBusyError,
  type ZAddMode,
  assertFiniteScore,
  assertNonEmptyCacheString,
  assertPositiveTtlMs,
  assertSafeInteger,
} from "./contracts";

function toCacheError(operation: string, err: Redis.RedisError): CacheError {
  return new CacheError({
    operation,
    detail: err.message,
    cause: err.cause,
  });
}

export const redisKeyValueStoreLayer: Layer.Layer<KeyValueStore, never, Redis.Redis> = Layer.effect(
  KeyValueStore,
  Effect.gen(function* () {
    const redis = yield* Redis.Redis;

    return KeyValueStore.of({
      get: Effect.fn("RedisKeyValueStore.get")(function* (key: string) {
        yield* assertNonEmptyCacheString(key, "kv.get", "key");
        const raw = yield* redis
          .send<string | null>("GET", key)
          .pipe(Effect.mapError((e) => toCacheError("kv.get", e)));
        return raw ?? null;
      }),

      set: Effect.fn("RedisKeyValueStore.set")(function* (
        key: string,
        value: string,
        ttlMs?: number,
      ) {
        yield* assertNonEmptyCacheString(key, "kv.set", "key");
        if (ttlMs !== undefined) {
          const validTtl = yield* assertPositiveTtlMs(ttlMs, "kv.set");
          yield* redis
            .send("SET", key, value, "PX", String(validTtl))
            .pipe(Effect.mapError((e) => toCacheError("kv.set", e)));
        } else {
          yield* redis
            .send("SET", key, value)
            .pipe(Effect.mapError((e) => toCacheError("kv.set", e)));
        }
      }),

      del: Effect.fn("RedisKeyValueStore.del")(function* (key: string) {
        yield* assertNonEmptyCacheString(key, "kv.del", "key");
        const count = yield* redis
          .send<number>("DEL", key)
          .pipe(Effect.mapError((e) => toCacheError("kv.del", e)));
        return Number(count ?? 0) > 0;
      }),

      incr: Effect.fn("RedisKeyValueStore.incr")(function* (key: string, delta = 1) {
        yield* assertNonEmptyCacheString(key, "kv.incr", "key");
        yield* assertSafeInteger(delta, "kv.incr", "delta");
        const next = yield* (
          delta === 1
            ? redis.send<number | string>("INCR", key)
            : redis.send<number | string>("INCRBY", key, String(delta))
        ).pipe(Effect.mapError((e) => toCacheError("kv.incr", e)));
        return Number(next);
      }),

      ttl: Effect.fn("RedisKeyValueStore.ttl")(function* (key: string) {
        yield* assertNonEmptyCacheString(key, "kv.ttl", "key");
        const raw = yield* redis
          .send<number>("PTTL", key)
          .pipe(Effect.mapError((e) => toCacheError("kv.ttl", e)));
        const pttl = Number(raw);
        if (pttl < -1) return null;
        if (pttl === -1) return -1;
        return Math.max(0, pttl);
      }),
    });
  }),
);

export const redisDistributedLockLayer: Layer.Layer<DistributedLock, never, Redis.Redis> =
  Layer.effect(
    DistributedLock,
    Effect.gen(function* () {
      const redis = yield* Redis.Redis;

      const acquire = Effect.fn("RedisDistributedLock.acquire")(function* (
        key: string,
        ttlMs: number,
      ) {
        yield* assertNonEmptyCacheString(key, "lock.acquire", "key");
        const validTtl = yield* assertPositiveTtlMs(ttlMs, "lock.acquire");
        const now = yield* Clock.currentTimeMillis;
        const handle = yield* acquireRedisLock({ key, ttlMs: validTtl }).pipe(
          Effect.provideService(Redis.Redis, redis),
          Effect.mapError((err) =>
            err instanceof RedisLockNotAcquiredError
              ? new LockBusyError({ key: err.key })
              : toCacheError("lock.acquire", err),
          ),
        );
        return {
          key: handle.key,
          token: handle.token,
          expiresAtMs: now + validTtl,
        };
      });

      const renew = Effect.fn("RedisDistributedLock.renew")(function* (
        key: string,
        token: string,
        ttlMs: number,
      ) {
        yield* assertNonEmptyCacheString(key, "lock.renew", "key");
        yield* assertNonEmptyCacheString(token, "lock.renew", "token");
        const validTtl = yield* assertPositiveTtlMs(ttlMs, "lock.renew");
        const updated = yield* redis
          .eval(renewLockScript)(key, token, validTtl)
          .pipe(Effect.mapError((e) => toCacheError("lock.renew", e)));
        return Number(updated) === 1;
      });

      const release = Effect.fn("RedisDistributedLock.release")(function* (
        key: string,
        token: string,
      ) {
        yield* assertNonEmptyCacheString(key, "lock.release", "key");
        yield* assertNonEmptyCacheString(token, "lock.release", "token");
        const deleted = yield* redis
          .eval(releaseLockScript)(key, token)
          .pipe(Effect.mapError((e) => toCacheError("lock.release", e)));
        return Number(deleted) === 1;
      });

      return DistributedLock.of({
        acquire,
        renew,
        release,
        withLease: (key, ttlMs, effect) =>
          Effect.acquireUseRelease(
            acquire(key, ttlMs),
            () => effect,
            (lease) => Effect.ignore(release(lease.key, lease.token)),
          ),
      });
    }),
  );

export const redisLeaderboardStoreLayer: Layer.Layer<LeaderboardStore, never, Redis.Redis> =
  Layer.effect(
    LeaderboardStore,
    Effect.gen(function* () {
      const redis = yield* Redis.Redis;

      return LeaderboardStore.of({
        zadd: Effect.fn("RedisLeaderboardStore.zadd")(function* (
          key: string,
          member: string,
          score: number,
          opts?: { readonly mode?: ZAddMode },
        ) {
          yield* assertNonEmptyCacheString(key, "leaderboard.zadd", "key");
          yield* assertNonEmptyCacheString(member, "leaderboard.zadd", "member");
          yield* assertFiniteScore(score, "leaderboard.zadd");
          const mode = opts?.mode ?? "replace";
          const args =
            mode === "gt"
              ? [key, "GT", String(score), member]
              : mode === "lt"
                ? [key, "LT", String(score), member]
                : [key, String(score), member];
          const added = yield* redis
            .send<number>("ZADD", ...args)
            .pipe(Effect.mapError((e) => toCacheError("leaderboard.zadd", e)));
          return Number(added ?? 0) > 0;
        }),

        zscore: Effect.fn("RedisLeaderboardStore.zscore")(function* (key: string, member: string) {
          yield* assertNonEmptyCacheString(key, "leaderboard.zscore", "key");
          yield* assertNonEmptyCacheString(member, "leaderboard.zscore", "member");
          const raw = yield* redis
            .send<string | number | null>("ZSCORE", key, member)
            .pipe(Effect.mapError((e) => toCacheError("leaderboard.zscore", e)));
          return raw === null || raw === undefined ? null : Number(raw);
        }),

        zrevrange: Effect.fn("RedisLeaderboardStore.zrevrange")(function* (
          key: string,
          start: number,
          stop: number,
        ) {
          yield* assertNonEmptyCacheString(key, "leaderboard.zrevrange", "key");
          yield* assertSafeInteger(start, "leaderboard.zrevrange", "start");
          yield* assertSafeInteger(stop, "leaderboard.zrevrange", "stop");
          let startRank = start + 1;
          if (start < 0) {
            const card = yield* redis
              .send<number>("ZCARD", key)
              .pipe(Effect.mapError((e) => toCacheError("leaderboard.zrevrange", e)));
            startRank = Math.max(0, Number(card ?? 0) + start) + 1;
          }
          const raw = yield* redis
            .send<ReadonlyArray<string>>(
              "ZREVRANGE",
              key,
              String(start),
              String(stop),
              "WITHSCORES",
            )
            .pipe(Effect.mapError((e) => toCacheError("leaderboard.zrevrange", e)));
          return parseLeaderboardReply(raw, startRank);
        }),

        zrank: Effect.fn("RedisLeaderboardStore.zrank")(function* (
          key: string,
          member: string,
          opts?: { readonly descending?: boolean },
        ) {
          yield* assertNonEmptyCacheString(key, "leaderboard.zrank", "key");
          yield* assertNonEmptyCacheString(member, "leaderboard.zrank", "member");
          const cmd = opts?.descending ? "ZREVRANK" : "ZRANK";
          const raw = yield* redis
            .send<number | null>(cmd, key, member)
            .pipe(Effect.mapError((e) => toCacheError("leaderboard.zrank", e)));
          return raw === null || raw === undefined ? null : Number(raw);
        }),

        zrem: Effect.fn("RedisLeaderboardStore.zrem")(function* (key: string, member: string) {
          yield* assertNonEmptyCacheString(key, "leaderboard.zrem", "key");
          yield* assertNonEmptyCacheString(member, "leaderboard.zrem", "member");
          const removed = yield* redis
            .send<number>("ZREM", key, member)
            .pipe(Effect.mapError((e) => toCacheError("leaderboard.zrem", e)));
          return Number(removed ?? 0) > 0;
        }),
      });
    }),
  );

export const redisCacheLayer: Layer.Layer<
  KeyValueStore | DistributedLock | LeaderboardStore,
  never,
  Redis.Redis
> = Layer.mergeAll(redisKeyValueStoreLayer, redisDistributedLockLayer, redisLeaderboardStoreLayer);
