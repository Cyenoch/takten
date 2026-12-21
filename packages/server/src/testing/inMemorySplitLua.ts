import {
  CLAIM_ROOM_LEASE_LUA,
  ISSUE_SPLIT_TICKET_BY_ROOM_LUA,
  ISSUE_SPLIT_TICKET_CHECK_LUA,
  PROMOTE_ELECTING_TO_ACTIVE_LUA,
  RELEASE_ROOM_LEASE_LUA,
  RENEW_ROOM_LEASE_LUA,
} from "../split/luaScripts";
import { MAX_PG_BIGINT, tryDecodePositivePgBigIntString } from "../u64Codec";
import {
  type InMemoryLuaEvaluator,
  type InMemoryRedisState,
  executeInMemoryRedisCommand,
} from "./inMemoryRedis";

const MAX_SAFE_INT_MS = 9_007_199_254_740_991;
const HWM_TTL_MS = 86_400_000;

function parsePositiveSafeMs(s: string | undefined): number | undefined {
  if (s === undefined || !/^[1-9][0-9]{0,15}$/.test(s)) return undefined;
  const n = Number(s);
  return Number.isSafeInteger(n) && n >= 1 && n <= MAX_SAFE_INT_MS ? n : undefined;
}

function parseNonNegSafeMs(s: string | undefined): number | undefined {
  if (s === "0") return 0;
  return parsePositiveSafeMs(s);
}

/**
 * BigInt-faithful in-memory evaluator mirroring the split-room Lua scripts for fast unit tests.
 * Always validate changes against real Redis/Valkey via `split.integration.test.ts`.
 */
export const evaluateSplitRoomLuaInMemory: InMemoryLuaEvaluator = (
  lua: string,
  state: InMemoryRedisState,
  keys: ReadonlyArray<string>,
  argv: ReadonlyArray<string>,
): unknown => {
  if (lua === CLAIM_ROOM_LEASE_LUA) {
    const leaseKey = keys[0]!;
    const hwmKey = keys[1]!;
    const pgHwmRaw = argv[0];
    const ownerServerId = argv[1] ?? "";
    const ownerGen = tryDecodePositivePgBigIntString(argv[2]);
    const roomIncarnation = argv[3] ?? "";
    const electTtlMs = parsePositiveSafeMs(argv[4]);
    const nowMs = parsePositiveSafeMs(argv[5]);

    const pgHwm = pgHwmRaw === "0" ? 0n : tryDecodePositivePgBigIntString(pgHwmRaw);
    if (
      pgHwm === undefined ||
      ownerGen === undefined ||
      electTtlMs === undefined ||
      nowMs === undefined ||
      ownerServerId.length === 0 ||
      roomIncarnation.length === 0 ||
      electTtlMs > MAX_SAFE_INT_MS - nowMs
    ) {
      return ["ERR_BAD_ARGS"];
    }

    const electExpMsStr = String(nowMs + electTtlMs);
    let prevEpoch = 0n;

    if ((executeInMemoryRedisCommand(state, "EXISTS", [leaseKey]) as number) === 1) {
      const cur = executeInMemoryRedisCommand(state, "HMGET", [
        leaseKey,
        "state",
        "fence_epoch",
        "lease_expires_at_ms",
        "owner_server_id",
        "owner_gen",
        "room_incarnation",
      ]) as ReadonlyArray<string | null>;

      const storedState = cur[0];
      const storedEpoch = tryDecodePositivePgBigIntString(cur[1]);
      const storedExpMs = parsePositiveSafeMs(cur[2] ?? undefined);
      const storedOwner = cur[3];
      const storedOwnerGen = tryDecodePositivePgBigIntString(cur[4]);
      const storedInc = cur[5];

      if (
        (storedState !== "electing" && storedState !== "active") ||
        storedEpoch === undefined ||
        storedExpMs === undefined ||
        typeof storedOwner !== "string" ||
        storedOwner.length === 0 ||
        storedOwnerGen === undefined ||
        typeof storedInc !== "string" ||
        storedInc.length === 0
      ) {
        return ["ERR_CORRUPT_FENCE_STATE"];
      }

      const pttl = executeInMemoryRedisCommand(state, "PTTL", [leaseKey]) as number;
      if (pttl > 0 && storedExpMs > nowMs) {
        return ["HELD", storedState, storedOwner, storedEpoch.toString(10)];
      }
      prevEpoch = storedEpoch;
    }

    const storedHwmRaw = executeInMemoryRedisCommand(state, "GET", [hwmKey]) as string | null;
    let baseHwm = 0n;
    if (storedHwmRaw !== null) {
      const valid = tryDecodePositivePgBigIntString(storedHwmRaw);
      if (valid === undefined) return ["ERR_CORRUPT_FENCE_STATE"];
      baseHwm = valid;
    }
    if (pgHwm > baseHwm) {
      baseHwm = pgHwm;
    }
    if (prevEpoch > baseHwm) {
      baseHwm = prevEpoch;
    }
    if (baseHwm >= MAX_PG_BIGINT) {
      return ["ERR_EPOCH_EXHAUSTED"];
    }
    const nextEpochStr = (baseHwm + 1n).toString(10);

    executeInMemoryRedisCommand(state, "SET", [hwmKey, nextEpochStr, "PX", String(HWM_TTL_MS)]);
    executeInMemoryRedisCommand(state, "HSET", [
      leaseKey,
      "state",
      "electing",
      "fence_epoch",
      nextEpochStr,
      "owner_server_id",
      ownerServerId,
      "owner_gen",
      ownerGen.toString(10),
      "room_incarnation",
      roomIncarnation,
      "lease_expires_at_ms",
      electExpMsStr,
    ]);
    executeInMemoryRedisCommand(state, "PEXPIRE", [leaseKey, String(electTtlMs)]);
    return ["CLAIMED", nextEpochStr];
  }

  if (lua === PROMOTE_ELECTING_TO_ACTIVE_LUA) {
    const leaseKey = keys[0]!;
    const fenceEpoch = tryDecodePositivePgBigIntString(argv[0]);
    const ownerServerId = argv[1] ?? "";
    const ownerGen = tryDecodePositivePgBigIntString(argv[2]);
    const roomIncarnation = argv[3] ?? "";
    const activeTtlMs = parsePositiveSafeMs(argv[4]);
    const nowMs = parsePositiveSafeMs(argv[5]);
    const minPttlMs = parseNonNegSafeMs(argv[6]);
    if (
      !fenceEpoch ||
      !ownerGen ||
      activeTtlMs === undefined ||
      nowMs === undefined ||
      minPttlMs === undefined ||
      activeTtlMs > MAX_SAFE_INT_MS - nowMs
    ) {
      return ["ERR_BAD_ARGS"];
    }

    const cur = executeInMemoryRedisCommand(state, "HMGET", [
      leaseKey,
      "state",
      "fence_epoch",
      "owner_server_id",
      "owner_gen",
      "room_incarnation",
    ]) as ReadonlyArray<string | null>;

    if (cur[0] !== "electing") return ["FENCED", cur[0] ?? "absent"];
    if (
      cur[1] !== fenceEpoch.toString(10) ||
      cur[2] !== ownerServerId ||
      cur[3] !== ownerGen.toString(10) ||
      cur[4] !== roomIncarnation
    ) {
      return ["FENCED", "tuple_mismatch"];
    }

    if (minPttlMs > 0) {
      const pttl = executeInMemoryRedisCommand(state, "PTTL", [leaseKey]) as number;
      if (pttl < minPttlMs) {
        return ["FENCED", "low_pttl"];
      }
    }

    executeInMemoryRedisCommand(state, "HSET", [
      leaseKey,
      "state",
      "active",
      "lease_expires_at_ms",
      String(nowMs + activeTtlMs),
    ]);
    executeInMemoryRedisCommand(state, "PEXPIRE", [leaseKey, String(activeTtlMs)]);
    return ["PROMOTED", fenceEpoch.toString(10)];
  }

  if (lua === RENEW_ROOM_LEASE_LUA) {
    const leaseKey = keys[0]!;
    const hwmKey = keys[1]!;
    const fenceEpoch = tryDecodePositivePgBigIntString(argv[0]);
    const ownerServerId = argv[1] ?? "";
    const ownerGen = tryDecodePositivePgBigIntString(argv[2]);
    const roomIncarnation = argv[3] ?? "";
    const renewTtlMs = parsePositiveSafeMs(argv[4]);
    const nowMs = parsePositiveSafeMs(argv[5]);
    if (
      !fenceEpoch ||
      !ownerGen ||
      renewTtlMs === undefined ||
      nowMs === undefined ||
      renewTtlMs > MAX_SAFE_INT_MS - nowMs
    ) {
      return ["ERR_BAD_ARGS"];
    }

    const cur = executeInMemoryRedisCommand(state, "HMGET", [
      leaseKey,
      "state",
      "fence_epoch",
      "owner_server_id",
      "owner_gen",
      "room_incarnation",
      "lease_expires_at_ms",
    ]) as ReadonlyArray<string | null>;

    if (cur[0] !== "active") return ["FENCED", cur[0] ?? "absent"];
    if (
      cur[1] !== fenceEpoch.toString(10) ||
      cur[2] !== ownerServerId ||
      cur[3] !== ownerGen.toString(10) ||
      cur[4] !== roomIncarnation
    ) {
      return ["FENCED", "tuple_mismatch"];
    }

    const storedExpMs = parsePositiveSafeMs(cur[5] ?? undefined);
    if (storedExpMs === undefined) {
      return ["ERR_CORRUPT_FENCE_STATE"];
    }
    const pttl = executeInMemoryRedisCommand(state, "PTTL", [leaseKey]) as number;
    if (pttl <= 0 || storedExpMs <= nowMs) {
      return ["FENCED", "expired"];
    }

    // Validate KEYS[2] (HWM) BEFORE mutating KEYS[1] so corrupt HWM never extends a doomed lease!
    const storedHwmRaw = executeInMemoryRedisCommand(state, "GET", [hwmKey]) as string | null;
    let validHwm: bigint | undefined;
    if (storedHwmRaw !== null) {
      validHwm = tryDecodePositivePgBigIntString(storedHwmRaw);
      if (validHwm === undefined) {
        return ["ERR_CORRUPT_FENCE_STATE"];
      }
    }

    executeInMemoryRedisCommand(state, "HSET", [
      leaseKey,
      "lease_expires_at_ms",
      String(nowMs + renewTtlMs),
    ]);
    executeInMemoryRedisCommand(state, "PEXPIRE", [leaseKey, String(renewTtlMs)]);

    if (validHwm === undefined || fenceEpoch > validHwm) {
      executeInMemoryRedisCommand(state, "SET", [
        hwmKey,
        fenceEpoch.toString(10),
        "PX",
        String(HWM_TTL_MS),
      ]);
    } else {
      executeInMemoryRedisCommand(state, "PEXPIRE", [hwmKey, String(HWM_TTL_MS)]);
    }
    return ["RENEWED", fenceEpoch.toString(10)];
  }

  if (lua === ISSUE_SPLIT_TICKET_CHECK_LUA) {
    const leaseKey = keys[0]!;
    const fenceEpoch = tryDecodePositivePgBigIntString(argv[0]);
    const ownerServerId = argv[1] ?? "";
    const ownerGen = tryDecodePositivePgBigIntString(argv[2]);
    const roomIncarnation = argv[3] ?? "";
    const minRemainingTtlMs = parsePositiveSafeMs(argv[4]);
    const nowMs = parsePositiveSafeMs(argv[5]);
    if (!fenceEpoch || !ownerGen || minRemainingTtlMs === undefined || nowMs === undefined) {
      return ["ERR_BAD_ARGS"];
    }

    const cur = executeInMemoryRedisCommand(state, "HMGET", [
      leaseKey,
      "state",
      "fence_epoch",
      "owner_server_id",
      "owner_gen",
      "room_incarnation",
      "lease_expires_at_ms",
    ]) as ReadonlyArray<string | null>;

    if (cur[0] !== "active") return ["REJECTED", cur[0] ?? "absent"];
    if (
      cur[1] !== fenceEpoch.toString(10) ||
      cur[2] !== ownerServerId ||
      cur[3] !== ownerGen.toString(10) ||
      cur[4] !== roomIncarnation
    ) {
      return ["REJECTED", "tuple_mismatch"];
    }
    const storedExpMs = parsePositiveSafeMs(cur[5] ?? undefined);
    if (storedExpMs === undefined) {
      return ["REJECTED", "corrupt_fence_state"];
    }

    const pttl = executeInMemoryRedisCommand(state, "PTTL", [leaseKey]) as number;
    if (pttl <= minRemainingTtlMs || storedExpMs <= nowMs) return ["REJECTED", "low_ttl"];
    return ["OK", String(pttl)];
  }

  if (lua === ISSUE_SPLIT_TICKET_BY_ROOM_LUA) {
    const leaseKey = keys[0]!;
    const minRemainingTtlMs = parsePositiveSafeMs(argv[0]);
    const nowMs = parsePositiveSafeMs(argv[1]);
    if (minRemainingTtlMs === undefined || nowMs === undefined) {
      return ["ERR_BAD_ARGS"];
    }

    const cur = executeInMemoryRedisCommand(state, "HMGET", [
      leaseKey,
      "state",
      "fence_epoch",
      "owner_server_id",
      "owner_gen",
      "room_incarnation",
      "lease_expires_at_ms",
    ]) as ReadonlyArray<string | null>;

    if (cur[0] !== "active") return ["REJECTED", cur[0] ?? "absent"];
    const storedEpoch = tryDecodePositivePgBigIntString(cur[1]);
    const storedOwner = cur[2];
    const storedOwnerGen = tryDecodePositivePgBigIntString(cur[3]);
    const storedInc = cur[4];
    const storedExpMs = parsePositiveSafeMs(cur[5] ?? undefined);
    if (
      storedEpoch === undefined ||
      typeof storedOwner !== "string" ||
      storedOwner.length === 0 ||
      storedOwnerGen === undefined ||
      typeof storedInc !== "string" ||
      storedInc.length === 0 ||
      storedExpMs === undefined
    ) {
      return ["REJECTED", "corrupt_fence_state"];
    }

    const pttl = executeInMemoryRedisCommand(state, "PTTL", [leaseKey]) as number;
    if (pttl <= minRemainingTtlMs || storedExpMs <= nowMs) {
      return ["REJECTED", "low_ttl"];
    }
    return [
      "OK",
      storedEpoch.toString(10),
      storedOwner,
      storedOwnerGen.toString(10),
      storedInc,
      String(pttl),
    ];
  }

  if (lua === RELEASE_ROOM_LEASE_LUA) {
    const leaseKey = keys[0]!;
    const cur = executeInMemoryRedisCommand(state, "HMGET", [
      leaseKey,
      "fence_epoch",
      "owner_server_id",
      "owner_gen",
    ]) as ReadonlyArray<string | null>;
    if (cur[0] === argv[0] && cur[1] === argv[1] && cur[2] === argv[2]) {
      return executeInMemoryRedisCommand(state, "DEL", [leaseKey]);
    }
    return 0;
  }

  throw new Error("Unknown split room Lua script");
};
