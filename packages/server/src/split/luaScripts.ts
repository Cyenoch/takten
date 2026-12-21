import { Redis } from "effect/persistence";

export const MAX_PG_BIGINT_STR = "9223372036854775807";
export const MAX_SAFE_INT_MS_STR = "9007199254740991";
const HWM_TTL_MS = 86_400_000;

/**
 * Shared Lua 5.1 positive decimal `BIGINT` (`[1, 9223372036854775807]`) and safe-int ms helper preamble.
 * Never calls `tonumber()` on 64-bit epochs because Lua 5.1 uses IEEE-754 double (`<= 2^53`).
 */
export const LUA_U64_HELPERS = `
local MAX_PG_BIGINT_STR = "${MAX_PG_BIGINT_STR}"
local MAX_SAFE_INT_MS_STR = "${MAX_SAFE_INT_MS_STR}"

local function u64Gt(a, b)
  if #a ~= #b then
    return #a > #b
  end
  return a > b
end

local function u64Max(a, b)
  if u64Gt(a, b) then
    return a
  end
  return b
end

local function parseStrictPositivePgBigInt(s)
  if type(s) ~= "string" or #s < 1 or #s > 19 then
    return nil
  end
  if string.match(s, "^[1-9][0-9]*$") == nil then
    return nil
  end
  if u64Gt(s, MAX_PG_BIGINT_STR) then
    return nil
  end
  return s
end

local function parsePgHighWaterArg(s)
  if s == "0" then
    return "0"
  end
  return parseStrictPositivePgBigInt(s)
end

local function parseStoredHwmOrAbsent(s)
  if s == false then
    return "0"
  end
  return parseStrictPositivePgBigInt(s)
end

local function parsePositiveSafeIntMs(s)
  if type(s) ~= "string" or #s < 1 or #s > 16 then
    return nil
  end
  if string.match(s, "^[1-9][0-9]*$") == nil then
    return nil
  end
  if u64Gt(s, MAX_SAFE_INT_MS_STR) then
    return nil
  end
  return s
end

local function parseNonNegSafeIntMs(s)
  if s == "0" then
    return "0"
  end
  return parsePositiveSafeIntMs(s)
end

local function addSafeIntMs(nowStr, ttlStr)
  local nowNum = tonumber(nowStr)
  local ttlNum = tonumber(ttlStr)
  if nowNum == nil or ttlNum == nil or ttlNum > 9007199254740991 - nowNum then
    return nil
  end
  return string.format("%.0f", nowNum + ttlNum)
end

local function u64AddOne(s)
  if s == "0" then
    return "1"
  end
  local digits = {}
  local carry = 1
  for i = #s, 1, -1 do
    local d = (string.byte(s, i) - 48) + carry
    if d >= 10 then
      digits[i] = string.char(48 + (d - 10))
      carry = 1
    else
      digits[i] = string.char(48 + d)
      carry = 0
    end
  end
  local res = table.concat(digits)
  if carry == 1 then
    res = "1" .. res
  end
  if u64Gt(res, MAX_PG_BIGINT_STR) then
    return nil
  end
  return res
end
`.trim();

/**
 * KEYS[1] = leaseKey (`takten:room:lease:<roomId>`)
 * KEYS[2] = hwmKey (`takten:room:hwm:<roomId>`)
 * ARGV[1] = pgHighWaterEpoch (`"0"` or canonical positive int8 string)
 * ARGV[2] = ownerServerId
 * ARGV[3] = ownerGen (canonical positive int8 string)
 * ARGV[4] = roomIncarnation
 * ARGV[5] = electTtlMs (positive safe integer ms string)
 * ARGV[6] = nowMs (positive safe integer ms string)
 */
export const CLAIM_ROOM_LEASE_LUA = `
${LUA_U64_HELPERS}

local pgHwm = parsePgHighWaterArg(ARGV[1])
local ownerServerId = ARGV[2]
local ownerGen = parseStrictPositivePgBigInt(ARGV[3])
local roomIncarnation = ARGV[4]
local electTtlStr = parsePositiveSafeIntMs(ARGV[5])
local nowMsStr = parsePositiveSafeIntMs(ARGV[6])

if not pgHwm or not ownerGen or not electTtlStr or not nowMsStr or type(ownerServerId) ~= "string" or #ownerServerId == 0 or type(roomIncarnation) ~= "string" or #roomIncarnation == 0 then
  return { "ERR_BAD_ARGS" }
end

local electExpMsStr = addSafeIntMs(nowMsStr, electTtlStr)
if not electExpMsStr then
  return { "ERR_BAD_ARGS" }
end

local prevEpoch = "0"
if redis.call("EXISTS", KEYS[1]) == 1 then
  local storedState = redis.call("HGET", KEYS[1], "state")
  local storedEpoch = parseStrictPositivePgBigInt(redis.call("HGET", KEYS[1], "fence_epoch"))
  local storedExpMs = parsePositiveSafeIntMs(redis.call("HGET", KEYS[1], "lease_expires_at_ms"))
  local storedOwner = redis.call("HGET", KEYS[1], "owner_server_id")
  local storedOwnerGen = parseStrictPositivePgBigInt(redis.call("HGET", KEYS[1], "owner_gen"))
  local storedInc = redis.call("HGET", KEYS[1], "room_incarnation")

  if (storedState ~= "electing" and storedState ~= "active") or not storedEpoch or not storedExpMs or type(storedOwner) ~= "string" or #storedOwner == 0 or not storedOwnerGen or type(storedInc) ~= "string" or #storedInc == 0 then
    return { "ERR_CORRUPT_FENCE_STATE" }
  end

  local pttl = redis.call("PTTL", KEYS[1])
  if pttl > 0 and u64Gt(storedExpMs, nowMsStr) then
    return { "HELD", storedState, storedOwner, storedEpoch }
  end
  prevEpoch = storedEpoch
end

local redisHwm = parseStoredHwmOrAbsent(redis.call("GET", KEYS[2]))
if not redisHwm then
  return { "ERR_CORRUPT_FENCE_STATE" }
end

local highWater = u64Max(u64Max(pgHwm, redisHwm), prevEpoch)
local nextEpoch = u64AddOne(highWater)
if not nextEpoch then
  return { "ERR_EPOCH_EXHAUSTED" }
end

redis.call("SET", KEYS[2], nextEpoch, "PX", ${HWM_TTL_MS})
redis.call(
  "HSET",
  KEYS[1],
  "state", "electing",
  "fence_epoch", nextEpoch,
  "owner_server_id", ownerServerId,
  "owner_gen", ownerGen,
  "room_incarnation", roomIncarnation,
  "lease_expires_at_ms", electExpMsStr
)
redis.call("PEXPIRE", KEYS[1], tonumber(electTtlStr))

return { "CLAIMED", nextEpoch }
`.trim();

/**
 * KEYS[1] = leaseKey (`takten:room:lease:<roomId>`)
 * ARGV[1] = fenceEpoch
 * ARGV[2] = ownerServerId
 * ARGV[3] = ownerGen
 * ARGV[4] = roomIncarnation
 * ARGV[5] = activeTtlMs
 * ARGV[6] = nowMs
 * ARGV[7] = minPromotePttlMs (`"0"` disables minimum PTTL gate)
 */
export const PROMOTE_ELECTING_TO_ACTIVE_LUA = `
${LUA_U64_HELPERS}

local fenceEpoch = parseStrictPositivePgBigInt(ARGV[1])
local ownerServerId = ARGV[2]
local ownerGen = parseStrictPositivePgBigInt(ARGV[3])
local roomIncarnation = ARGV[4]
local activeTtlStr = parsePositiveSafeIntMs(ARGV[5])
local nowMsStr = parsePositiveSafeIntMs(ARGV[6])
local minPromotePttlStr = parseNonNegSafeIntMs(ARGV[7])

if not fenceEpoch or not ownerGen or not activeTtlStr or not nowMsStr or not minPromotePttlStr then
  return { "ERR_BAD_ARGS" }
end

local activeExpMsStr = addSafeIntMs(nowMsStr, activeTtlStr)
if not activeExpMsStr then
  return { "ERR_BAD_ARGS" }
end

local cur = redis.call("HMGET", KEYS[1], "state", "fence_epoch", "owner_server_id", "owner_gen", "room_incarnation")
if cur[1] ~= "electing" then
  return { "FENCED", cur[1] or "absent" }
end
if cur[2] ~= fenceEpoch or cur[3] ~= ownerServerId or cur[4] ~= ownerGen or cur[5] ~= roomIncarnation then
  return { "FENCED", "tuple_mismatch" }
end

local minPttl = tonumber(minPromotePttlStr)
if minPttl > 0 then
  local pttl = redis.call("PTTL", KEYS[1])
  if pttl < minPttl then
    return { "FENCED", "low_pttl" }
  end
end

redis.call("HSET", KEYS[1], "state", "active", "lease_expires_at_ms", activeExpMsStr)
redis.call("PEXPIRE", KEYS[1], tonumber(activeTtlStr))
return { "PROMOTED", fenceEpoch }
`.trim();

/**
 * KEYS[1] = leaseKey (`takten:room:lease:<roomId>`)
 * KEYS[2] = hwmKey (`takten:room:hwm:<roomId>`)
 * ARGV[1] = fenceEpoch
 * ARGV[2] = ownerServerId
 * ARGV[3] = ownerGen
 * ARGV[4] = roomIncarnation
 * ARGV[5] = renewTtlMs
 * ARGV[6] = nowMs
 */
export const RENEW_ROOM_LEASE_LUA = `
${LUA_U64_HELPERS}

local fenceEpoch = parseStrictPositivePgBigInt(ARGV[1])
local ownerServerId = ARGV[2]
local ownerGen = parseStrictPositivePgBigInt(ARGV[3])
local roomIncarnation = ARGV[4]
local renewTtlStr = parsePositiveSafeIntMs(ARGV[5])
local nowMsStr = parsePositiveSafeIntMs(ARGV[6])

if not fenceEpoch or not ownerGen or not renewTtlStr or not nowMsStr then
  return { "ERR_BAD_ARGS" }
end

local renewExpMsStr = addSafeIntMs(nowMsStr, renewTtlStr)
if not renewExpMsStr then
  return { "ERR_BAD_ARGS" }
end

local cur = redis.call("HMGET", KEYS[1], "state", "fence_epoch", "owner_server_id", "owner_gen", "room_incarnation", "lease_expires_at_ms")
if cur[1] ~= "active" then
  return { "FENCED", cur[1] or "absent" }
end
if cur[2] ~= fenceEpoch or cur[3] ~= ownerServerId or cur[4] ~= ownerGen or cur[5] ~= roomIncarnation then
  return { "FENCED", "tuple_mismatch" }
end

local storedExpMs = parsePositiveSafeIntMs(cur[6])
if not storedExpMs then
  return { "ERR_CORRUPT_FENCE_STATE" }
end

local pttl = redis.call("PTTL", KEYS[1])
if pttl <= 0 or not u64Gt(storedExpMs, nowMsStr) then
  return { "FENCED", "expired" }
end

local hwm = parseStoredHwmOrAbsent(redis.call("GET", KEYS[2]))
if not hwm then
  return { "ERR_CORRUPT_FENCE_STATE" }
end

redis.call("HSET", KEYS[1], "lease_expires_at_ms", renewExpMsStr)
redis.call("PEXPIRE", KEYS[1], tonumber(renewTtlStr))

if hwm == "0" or u64Gt(fenceEpoch, hwm) then
  redis.call("SET", KEYS[2], fenceEpoch, "PX", ${HWM_TTL_MS})
else
  redis.call("PEXPIRE", KEYS[2], ${HWM_TTL_MS})
end

return { "RENEWED", fenceEpoch }
`.trim();

/**
 * KEYS[1] = leaseKey (`takten:room:lease:<roomId>`)
 * ARGV[1] = fenceEpoch
 * ARGV[2] = ownerServerId
 * ARGV[3] = ownerGen
 * ARGV[4] = roomIncarnation
 * ARGV[5] = minRemainingTtlMs
 * ARGV[6] = nowMs
 */
export const ISSUE_SPLIT_TICKET_CHECK_LUA = `
${LUA_U64_HELPERS}

local fenceEpoch = parseStrictPositivePgBigInt(ARGV[1])
local ownerServerId = ARGV[2]
local ownerGen = parseStrictPositivePgBigInt(ARGV[3])
local roomIncarnation = ARGV[4]
local minRemainingTtlStr = parsePositiveSafeIntMs(ARGV[5])
local nowMsStr = parsePositiveSafeIntMs(ARGV[6])

if not fenceEpoch or not ownerGen or not minRemainingTtlStr or not nowMsStr then
  return { "ERR_BAD_ARGS" }
end

local cur = redis.call("HMGET", KEYS[1], "state", "fence_epoch", "owner_server_id", "owner_gen", "room_incarnation", "lease_expires_at_ms")
if cur[1] ~= "active" then
  return { "REJECTED", cur[1] or "absent" }
end
if cur[2] ~= fenceEpoch or cur[3] ~= ownerServerId or cur[4] ~= ownerGen or cur[5] ~= roomIncarnation then
  return { "REJECTED", "tuple_mismatch" }
end

local storedExpMs = parsePositiveSafeIntMs(cur[6])
if not storedExpMs then
  return { "REJECTED", "corrupt_fence_state" }
end

local pttl = redis.call("PTTL", KEYS[1])
if pttl <= tonumber(minRemainingTtlStr) or not u64Gt(storedExpMs, nowMsStr) then
  return { "REJECTED", "low_ttl" }
end

return { "OK", tostring(pttl) }
`.trim();

/**
 * Gateway/API-side atomic Split ticket read: reads active lease metadata from `KEYS[1]`
 * ONLY when `state == "active"` and `PTTL > minRemainingTtlMs`.
 * Rejects `"absent"`, `"electing"`, `"corrupt_fence_state"`, and `"low_ttl"` deterministically.
 */
export const ISSUE_SPLIT_TICKET_BY_ROOM_LUA = `
${LUA_U64_HELPERS}

local minRemainingTtlStr = parsePositiveSafeIntMs(ARGV[1])
local nowMsStr = parsePositiveSafeIntMs(ARGV[2])

if not minRemainingTtlStr or not nowMsStr then
  return { "ERR_BAD_ARGS" }
end

local cur = redis.call("HMGET", KEYS[1], "state", "fence_epoch", "owner_server_id", "owner_gen", "room_incarnation", "lease_expires_at_ms")
if cur[1] ~= "active" then
  return { "REJECTED", cur[1] or "absent" }
end

local storedEpoch = parseStrictPositivePgBigInt(cur[2])
local storedOwner = cur[3]
local storedOwnerGen = parseStrictPositivePgBigInt(cur[4])
local storedInc = cur[5]
local storedExpMs = parsePositiveSafeIntMs(cur[6])

if not storedEpoch or type(storedOwner) ~= "string" or #storedOwner == 0 or not storedOwnerGen or type(storedInc) ~= "string" or #storedInc == 0 or not storedExpMs then
  return { "REJECTED", "corrupt_fence_state" }
end

local pttl = redis.call("PTTL", KEYS[1])
if pttl <= tonumber(minRemainingTtlStr) or not u64Gt(storedExpMs, nowMsStr) then
  return { "REJECTED", "low_ttl" }
end

return { "OK", storedEpoch, storedOwner, storedOwnerGen, storedInc, tostring(pttl) }
`.trim();

export const RELEASE_ROOM_LEASE_LUA = `
local cur = redis.call("HMGET", KEYS[1], "fence_epoch", "owner_server_id", "owner_gen")
if cur[1] == ARGV[1] and cur[2] == ARGV[2] and cur[3] == ARGV[3] then
  return redis.call("DEL", KEYS[1])
end
return 0
`.trim();

export const claimRoomLeaseScript = Redis.script(
  (
    leaseKey: string,
    hwmKey: string,
    pgHighWaterEpoch: string,
    ownerServerId: string,
    ownerGen: string,
    roomIncarnation: string,
    electTtlMs: number,
    nowMs = Date.now(),
  ) => [
    leaseKey,
    hwmKey,
    pgHighWaterEpoch,
    ownerServerId,
    ownerGen,
    roomIncarnation,
    String(electTtlMs),
    String(Math.trunc(nowMs)),
  ],
  { lua: CLAIM_ROOM_LEASE_LUA, numberOfKeys: 2 },
).withReturnType<ReadonlyArray<string>>();

export const promoteElectingToActiveScript = Redis.script(
  (
    leaseKey: string,
    fenceEpoch: string,
    ownerServerId: string,
    ownerGen: string,
    roomIncarnation: string,
    activeTtlMs: number,
    nowMs = Date.now(),
    minPromotePttlMs = 0,
  ) => [
    leaseKey,
    fenceEpoch,
    ownerServerId,
    ownerGen,
    roomIncarnation,
    String(activeTtlMs),
    String(Math.trunc(nowMs)),
    String(Math.max(0, Math.trunc(minPromotePttlMs))),
  ],
  { lua: PROMOTE_ELECTING_TO_ACTIVE_LUA, numberOfKeys: 1 },
).withReturnType<ReadonlyArray<string>>();

export const renewRoomLeaseScript = Redis.script(
  (
    leaseKey: string,
    hwmKey: string,
    fenceEpoch: string,
    ownerServerId: string,
    ownerGen: string,
    roomIncarnation: string,
    renewTtlMs: number,
    nowMs = Date.now(),
  ) => [
    leaseKey,
    hwmKey,
    fenceEpoch,
    ownerServerId,
    ownerGen,
    roomIncarnation,
    String(renewTtlMs),
    String(Math.trunc(nowMs)),
  ],
  { lua: RENEW_ROOM_LEASE_LUA, numberOfKeys: 2 },
).withReturnType<ReadonlyArray<string>>();

export const issueSplitTicketCheckScript = Redis.script(
  (
    leaseKey: string,
    fenceEpoch: string,
    ownerServerId: string,
    ownerGen: string,
    roomIncarnation: string,
    minRemainingTtlMs: number,
    nowMs = Date.now(),
  ) => [
    leaseKey,
    fenceEpoch,
    ownerServerId,
    ownerGen,
    roomIncarnation,
    String(minRemainingTtlMs),
    String(Math.trunc(nowMs)),
  ],
  { lua: ISSUE_SPLIT_TICKET_CHECK_LUA, numberOfKeys: 1 },
).withReturnType<ReadonlyArray<string>>();

export const issueSplitTicketByRoomScript = Redis.script(
  (leaseKey: string, minRemainingTtlMs: number, nowMs = Date.now()) => [
    leaseKey,
    String(minRemainingTtlMs),
    String(Math.trunc(nowMs)),
  ],
  { lua: ISSUE_SPLIT_TICKET_BY_ROOM_LUA, numberOfKeys: 1 },
).withReturnType<ReadonlyArray<string>>();

export const releaseRoomLeaseScript = Redis.script(
  (leaseKey: string, fenceEpoch: string, ownerServerId: string, ownerGen: string) => [
    leaseKey,
    fenceEpoch,
    ownerServerId,
    ownerGen,
  ],
  { lua: RELEASE_ROOM_LEASE_LUA, numberOfKeys: 1 },
).withReturnType<number>();
