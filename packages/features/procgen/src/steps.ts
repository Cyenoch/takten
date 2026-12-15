/**
 * Work in small pieces. Every generator `x` that can take long has a twin `xSteps` that pauses after each piece; `x`
 * only runs the twin to its end, so both give the same result. Join several with `yield*`:
 *
 * ```ts
 * function* level(seed: number) {
 *   const cave = orThrow(yield* cavesSteps({ seed, width: 200, height: 200 }));
 *   return { cave, distance: yield* distancesSteps(cave.grid, [cave.largest]) };
 * }
 * ```
 */
export type Steps<T> = Generator<void, T, void>;

/** Does everything at once. */
export function finish<T>(steps: Steps<T>): T {
  for (;;) {
    const next = steps.next();
    if (next.done) return next.value;
  }
}

export interface Job<T> {
  readonly done: boolean;
  /** Throws before the job is done. */
  readonly result: T;
  /**
   * Works for about this many milliseconds, at least one piece. Returns `done`. Errors of the generator come out here.
   */
  advance(milliseconds: number): boolean;
}

/**
 * Spreads work over frames: `createJob(level(seed), platform.now)`, then `job.advance(4)` in each frame. How many frames
 * it takes differs between machines, so wait for it before the simulation starts or treat its end as an input.
 */
export function createJob<T>(steps: Steps<T>, now: () => number): Job<T> {
  let end: { readonly value: T } | undefined;
  return {
    get done() {
      return end !== undefined;
    },
    get result() {
      if (!end) throw new Error("[procgen] the job is not done; call advance() until it is");
      return end.value;
    },
    advance(milliseconds) {
      const start = now();
      while (!end) {
        const next = steps.next();
        if (next.done) end = { value: next.value };
        else if (now() - start >= milliseconds) break;
      }
      return end !== undefined;
    },
  };
}

/** Counts work and says when to pause. A piece takes well under a millisecond on a computer. */
export function createPace(limit = 8192): (work: number) => boolean {
  let done = 0;
  return (work) => {
    done += work;
    if (done < limit) return false;
    done = 0;
    return true;
  };
}
