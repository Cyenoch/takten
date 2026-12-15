import { createRng, type Rect } from "@takten/math";

import { check } from "./result";
import { subSeed, type Random } from "./seed";
import { finish, type Steps } from "./steps";

export interface Chunk {
  readonly cx: number;
  readonly cy: number;
  /** Its cells in the world. */
  readonly area: Rect;
  /** Random numbers of this chunk. */
  readonly random: Random;
}

export interface ChunksOptions<T> {
  readonly seed: number;
  /** Cells along a side. */
  readonly size: number;
  /**
   * Makes a chunk from `chunk` and other things that depend only on the seed and the place: noise, `scatterPoints`, or
   * chunks of another layer (`terrain.get(cx + 1, cy)`). Nothing else, or the world depends on the order of visits.
   * Written as a generator, it can pause.
   */
  readonly generate: (chunk: Chunk) => T | Steps<T>;
  /** Chunks kept in memory; those not used for longest are dropped and made again when needed. Default 256. */
  readonly keep?: number;
}

export interface Chunks<T> {
  /** The chunk, made at once if it is not there. */
  get(cx: number, cy: number): T;
  /** The same with pauses, for a `generate` that needs chunks of another layer: `yield* terrain.getSteps(cx, cy)`. */
  getSteps(cx: number, cy: number): Steps<T>;
  /** The chunk if it is there. */
  peek(cx: number, cy: number): T | undefined;
  /**
   * Makes the chunks of an area of cells, those in the middle first, for about this many milliseconds. Returns how many
   * are missing. Call it every frame with the surroundings of the camera.
   */
  prepare(area: Rect, milliseconds: number, now: () => number): number;
}

const isSteps = <T>(value: T | Steps<T>): value is Steps<T> =>
  typeof value === "object" && value !== null && Symbol.iterator in value && "next" in value;

/** An endless world in squares. A chunk is the same whenever and in whatever order it is made. */
export function createChunks<T>({ seed, size, generate, keep = 256 }: ChunksOptions<T>): Chunks<T> {
  check("size", size, 1, 4096);
  check("keep", keep, 1, 1e6);
  // Both only save time. A `Map` keeps the order of use.
  const made = new Map<string, { readonly value: T }>();
  let current: { readonly key: string; readonly steps: Steps<T> } | undefined;
  const keyOf = (cx: number, cy: number) => `${cx},${cy}`;
  const start = (cx: number, cy: number): T | Steps<T> => {
    check("cx", cx, -0x7fffffff, 0x7fffffff);
    check("cy", cy, -0x7fffffff, 0x7fffffff);
    const area = { x: cx * size, y: cy * size, width: size, height: size };
    return generate({ cx, cy, area, random: createRng(subSeed(seed, cx, cy)) });
  };
  const store = (key: string, value: T): T => {
    made.set(key, { value });
    if (made.size > keep) made.delete(made.keys().next().value as string);
    return value;
  };
  const use = (key: string) => {
    const entry = made.get(key);
    if (!entry) return undefined;
    made.delete(key);
    made.set(key, entry);
    return entry;
  };
  function* getSteps(cx: number, cy: number): Steps<T> {
    const key = keyOf(cx, cy);
    const entry = use(key);
    if (entry) return entry.value;
    let work: T | Steps<T>;
    if (current?.key === key) {
      work = current.steps;
      current = undefined;
    } else work = start(cx, cy);
    return store(key, isSteps(work) ? yield* work : work);
  }
  return {
    get: (cx, cy) => finish(getSteps(cx, cy)),
    getSteps,
    peek: (cx, cy) => use(keyOf(cx, cy))?.value,
    prepare(area, milliseconds, now) {
      const left = Math.floor(area.x / size);
      const top = Math.floor(area.y / size);
      const right = Math.ceil((area.x + area.width) / size) - 1;
      const bottom = Math.ceil((area.y + area.height) / size) - 1;
      const count = (right - left + 1) * (bottom - top + 1);
      if (count > keep) {
        throw new RangeError(`[procgen] the area has ${count} chunks, but \`keep\` is ${keep}`);
      }
      const missing: { readonly cx: number; readonly cy: number; readonly d: number }[] = [];
      for (let cy = top; cy <= bottom; cy++) {
        for (let cx = left; cx <= right; cx++) {
          if (use(keyOf(cx, cy))) continue;
          const dx = 2 * cx - left - right;
          const dy = 2 * cy - top - bottom;
          missing.push({ cx, cy, d: dx * dx + dy * dy });
        }
      }
      missing.sort((a, b) => a.d - b.d || a.cy - b.cy || a.cx - b.cx);
      const began = now();
      let done = 0;
      for (const { cx, cy } of missing) {
        const key = keyOf(cx, cy);
        if (current?.key !== key) {
          const work = start(cx, cy);
          if (!isSteps(work)) {
            store(key, work);
            done++;
            if (now() - began >= milliseconds) break;
            continue;
          }
          current = { key, steps: work };
        }
        const { steps } = current as { readonly steps: Steps<T> };
        let next = steps.next();
        while (!next.done && now() - began < milliseconds) next = steps.next();
        if (!next.done) break;
        current = undefined;
        store(key, next.value);
        done++;
        if (now() - began >= milliseconds) break;
      }
      return missing.length - done;
    },
  };
}
