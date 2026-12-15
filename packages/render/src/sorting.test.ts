import { describe, expect, test } from "bun:test";
import { createRng } from "@takten/math";

import { DrawOrder } from "./index";

type Keys = readonly [number, number, number, number, number, number];

const compare = (a: Keys, b: Keys): number => {
  const i = a.findIndex((v, k) => v !== b[k]);
  return i < 0 ? 0 : (a[i] as number) - (b[i] as number);
};

describe("DrawOrder", () => {
  test("ranks follow the keys from left to right, whatever the last frame's ranks were", () => {
    const random = createRng(7);
    const pick = (n: number) => Math.floor(random() * n);
    const order = new DrawOrder();
    let last = new Map<number, number>();
    for (let frame = 0; frame < 40; frame++) {
      order.clear();
      // Few different values, so that every key has to decide some pairs. Slots come and go between frames.
      const items = Array.from({ length: pick(200) }, (_, i): Keys => {
        const slot = frame % 2 ? i * 3 : i;
        return [pick(3) - 1, pick(4) - 1.5, pick(3), pick(3) - 1, slot, pick(2) / 2];
      });
      for (const item of items) order.add(...item, last.get(item[4]) ?? pick(3) * 1000);
      const ranked: Keys[] = [];
      last = new Map();
      order.sort((i, rank) => {
        ranked[rank - 1] = items[i] as Keys;
        last.set((items[i] as Keys)[4], rank);
      });
      expect(ranked).toEqual(items.toSorted(compare));
    }
  });
});
