import { Schema, SchemaTransformation } from "effect";

import {
  MAX_UINT64,
  PositiveUint64StringFromBigInt,
  decodePositiveUint64String as tryDecodePositiveUint64String,
  encodePositiveUint64String as encodeUint64,
} from "@takten/api-client/split";
export { MAX_UINT64, PositiveUint64StringFromBigInt, tryDecodePositiveUint64String };
export const MAX_PG_BIGINT = 9_223_372_036_854_775_807n;

const CANONICAL_PG_BIGINT_RE = /^[1-9][0-9]{0,18}$/;

export class Uint64WireCodecError extends Schema.TaggedError<Uint64WireCodecError>()(
  "Uint64WireCodecError",
  {
    field: Schema.String,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return `[server/u64] invalid ${this.field}: ${this.reason}`;
  }
}

/**
 * Canonical decimal wire string <-> `bigint` in `[1n, 2^63 - 1]` (PostgreSQL positive `BIGINT`).
 */
export const PositivePgBigIntStringFromBigInt = Schema.String.check(
  Schema.isPattern(CANONICAL_PG_BIGINT_RE),
).pipe(
  Schema.decodeTo(
    Schema.BigInt.check(
      Schema.isBetweenBigInt({
        minimum: 1n,
        maximum: MAX_PG_BIGINT,
      }),
    ),
    SchemaTransformation.bigintFromString,
  ),
);

export function decodePositiveUint64String(raw: unknown, field = "u64"): bigint {
  const parsed = tryDecodePositiveUint64String(raw);
  if (parsed === undefined) {
    throw new Uint64WireCodecError({
      field,
      reason: "expected canonical positive uint64 decimal string in [1, 18446744073709551615]",
    });
  }
  return parsed;
}

export function encodePositiveUint64String(value: bigint, field = "u64"): string {
  if (typeof value !== "bigint" || value < 1n || value > MAX_UINT64) {
    throw new Uint64WireCodecError({
      field,
      reason: "expected bigint in [1n, 18446744073709551615n]",
    });
  }
  return encodeUint64(value);
}

export function tryDecodePositivePgBigIntString(raw: unknown): bigint | undefined {
  if (typeof raw !== "string" || !CANONICAL_PG_BIGINT_RE.test(raw)) {
    return undefined;
  }
  const parsed = BigInt(raw);
  if (parsed < 1n || parsed > MAX_PG_BIGINT) {
    return undefined;
  }
  return parsed;
}

export function decodePositivePgBigIntString(raw: unknown, field = "pgBigInt"): bigint {
  const parsed = tryDecodePositivePgBigIntString(raw);
  if (parsed === undefined) {
    throw new Uint64WireCodecError({
      field,
      reason: "expected canonical positive int8 decimal string in [1, 9223372036854775807]",
    });
  }
  return parsed;
}

export function assertPositivePgBigInt(value: bigint, field = "pgBigInt"): bigint {
  if (typeof value !== "bigint" || value < 1n || value > MAX_PG_BIGINT) {
    throw new Uint64WireCodecError({
      field,
      reason: "expected bigint in [1n, 9223372036854775807n]",
    });
  }
  return value;
}

export function encodePositivePgBigIntString(value: bigint, field = "pgBigInt"): string {
  return assertPositivePgBigInt(value, field).toString(10);
}
