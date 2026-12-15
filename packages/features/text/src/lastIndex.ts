/** `findLastIndex` is newer than the library games may use (ES2022). -1 if there is none. */
export function lastIndexWhere<T>(items: readonly T[], test: (item: T) => boolean): number {
  let i = items.length - 1;
  while (i >= 0 && !test(items[i] as T)) i--;
  return i;
}
