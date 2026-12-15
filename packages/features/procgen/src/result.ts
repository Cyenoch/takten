/** A generator that cannot do what was asked says so instead of looping or returning something else. */
export interface Failure<R extends string = string> {
  readonly ok: false;
  readonly reason: R;
  /** Names the rule and the seed. */
  readonly message: string;
}

export const failure = <const R extends string>(
  reason: R,
  seed: number,
  message: string,
): Failure<R> => ({ ok: false, reason, message: `[procgen] seed ${seed}: ${message}` });

/** The result of a generator, or an error with its message. For when a failure is a bug in the options. */
export function orThrow<T extends { readonly ok: boolean }>(
  result: T,
): Exclude<T, { readonly ok: false }> {
  if (!result.ok) throw new Error((result as unknown as Failure).message);
  return result as Exclude<T, { readonly ok: false }>;
}

/** Options are written by the developer, so a wrong one throws. */
export function check(what: string, value: number, min: number, max: number, whole = true): void {
  if (value >= min && value <= max && (!whole || Number.isInteger(value))) return;
  const kind = whole ? "a whole number" : "a number";
  throw new RangeError(`[procgen] ${what} must be ${kind} from ${min} to ${max}, got ${value}`);
}

/** Cells along a side of the largest grid. */
export const MAX_SIDE = 4096;
