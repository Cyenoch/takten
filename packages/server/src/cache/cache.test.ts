import { describe, expect, test } from "bun:test";
import { Effect, Exit, Layer } from "effect";
import { TestClock } from "effect/testing";

import { inMemoryRedisLayer } from "../testing";
import {
  CacheError,
  DistributedLock,
  KeyValueStore,
  LeaderboardStore,
  LockBusyError,
  createMemoryCache,
} from "./index";
import { redisCacheLayer } from "./redis";

describe("@takten/server/cache", () => {
  test("Memory KeyValueStore handles get/set/del/incr/ttl with TestClock deterministic expiration and boundary validation", async () => {
    const cache = createMemoryCache();

    await Effect.runPromise(
      Effect.gen(function* () {
        const kv = yield* KeyValueStore;

        // Missing key
        expect(yield* kv.get("missing")).toBeNull();
        expect(yield* kv.ttl("missing")).toBeNull();
        expect(yield* kv.del("missing")).toBe(false);

        // Persistent key
        yield* kv.set("greeting", "hello");
        expect(yield* kv.get("greeting")).toBe("hello");
        expect(yield* kv.ttl("greeting")).toBe(-1);

        // TTL key driven by TestClock
        yield* kv.set("session:p1", "active", 5_000);
        expect(yield* kv.get("session:p1")).toBe("active");
        expect(yield* kv.ttl("session:p1")).toBe(5_000);

        yield* TestClock.adjust("3 seconds");
        expect(yield* kv.ttl("session:p1")).toBe(2_000);
        expect(yield* kv.get("session:p1")).toBe("active");

        yield* TestClock.adjust("2 seconds");
        expect(yield* kv.get("session:p1")).toBeNull();
        expect(yield* kv.ttl("session:p1")).toBeNull();
        expect(yield* kv.del("session:p1")).toBe(false);

        // incr initializes, increments by 1 or delta, and preserves TTL
        yield* kv.set("counter", "10", 4_000);
        expect(yield* kv.incr("counter")).toBe(11);
        expect(yield* kv.incr("counter", 5)).toBe(16);
        expect(yield* kv.ttl("counter")).toBe(4_000);
        expect(yield* kv.incr("fresh")).toBe(1);

        // Non-integer incr fails explicitly with CacheError
        const nonIntExit = yield* Effect.exit(kv.incr("greeting"));
        expect(
          Exit.isFailure(nonIntExit) &&
            nonIntExit.cause.reasons[0]?._tag === "Fail" &&
            nonIntExit.cause.reasons[0].error instanceof CacheError,
        ).toBe(true);

        // Boundary validation rejects empty keys and non-positive TTLs
        const emptyKeyExit = yield* Effect.exit(kv.set("", "x"));
        const badTtlExit = yield* Effect.exit(kv.set("k", "x", 0));
        expect(
          Exit.isFailure(emptyKeyExit) &&
            emptyKeyExit.cause.reasons[0]?._tag === "Fail" &&
            emptyKeyExit.cause.reasons[0].error instanceof CacheError,
        ).toBe(true);
        expect(
          Exit.isFailure(badTtlExit) &&
            badTtlExit.cause.reasons[0]?._tag === "Fail" &&
            badTtlExit.cause.reasons[0].error instanceof CacheError,
        ).toBe(true);
      }).pipe(Effect.provide(Layer.merge(cache.layer, TestClock.layer()))),
    );
  });

  test("Memory DistributedLock enforces token fencing on renew/release, TTL expiry, and withLease cleanup", async () => {
    const cache = createMemoryCache();

    await Effect.runPromise(
      Effect.gen(function* () {
        const lock = yield* DistributedLock;

        const leaseA = yield* lock.acquire("room:lock:1", 5_000);
        expect(leaseA.token.length).toBeGreaterThan(0);

        // Contention fails with LockBusyError
        const busyExit = yield* Effect.exit(lock.acquire("room:lock:1", 5_000));
        expect(
          Exit.isFailure(busyExit) &&
            busyExit.cause.reasons[0]?._tag === "Fail" &&
            busyExit.cause.reasons[0].error instanceof LockBusyError,
        ).toBe(true);

        // Wrong token cannot release or renew leaseA
        expect(yield* lock.release("room:lock:1", "wrong-token")).toBe(false);
        expect(yield* lock.renew("room:lock:1", "wrong-token", 5_000)).toBe(false);

        // Advance past expiry -> leaseB acquires -> stale leaseA cannot delete leaseB!
        yield* TestClock.adjust("5 seconds");
        const leaseB = yield* lock.acquire("room:lock:1", 5_000);
        expect(leaseB.token).not.toBe(leaseA.token);
        expect(yield* lock.release("room:lock:1", leaseA.token)).toBe(false);
        expect(yield* lock.renew("room:lock:1", leaseA.token, 10_000)).toBe(false);

        // Valid token renews and releases
        expect(yield* lock.renew("room:lock:1", leaseB.token, 10_000)).toBe(true);
        expect(yield* lock.release("room:lock:1", leaseB.token)).toBe(true);
        expect(yield* lock.release("room:lock:1", leaseB.token)).toBe(false);

        // withLease releases even if inner effect fails
        const failingExit = yield* Effect.exit(
          lock.withLease("room:lock:2", 5_000, Effect.fail("boom")),
        );
        expect(Exit.isFailure(failingExit)).toBe(true);
        const reacquired = yield* lock.acquire("room:lock:2", 5_000);
        expect(yield* lock.release("room:lock:2", reacquired.token)).toBe(true);
      }).pipe(Effect.provide(Layer.merge(cache.layer, TestClock.layer()))),
    );
  });

  test("Memory LeaderboardStore supports zadd/zscore/zrevrange/zrank/zrem", async () => {
    const cache = createMemoryCache();

    await Effect.runPromise(
      Effect.gen(function* () {
        const lb = yield* LeaderboardStore;

        expect(yield* lb.zadd("lb:s1", "alice", 100)).toBe(true);
        expect(yield* lb.zadd("lb:s1", "bob", 250)).toBe(true);
        expect(yield* lb.zadd("lb:s1", "charlie", 180)).toBe(true);
        // Update existing returns false (not newly added)
        expect(yield* lb.zadd("lb:s1", "alice", 120)).toBe(false);
        // GT mode ignores lower score
        expect(yield* lb.zadd("lb:s1", "alice", 90, { mode: "gt" })).toBe(false);
        expect(yield* lb.zscore("lb:s1", "alice")).toBe(120);

        expect(yield* lb.zrevrange("lb:s1", 0, -1)).toEqual([
          { member: "bob", score: 250, rank: 1 },
          { member: "charlie", score: 180, rank: 2 },
          { member: "alice", score: 120, rank: 3 },
        ]);
        expect(yield* lb.zrevrange("lb:s1", 1, 2)).toEqual([
          { member: "charlie", score: 180, rank: 2 },
          { member: "alice", score: 120, rank: 3 },
        ]);

        // 0-based ascending rank (ZRANK) and descending rank option
        expect(yield* lb.zrank("lb:s1", "alice")).toBe(0);
        expect(yield* lb.zrank("lb:s1", "bob")).toBe(2);
        expect(yield* lb.zrank("lb:s1", "bob", { descending: true })).toBe(0);
        expect(yield* lb.zrank("lb:s1", "unknown")).toBeNull();

        expect(yield* lb.zrem("lb:s1", "charlie")).toBe(true);
        expect(yield* lb.zrem("lb:s1", "charlie")).toBe(false);
        expect(yield* lb.zscore("lb:s1", "charlie")).toBeNull();
        expect(yield* lb.zrevrange("lb:s1", 0, -1)).toEqual([
          { member: "bob", score: 250, rank: 1 },
          { member: "alice", score: 120, rank: 2 },
        ]);
      }).pipe(Effect.provide(cache.layer)),
    );
  });

  test("Memory cache captureSnapshot/restoreSnapshot isolates forked branches, preserves relative remainingTtlMs under TestClock, and never resurrects pre-capture expired entries (MF-4)", async () => {
    // 1. Default Effect Clock / TestClock monotonic progression (no clock rewind)
    const testClockCache = createMemoryCache();

    await Effect.runPromise(
      Effect.gen(function* () {
        const kv = yield* KeyValueStore;
        const lock = yield* DistributedLock;

        yield* kv.set("dead-before-snap", "stale", 1_000);
        yield* TestClock.adjust("2 seconds"); // dead-before-snap is now expired before capture

        yield* kv.set("buff", "speed", 5_000);
        const lease = yield* lock.acquire("quest:tc", 5_000);

        const snap = yield* testClockCache.captureSnapshot();

        // Advance TestClock monotonically past original 5s TTL
        yield* TestClock.adjust("6 seconds");
        expect(yield* kv.get("buff")).toBeNull();

        // Restore under monotonic TestClock=8s -> buff & lock lease retain full ~5s remaining TTL!
        yield* testClockCache.restoreSnapshot(snap);
        expect(yield* kv.get("buff")).toBe("speed");
        expect(yield* kv.ttl("buff")).toBe(5_000);
        expect(yield* kv.get("dead-before-snap")).toBeNull();
        expect(yield* lock.renew("quest:tc", lease.token, 5_000)).toBe(true);
        expect(yield* lock.release("quest:tc", lease.token)).toBe(true);
      }).pipe(Effect.provide(Layer.merge(testClockCache.layer, TestClock.layer()))),
    );

    // 2. Explicit nowMs clock rewind: branch isolation + never resurrecting pre-capture expired keys
    let nowMs = 1_000;
    const cache = createMemoryCache({ nowMs: () => nowMs });

    await Effect.runPromise(
      Effect.gen(function* () {
        const kv = yield* KeyValueStore;
        const lock = yield* DistributedLock;
        const lb = yield* LeaderboardStore;

        // Already-expired key before capture at T=1000ms
        yield* kv.set("expired-early", "ghost", 500);
        nowMs = 1_600;

        // Checkpoint at T=1600ms
        yield* kv.set("coins", "100");
        yield* kv.set("buff", "speed", 5_000);
        const lock10 = yield* lock.acquire("quest:1", 5_000);
        yield* lb.zadd("lb", "p1", 100);
        const snap10 = yield* cache.captureSnapshot();

        // Branch A advances to T=7600ms: expires buff & lock10, mutates KV & LB
        nowMs = 7_600;
        expect(yield* kv.get("buff")).toBeNull();
        yield* kv.set("coins", "999");
        yield* kv.set("branchAOnly", "yes");
        yield* lb.zadd("lb", "p1", 500);
        yield* lb.zadd("lb", "p2", 300);
        const lockA = yield* lock.acquire("quest:1", 5_000);
        expect(lockA.token).not.toBe(lock10.token);

        // Rewind to T=1000ms (even earlier than capture) -> dead-before-snap stays dead, buff keeps 5000ms TTL!
        nowMs = 1_000;
        yield* cache.restoreSnapshot(snap10);

        expect(yield* kv.get("expired-early")).toBeNull();
        expect(yield* kv.get("coins")).toBe("100");
        expect(yield* kv.get("buff")).toBe("speed");
        expect(yield* kv.ttl("buff")).toBe(5_000);
        expect(yield* kv.get("branchAOnly")).toBeNull();
        expect(yield* lb.zrevrange("lb", 0, -1)).toEqual([{ member: "p1", score: 100, rank: 1 }]);

        // lock10 is still held in restored snapshot; stale Branch A token cannot touch it!
        expect(yield* lock.release("quest:1", lockA.token)).toBe(false);
        expect(yield* lock.release("quest:1", lock10.token)).toBe(true);

        // Mutating Branch B does not corrupt snap10 when restored a second time
        yield* kv.set("coins", "250");
        yield* cache.restoreSnapshot(snap10);
        expect(yield* kv.get("coins")).toBe("100");
      }).pipe(Effect.provide(cache.layer)),
    );
  });

  test("redisCacheLayer delegates cleanly via @takten/server Redis.Redis without leaking Redis internals", async () => {
    let nowMs = 1_700_000_000_000;
    const { layer: memRedisLayer } = inMemoryRedisLayer({ nowMs: () => nowMs });
    const fullLayer = redisCacheLayer.pipe(Layer.provide(memRedisLayer));

    await Effect.runPromise(
      Effect.gen(function* () {
        const kv = yield* KeyValueStore;
        const lock = yield* DistributedLock;
        const lb = yield* LeaderboardStore;

        yield* kv.set("k1", "10", 5_000);
        expect(yield* kv.incr("k1", 5)).toBe(15);
        expect(yield* kv.ttl("k1")).toBe(5_000);
        nowMs += 6_000;
        expect(yield* kv.get("k1")).toBeNull();
        expect(yield* kv.ttl("k1")).toBeNull();

        const l1 = yield* lock.acquire("l:1", 3_000);
        expect(yield* lock.release("l:1", "wrong")).toBe(false);
        expect(yield* lock.renew("l:1", l1.token, 4_000)).toBe(true);
        expect(yield* lock.release("l:1", l1.token)).toBe(true);

        yield* lb.zadd("lb:r", "a", 10);
        yield* lb.zadd("lb:r", "b", 30);
        expect(yield* lb.zrevrange("lb:r", 0, -1)).toEqual([
          { member: "b", score: 30, rank: 1 },
          { member: "a", score: 10, rank: 2 },
        ]);
        expect(yield* lb.zrank("lb:r", "a")).toBe(0);
        expect(yield* lb.zrem("lb:r", "a")).toBe(true);
        expect(yield* lb.zscore("lb:r", "a")).toBeNull();
      }).pipe(Effect.provide(fullLayer)),
    );
  });
});
