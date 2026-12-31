import { Schema, SchemaTransformation } from "effect";

export const MAX_UINT64 = /* @__PURE__ */ BigInt("18446744073709551615");
const MIN_POSITIVE_UINT64 = /* @__PURE__ */ BigInt(1);
const CANONICAL_UINT64_RE = /^[1-9][0-9]{0,19}$/;

/**
 * Canonical decimal wire string <-> `bigint` in `[1n, 2^64 - 1]`.
 * Rejects `"0"`, leading zeros (`"01"`), signs (`"+1"`, `"-1"`), decimals, whitespace,
 * JS `number`, and values exceeding `MAX_UINT64`.
 */
export const PositiveUint64StringFromBigInt = Schema.String.check(
  Schema.isPattern(CANONICAL_UINT64_RE),
).pipe(
  Schema.decodeTo(
    Schema.BigInt.check(
      Schema.isBetweenBigInt({
        minimum: MIN_POSITIVE_UINT64,
        maximum: MAX_UINT64,
      }),
    ),
    SchemaTransformation.bigintFromString,
  ),
);

export const SplitJoinTicketResponseSchema = Schema.Struct({
  ticket: Schema.String.check(Schema.isMinLength(1)),
  wsUrl: Schema.String.check(Schema.isMinLength(1)),
  roomId: Schema.String.check(Schema.isMinLength(1)),
  roomIncarnation: Schema.String.check(Schema.isMinLength(1)),
  fenceEpoch: PositiveUint64StringFromBigInt,
  ownerServerId: Schema.String.check(Schema.isMinLength(1)),
  ownerGen: PositiveUint64StringFromBigInt,
  matchId: Schema.optionalKey(Schema.String),
  connectionGen: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  role: Schema.optionalKey(Schema.Literals(["player", "spectator"])),
  seat: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 63 }))),
  acceptedProtocol: Schema.optionalKey(Schema.String),
});

export type SplitJoinTicketInfo = typeof SplitJoinTicketResponseSchema.Type;
export type SplitJoinTicketWire = typeof SplitJoinTicketResponseSchema.Encoded;

export function decodePositiveUint64String(raw: unknown): bigint | undefined {
  if (typeof raw !== "string" || !CANONICAL_UINT64_RE.test(raw)) {
    return undefined;
  }
  const parsed = BigInt(raw);
  return parsed >= MIN_POSITIVE_UINT64 && parsed <= MAX_UINT64 ? parsed : undefined;
}

export function encodePositiveUint64String(value: bigint): string {
  if (typeof value !== "bigint" || value < MIN_POSITIVE_UINT64 || value > MAX_UINT64) {
    throw new RangeError(
      `[api-client/split] u64 value must be bigint in [1n, 18446744073709551615n], got ${String(value)}`,
    );
  }
  return value.toString(10);
}
