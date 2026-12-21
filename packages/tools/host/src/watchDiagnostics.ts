let pendingCount = 0;

/** Internal watch catch-up state updated by `watch.ts`; never exported from `@takten/tools-host`. */
export function setWatchCatchUpPending(pending: boolean): void {
  pendingCount = pending ? 1 : 0;
}

/** Returns `1` when a macOS catch-up timer is currently scheduled, else `0`. */
export function pendingWatchCatchUps(): number {
  return pendingCount;
}
