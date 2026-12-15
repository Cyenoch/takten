import { Store } from "./store";

/** Tracks in-flight async operations by destination key outside any form's mount lifetime. */
export class PendingKeys {
  readonly state = new Store<{ readonly keys: ReadonlySet<string> }>({ keys: new Set() });

  has(key: string): boolean {
    return this.state.state.keys.has(key);
  }

  /** Runs `work` for `key` if not already pending; returns `undefined` if already in flight. */
  async run<T>(key: string, work: () => Promise<T>): Promise<T | undefined> {
    if (this.has(key)) return undefined;
    const added = new Set(this.state.state.keys);
    added.add(key);
    this.state.set({ keys: added });
    try {
      return await work();
    } finally {
      const next = new Set(this.state.state.keys);
      next.delete(key);
      this.state.set({ keys: next });
    }
  }
}

const byScope = new WeakMap<object, PendingKeys>();

/** Returns the `PendingKeys` store owned by `scope` (e.g. an editor service or plugin instance). */
export function pendingKeysFor(scope: object): PendingKeys {
  let store = byScope.get(scope);
  if (!store) {
    store = new PendingKeys();
    byScope.set(scope, store);
  }
  return store;
}
