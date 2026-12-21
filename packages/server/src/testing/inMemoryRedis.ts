import { CryptoHasher } from "bun";
import { Deferred, Effect, Layer } from "effect";
import { Redis } from "effect/persistence";

import { RATE_LIMIT_WINDOW_LUA, RELEASE_LOCK_LUA, RENEW_LOCK_LUA } from "../redis/index";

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
