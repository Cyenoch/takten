import { Context, Effect, Schema } from "effect";

import type { LeaderboardEntry } from "../redis";

export type { LeaderboardEntry };

export class CacheError extends Schema.TaggedError<CacheError>()("CacheError", {
  operation: Schema.String,
  detail: Schema.String,
  cause: Schema.optionalKey(Schema.Unknown),
}) {
  override get message(): string {
    return `[server/cache/${this.operation}] ${this.detail}`;
  }
}

export class LockBusyError extends Schema.TaggedError<LockBusyError>()("LockBusyError", {
  key: Schema.String,
}) {
  override get message(): string {
    return `[server/cache/lock] distributed lock "${this.key}" is already held`;
  }
}

export interface KeyValueStoreService {
  readonly get: (key: string) => Effect.Effect<string | null, CacheError>;
  readonly set: (key: string, value: string, ttlMs?: number) => Effect.Effect<void, CacheError>;
  readonly del: (key: string) => Effect.Effect<boolean, CacheError>;
  readonly incr: (key: string, delta?: number) => Effect.Effect<number, CacheError>;
  /**
   * Returns remaining TTL in milliseconds:
   * - `null` if the key does not exist or has expired,
   * - `-1` if the key exists with no expiration,
   * - `>= 0` remaining milliseconds otherwise.
   */
  readonly ttl: (key: string) => Effect.Effect<number | null, CacheError>;
}

export class KeyValueStore extends Context.Service<KeyValueStore, KeyValueStoreService>()(
  "@takten/server/cache/KeyValueStore",
) {}

export interface LockLease {
  readonly key: string;
  readonly token: string;
  readonly expiresAtMs: number;
}

export interface DistributedLockService {
  readonly acquire: (
    key: string,
    ttlMs: number,
  ) => Effect.Effect<LockLease, LockBusyError | CacheError>;
  readonly renew: (key: string, token: string, ttlMs: number) => Effect.Effect<boolean, CacheError>;
  readonly release: (key: string, token: string) => Effect.Effect<boolean, CacheError>;
  readonly withLease: <A, E, R>(
    key: string,
    ttlMs: number,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | LockBusyError | CacheError, R>;
}

export class DistributedLock extends Context.Service<DistributedLock, DistributedLockService>()(
  "@takten/server/cache/DistributedLock",
) {}

export type ZAddMode = "replace" | "gt" | "lt";

export interface LeaderboardStoreService {
  readonly zadd: (
    key: string,
    member: string,
    score: number,
    options?: { readonly mode?: ZAddMode },
  ) => Effect.Effect<boolean, CacheError>;
  readonly zscore: (key: string, member: string) => Effect.Effect<number | null, CacheError>;
  readonly zrevrange: (
    key: string,
    start: number,
    stop: number,
  ) => Effect.Effect<ReadonlyArray<LeaderboardEntry>, CacheError>;
  /** Returns 0-based rank (ascending by default; pass `{ descending: true }` for ZREVRANK), or `null` if absent. */
  readonly zrank: (
    key: string,
    member: string,
    options?: { readonly descending?: boolean },
  ) => Effect.Effect<number | null, CacheError>;
  readonly zrem: (key: string, member: string) => Effect.Effect<boolean, CacheError>;
}

export class LeaderboardStore extends Context.Service<LeaderboardStore, LeaderboardStoreService>()(
  "@takten/server/cache/LeaderboardStore",
) {}

export function assertNonEmptyCacheString(
  value: string,
  operation: string,
  label: string,
): Effect.Effect<string, CacheError> {
  if (typeof value !== "string" || value.trim().length === 0) {
    return Effect.fail(
      new CacheError({
        operation,
        detail: `${label} must be a non-empty string`,
      }),
    );
  }
  return Effect.succeed(value);
}

export function assertPositiveTtlMs(
  ttlMs: number,
  operation: string,
): Effect.Effect<number, CacheError> {
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    return Effect.fail(
      new CacheError({
        operation,
        detail: `ttlMs must be a positive finite number, got ${ttlMs}`,
      }),
    );
  }
  return Effect.succeed(Math.max(1, Math.trunc(ttlMs)));
}

export function assertSafeInteger(
  value: number,
  operation: string,
  label: string,
): Effect.Effect<number, CacheError> {
  if (!Number.isSafeInteger(value)) {
    return Effect.fail(
      new CacheError({
        operation,
        detail: `${label} must be a safe integer, got ${value}`,
      }),
    );
  }
  return Effect.succeed(value);
}

export function assertFiniteScore(
  score: number,
  operation: string,
): Effect.Effect<number, CacheError> {
  if (!Number.isFinite(score)) {
    return Effect.fail(
      new CacheError({
        operation,
        detail: `Leaderboard score must be a finite number, got ${score}`,
      }),
    );
  }
  return Effect.succeed(score);
}
