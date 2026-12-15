import { Schema } from "effect";

export const MIN_PG_BIGINT = -9_223_372_036_854_775_808n;
export const MAX_PG_BIGINT = 9_223_372_036_854_775_807n;
export const MAX_SAFE_INT_BIGINT = 9_007_199_254_740_991n;
export const MIN_SAFE_INT_BIGINT = -9_007_199_254_740_991n;

const CANONICAL_POSITIVE_INT8_RE = /^[1-9][0-9]{0,18}$/;
const CANONICAL_SIGNED_INT8_RE = /^(?:0|-?[1-9][0-9]{0,18})$/;

export class PgInt8DecodeError extends Schema.TaggedError<PgInt8DecodeError>()(
  "PgInt8DecodeError",
  {
    column: Schema.String,
    raw: Schema.String,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return `[server/db] failed to decode int8 column "${this.column}" (${this.raw}): ${this.reason}`;
  }
}

function summarizeRaw(raw: unknown): string {
  if (typeof raw === "string") {
    return raw.length > 64 ? `${raw.slice(0, 64)}...` : raw;
  }
  if (typeof raw === "bigint" || typeof raw === "number" || typeof raw === "boolean") {
    return String(raw);
  }
  if (raw === null) return "null";
  if (raw === undefined) return "undefined";
  return `<${typeof raw}>`;
}

/**
 * Dual-mode decoder for positive PostgreSQL `BIGINT` / SQLite `INTEGER` columns (`[1n, 2^63 - 1]`).
 * Accepts `bigint`, canonical decimal `string` (default `Bun.SQL` PG `int8` OID 20),
 * or safe positive `number` (`Number.isSafeInteger`).
 */
export function decodePgPositiveBigInt(raw: unknown, column = "int8"): bigint {
  if (typeof raw === "bigint") {
    if (raw < 1n || raw > MAX_PG_BIGINT) {
      throw new PgInt8DecodeError({
        column,
        raw: summarizeRaw(raw),
        reason: "bigint out of positive int8 range [1, 9223372036854775807]",
      });
    }
    return raw;
  }
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw < 1) {
      throw new PgInt8DecodeError({
        column,
        raw: summarizeRaw(raw),
        reason: "number must be a positive safe integer",
      });
    }
    return BigInt(raw);
  }
  if (typeof raw === "string") {
    if (!CANONICAL_POSITIVE_INT8_RE.test(raw)) {
      throw new PgInt8DecodeError({
        column,
        raw: summarizeRaw(raw),
        reason: "string is not a canonical positive int8 decimal",
      });
    }
    const parsed = BigInt(raw);
    if (parsed < 1n || parsed > MAX_PG_BIGINT) {
      throw new PgInt8DecodeError({
        column,
        raw: summarizeRaw(raw),
        reason: "decimal string exceeds MAX_PG_BIGINT",
      });
    }
    return parsed;
  }
  throw new PgInt8DecodeError({
    column,
    raw: summarizeRaw(raw),
    reason: "expected bigint, safe integer number, or canonical decimal string",
  });
}

/**
 * Dual-mode decoder for signed PostgreSQL `BIGINT` / SQLite `INTEGER` columns (`[-2^63, 2^63 - 1]`).
 */
export function decodePgSignedBigInt(raw: unknown, column = "int8"): bigint {
  if (typeof raw === "bigint") {
    if (raw < MIN_PG_BIGINT || raw > MAX_PG_BIGINT) {
      throw new PgInt8DecodeError({
        column,
        raw: summarizeRaw(raw),
        reason: "bigint out of signed int8 range [-9223372036854775808, 9223372036854775807]",
      });
    }
    return raw;
  }
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || Object.is(raw, -0)) {
      throw new PgInt8DecodeError({
        column,
        raw: summarizeRaw(raw),
        reason: "number must be a canonical safe integer",
      });
    }
    return BigInt(raw);
  }
  if (typeof raw === "string") {
    if (!CANONICAL_SIGNED_INT8_RE.test(raw)) {
      throw new PgInt8DecodeError({
        column,
        raw: summarizeRaw(raw),
        reason: "string is not a canonical signed int8 decimal",
      });
    }
    const parsed = BigInt(raw);
    if (parsed < MIN_PG_BIGINT || parsed > MAX_PG_BIGINT) {
      throw new PgInt8DecodeError({
        column,
        raw: summarizeRaw(raw),
        reason: "decimal string out of signed int8 range",
      });
    }
    return parsed;
  }
  throw new PgInt8DecodeError({
    column,
    raw: summarizeRaw(raw),
    reason: "expected bigint, safe integer number, or canonical decimal string",
  });
}

/**
 * Dual-mode decoder for positive millisecond timestamps/durations (`[1, Number.MAX_SAFE_INTEGER]`).
 * Explicitly rejects `0` so sentinel/epoch-zero timestamps fail closed.
 */
export function decodePgPositiveSafeIntMs(raw: unknown, column = "ms"): number {
  const value = decodePgPositiveBigInt(raw, column);
  if (value > MAX_SAFE_INT_BIGINT) {
    throw new PgInt8DecodeError({
      column,
      raw: summarizeRaw(raw),
      reason: "positive integer exceeds Number.MAX_SAFE_INTEGER",
    });
  }
  return Number(value);
}

/**
 * Dual-mode decoder for non-negative safe integers (`[0, Number.MAX_SAFE_INTEGER]`),
 * used for byte sizes, counts, and version counters starting at `0`.
 */
export function decodePgNonNegSafeIntMs(raw: unknown, column = "count"): number {
  const value = decodePgSignedBigInt(raw, column);
  if (value < 0n || value > MAX_SAFE_INT_BIGINT) {
    throw new PgInt8DecodeError({
      column,
      raw: summarizeRaw(raw),
      reason: "integer out of non-negative safe integer range [0, Number.MAX_SAFE_INTEGER]",
    });
  }
  return Number(value);
}
