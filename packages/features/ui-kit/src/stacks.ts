/** Some pieces of one item in a slot. */
export interface ItemStack<T> {
  readonly item: T;
  readonly count: number;
}

export interface TransferOptions<T> {
  /** How many to move. Default: all. */
  readonly count?: number;
  /** Most pieces of an item in one slot. Default: no limit. */
  readonly max?: (item: T) => number;
  /** Whether two can be in one stack. Default: the same value. */
  readonly same?: (a: T, b: T) => boolean;
}

/** What a long press picks up: the larger half. */
export const halfOf = (count: number): number => Math.ceil(count / 2);

/**
 * What is in two slots after moving pieces from the first to the second: they fill it up, or change places with another
 * item if all of them move. What has no room stays. For the simulation, which decides; nothing is changed in place.
 */
export function transfer<T>(
  from: ItemStack<T>,
  to: ItemStack<T> | undefined,
  options: TransferOptions<T> = {},
): readonly [from: ItemStack<T> | undefined, to: ItemStack<T> | undefined] {
  const { max = () => Infinity, same = Object.is } = options;
  const wanted = Math.min(from.count, Math.max(0, Math.floor(options.count ?? from.count)));
  if (to && !same(from.item, to.item)) return wanted === from.count ? [to, from] : [from, to];
  const there = to?.count ?? 0;
  const moved = Math.max(0, Math.min(wanted, max(from.item) - there));
  if (moved === 0) return [from, to];
  const left = from.count - moved;
  return [
    left > 0 ? { ...from, count: left } : undefined,
    { ...(to ?? from), count: there + moved },
  ];
}
