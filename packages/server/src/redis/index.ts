import { randomBytes } from "node:crypto";
import { BunRedis } from "@effect/platform-bun";
import {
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
