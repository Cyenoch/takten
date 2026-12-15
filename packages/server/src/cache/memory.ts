import { Clock, Effect, Layer } from "effect";

import {
  CacheError,
  DistributedLock,
  type DistributedLockService,
  KeyValueStore,
  type KeyValueStoreService,
  type LeaderboardEntry,
  LeaderboardStore,
  type LeaderboardStoreService,
  LockBusyError,
  type LockLease,
  type ZAddMode,
  assertFiniteScore,
  assertNonEmptyCacheString,
  assertPositiveTtlMs,
  assertSafeInteger,
} from "./contracts";

interface MemoryKvEntry {
  readonly value: string;
  readonly expiresAtMs: number | undefined;
}

interface MemoryLockEntry {
  readonly token: string;
  readonly expiresAtMs: number;
}

interface MemoryKvSnapshotEntry {
  readonly value: string;
  readonly remainingTtlMs: number | undefined;
}

interface MemoryLockSnapshotEntry {
  readonly token: string;
  readonly remainingTtlMs: number;
}

export interface MemoryCacheSnapshot {
  readonly kv: ReadonlyMap<string, MemoryKvSnapshotEntry>;
  readonly locks: ReadonlyMap<string, MemoryLockSnapshotEntry>;
  readonly leaderboards: ReadonlyMap<string, ReadonlyMap<string, number>>;
}

export interface MemoryCacheInspectView {
  readonly kv: Readonly<Record<string, { readonly value: string; readonly expiresAtMs?: number }>>;
  readonly locks: Readonly<
    Record<string, { readonly token: string; readonly expiresAtMs: number }>
  >;
  readonly leaderboards: Readonly<Record<string, ReadonlyArray<LeaderboardEntry>>>;
}

export interface MemoryCacheOptions {
  /** Optional deterministic clock override; defaults to Effect's `Clock.currentTimeMillis` (works with `TestClock`). */
  readonly nowMs?: () => number;
}

export interface MemoryCacheHandle {
  readonly layer: Layer.Layer<KeyValueStore | DistributedLock | LeaderboardStore>;
  readonly kv: KeyValueStoreService;
  readonly lock: DistributedLockService;
  readonly leaderboard: LeaderboardStoreService;
  readonly captureSnapshot: () => Effect.Effect<MemoryCacheSnapshot>;
  readonly restoreSnapshot: (snapshot: MemoryCacheSnapshot) => Effect.Effect<void>;
  readonly inspect: () => MemoryCacheInspectView;
}

const CANONICAL_INT_RE = /^-?\d+$/;

function sortLeaderboardDesc(members: ReadonlyMap<string, number>): Array<[string, number]> {
  return Array.from(members.entries()).sort((a, b) =>
    b[1] !== a[1] ? b[1] - a[1] : b[0] < a[0] ? -1 : b[0] > a[0] ? 1 : 0,
  );
}

function sortLeaderboardAsc(members: ReadonlyMap<string, number>): Array<[string, number]> {
  return Array.from(members.entries()).sort((a, b) =>
    a[1] !== b[1] ? a[1] - b[1] : a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0,
  );
}

export function createMemoryCache(options: MemoryCacheOptions = {}): MemoryCacheHandle {
  let kvMap = new Map<string, MemoryKvEntry>();
  let lockMap = new Map<string, MemoryLockEntry>();
  let lbMap = new Map<string, Map<string, number>>();
  let nextLockTokenSeq = 1;

  const readNowMs: Effect.Effect<number> = options.nowMs
    ? Effect.sync(options.nowMs)
    : Clock.currentTimeMillis;

  const purgeKvIfExpired = (key: string, now: number): MemoryKvEntry | undefined => {
    const entry = kvMap.get(key);
    if (entry === undefined) return undefined;
    if (entry.expiresAtMs !== undefined && now >= entry.expiresAtMs) {
      kvMap.delete(key);
      return undefined;
    }
    return entry;
  };

  const purgeLockIfExpired = (key: string, now: number): MemoryLockEntry | undefined => {
    const entry = lockMap.get(key);
    if (entry === undefined) return undefined;
    if (now >= entry.expiresAtMs) {
      lockMap.delete(key);
      return undefined;
    }
    return entry;
  };

  const kv: KeyValueStoreService = {
    get: Effect.fn("MemoryKeyValueStore.get")(function* (key: string) {
      yield* assertNonEmptyCacheString(key, "kv.get", "key");
      const now = yield* readNowMs;
      return purgeKvIfExpired(key, now)?.value ?? null;
    }),

    set: Effect.fn("MemoryKeyValueStore.set")(function* (
      key: string,
      value: string,
      ttlMs?: number,
    ) {
      yield* assertNonEmptyCacheString(key, "kv.set", "key");
      const validTtl =
        ttlMs !== undefined ? yield* assertPositiveTtlMs(ttlMs, "kv.set") : undefined;
      const now = yield* readNowMs;
      kvMap.set(key, {
        value,
        expiresAtMs: validTtl !== undefined ? now + validTtl : undefined,
      });
    }),

    del: Effect.fn("MemoryKeyValueStore.del")(function* (key: string) {
      yield* assertNonEmptyCacheString(key, "kv.del", "key");
      const now = yield* readNowMs;
      if (purgeKvIfExpired(key, now) === undefined) {
        return false;
      }
      return kvMap.delete(key);
    }),

    incr: Effect.fn("MemoryKeyValueStore.incr")(function* (key: string, delta = 1) {
      yield* assertNonEmptyCacheString(key, "kv.incr", "key");
      yield* assertSafeInteger(delta, "kv.incr", "delta");
      const now = yield* readNowMs;
      const cur = purgeKvIfExpired(key, now);
      let base = 0;
      if (cur !== undefined) {
        const trimmed = cur.value.trim();
        if (!CANONICAL_INT_RE.test(trimmed)) {
          return yield* new CacheError({
            operation: "kv.incr",
            detail: `Value for key "${key}" is not a safe integer`,
          });
        }
        base = Number(trimmed);
        if (!Number.isSafeInteger(base)) {
          return yield* new CacheError({
            operation: "kv.incr",
            detail: `Value for key "${key}" exceeds safe integer range`,
          });
        }
      }
      const next = base + delta;
      if (!Number.isSafeInteger(next)) {
        return yield* new CacheError({
          operation: "kv.incr",
          detail: `Incremented value for key "${key}" overflows safe integer range`,
        });
      }
      kvMap.set(key, {
        value: String(next),
        expiresAtMs: cur?.expiresAtMs,
      });
      return next;
    }),

    ttl: Effect.fn("MemoryKeyValueStore.ttl")(function* (key: string) {
      yield* assertNonEmptyCacheString(key, "kv.ttl", "key");
      const now = yield* readNowMs;
      const cur = purgeKvIfExpired(key, now);
      if (cur === undefined) return null;
      if (cur.expiresAtMs === undefined) return -1;
      return Math.max(0, cur.expiresAtMs - now);
    }),
  };

  const lock: DistributedLockService = {
    acquire: Effect.fn("MemoryDistributedLock.acquire")(function* (key: string, ttlMs: number) {
      yield* assertNonEmptyCacheString(key, "lock.acquire", "key");
      const validTtl = yield* assertPositiveTtlMs(ttlMs, "lock.acquire");
      const now = yield* readNowMs;
      const existing = purgeLockIfExpired(key, now);
      if (existing !== undefined) {
        return yield* new LockBusyError({ key });
      }
      const token = `mem_lock_${nextLockTokenSeq++}`;
      const expiresAtMs = now + validTtl;
      lockMap.set(key, { token, expiresAtMs });
      const lease: LockLease = { key, token, expiresAtMs };
      return lease;
    }),

    renew: Effect.fn("MemoryDistributedLock.renew")(function* (
      key: string,
      token: string,
      ttlMs: number,
    ) {
      yield* assertNonEmptyCacheString(key, "lock.renew", "key");
      yield* assertNonEmptyCacheString(token, "lock.renew", "token");
      const validTtl = yield* assertPositiveTtlMs(ttlMs, "lock.renew");
      const now = yield* readNowMs;
      const existing = purgeLockIfExpired(key, now);
      if (existing === undefined || existing.token !== token) {
        return false;
      }
      lockMap.set(key, { token, expiresAtMs: now + validTtl });
      return true;
    }),

    release: Effect.fn("MemoryDistributedLock.release")(function* (key: string, token: string) {
      yield* assertNonEmptyCacheString(key, "lock.release", "key");
      yield* assertNonEmptyCacheString(token, "lock.release", "token");
      const now = yield* readNowMs;
      const existing = purgeLockIfExpired(key, now);
      if (existing === undefined || existing.token !== token) {
        return false;
      }
      return lockMap.delete(key);
    }),

    withLease: <A, E, R>(key: string, ttlMs: number, effect: Effect.Effect<A, E, R>) =>
      Effect.acquireUseRelease(
        lock.acquire(key, ttlMs),
        () => effect,
        (lease) => Effect.ignore(lock.release(lease.key, lease.token)),
      ),
  };

  const leaderboard: LeaderboardStoreService = {
    zadd: Effect.fn("MemoryLeaderboardStore.zadd")(function* (
      key: string,
      member: string,
      score: number,
      opts?: { readonly mode?: ZAddMode },
    ) {
      yield* assertNonEmptyCacheString(key, "leaderboard.zadd", "key");
      yield* assertNonEmptyCacheString(member, "leaderboard.zadd", "member");
      yield* assertFiniteScore(score, "leaderboard.zadd");
      let set = lbMap.get(key);
      if (!set) {
        set = new Map();
        lbMap.set(key, set);
      }
      const prev = set.get(member);
      if (prev === undefined) {
        set.set(member, score);
        return true;
      }
      const mode = opts?.mode ?? "replace";
      if (mode === "gt" && !(score > prev)) return false;
      if (mode === "lt" && !(score < prev)) return false;
      set.set(member, score);
      return false;
    }),

    zscore: Effect.fn("MemoryLeaderboardStore.zscore")(function* (key: string, member: string) {
      yield* assertNonEmptyCacheString(key, "leaderboard.zscore", "key");
      yield* assertNonEmptyCacheString(member, "leaderboard.zscore", "member");
      return lbMap.get(key)?.get(member) ?? null;
    }),

    zrevrange: Effect.fn("MemoryLeaderboardStore.zrevrange")(function* (
      key: string,
      start: number,
      stop: number,
    ) {
      yield* assertNonEmptyCacheString(key, "leaderboard.zrevrange", "key");
      yield* assertSafeInteger(start, "leaderboard.zrevrange", "start");
      yield* assertSafeInteger(stop, "leaderboard.zrevrange", "stop");
      const set = lbMap.get(key);
      if (!set || set.size === 0) return [];
      const sorted = sortLeaderboardDesc(set);
      const len = sorted.length;
      const resolvedStart = Math.max(0, start < 0 ? len + start : start);
      const resolvedStop = stop < 0 ? len + stop : stop;
      if (resolvedStart >= len || resolvedStop < resolvedStart) return [];
      const endExclusive = Math.min(len, resolvedStop + 1);
      const out: Array<LeaderboardEntry> = [];
      for (let i = resolvedStart; i < endExclusive; i += 1) {
        const [member, score] = sorted[i]!;
        out.push({ member, score, rank: i + 1 });
      }
      return out;
    }),

    zrank: Effect.fn("MemoryLeaderboardStore.zrank")(function* (
      key: string,
      member: string,
      opts?: { readonly descending?: boolean },
    ) {
      yield* assertNonEmptyCacheString(key, "leaderboard.zrank", "key");
      yield* assertNonEmptyCacheString(member, "leaderboard.zrank", "member");
      const set = lbMap.get(key);
      if (!set || !set.has(member)) return null;
      const sorted = opts?.descending ? sortLeaderboardDesc(set) : sortLeaderboardAsc(set);
      const idx = sorted.findIndex(([m]) => m === member);
      return idx === -1 ? null : idx;
    }),

    zrem: Effect.fn("MemoryLeaderboardStore.zrem")(function* (key: string, member: string) {
      yield* assertNonEmptyCacheString(key, "leaderboard.zrem", "key");
      yield* assertNonEmptyCacheString(member, "leaderboard.zrem", "member");
      const set = lbMap.get(key);
      if (!set) return false;
      const deleted = set.delete(member);
      if (set.size === 0) lbMap.delete(key);
      return deleted;
    }),
  };

  const captureSnapshot = (): Effect.Effect<MemoryCacheSnapshot> =>
    Effect.map(readNowMs, (now) => {
      const kvSnap = new Map<string, MemoryKvSnapshotEntry>();
      for (const [k, entry] of kvMap) {
        if (entry.expiresAtMs !== undefined && now >= entry.expiresAtMs) {
          kvMap.delete(k);
          continue;
        }
        kvSnap.set(k, {
          value: entry.value,
          remainingTtlMs: entry.expiresAtMs !== undefined ? entry.expiresAtMs - now : undefined,
        });
      }

      const lockSnap = new Map<string, MemoryLockSnapshotEntry>();
      for (const [k, entry] of lockMap) {
        if (now >= entry.expiresAtMs) {
          lockMap.delete(k);
          continue;
        }
        lockSnap.set(k, {
          token: entry.token,
          remainingTtlMs: entry.expiresAtMs - now,
        });
      }

      const leaderboards = new Map<string, ReadonlyMap<string, number>>();
      for (const [k, members] of lbMap) {
        leaderboards.set(k, new Map(members));
      }

      return {
        kv: kvSnap,
        locks: lockSnap,
        leaderboards,
      };
    });

  const restoreSnapshot = (snapshot: MemoryCacheSnapshot): Effect.Effect<void> =>
    Effect.map(readNowMs, (now) => {
      const nextKv = new Map<string, MemoryKvEntry>();
      for (const [k, entry] of snapshot.kv) {
        nextKv.set(k, {
          value: entry.value,
          expiresAtMs: entry.remainingTtlMs !== undefined ? now + entry.remainingTtlMs : undefined,
        });
      }
      kvMap = nextKv;

      const nextLocks = new Map<string, MemoryLockEntry>();
      for (const [k, entry] of snapshot.locks) {
        nextLocks.set(k, {
          token: entry.token,
          expiresAtMs: now + entry.remainingTtlMs,
        });
      }
      lockMap = nextLocks;

      const nextLb = new Map<string, Map<string, number>>();
      for (const [k, members] of snapshot.leaderboards) {
        nextLb.set(k, new Map(members));
      }
      lbMap = nextLb;
    });

  const inspect = (): MemoryCacheInspectView => {
    const kvObj: Record<string, { readonly value: string; readonly expiresAtMs?: number }> = {};
    for (const [k, v] of kvMap) {
      kvObj[k] = {
        value: v.value,
        ...(v.expiresAtMs !== undefined && { expiresAtMs: v.expiresAtMs }),
      };
    }
    const locksObj: Record<string, { readonly token: string; readonly expiresAtMs: number }> = {};
    for (const [k, v] of lockMap) {
      locksObj[k] = { token: v.token, expiresAtMs: v.expiresAtMs };
    }
    const lbObj: Record<string, ReadonlyArray<LeaderboardEntry>> = {};
    for (const [k, members] of lbMap) {
      lbObj[k] = sortLeaderboardDesc(members).map(([member, score], idx) => ({
        member,
        score,
        rank: idx + 1,
      }));
    }
    return { kv: kvObj, locks: locksObj, leaderboards: lbObj };
  };

  const layer = Layer.mergeAll(
    Layer.succeed(KeyValueStore, kv),
    Layer.succeed(DistributedLock, lock),
    Layer.succeed(LeaderboardStore, leaderboard),
  );

  return {
    layer,
    kv,
    lock,
    leaderboard,
    captureSnapshot,
    restoreSnapshot,
    inspect,
  };
}

export const memoryCacheLayer = (
  options: MemoryCacheOptions = {},
): Layer.Layer<KeyValueStore | DistributedLock | LeaderboardStore> =>
  createMemoryCache(options).layer;
