import { CryptoHasher } from "bun";
import { randomBytes } from "node:crypto";
import { BunRedis } from "@effect/platform-bun";
import {
  Deferred,
  type Duration,
  Effect,
  Exit,
  Layer,
  Queue,
  Redacted,
  Schedule,
  Schema,
  Scope,
} from "effect";
import { Redis } from "effect/persistence";

export interface TaktenRedisConfig {
  readonly url?: Redacted.Redacted<string> | string;
  readonly password?: Redacted.Redacted<string>;
  readonly maxConnections?: number;
  readonly minConnections?: number;
  readonly idleTimeout?: number;
  readonly acquireTimeout?: Duration.Input;
}

export function taktenBunRedisLayer(
  config: TaktenRedisConfig = {},
): Layer.Layer<Redis.Redis | BunRedis.BunRedis, Redis.RedisError> {
  const url =
    config.url === undefined
      ? undefined
      : Redacted.isRedacted(config.url)
        ? Redacted.value(config.url)
        : config.url;
  const password = config.password === undefined ? undefined : Redacted.value(config.password);

  return BunRedis.layer({
    ...(url !== undefined && { url }),
    ...(password !== undefined && { password }),
    ...(config.maxConnections !== undefined && { maxConnections: config.maxConnections }),
    ...(config.minConnections !== undefined && { minConnections: config.minConnections }),
    ...(config.idleTimeout !== undefined && { idleTimeout: config.idleTimeout }),
    ...(config.acquireTimeout !== undefined && { acquireTimeout: config.acquireTimeout }),
  });
}

// ============================================================================
// Atomic Lua Scripts (shared by real Redis & in-memory test evaluator)
// ============================================================================

export const RELEASE_LOCK_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`.trim();

export const RENEW_LOCK_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("PEXPIRE", KEYS[1], tonumber(ARGV[2]))
end
return 0
`.trim();

export const RATE_LIMIT_WINDOW_LUA = `
local current = redis.call("INCR", KEYS[1])
if current == 1 then
  redis.call("PEXPIRE", KEYS[1], tonumber(ARGV[1]))
end
local ttl = redis.call("PTTL", KEYS[1])
if ttl < 0 then
  redis.call("PEXPIRE", KEYS[1], tonumber(ARGV[1]))
  ttl = tonumber(ARGV[1])
end
return { current, ttl }
`.trim();

export const releaseLockScript = Redis.script((key: string, token: string) => [key, token], {
  lua: RELEASE_LOCK_LUA,
  numberOfKeys: 1,
}).withReturnType<number>();

export const renewLockScript = Redis.script(
  (key: string, token: string, ttlMs: number) => [key, token, String(ttlMs)],
  { lua: RENEW_LOCK_LUA, numberOfKeys: 1 },
).withReturnType<number>();

const rateLimitWindowScript = Redis.script(
  (key: string, windowMs: number) => [key, String(windowMs)],
  { lua: RATE_LIMIT_WINDOW_LUA, numberOfKeys: 1 },
).withReturnType<readonly [number, number]>();

// ============================================================================
// Typed Cache Helpers
// ============================================================================

export const redisCacheGet = <S extends Schema.Top>(
  key: string,
  schema: S,
): Effect.Effect<S["Type"] | undefined, Redis.RedisError, Redis.Redis | S["DecodingServices"]> =>
  Effect.gen(function* () {
    const redis = yield* Redis.Redis;
    const raw = yield* redis.send<string | null>("GET", key);
    if (raw === null || raw === undefined) {
      return undefined;
    }
    const parsedExit = yield* Effect.exit(
      Effect.try({
        try: () => JSON.parse(raw),
        catch: (err) => err,
      }),
    );
    if (!Exit.isSuccess(parsedExit)) {
      return undefined;
    }
    const decodedExit = yield* Effect.exit(Schema.decodeUnknownEffect(schema)(parsedExit.value));
    return Exit.isSuccess(decodedExit) ? decodedExit.value : undefined;
  });

export const redisCacheSet = <S extends Schema.Top>(
  key: string,
  schema: S,
  value: S["Type"],
  ttlMs: number,
): Effect.Effect<void, Redis.RedisError, Redis.Redis | S["EncodingServices"]> =>
  Effect.gen(function* () {
    const redis = yield* Redis.Redis;
    const encoded = yield* Schema.encodeEffect(schema)(value).pipe(
      Effect.mapError((cause) => new Redis.RedisError({ cause })),
    );
    yield* redis.send(
      "SET",
      key,
      JSON.stringify(encoded),
      "PX",
      String(Math.max(1, Math.trunc(ttlMs))),
    );
  });

export const redisCacheDelete = (
  key: string,
): Effect.Effect<number, Redis.RedisError, Redis.Redis> =>
  Effect.gen(function* () {
    const redis = yield* Redis.Redis;
    const count = yield* redis.send<number>("DEL", key);
    return Number(count ?? 0);
  });

// ============================================================================
// Leaderboard (Sorted Set) Helpers
// ============================================================================

export type LeaderboardOrdering = "higher_is_better" | "lower_is_better";

export interface LeaderboardEntry {
  readonly member: string;
  readonly score: number;
  /** 1-based rank (`1` = top). */
  readonly rank: number;
}

export const leaderboardSubmitScore = (input: {
  readonly key: string;
  readonly member: string;
  readonly score: number;
  readonly ordering?: LeaderboardOrdering;
  readonly keepBestOnly?: boolean;
}): Effect.Effect<void, Redis.RedisError, Redis.Redis> =>
  Effect.gen(function* () {
    if (!Number.isFinite(input.score)) {
      return yield* new Redis.RedisError({
        cause: new Error("Leaderboard score must be a finite number"),
      });
    }
    const redis = yield* Redis.Redis;
    const ordering = input.ordering ?? "higher_is_better";
    if (input.keepBestOnly !== false) {
      const flag = ordering === "higher_is_better" ? "GT" : "LT";
      yield* redis.send("ZADD", input.key, flag, String(input.score), input.member);
    } else {
      yield* redis.send("ZADD", input.key, String(input.score), input.member);
    }
  });

export function parseLeaderboardReply(
  raw: unknown,
  startRank = 1,
): ReadonlyArray<LeaderboardEntry> {
  const out: Array<LeaderboardEntry> = [];
  if (!Array.isArray(raw)) return out;
  // Handle both flat `[member, score, ...]` and nested `[[member, score], ...]` RESP2/RESP3 replies
  if (raw.length > 0 && Array.isArray(raw[0])) {
    for (let i = 0; i < raw.length; i += 1) {
      const pair = raw[i] as unknown as readonly [string, string | number];
      out.push({
        member: String(pair[0]),
        score: Number(pair[1]),
        rank: startRank + i,
      });
    }
  } else {
    for (let i = 0; i + 1 < raw.length; i += 2) {
      out.push({
        member: String(raw[i]),
        score: Number(raw[i + 1]),
        rank: startRank + out.length,
      });
    }
  }
  return out;
}

export const leaderboardTopN = (input: {
  readonly key: string;
  readonly limit: number;
  readonly ordering?: LeaderboardOrdering;
}): Effect.Effect<ReadonlyArray<LeaderboardEntry>, Redis.RedisError, Redis.Redis> =>
  Effect.gen(function* () {
    if (input.limit <= 0) return [];
    const redis = yield* Redis.Redis;
    const ordering = input.ordering ?? "higher_is_better";
    const cmd = ordering === "higher_is_better" ? "ZREVRANGE" : "ZRANGE";
    const raw = yield* redis.send<ReadonlyArray<string>>(
      cmd,
      input.key,
      "0",
      String(input.limit - 1),
      "WITHSCORES",
    );
    return parseLeaderboardReply(raw, 1);
  });

export const leaderboardPlayerStanding = (input: {
  readonly key: string;
  readonly member: string;
  readonly ordering?: LeaderboardOrdering;
}): Effect.Effect<LeaderboardEntry | undefined, Redis.RedisError, Redis.Redis> =>
  Effect.gen(function* () {
    const redis = yield* Redis.Redis;
    const ordering = input.ordering ?? "higher_is_better";
    const rawScore = yield* redis.send<string | number | null>("ZSCORE", input.key, input.member);
    if (rawScore === null || rawScore === undefined) {
      return undefined;
    }
    const rankCmd = ordering === "higher_is_better" ? "ZREVRANK" : "ZRANK";
    const rawRank = yield* redis.send<number | null>(rankCmd, input.key, input.member);
    if (rawRank === null || rawRank === undefined) {
      return undefined;
    }
    return {
      member: input.member,
      score: Number(rawScore),
      rank: Number(rawRank) + 1,
    };
  });

// ============================================================================
// Fixed-Window Rate Limiter & Distributed Lock
// ============================================================================

export interface RateLimitCheckResult {
  readonly allowed: boolean;
  readonly currentCount: number;
  readonly retryAfterMs: number;
}

export const checkRedisRateLimit = (input: {
  readonly key: string;
  readonly maxRequests: number;
  readonly windowMs: number;
}): Effect.Effect<RateLimitCheckResult, Redis.RedisError, Redis.Redis> =>
  Effect.gen(function* () {
    const redis = yield* Redis.Redis;
    const [countRaw, ttlRaw] = yield* redis.eval(rateLimitWindowScript)(
      input.key,
      Math.max(1, Math.trunc(input.windowMs)),
    );
    const currentCount = Number(countRaw);
    const ttlMs = Math.max(1, Number(ttlRaw));
    return {
      allowed: currentCount <= input.maxRequests,
      currentCount,
      retryAfterMs: currentCount <= input.maxRequests ? 0 : ttlMs,
    };
  });

export class RedisLockNotAcquiredError extends Schema.TaggedError<RedisLockNotAcquiredError>()(
  "RedisLockNotAcquiredError",
  {
    key: Schema.String,
  },
) {
  override get message(): string {
    return `[server/redis] distributed lock "${this.key}" is already held`;
  }
}

export interface RedisLockHandle {
  readonly key: string;
  readonly token: string;
  readonly renew: (ttlMs: number) => Effect.Effect<boolean, Redis.RedisError>;
  readonly release: Effect.Effect<boolean, Redis.RedisError>;
}

export const acquireRedisLock = (input: {
  readonly key: string;
  readonly ttlMs: number;
  readonly token?: string;
}): Effect.Effect<RedisLockHandle, RedisLockNotAcquiredError | Redis.RedisError, Redis.Redis> =>
  Effect.gen(function* () {
    const redis = yield* Redis.Redis;
    const token = input.token ?? randomBytes(16).toString("hex");
    const res = yield* redis.send<string | null>(
      "SET",
      input.key,
      token,
      "NX",
      "PX",
      String(Math.max(1, Math.trunc(input.ttlMs))),
    );
    if (res !== "OK") {
      return yield* new RedisLockNotAcquiredError({ key: input.key });
    }
    return {
      key: input.key,
      token,
      renew: (nextTtlMs) =>
        Effect.map(
          redis.eval(renewLockScript)(input.key, token, Math.max(1, Math.trunc(nextTtlMs))),
          (n) => Number(n) === 1,
        ),
      release: Effect.map(redis.eval(releaseLockScript)(input.key, token), (n) => Number(n) === 1),
    };
  });

export const withRedisLock = <A, E, R>(
  input: { readonly key: string; readonly ttlMs: number },
  effect: (lock: RedisLockHandle) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | RedisLockNotAcquiredError | Redis.RedisError, R | Redis.Redis> =>
  Effect.acquireUseRelease(acquireRedisLock(input), effect, (lock) => Effect.ignore(lock.release));

// ============================================================================
// Resilient Reconnecting PubSub Subscriber (compensating BunRedis non-reconnect)
// ============================================================================

export const subscribeRedisResilient = (options: {
  readonly channel: string;
  readonly onMessage: (msg: Redis.RedisMessage) => Effect.Effect<void>;
  readonly onReconnectGap?: () => Effect.Effect<void>;
  readonly retrySchedule?: Schedule.Schedule<any, unknown>;
}): Effect.Effect<void, never, Redis.Redis | Scope.Scope> =>
  Effect.gen(function* () {
    const redis = yield* Redis.Redis;
    let firstConnect = true;

    const singleLoop = Effect.scoped(
      Effect.gen(function* () {
        const dequeue = yield* redis.subscribe(options.channel);
        if (!firstConnect && options.onReconnectGap !== undefined) {
          yield* Effect.ignore(options.onReconnectGap());
        }
        firstConnect = false;
        while (true) {
          const msg = yield* Queue.take(dequeue);
          yield* Effect.ignore(options.onMessage(msg));
        }
      }),
    );

    const schedule =
      options.retrySchedule ??
      Schedule.min([Schedule.exponential("100 millis", 2), Schedule.spaced("2 seconds")]);

    yield* singleLoop.pipe(Effect.retry(schedule), Effect.ignore, Effect.forkScoped);
  });

// ============================================================================
// Deterministic In-Memory Redis Layer (for fast unit & Lua-equivalent testing)
// ============================================================================

export interface InMemoryRedisState {
  readonly nowMs: () => number;
  readonly strings: Map<string, { value: string; expiresAtMs?: number }>;
  readonly hashes: Map<string, { fields: Map<string, string>; expiresAtMs?: number }>;
  readonly zsets: Map<string, { members: Map<string, number>; expiresAtMs?: number }>;
  readonly subscribers: Map<string, Set<(msg: Redis.RedisMessage) => void>>;
  readonly scriptsBySha: Map<string, string>;
}

export type InMemoryLuaEvaluator = (
  lua: string,
  state: InMemoryRedisState,
  keys: ReadonlyArray<string>,
  argv: ReadonlyArray<string>,
) => unknown;

export interface InMemoryRedisOptions {
  readonly nowMs?: () => number;
  readonly customLuaEvaluator?: InMemoryLuaEvaluator;
}

export function createInMemoryRedisState(nowMs: () => number = Date.now): InMemoryRedisState {
  return {
    nowMs,
    strings: new Map(),
    hashes: new Map(),
    zsets: new Map(),
    subscribers: new Map(),
    scriptsBySha: new Map(),
  };
}

function purgeIfExpired(state: InMemoryRedisState, key: string): void {
  const now = state.nowMs();
  const s = state.strings.get(key);
  if (s?.expiresAtMs !== undefined && now >= s.expiresAtMs) {
    state.strings.delete(key);
  }
  const h = state.hashes.get(key);
  if (h?.expiresAtMs !== undefined && now >= h.expiresAtMs) {
    state.hashes.delete(key);
  }
  const z = state.zsets.get(key);
  if (z?.expiresAtMs !== undefined && now >= z.expiresAtMs) {
    state.zsets.delete(key);
  }
}

export function executeInMemoryRedisCommand(
  state: InMemoryRedisState,
  command: string,
  args: ReadonlyArray<string>,
  customLua?: InMemoryLuaEvaluator,
): unknown {
  const cmd = command.toUpperCase();
  const now = state.nowMs();

  switch (cmd) {
    case "PING":
      return "PONG";

    case "GET": {
      const key = args[0]!;
      purgeIfExpired(state, key);
      return state.strings.get(key)?.value ?? null;
    }

    case "SET": {
      const key = args[0]!;
      const value = args[1]!;
      purgeIfExpired(state, key);
      let nx = false;
      let xx = false;
      let ttlMs: number | undefined;
      for (let i = 2; i < args.length; i += 1) {
        const flag = args[i]!.toUpperCase();
        if (flag === "NX") nx = true;
        else if (flag === "XX") xx = true;
        else if (flag === "PX") {
          ttlMs = Number(args[++i]);
        } else if (flag === "EX") {
          ttlMs = Number(args[++i]) * 1_000;
        }
      }
      const exists = state.strings.has(key) || state.hashes.has(key) || state.zsets.has(key);
      if (nx && exists) return null;
      if (xx && !exists) return null;
      state.hashes.delete(key);
      state.zsets.delete(key);
      state.strings.set(key, {
        value,
        ...(ttlMs !== undefined && { expiresAtMs: now + ttlMs }),
      });
      return "OK";
    }

    case "EXISTS": {
      let count = 0;
      for (const k of args) {
        purgeIfExpired(state, k);
        if (state.strings.has(k) || state.hashes.has(k) || state.zsets.has(k)) {
          count += 1;
        }
      }
      return count;
    }

    case "DEL": {
      let deleted = 0;
      for (const k of args) {
        purgeIfExpired(state, k);
        if (state.strings.delete(k) || state.hashes.delete(k) || state.zsets.delete(k)) {
          deleted += 1;
        }
      }
      return deleted;
    }

    case "INCR":
    case "INCRBY": {
      const key = args[0]!;
      const delta = cmd === "INCR" ? 1 : Number(args[1]);
      if (!Number.isSafeInteger(delta)) {
        throw new Error("ERR value is not an integer or out of range");
      }
      purgeIfExpired(state, key);
      const cur = state.strings.get(key);
      const curVal = cur ? Number(cur.value) : 0;
      if (cur && (!Number.isSafeInteger(curVal) || !/^-?\d+$/.test(cur.value.trim()))) {
        throw new Error("ERR value is not an integer or out of range");
      }
      const next = curVal + delta;
      if (!Number.isSafeInteger(next)) {
        throw new Error("ERR increment or decrement would overflow");
      }
      state.strings.set(key, {
        value: String(next),
        ...(cur?.expiresAtMs !== undefined && { expiresAtMs: cur.expiresAtMs }),
      });
      return next;
    }

    case "PEXPIRE": {
      const key = args[0]!;
      const ttlMs = Number(args[1]);
      purgeIfExpired(state, key);
      const s = state.strings.get(key);
      if (s) {
        s.expiresAtMs = now + ttlMs;
        return 1;
      }
      const h = state.hashes.get(key);
      if (h) {
        h.expiresAtMs = now + ttlMs;
        return 1;
      }
      const z = state.zsets.get(key);
      if (z) {
        z.expiresAtMs = now + ttlMs;
        return 1;
      }
      return 0;
    }

    case "PTTL": {
      const key = args[0]!;
      purgeIfExpired(state, key);
      const entry = state.strings.get(key) ?? state.hashes.get(key) ?? state.zsets.get(key);
      if (!entry) return -2;
      if (entry.expiresAtMs === undefined) return -1;
      return Math.max(0, entry.expiresAtMs - now);
    }

    case "HSET": {
      const key = args[0]!;
      purgeIfExpired(state, key);
      let h = state.hashes.get(key);
      if (!h) {
        h = { fields: new Map() };
        state.hashes.set(key, h);
      }
      let added = 0;
      for (let i = 1; i + 1 < args.length; i += 2) {
        if (!h.fields.has(args[i]!)) added += 1;
        h.fields.set(args[i]!, args[i + 1]!);
      }
      return added;
    }

    case "HGET": {
      const key = args[0]!;
      purgeIfExpired(state, key);
      return state.hashes.get(key)?.fields.get(args[1]!) ?? null;
    }

    case "HMGET": {
      const key = args[0]!;
      purgeIfExpired(state, key);
      const h = state.hashes.get(key);
      return args.slice(1).map((f) => h?.fields.get(f) ?? null);
    }

    case "ZADD": {
      const key = args[0]!;
      purgeIfExpired(state, key);
      let z = state.zsets.get(key);
      if (!z) {
        z = { members: new Map() };
        state.zsets.set(key, z);
      }
      let idx = 1;
      let gt = false;
      let lt = false;
      let nx = false;
      while (idx < args.length) {
        const tok = args[idx]!.toUpperCase();
        if (tok === "GT") {
          gt = true;
          idx += 1;
        } else if (tok === "LT") {
          lt = true;
          idx += 1;
        } else if (tok === "NX") {
          nx = true;
          idx += 1;
        } else {
          break;
        }
      }
      let added = 0;
      while (idx + 1 < args.length) {
        const score = Number(args[idx]);
        const member = args[idx + 1]!;
        idx += 2;
        const prev = z.members.get(member);
        if (prev === undefined) {
          z.members.set(member, score);
          added += 1;
        } else {
          if (nx) continue;
          if (gt && !(score > prev)) continue;
          if (lt && !(score < prev)) continue;
          z.members.set(member, score);
        }
      }
      return added;
    }

    case "ZSCORE": {
      const key = args[0]!;
      purgeIfExpired(state, key);
      const sc = state.zsets.get(key)?.members.get(args[1]!);
      return sc === undefined ? null : String(sc);
    }

    case "ZREVRANK":
    case "ZRANK": {
      const key = args[0]!;
      const member = args[1]!;
      purgeIfExpired(state, key);
      const z = state.zsets.get(key);
      if (!z || !z.members.has(member)) return null;
      const sorted = Array.from(z.members.entries()).sort((a, b) =>
        cmd === "ZREVRANK"
          ? b[1] - a[1] || (b[0] < a[0] ? -1 : 1)
          : a[1] - b[1] || (a[0] < b[0] ? -1 : 1),
      );
      return sorted.findIndex(([m]) => m === member);
    }

    case "ZREM": {
      const key = args[0]!;
      purgeIfExpired(state, key);
      const z = state.zsets.get(key);
      if (!z) return 0;
      let removed = 0;
      for (const m of args.slice(1)) {
        if (z.members.delete(m)) removed += 1;
      }
      if (z.members.size === 0) state.zsets.delete(key);
      return removed;
    }

    case "ZCARD": {
      const key = args[0]!;
      purgeIfExpired(state, key);
      return state.zsets.get(key)?.members.size ?? 0;
    }

    case "ZREVRANGE":
    case "ZRANGE": {
      const key = args[0]!;
      const start = Number(args[1]);
      const stop = Number(args[2]);
      const withScores = args[3]?.toUpperCase() === "WITHSCORES";
      purgeIfExpired(state, key);
      const z = state.zsets.get(key);
      if (!z) return [];
      const sorted = Array.from(z.members.entries()).sort((a, b) =>
        cmd === "ZREVRANGE"
          ? b[1] - a[1] || (b[0] < a[0] ? -1 : 1)
          : a[1] - b[1] || (a[0] < b[0] ? -1 : 1),
      );
      const resolvedStart = Math.max(0, start < 0 ? sorted.length + start : start);
      const endExclusive = stop < 0 ? sorted.length + stop + 1 : stop + 1;
      const slice = sorted.slice(resolvedStart, Math.max(0, endExclusive));
      const out: Array<string> = [];
      for (const [m, sc] of slice) {
        out.push(m);
        if (withScores) out.push(String(sc));
      }
      return out;
    }

    case "PUBLISH": {
      const channel = args[0]!;
      const message = args[1]!;
      const subs = state.subscribers.get(channel);
      if (!subs) return 0;
      for (const cb of Array.from(subs)) {
        cb({ channel, message });
      }
      return subs.size;
    }

    case "SCRIPT": {
      if (args[0]?.toUpperCase() === "LOAD") {
        const lua = args[1]!;
        const sha = new CryptoHasher("sha1").update(lua).digest("hex");
        state.scriptsBySha.set(sha, lua);
        return sha;
      }
      throw new Error(`Unsupported SCRIPT subcommand: ${args[0]}`);
    }

    case "EVALSHA": {
      const sha = args[0]!;
      const lua = state.scriptsBySha.get(sha);
      if (lua === undefined) {
        throw new Error("NOSCRIPT No matching script. Please use EVAL.");
      }
      const numKeys = Number(args[1]);
      const keys = args.slice(2, 2 + numKeys);
      const argv = args.slice(2 + numKeys);

      if (lua === RELEASE_LOCK_LUA) {
        const cur = executeInMemoryRedisCommand(state, "GET", [keys[0]!]);
        if (cur === argv[0]) {
          return executeInMemoryRedisCommand(state, "DEL", [keys[0]!]);
        }
        return 0;
      }
      if (lua === RENEW_LOCK_LUA) {
        const cur = executeInMemoryRedisCommand(state, "GET", [keys[0]!]);
        if (cur === argv[0]) {
          return executeInMemoryRedisCommand(state, "PEXPIRE", [keys[0]!, argv[1]!]);
        }
        return 0;
      }
      if (lua === RATE_LIMIT_WINDOW_LUA) {
        const count = executeInMemoryRedisCommand(state, "INCR", [keys[0]!]) as number;
        if (count === 1) {
          executeInMemoryRedisCommand(state, "PEXPIRE", [keys[0]!, argv[0]!]);
        }
        let ttl = executeInMemoryRedisCommand(state, "PTTL", [keys[0]!]) as number;
        if (ttl < 0) {
          executeInMemoryRedisCommand(state, "PEXPIRE", [keys[0]!, argv[0]!]);
          ttl = Number(argv[0]);
        }
        return [count, ttl] as const;
      }
      if (customLua !== undefined) {
        return customLua(lua, state, keys, argv);
      }
      throw new Error(`No in-memory evaluator registered for Lua script sha=${sha}`);
    }

    default:
      throw new Error(`Unsupported in-memory Redis command: ${cmd}`);
  }
}

export function inMemoryRedisLayer(options: InMemoryRedisOptions = {}): {
  readonly layer: Layer.Layer<Redis.Redis>;
  readonly state: InMemoryRedisState;
} {
  const state = createInMemoryRedisState(options.nowMs);

  const send = <A = unknown>(
    command: string,
    ...args: ReadonlyArray<string>
  ): Effect.Effect<A, Redis.RedisError> =>
    Effect.try({
      try: () => executeInMemoryRedisCommand(state, command, args, options.customLuaEvaluator) as A,
      catch: (cause) => new Redis.RedisError({ cause }),
    });

  const layer = Layer.effect(
    Redis.Redis,
    Redis.make({
      send,
      connect: Effect.succeed({
        send,
        close: Effect.void,
      }),
      subscribe: (channel, onMessage) =>
        Effect.gen(function* () {
          const terminal = yield* Deferred.make<void, Redis.RedisError>();
          let set = state.subscribers.get(channel);
          if (!set) {
            set = new Set();
            state.subscribers.set(channel, set);
          }
          set.add(onMessage);
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              const s = state.subscribers.get(channel);
              if (s) {
                s.delete(onMessage);
                if (s.size === 0) state.subscribers.delete(channel);
              }
            }),
          );
          return Deferred.await(terminal);
        }),
    }),
  );

  return { layer, state };
}
