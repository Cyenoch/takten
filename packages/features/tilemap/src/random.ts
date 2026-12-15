import { xxHash32Words } from "@takten/math";

const words = new Uint32Array(2);

/** A number in [0, 1) that depends only on the seed and the cell. */
export function cellRandom(seed: number, x: number, y: number): number {
  words[0] = x;
  words[1] = y;
  return xxHash32Words(words, seed) / 0x100000000;
}

/** One of the items, by weight, always the same one for a cell and seed. Undefined when all weights are 0. */
export function pickWeighted<T>(
  items: readonly T[],
  weightOf: (item: T) => number,
  seed: number,
  x: number,
  y: number,
): T | undefined {
  let total = 0;
  for (const item of items) total += weightOf(item);
  let left = cellRandom(seed, x, y) * total;
  let last: T | undefined;
  for (const item of items) {
    const weight = weightOf(item);
    if (weight <= 0) continue;
    last = item;
    left -= weight;
    if (left < 0) return item;
  }
  return last;
}
