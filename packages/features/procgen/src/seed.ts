import { createRng, hashString, xxHash32Words } from "@takten/math";

/** Numbers in [0, 1): `createRng(seed)`, or `() => world.rng.nextFloat()` in the simulation. */
export type Random = () => number;

/**
 * A seed for one part of a world: `subSeed(seed, "trees", cx, cy)`. Parts with seeds of their own do not change when
 * another part takes more or fewer random numbers.
 */
export function subSeed(seed: number, ...parts: readonly (string | number)[]): number {
  return xxHash32Words(
    Uint32Array.from(parts, (part) => (typeof part === "string" ? hashString(part) : part)),
    seed >>> 0,
  );
}

const words = new Uint32Array(3);

/** Number `index` of the cell (x, y) in [0, 1), whatever was asked for before. */
export function cellRandom(seed: number, x: number, y: number, index: number): number {
  words[0] = x;
  words[1] = y;
  words[2] = index;
  return xxHash32Words(words, seed >>> 0) / 0x100000000;
}

/** A whole number from `min` to `max`, both included. */
export const between = (random: Random, min: number, max: number): number =>
  min + Math.floor(random() * (max - min + 1));

/** The random numbers of attempt `attempt`, from 0. */
export const attemptRandom = (seed: number, attempt: number): Random =>
  createRng(attempt === 0 ? seed : subSeed(seed, attempt));
