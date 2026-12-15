export interface Key {
  readonly t: number;
}

/** Least distance between two keys; a file with two at the same `t` is refused. */
const GAP = 0.001;

const round = (t: number) => Number(t.toFixed(3));

/** Where key `i` can be without passing its neighbours. */
export function reachOf(keys: readonly Key[], i: number): readonly [min: number, max: number] {
  const [before, after] = [keys[i - 1], keys[i + 1]];
  return [before ? round(before.t + GAP) : 0, after ? round(after.t - GAP) : 1];
}

/** `keys` with another key `i`, kept between its neighbours. */
export function withKey<K extends Key>(keys: readonly K[], i: number, key: K): readonly K[] {
  const [min, max] = reachOf(keys, i);
  const t = min > max ? (keys[i] as K).t : Math.min(max, Math.max(min, round(key.t)));
  return keys.with(i, { ...key, t });
}

/** `keys` with one more, and its index; null if there is no room at its place. */
export function withNewKey<K extends Key>(
  keys: readonly K[],
  key: K,
): { readonly keys: readonly K[]; readonly index: number } | null {
  const t = round(key.t);
  if (keys.some((other) => Math.abs(other.t - t) < GAP)) return null;
  const after = keys.findIndex((other) => other.t > t);
  const index = after < 0 ? keys.length : after;
  return { keys: keys.toSpliced(index, 0, { ...key, t }), index };
}
