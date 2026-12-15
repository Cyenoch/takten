import { describe, expect, test } from "bun:test";

import {
  createFrecencyStore,
  createMemoryFrecencyStorage,
  DEFAULT_FRECENCY_STORAGE_KEY,
} from "../frecency";

describe("commandDialog frecency store", () => {
  test("applies exponential half-life decay so recent use outranks stale use", () => {
    let now = 1_000_000;
    const halfLifeMs = 1_000;
    const storage = createMemoryFrecencyStorage();
    const store = createFrecencyStore({
      storage,
      halfLifeMs,
      now: () => now,
    });

    store.recordUse("old.cmd");
    store.recordUse("old.cmd");
    expect(store.scoreOf("old.cmd")).toBeCloseTo(2, 6);

    now += 2 * halfLifeMs;
    expect(store.scoreOf("old.cmd")).toBeCloseTo(0.5, 6);

    store.recordUse("fresh.cmd");
    expect(store.topIds(5)).toEqual(["fresh.cmd", "old.cmd"]);
  });

  test("persists across store instances via injected storage and bounds capacity", () => {
    let now = 10_000;
    const storage = createMemoryFrecencyStorage();
    const storeA = createFrecencyStore({
      storage,
      maxEntries: 3,
      halfLifeMs: 10_000,
      now: () => now,
    });

    storeA.recordUse("a");
    now += 100;
    storeA.recordUse("b");
    now += 100;
    storeA.recordUse("c");
    now += 100;
    storeA.recordUse("d");

    expect(storeA.snapshot()).toHaveLength(3);
    expect(storeA.scoreOf("a")).toBe(0);

    const storeB = createFrecencyStore({
      storage,
      maxEntries: 3,
      halfLifeMs: 10_000,
      now: () => now,
    });
    expect(storeB.topIds(5)).toEqual(["d", "c", "b"]);
  });

  test("rejects invalid maxEntries, halfLifeMs, and timestamps without poisoning records", () => {
    const storage = createMemoryFrecencyStorage();
    expect(() => createFrecencyStore({ storage, maxEntries: 1.5 })).toThrow(RangeError);
    expect(() => createFrecencyStore({ storage, maxEntries: Number.NaN })).toThrow(RangeError);
    expect(() => createFrecencyStore({ storage, maxEntries: Number.POSITIVE_INFINITY })).toThrow(
      RangeError,
    );
    expect(() => createFrecencyStore({ storage, maxEntries: 0 })).toThrow(RangeError);
    expect(() => createFrecencyStore({ storage, halfLifeMs: 0 })).toThrow(RangeError);
    expect(() => createFrecencyStore({ storage, halfLifeMs: Number.NaN })).toThrow(RangeError);

    let now = 5_000;
    const store = createFrecencyStore({ storage, halfLifeMs: 1_000, now: () => now });
    store.recordUse("save", 5_000);

    expect(() => store.recordUse("save", Number.NaN)).toThrow(RangeError);
    expect(() => store.recordUse("save", -10)).toThrow(RangeError);
    expect(() => store.scoreOf("save", Number.NaN)).toThrow(RangeError);
    expect(() => store.topIds(5, -1)).toThrow(RangeError);

    // Valid existing record remains completely intact and persists cleanly
    expect(store.scoreOf("save", 5_000)).toBe(1);
    const reloaded = createFrecencyStore({ storage, halfLifeMs: 1_000, now: () => now });
    expect(reloaded.topIds()).toEqual(["save"]);
  });

  test("ignores corrupted stored JSON and drops implausible future timestamps across fresh restarts", () => {
    const storage = createMemoryFrecencyStorage();
    storage.setItem(DEFAULT_FRECENCY_STORAGE_KEY, "{not valid json");
    const store = createFrecencyStore({ storage });
    expect(store.snapshot()).toEqual([]);

    storage.setItem(
      DEFAULT_FRECENCY_STORAGE_KEY,
      JSON.stringify([
        { id: "", count: 1, lastUsedAt: 1 },
        { id: "bad-count", count: -5, lastUsedAt: 1 },
        { id: "negative-ts", count: 2, lastUsedAt: -100 },
        { id: "future-ts", count: 1, lastUsedAt: 1e16 },
        { id: "valid", count: 2, lastUsedAt: 1_000 },
      ]),
    );

    // Multi-open persistence probe at t = 1000, 3000, 9000: persisted 1e16 entry stays dropped
    for (const openAt of [1_000, 3_000, 9_000]) {
      const reopened = createFrecencyStore({ storage, halfLifeMs: 1_000, now: () => openAt });
      expect(reopened.scoreOf("negative-ts")).toBe(0);
      expect(reopened.scoreOf("future-ts")).toBe(0);
      expect(reopened.topIds()).toEqual(["valid"]);
    }
  });
});
