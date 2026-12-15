import { describe, expect, test } from "bun:test";
import { Effect, Exit, Schema } from "effect";

import { inMemoryRedisLayer } from "./redis";
import {
  SplitTicketUnavailableError,
  CLAIM_ROOM_LEASE_LUA,
  evaluateSplitRoomLuaInMemory,
  issueSplitRoomJoinTicket,
} from "./split";
import { createTicketAuthority } from "./tickets";
import {
  MAX_PG_BIGINT,
  MAX_UINT64,
  PositivePgBigIntStringFromBigInt,
  PositiveUint64StringFromBigInt,
  decodePositivePgBigIntString,
  decodePositiveUint64String,
  encodePositivePgBigIntString,
  encodePositiveUint64String,
} from "./u64Codec";

describe("@takten/server u64 codecs, 5-tuple tickets, and electing 503 gate", () => {
  test("PositiveUint64StringFromBigInt & PositivePgBigIntStringFromBigInt enforce /^[1-9][0-9]*$/, bounds, and reject numbers/zeros/leading zeros (R17-1, R18-1)", () => {
    const decodeU64 = Schema.decodeUnknownSync(PositiveUint64StringFromBigInt);
    const encodeU64 = Schema.encodeUnknownSync(PositiveUint64StringFromBigInt);
    const decodePg = Schema.decodeUnknownSync(PositivePgBigIntStringFromBigInt);
    const encodePg = Schema.encodeUnknownSync(PositivePgBigIntStringFromBigInt);

    const validU64Cases: ReadonlyArray<readonly [string, bigint]> = [
      ["1", 1n],
      ["9007199254740993", 9_007_199_254_740_993n],
      ["9223372036854775807", MAX_PG_BIGINT],
      ["18446744073709551615", MAX_UINT64],
    ];
    for (const [wire, expected] of validU64Cases) {
      expect(decodeU64(wire)).toBe(expected);
      expect(encodeU64(expected)).toBe(wire);
      expect(decodePositiveUint64String(wire)).toBe(expected);
      expect(encodePositiveUint64String(expected)).toBe(wire);
    }

    expect(decodePg("9223372036854775807")).toBe(MAX_PG_BIGINT);
    expect(encodePg(MAX_PG_BIGINT)).toBe("9223372036854775807");
    expect(decodePositivePgBigIntString("9007199254740993")).toBe(9_007_199_254_740_993n);
    expect(encodePositivePgBigIntString(MAX_PG_BIGINT)).toBe("9223372036854775807");

    // PG signed BIGINT rejects 2^63 ("9223372036854775808") & MAX_UINT64
    expect(() => decodePg("9223372036854775808")).toThrow();
    expect(() => encodePg(MAX_PG_BIGINT + 1n)).toThrow();
    expect(() => decodePositivePgBigIntString("9223372036854775808")).toThrow();

    // Both schemas reject "0", leading zeros, signs, decimals, whitespace, overflow, and JS numbers
    for (const bad of [
      0,
      1,
      "0",
      "00",
      "01",
      "-1",
      "-01",
      "+1",
      " 1",
      "1 ",
      "1.5",
      "1e2",
      "18446744073709551616",
      null,
      undefined,
      {},
    ]) {
      expect(() => decodeU64(bad)).toThrow();
      expect(() => decodePg(bad)).toThrow();
    }
  });

  test("createTicketAuthority round-trips MAX_UINT64, enforces 5-tuple without burning jti, and rejects malformed wire fields (R17-1)", () => {
    let nowMs = 1_700_000_000_000;
    const secret = "tickets-test-secret-0123456789abcdef";
    const authority = createTicketAuthority({
      secret,
      ttlMs: 10_000,
      now: () => nowMs,
    });

    const issued = authority.issue({
      roomId: "room-u64",
      roomInstanceId: "inc-u64",
      roomIncarnation: "inc-u64",
      fenceEpoch: MAX_UINT64,
      ownerServerId: "gs-node-1",
      ownerGen: 9_007_199_254_740_993n,
      matchId: "match-1",
      connectionGen: 4,
      playerId: "player-1",
      role: "player",
      seat: 1,
    });

    // 5-tuple mismatches must fail with wrong_instance WITHOUT consuming jti
    expect(
      authority.consumeSync(issued.token, "room-u64", "inc-u64", {
        roomIncarnation: "inc-u64",
        fenceEpoch: MAX_UINT64,
        ownerServerId: "gs-node-2",
        ownerGen: 9_007_199_254_740_993n,
      }),
    ).toMatchObject({ ok: false, error: { reason: "wrong_instance" } });

    expect(
      authority.consumeSync(issued.token, "room-u64", "inc-u64", {
        roomIncarnation: "inc-u64",
        fenceEpoch: MAX_UINT64,
        ownerServerId: "gs-node-1",
        ownerGen: 9_007_199_254_740_994n,
      }),
    ).toMatchObject({ ok: false, error: { reason: "wrong_instance" } });

    // Valid 5-tuple succeeds & preserves exact bigint values
    const ok = authority.consumeSync(issued.token, "room-u64", "inc-u64", {
      roomIncarnation: "inc-u64",
      fenceEpoch: MAX_UINT64,
      ownerServerId: "gs-node-1",
      ownerGen: 9_007_199_254_740_993n,
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.payload.fenceEpoch).toBe(MAX_UINT64);
      expect(ok.payload.ownerGen).toBe(9_007_199_254_740_993n);
    }

    // Replay fails with replayed
    expect(authority.consumeSync(issued.token, "room-u64", "inc-u64")).toMatchObject({
      ok: false,
      error: { reason: "replayed" },
    });

    // Malformed unsigned/non-canonical fields signed with the secret fail with TicketError("malformed")
    const { createHmac } = require("node:crypto") as typeof import("node:crypto");
    const forge = (overrides: Record<string, unknown>) => {
      const payload = {
        jti: "jti-forged",
        roomId: "room-u64",
        roomInstanceId: "inc-u64",
        roomIncarnation: "inc-u64",
        fenceEpoch: "1",
        ownerServerId: "gs-node-1",
        ownerGen: "1",
        matchId: "match-1",
        connectionGen: 1,
        playerId: "player-1",
        role: "player",
        iat: nowMs,
        exp: nowMs + 5_000,
        ...overrides,
      };
      const b64 = Buffer.from(JSON.stringify(payload)).toString("base64url");
      const sig = createHmac("sha256", secret).update(b64).digest("base64url");
      return `${b64}.${sig}`;
    };

    for (const badOverride of [
      { fenceEpoch: 1 },
      { fenceEpoch: "0" },
      { fenceEpoch: "01" },
      { fenceEpoch: "-1" },
      { fenceEpoch: " 1" },
      { fenceEpoch: "18446744073709551616" },
      { ownerGen: "0" },
      { ownerGen: 5 },
    ]) {
      const res = authority.consumeSync(forge(badOverride), "room-u64", "inc-u64");
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.reason).toBe("malformed");
      }
    }

    // Expiry check
    const expTicket = authority.issue({
      roomId: "room-u64",
      roomInstanceId: "inc-u64",
      playerId: "p-exp",
      role: "player",
      ttlMs: 1_000,
    });
    nowMs += 1_000;
    expect(authority.consumeSync(expTicket.token, "room-u64", "inc-u64")).toMatchObject({
      ok: false,
      error: { reason: "expired" },
    });
  });

  test("issueSplitRoomJoinTicket deterministically fails with 503 SplitTicketUnavailableError during electing/absent/low_ttl and issues on active (R5-4)", async () => {
    let nowMs = 1_700_000_000_000;
    const { layer: redisLayer, state } = inMemoryRedisLayer({
      nowMs: () => nowMs,
      customLuaEvaluator: evaluateSplitRoomLuaInMemory,
    });
    const tickets = createTicketAuthority({
      secret: "split-ticket-503-secret-0123456789",
      now: () => nowMs,
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        // 1. Absent lease -> 503
        const absentExit = yield* Effect.exit(
          issueSplitRoomJoinTicket({
            roomId: "room-503",
            tickets,
            playerId: "alice",
            role: "player",
            nowMs,
          }),
        );
        expect(Exit.isFailure(absentExit)).toBe(true);
        if (Exit.isFailure(absentExit)) {
          const r = absentExit.cause.reasons[0];
          expect(r?._tag === "Fail" && r.error instanceof SplitTicketUnavailableError).toBe(true);
          if (r?._tag === "Fail" && r.error instanceof SplitTicketUnavailableError) {
            expect(r.error.reason).toBe("absent");
            expect(r.error.retryAfterSeconds).toBe(1);
          }
        }

        // 2. Claim -> state = "electing" -> 503 MUST forbid ticket issuance!
        const { executeInMemoryRedisCommand } = yield* Effect.promise(() => import("./redis"));
        const luaRes = evaluateSplitRoomLuaInMemory(
          CLAIM_ROOM_LEASE_LUA,
          state,
          ["takten:room:lease:room-503", "takten:room:hwm:room-503"],
          ["0", "gs-1", "1", "inc-503", "10000", String(nowMs)],
        );
        expect(luaRes).toEqual(["CLAIMED", "1"]);

        const electingExit = yield* Effect.exit(
          issueSplitRoomJoinTicket({
            roomId: "room-503",
            tickets,
            playerId: "alice",
            role: "player",
            nowMs,
          }),
        );
        expect(Exit.isFailure(electingExit)).toBe(true);
        if (Exit.isFailure(electingExit)) {
          const r = electingExit.cause.reasons[0];
          expect(r?._tag === "Fail" && r.error instanceof SplitTicketUnavailableError).toBe(true);
          if (r?._tag === "Fail" && r.error instanceof SplitTicketUnavailableError) {
            expect(r.error.reason).toBe("electing");
            expect(r.error.retryAfterSeconds).toBe(1);
          }
        }

        // 3. Promote to active (10s TTL) -> PTTL > 4s -> ticket succeeds!
        executeInMemoryRedisCommand(state, "HSET", [
          "takten:room:lease:room-503",
          "state",
          "active",
          "lease_expires_at_ms",
          String(nowMs + 10_000),
        ]);
        executeInMemoryRedisCommand(state, "PEXPIRE", ["takten:room:lease:room-503", "10000"]);

        const issued = yield* issueSplitRoomJoinTicket({
          roomId: "room-503",
          tickets,
          playerId: "alice",
          role: "player",
          nowMs,
        });
        expect(issued.payload.fenceEpoch).toBe(1n);
        expect(issued.payload.ownerServerId).toBe("gs-1");
        expect(issued.payload.roomIncarnation).toBe("inc-503");

        // 4. Advance time to PTTL == 4_000 (<= minTicketMarginMs 4_000) -> 503 low_ttl!
        nowMs += 6_000;
        const lowTtlExit = yield* Effect.exit(
          issueSplitRoomJoinTicket({
            roomId: "room-503",
            tickets,
            playerId: "bob",
            role: "player",
            nowMs,
          }),
        );
        expect(Exit.isFailure(lowTtlExit)).toBe(true);
        if (Exit.isFailure(lowTtlExit)) {
          const r = lowTtlExit.cause.reasons[0];
          expect(r?._tag === "Fail" && r.error instanceof SplitTicketUnavailableError).toBe(true);
          if (r?._tag === "Fail" && r.error instanceof SplitTicketUnavailableError) {
            expect(r.error.reason).toBe("low_ttl");
          }
        }
      }).pipe(Effect.provide(redisLayer)),
    );
  });
});
