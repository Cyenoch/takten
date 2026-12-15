import { describe, expect, test } from "bun:test";

import {
  batch,
  computed,
  createRoot,
  createScope,
  createSelector,
  on,
  onCleanup,
  signal,
  untrack,
  watch,
} from "./index";

describe("signals", () => {
  test("a diamond runs its watcher once per change and never with half-updated values", () => {
    const n = signal(1);
    const double = computed(() => n() * 2);
    const triple = computed(() => n() * 3);
    const seen: number[] = [];
    watch(() => void seen.push(double() + triple()));
    n.set(2);
    expect(seen).toEqual([5, 10]);
  });

  test("a watcher does not run when the computed it reads keeps its value", () => {
    const hp = signal(10);
    const alive = computed(() => hp() > 0);
    let runs = 0;
    watch(() => {
      alive();
      runs++;
    });
    hp.set(5);
    expect(runs).toBe(1);
    hp.set(0);
    expect(runs).toBe(2);
  });

  test("dependencies follow the branch that ran last", () => {
    const useA = signal(true);
    const a = signal("a");
    const b = signal("b");
    const seen: string[] = [];
    watch(() => void seen.push(useA() ? a() : b()));
    useA.set(false);
    a.set("a2");
    b.set("b2");
    expect(seen).toEqual(["a", "b", "b2"]);
  });

  test("batch collects several writes into one run; untrack reads without subscribing", () => {
    const a = signal(1);
    const b = signal(1);
    let runs = 0;
    watch(() => {
      a();
      untrack(b);
      runs++;
    });
    batch(() => {
      a.set(2);
      a.set(3);
    });
    b.set(2);
    expect(runs).toBe(2);
  });

  test("disposing a root stops nested watchers and runs cleanups", () => {
    const n = signal(0);
    const log: string[] = [];
    const dispose = createRoot((stop) => {
      watch(() => {
        const value = n();
        onCleanup(() => log.push(`clean ${value}`));
        watch(() => void log.push(`inner ${n()}`));
      });
      return stop;
    });
    n.set(1);
    dispose();
    n.set(2);
    expect(log).toEqual(["inner 0", "clean 0", "inner 1", "clean 1"]);
  });

  test("an inner watcher never sees the value its outer watcher is about to drop", () => {
    const item = signal<{ name: string } | null>({ name: "sword" });
    const seen: string[] = [];
    createRoot(() => {
      const has = computed(() => item() !== null);
      watch(() => {
        if (has()) watch(() => void seen.push((item() as { name: string }).name));
      });
    });
    item.set({ name: "bow" });
    item.set(null);
    expect(seen).toEqual(["sword", "bow"]);
  });

  test("a failing watcher is reported and does not stop the others", () => {
    const n = signal(0);
    let reached = 0;
    watch(() => {
      if (n() === 1) throw new Error("boom");
    });
    watch(() => void (reached = n()));
    expect(() => n.set(1)).toThrow("boom");
    expect(reached).toBe(1);
  });

  test("a watcher that fails to start releases its resources and stops watching", () => {
    const selected = signal(0);
    const subscriptions = new Set<number>();
    expect(() =>
      watch(() => {
        const id = selected();
        subscriptions.add(id);
        onCleanup(() => subscriptions.delete(id));
        if (id === 0) throw new Error("could not start watching");
      }),
    ).toThrow("could not start watching");

    selected.set(1);
    expect(subscriptions.size).toBe(0);
  });

  test("watchers that feed themselves are reported instead of hanging", () => {
    const n = signal(0);
    expect(() => watch(() => n.set(n() + 1))).toThrow(/keep triggering/);
  });

  test("createSelector notifies at most two slots in a 500-slot grid and cleans up on disposal", () => {
    const selectedId = signal(0);
    let sourceReads = 0;
    const derived = computed(() => {
      sourceReads++;
      return selectedId();
    });
    let slotRuns = 0;
    const states = Array.from({ length: 500 }, () => false);
    const isSelected = createSelector(derived);

    const dispose = createRoot((stop) => {
      for (let i = 0; i < 500; i++) {
        watch(() => {
          slotRuns++;
          states[i] = isSelected(i)();
        });
      }
      return stop;
    });

    expect(slotRuns).toBe(500);
    expect(states[0]).toBe(true);
    expect(states[1]).toBe(false);
    expect(sourceReads).toBe(1);

    slotRuns = 0;
    selectedId.set(0);
    expect(slotRuns).toBe(0);

    selectedId.set(42);
    expect(slotRuns).toBe(2);
    expect(states[0]).toBe(false);
    expect(states[42]).toBe(true);

    slotRuns = 0;
    selectedId.set(399);
    expect(slotRuns).toBe(2);
    expect(states[42]).toBe(false);
    expect(states[399]).toBe(true);

    // Repeating the same selection triggers 0 slot runs.
    slotRuns = 0;
    selectedId.set(399);
    expect(slotRuns).toBe(0);

    // Individual child scope disposal stops that slot without breaking others.
    let extraRuns = 0;
    let stopExtra!: () => void;
    createScope((stop) => {
      stopExtra = stop;
      watch(() => {
        extraRuns++;
        isSelected(7)();
      });
    });
    expect(extraRuns).toBe(1);
    stopExtra();
    extraRuns = 0;
    selectedId.set(7);
    expect(extraRuns).toBe(0);

    // Disposing the root tears down the internal source subscription with zero leaks.
    dispose();
    const readsAtDispose = sourceReads;
    slotRuns = 0;
    selectedId.set(123);
    expect(slotRuns).toBe(0);
    expect(sourceReads).toBe(readsAtDispose);
  });

  test("createSelector supports custom equality comparators and unowned consumer cleanup", () => {
    const active = signal({ id: 1, tag: "a" });
    const isMatch = createSelector(active, (key: number, value) => key === value.id);
    const seen: boolean[] = [];

    const stop = createRoot((dispose) => {
      watch(() => {
        seen.push(isMatch(1)());
      });
      return dispose;
    });

    // Different object reference with same matching id does not re-trigger.
    active.set({ id: 1, tag: "b" });
    expect(seen).toEqual([true]);

    active.set({ id: 2, tag: "b" });
    expect(seen).toEqual([true, false]);

    // Imperative read outside an observer reflects current state without leaking.
    expect(isMatch(2)()).toBe(true);
    expect(isMatch(1)()).toBe(false);

    stop();
    active.set({ id: 1, tag: "c" });
    expect(seen).toEqual([true, false]);
  });

  test("on tracks only explicit deps, passes prevValue/prevReturn, and runs fn untracked", () => {
    const a = signal(1);
    const b = signal("x");
    const extra = signal(100);
    const log: Array<[number, number | undefined, number | undefined, number]> = [];

    watch(
      on(a, (value, prevValue, prevReturn: number | undefined) => {
        const extraVal = extra();
        const nextReturn = (prevReturn ?? 0) + value;
        log.push([value, prevValue, prevReturn, extraVal]);
        return nextReturn;
      }),
    );

    expect(log).toEqual([[1, undefined, undefined, 100]]);
    // Writing untracked signal must not re-run the watcher.
    extra.set(200);
    expect(log.length).toBe(1);

    a.set(5);
    expect(log).toEqual([
      [1, undefined, undefined, 100],
      [5, 1, 1, 200],
    ]);

    // Tuple dependencies and { defer: true }.
    const tupleLog: Array<[readonly [number, string], readonly [number, string] | undefined]> = [];
    watch(
      on(
        [a, b],
        (value, prevValue) => {
          extra();
          tupleLog.push([value, prevValue]);
        },
        { defer: true },
      ),
    );
    expect(tupleLog).toEqual([]);
    extra.set(300);
    expect(tupleLog).toEqual([]);
    b.set("y");
    expect(tupleLog).toEqual([
      [
        [5, "y"],
        [5, "x"],
      ],
    ]);
    a.set(9);
    expect(tupleLog).toEqual([
      [
        [5, "y"],
        [5, "x"],
      ],
      [
        [9, "y"],
        [5, "y"],
      ],
    ]);
  });

  test("signal and computed accept positional equals or { equals, name } options", () => {
    const near = (a: number, b: number) => Math.abs(a - b) < 0.5;
    const legacy = signal(1, near);
    legacy.set(1.2);
    expect(legacy()).toBe(1);

    const named = signal(10, { equals: near, name: "hp" });
    expect(named.name).toBe("hp");
    named.set(10.2);
    expect(named()).toBe(10);
    named.set(11);
    expect(named()).toBe(11);

    const derivedLegacy = computed(() => named() * 2, near);
    expect(derivedLegacy()).toBe(22);

    const derivedNamed = computed(() => named() + 1, { name: "hpPlusOne" });
    expect(derivedNamed.name).toBe("hpPlusOne");
    expect(derivedNamed()).toBe(12);
    expect(() => {
      (named as { name: string }).name = "mutated";
    }).toThrow();
  });

  test("createSelector avoids diamond glitches, updates computeds inside batch, and separates -0/+0", () => {
    // M1: watch reading source() + computed(sel(1)) must never see half-updated diamond or run twice.
    const src = signal(0);
    const sel = createSelector(src);
    const isOne = computed(() => sel(1)());
    const seen: string[] = [];
    watch(() => {
      seen.push(`${src()}:${isOne()}`);
    });
    src.set(1);
    expect(seen).toEqual(["0:false", "1:true"]);

    // M1: computed reading selector is fresh inside batch() without flushing watchers early.
    let insideBatch = false;
    let watcherRunsAfterBatch = 0;
    watch(() => {
      isOne();
      watcherRunsAfterBatch++;
    });
    watcherRunsAfterBatch = 0;
    batch(() => {
      src.set(0);
      expect(isOne()).toBe(false);
      src.set(1);
      insideBatch = isOne();
      expect(watcherRunsAfterBatch).toBe(0);
    });
    expect(insideBatch).toBe(true);

    // M3: -0 and +0 remain distinct keys for both default Object.is and custom equals.
    for (const cmp of [undefined, Object.is] as const) {
      const zeroSrc = signal(0);
      const zeroSel = cmp ? createSelector(zeroSrc, cmp) : createSelector(zeroSrc);
      const pos: boolean[] = [];
      const neg: boolean[] = [];
      watch(() => pos.push(zeroSel(0)()));
      watch(() => neg.push(zeroSel(-0)()));
      zeroSrc.set(-0);
      zeroSrc.set(0);
      expect(pos).toEqual([true, false, true]);
      expect(neg).toEqual([false, true, false]);
    }
  });

  test("createSelector recovers cleanly after an initial source() throw", () => {
    const broken = signal(true);
    const val = signal(1);
    const sel = createSelector(() => {
      if (broken()) throw new Error("not ready");
      return val();
    });

    expect(() => watch(() => void sel(1)())).toThrow("not ready");

    broken.set(false);
    const seen: boolean[] = [];
    watch(() => void seen.push(sel(1)()));
    val.set(2);
    expect(seen).toEqual([true, false]);
  });

  test("on({ defer: true }) types return as R | undefined and preserves prevValue across thrown runs", () => {
    const count = signal(1);
    const deferred = computed(on(count, (v) => `v=${v}`, { defer: true }));
    // @ts-expect-error deferred on() returns string | undefined, not string
    const _strict: string = deferred();
    expect(_strict).toBeUndefined();
    count.set(2);
    expect(deferred()).toBe("v=2");

    const fail = signal(true);
    const seenPrev: Array<number | undefined> = [];
    const guarded = computed(
      on(count, (value, prevValue) => {
        seenPrev.push(prevValue);
        if (fail()) throw new Error("retry");
        return value;
      }),
    );
    expect(() => guarded()).toThrow("retry");
    fail.set(false);
    expect(guarded()).toBe(2);
    count.set(3);
    expect(guarded()).toBe(3);
    expect(seenPrev).toEqual([undefined, undefined, 2]);
  });

  test("createSelector recovers after a subsequent source() throw", () => {
    const bad = signal(false);
    const val = signal(1);
    const sel = createSelector(() => {
      if (bad()) throw new Error("transient");
      return val();
    });
    const seen: boolean[] = [];
    const dispose = createRoot((stop) => {
      watch(() => void seen.push(sel(1)()));
      return stop;
    });
    expect(seen).toEqual([true]);

    expect(() => bad.set(true)).toThrow("transient");
    bad.set(false);
    val.set(2);
    expect(seen).toEqual([true, false]);
    dispose();
  });

  test("mid-batch computed reads do not flush a dirty outer watch owning a selector", () => {
    const outerFlag = signal(0);
    const selSrc = signal(0);
    const topSrc = signal(0);
    const topSel = createSelector(topSrc);
    const topComp = computed(() => topSel(1)());
    const unrelatedSrc = signal(10);
    const unrelatedComp = computed(() => unrelatedSrc() * 2);

    let outerWatchRuns = 0;
    const dispose = createRoot((stop) => {
      watch(() => {
        outerWatchRuns++;
        outerFlag();
        const innerSel = createSelector(selSrc);
        watch(() => void innerSel(1)());
      });
      return stop;
    });

    outerWatchRuns = 0;
    let outerRanInsideBatch = false;
    let topCompInsideBatch = false;
    batch(() => {
      outerFlag.set(1);
      selSrc.set(1);
      topSrc.set(1);
      unrelatedSrc.set(20);
      expect(unrelatedComp()).toBe(40);
      topCompInsideBatch = topComp();
      outerRanInsideBatch = outerWatchRuns > 0;
    });

    expect(outerRanInsideBatch).toBe(false);
    expect(topCompInsideBatch).toBe(true);
    expect(outerWatchRuns).toBe(1);
    dispose();
  });
});
