import { createRng } from "@takten/math";

import { check } from "./result";
import { subSeed, type Random } from "./seed";

/** Shuffles in place. */
export function shuffle<T>(items: T[], random: Random): T[] {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    const item = items[i] as T;
    items[i] = items[j] as T;
    items[j] = item;
  }
  return items;
}

export interface WeightedTable<T> {
  pick(random: Random): T;
  /**
   * Picks several entries by weight, none of them twice: three upgrades to choose from. Throws if fewer have a weight
   * above 0.
   */
  sample(count: number, random: Random): T[];
  /** 0 to 1, e.g. for showing drop rates. */
  chance(item: T): number;
}

/** Picks by weight: `weightedTable([["sword", 1], ["coin", 9]])`. */
export function weightedTable<const T>(
  entries: readonly (readonly [item: T, weight: number])[],
): WeightedTable<T> {
  const sums: number[] = [];
  let total = 0;
  for (const [, weight] of entries) {
    check("a weight", weight, 0, 1e12, false);
    total += weight;
    sums.push(total);
  }
  if (total === 0) throw new RangeError("[procgen] a weighted table needs a weight above 0");
  return {
    pick(random) {
      const roll = random() * total;
      let low = 0;
      let high = sums.length - 1;
      // The first entry whose sum is above the roll; entries of weight 0 never are.
      while (low < high) {
        const middle = (low + high) >> 1;
        if ((sums[middle] as number) > roll) high = middle;
        else low = middle + 1;
      }
      return (entries[low] as readonly [T, number])[0];
    },
    sample(count, random) {
      const left = entries.filter(([, weight]) => weight > 0);
      check("the number of entries to sample", count, 0, left.length);
      return Array.from({ length: count }, () => {
        let sum = 0;
        for (const [, weight] of left) sum += weight;
        let roll = random() * sum;
        let at = 0;
        while (at < left.length - 1 && (roll -= (left[at] as readonly [T, number])[1]) >= 0) at++;
        return (left.splice(at, 1)[0] as readonly [T, number])[0];
      });
    },
    chance: (item) =>
      entries.reduce((sum, [other, weight]) => sum + (other === item ? weight : 0), 0) / total,
  };
}

export interface ShuffleBag<T> {
  readonly size: number;
  /**
   * The `index`-th draw since the start, from 0. The bag remembers nothing: keep the number of draws in a component and
   * it rolls back with the World.
   */
  draw(index: number): T;
}

/** Every round of `size` draws has each item exactly `count` times, in another order. No long streaks of bad luck. */
export function shuffleBag<const T>(
  entries: readonly (readonly [item: T, count: number])[],
  seed: number,
): ShuffleBag<T> {
  const all = entries.flatMap(([item, count]) => {
    check("a count", count, 0, 10_000);
    return Array.from({ length: count }, () => item);
  });
  if (all.length === 0) throw new RangeError("[procgen] a shuffle bag needs an item");
  // Only a cache: the order depends on the seed and the round.
  let round = -1;
  let order: T[] = [];
  return {
    size: all.length,
    draw(index) {
      check("index", index, 0, Number.MAX_SAFE_INTEGER);
      const wanted = Math.floor(index / all.length);
      if (wanted !== round) {
        round = wanted;
        order = shuffle([...all], createRng(subSeed(seed, round)));
      }
      return order[index % all.length] as T;
    },
  };
}
