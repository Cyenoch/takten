import { describe, expect, test } from "bun:test";

import { computed, createStore, reconcile, watch } from "./index";

interface Slot {
  readonly id: string;
  count: number;
}

const inventory = () => ({
  gold: 10,
  slots: [
    { id: "sword", count: 1 },
    { id: "potion", count: 3 },
    { id: "arrow", count: 20 },
  ] as Slot[],
});

describe("stores", () => {
  test("changing one slot wakes the readers of that slot only", () => {
    const [state, set] = createStore(inventory());
    const runs = { sword: 0, potion: 0, gold: 0 };
    watch(() => void (state.slots[0]!.count, runs.sword++));
    watch(() => void (state.slots[1]!.count, runs.potion++));
    watch(() => void (state.gold, runs.gold++));

    set((s) => void (s.slots[0]!.count = 2));
    set((s) => void (s.slots[0]!.count = 2));

    expect(runs).toEqual({ sword: 2, potion: 1, gold: 1 });
    expect(state.slots[0]!.count).toBe(2);
  });

  test("writing to the state itself is refused with the path, and changes nothing", () => {
    const [state] = createStore(inventory());
    const slot = state.slots[2] as Slot;
    expect(() => {
      slot.count = 5;
    }).toThrow('"slots.2.count" can only change through the store\'s setter');
    expect(state.slots[2]!.count).toBe(20);
  });

  test("a list follows items added, removed and moved", () => {
    const [state, set] = createStore(inventory());
    const ids: string[][] = [];
    watch(() => void ids.push(state.slots.map((s) => s.id)));
    set((s) => void s.slots.push({ id: "bomb", count: 1 }));
    set((s) => void s.slots.splice(0, 1));
    set((s) => void s.slots.reverse());
    expect(ids).toEqual([
      ["sword", "potion", "arrow"],
      ["sword", "potion", "arrow", "bomb"],
      ["potion", "arrow", "bomb"],
      ["bomb", "arrow", "potion"],
    ]);
  });

  test("an object follows the keys it gains and loses", () => {
    const [state, set] = createStore<{ flags: Record<string, boolean> }>({ flags: {} });
    const keys = computed(() => Object.keys(state.flags).join(","));
    expect(keys()).toBe("");
    set((s) => void (s.flags.seen = true));
    expect(keys()).toBe("seen");
    set((s) => void delete s.flags.seen);
    expect(keys()).toBe("");
  });

  test("reconciling data read from the simulation wakes what changed and keeps keyed items", () => {
    const [state, set] = createStore(inventory());
    const potion = state.slots[1];
    const arrow = state.slots[2];
    const counts: string[] = [];
    let order = 0;
    for (const i of [0, 1, 2]) {
      watch(() => void counts.push(`${i}:${state.slots[i]!.id}=${state.slots[i]!.count}`));
    }
    watch(() => void (state.slots.length, order++));
    counts.length = 0;

    const read = {
      gold: 10,
      slots: [
        { id: "sword", count: 1 },
        { id: "arrow", count: 19 },
        { id: "potion", count: 3 },
      ],
    };
    set(reconcile(read, { key: "id" }));

    expect(counts.sort()).toEqual(["1:arrow=19", "2:potion=3"]);
    expect(state.slots[1]).toBe(arrow);
    expect(state.slots[2]).toBe(potion);
    expect(order).toBe(1);

    read.slots[0]!.count = 99;
    expect(state.slots[0]!.count).toBe(1);
  });

  test("reconciling equal data wakes nothing", () => {
    const [state, set] = createStore(inventory());
    let runs = 0;
    watch(() => void (JSON.stringify(state), runs++));
    set(reconcile(inventory(), { key: "id" }));
    expect(runs).toBe(1);
  });

  test("an item twice in the new data does not become one shared item", () => {
    const [state, set] = createStore({ slots: [{ id: "a", count: 1 }] });
    set(
      reconcile(
        {
          slots: [
            { id: "a", count: 2 },
            { id: "a", count: 3 },
          ],
        },
        { key: "id" },
      ),
    );
    expect(state.slots.map((s) => s.count)).toEqual([2, 3]);
    expect(state.slots[0]).not.toBe(state.slots[1]);
  });

  test("reconciling equal data with items that lack the key, or share one, wakes nothing", () => {
    const data = () => ({
      slots: [
        { id: "a", count: 2, stats: [{ name: "atk", value: 10 }] },
        { id: "a", count: 3, stats: [] },
      ],
      grid: [
        [1, 2],
        [3, 4],
      ],
    });
    const [state, set] = createStore(data());
    set(reconcile(data(), { key: "id" }));
    let runs = 0;
    watch(() => void (JSON.stringify(state), runs++));
    const first = state.slots[0];
    set(reconcile(data(), { key: "id" }));
    set(reconcile(data(), { key: "id" }));
    expect(runs).toBe(1);
    expect(state.slots[0]).toBe(first);
  });

  test("a list built from the store's own items keeps them as they are", () => {
    const [state, set] = createStore(inventory());
    const [, potion, arrow] = state.slots;
    set((s) => void (s.slots = s.slots.filter((slot) => slot.id !== "sword")));
    expect(state.slots[0]).toBe(potion);
    expect(state.slots[1]).toBe(arrow);
    set((s) => void (s.slots = [...s.slots]));
    expect(state.slots[0]).toBe(potion);
  });

  test("one store's setter cannot change another store", () => {
    const [, setA] = createStore({ x: 1 });
    const [b] = createStore({ y: 1 });
    expect(() => setA(() => void ((b as { y: number }).y = 99))).toThrow('"y" can only change');
    expect(b.y).toBe(1);
  });

  test("keys that come and go are still followed when they come back", () => {
    const [state, set] = createStore<{ seen: Record<string, number> }>({ seen: {} });
    const values: (number | undefined)[] = [];
    watch(() => void values.push(state.seen.boss));
    set((s) => void (s.seen.boss = 1));
    set((s) => void delete s.seen.boss);
    set((s) => void (s.seen.boss = 2));
    expect(values).toEqual([undefined, 1, undefined, 2]);
  });

  test("one object at two places becomes two items when the new data differs", () => {
    const shared = { id: "a", count: 0 };
    for (const key of [undefined, "id"]) {
      const [state, set] = createStore({ slots: [shared, shared] });
      set(
        reconcile(
          {
            slots: [
              { id: "a", count: 2 },
              { id: "a", count: 3 },
            ],
          },
          { ...(key !== undefined && { key }) },
        ),
      );
      expect(state.slots.map((s) => s.count)).toEqual([2, 3]);
    }
  });

  test("copying objects between stores isolates nodes and raw state with zero aliasing", () => {
    const [a, setA] = createStore<{ item: { x: number }; wrap?: { inner: { x: number } } }>({
      item: { x: 1 },
    });
    const [b, setB] = createStore<{ item: { x: number } }>({ item: { x: 10 } });

    const seenA: number[] = [];
    const seenB: number[] = [];
    watch(() => void seenA.push(a.item.x));
    watch(() => void seenB.push(b.item.x));

    // Copy sub-object from store B into store A (both directly and nested inside a new plain object).
    setA((draft) => {
      draft.item = b.item as { x: number };
      draft.wrap = { inner: b.item as { x: number } };
    });
    expect(a.item.x).toBe(10);
    expect(a.wrap?.inner.x).toBe(10);

    // Mutating through setA succeeds and wakes A without mutating B.
    setA((draft) => {
      draft.item.x = 20;
      draft.wrap!.inner.x = 25;
    });
    expect(a.item.x).toBe(20);
    expect(a.wrap?.inner.x).toBe(25);
    expect(b.item.x).toBe(10);

    // Mutating through setB wakes B without mutating A.
    setB((draft) => {
      draft.item.x = 99;
    });
    expect(b.item.x).toBe(99);
    expect(a.item.x).toBe(20);
    expect(a.wrap?.inner.x).toBe(25);
    expect(seenA).toEqual([1, 10, 20]);
    expect(seenB).toEqual([10, 99]);

    // Initializing two stores from the same raw object also isolates them completely.
    const shared = { nested: { count: 1 } };
    const [s1, set1] = createStore(shared);
    const [s2, set2] = createStore(shared);
    set1((d) => void (d.nested.count = 5));
    expect(s1.nested.count).toBe(5);
    expect(s2.nested.count).toBe(1);
    set2((d) => void (d.nested.count = 9));
    expect(s1.nested.count).toBe(5);
    expect(s2.nested.count).toBe(9);
  });
});
