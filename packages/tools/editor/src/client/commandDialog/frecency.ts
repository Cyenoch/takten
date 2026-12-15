import { compareAscii } from "../code/searchModel";

export interface FrecencyStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface FrecencyRecord {
  readonly id: string;
  readonly count: number;
  readonly lastUsedAt: number;
}

export interface FrecencyStoreOptions {
  readonly storage?: FrecencyStorage;
  readonly storageKey?: string;
  readonly maxEntries?: number;
  readonly halfLifeMs?: number;
  readonly now?: () => number;
}

export const DEFAULT_FRECENCY_STORAGE_KEY = "takten.editor.commandDialog.frecency.v1";
export const DEFAULT_FRECENCY_MAX_ENTRIES = 200;
export const DEFAULT_FRECENCY_HALF_LIFE_MS = 3 * 24 * 60 * 60 * 1000;
const MAX_ACCUMULATED_COUNT = 1_000_000;

/** In-memory `FrecencyStorage` adapter safe for headless/SSR/Node tests. */
export function createMemoryFrecencyStorage(): FrecencyStorage {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
  };
}

function validateMaxEntries(value: number | undefined): number {
  const maxEntries = value ?? DEFAULT_FRECENCY_MAX_ENTRIES;
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
    throw new RangeError(`maxEntries must be a positive safe integer, got ${String(maxEntries)}`);
  }
  return maxEntries;
}

function validateHalfLifeMs(value: number | undefined): number {
  const halfLifeMs = value ?? DEFAULT_FRECENCY_HALF_LIFE_MS;
  if (!Number.isFinite(halfLifeMs) || halfLifeMs <= 0) {
    throw new RangeError(`halfLifeMs must be a finite positive number, got ${String(halfLifeMs)}`);
  }
  return halfLifeMs;
}

function validateTimestamp(at: number, context: string): number {
  if (!Number.isFinite(at) || at < 0) {
    throw new RangeError(
      `${context} timestamp must be a finite non-negative number, got ${String(at)}`,
    );
  }
  return at;
}

function decayedCount(record: FrecencyRecord, now: number, halfLifeMs: number): number {
  const ageMs = Math.max(0, now - record.lastUsedAt);
  return record.count * 0.5 ** (ageMs / halfLifeMs);
}

function isValidRecord(value: unknown): value is FrecencyRecord {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.id === "string" &&
    candidate.id.length > 0 &&
    typeof candidate.count === "number" &&
    Number.isFinite(candidate.count) &&
    candidate.count > 0 &&
    typeof candidate.lastUsedAt === "number" &&
    Number.isFinite(candidate.lastUsedAt) &&
    candidate.lastUsedAt >= 0
  );
}

function loadRecords(
  storage: FrecencyStorage | undefined,
  storageKey: string,
  loadTime: number,
): Map<string, FrecencyRecord> {
  const map = new Map<string, FrecencyRecord>();
  if (!storage) return map;
  const raw = storage.getItem(storageKey);
  if (!raw) return map;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return map;
  }
  if (!Array.isArray(parsed)) return map;
  for (const item of parsed) {
    if (isValidRecord(item) && item.lastUsedAt <= loadTime) {
      map.set(item.id, {
        id: item.id,
        count: Math.min(MAX_ACCUMULATED_COUNT, item.count),
        lastUsedAt: item.lastUsedAt,
      });
    }
  }
  return map;
}

export interface FrecencyStore {
  recordUse(id: string, at?: number): void;
  scoreOf(id: string, at?: number): number;
  topIds(limit?: number, at?: number): readonly string[];
  snapshot(): readonly FrecencyRecord[];
  remove(id: string): void;
  clear(): void;
}

/**
 * Pure bounded exponential-decay frecency store with injected storage.
 * Validates capacity, half-life, and timestamps explicitly before mutating state.
 */
export function createFrecencyStore(options: FrecencyStoreOptions = {}): FrecencyStore {
  const storage = options.storage;
  const storageKey = options.storageKey ?? DEFAULT_FRECENCY_STORAGE_KEY;
  const maxEntries = validateMaxEntries(options.maxEntries);
  const halfLifeMs = validateHalfLifeMs(options.halfLifeMs);
  const rawClock = options.now ?? (() => Date.now());
  const readNow = (): number => validateTimestamp(rawClock(), "clock");

  const initNow = readNow();
  const records = loadRecords(storage, storageKey, initNow);

  const rankedEntries = (at: number): FrecencyRecord[] =>
    [...records.values()].sort(
      (a, b) =>
        decayedCount(b, at, halfLifeMs) - decayedCount(a, at, halfLifeMs) ||
        b.lastUsedAt - a.lastUsedAt ||
        compareAscii(a.id, b.id),
    );

  const pruneToCapacity = (at: number): void => {
    if (records.size <= maxEntries) return;
    const sorted = rankedEntries(at);
    for (let i = maxEntries; i < sorted.length; i++) {
      const victim = sorted[i];
      if (victim) records.delete(victim.id);
    }
  };

  const persist = (): void => {
    if (!storage) return;
    storage.setItem(storageKey, JSON.stringify([...records.values()]));
  };

  pruneToCapacity(initNow);

  return {
    recordUse(id: string, at?: number) {
      const timestamp = at === undefined ? readNow() : validateTimestamp(at, "recordUse");
      if (id.length === 0) return;
      const prev = records.get(id);
      const count = Math.min(
        MAX_ACCUMULATED_COUNT,
        prev ? decayedCount(prev, timestamp, halfLifeMs) + 1 : 1,
      );
      const lastUsedAt = prev ? Math.max(prev.lastUsedAt, timestamp) : timestamp;
      records.set(id, { id, count, lastUsedAt });
      pruneToCapacity(timestamp);
      persist();
    },

    scoreOf(id: string, at?: number) {
      const timestamp = at === undefined ? readNow() : validateTimestamp(at, "scoreOf");
      const rec = records.get(id);
      return rec ? decayedCount(rec, timestamp, halfLifeMs) : 0;
    },

    topIds(limit = records.size, at?: number) {
      const timestamp = at === undefined ? readNow() : validateTimestamp(at, "topIds");
      if (!Number.isFinite(limit) || limit <= 0) return [];
      const clampedLimit = Math.floor(limit);
      return rankedEntries(timestamp)
        .slice(0, clampedLimit)
        .map((r) => r.id);
    },

    snapshot() {
      return [...records.values()];
    },

    remove(id: string) {
      if (records.delete(id)) persist();
    },

    clear() {
      records.clear();
      persist();
    },
  };
}
