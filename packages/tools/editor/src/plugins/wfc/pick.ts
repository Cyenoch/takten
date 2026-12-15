/** A result, as far as choosing between several of them goes. */
export interface Candidate {
  readonly seed: number;
  readonly seams: readonly unknown[];
  /** All tiles of the region, row by row. */
  readonly tiles: Uint32Array;
}

/** Part of the tiles from which on two results look different at a glance. */
const DIFFERENT = 0.05;

function difference(a: Uint32Array, b: Uint32Array): number {
  let count = 0;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) count++;
  return count / a.length;
}

/** How much a result differs from the one of the others that is most like it. */
const distance = ({ tiles }: Candidate, others: readonly Candidate[]): number =>
  Math.min(1, ...others.map((other) => difference(tiles, other.tiles)));

/**
 * Which results to show, those that fit best first. None is there twice. Of those that fit equally well, it takes the ones
 * that differ most. `isEnough` says that there are as many as wanted, and that all of them look different.
 */
export function pick<T extends Candidate>(
  found: readonly T[],
  most: number,
  /** Somebody looks at this one, so it stays. */
  fixed: T | null = null,
): { readonly picked: readonly T[]; readonly isEnough: boolean } {
  const picked: T[] = fixed ? [fixed] : [];
  const order = (a: T, b: T) => a.seams.length - b.seams.length || a.seed - b.seed;
  const left = found.filter((one) => one !== fixed).sort(order);
  let isEnough = true;
  while (picked.length < most) {
    let best: { readonly one: T; readonly apart: number } | undefined;
    for (const one of left) {
      if (best && one.seams.length > best.one.seams.length) break;
      const apart = distance(one, picked);
      if (apart > (best?.apart ?? 0)) best = { one, apart };
    }
    if (!best) break;
    picked.push(best.one);
    left.splice(left.indexOf(best.one), 1);
    isEnough &&= best.apart >= DIFFERENT;
  }
  return { picked: picked.sort(order), isEnough: isEnough && picked.length === most };
}
