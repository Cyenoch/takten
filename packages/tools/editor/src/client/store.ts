import { useSyncExternalStore } from "react";

export interface Observable<T> {
  readonly state: T;
  subscribe(listener: () => void): () => void;
}

/** An immutable value that components can watch. */
export class Store<T extends object> implements Observable<T> {
  private readonly listeners = new Set<() => void>();

  constructor(private current: T) {}

  get state(): T {
    return this.current;
  }

  /** Does nothing when every given property already has that value. */
  set(change: Partial<T>): void {
    const keys = Object.keys(change) as (keyof T)[];
    if (keys.every((key) => Object.is(this.current[key], change[key]))) return;
    this.current = { ...this.current, ...change };
    this.notify();
  }

  /** @internal Install related snapshots before notifying observers of any of them. */
  stage(snapshot: T): ((report?: (error: unknown) => void) => void) | undefined {
    if (this.current === snapshot) return;
    this.current = snapshot;
    return (report) => this.notify(snapshot, report);
  }

  private notify(snapshot?: T, report?: (error: unknown) => void): void {
    for (const listener of this.listeners) {
      // A nested update has already notified everyone of its newer value.
      if (snapshot && this.current !== snapshot) return;
      try {
        listener();
      } catch (error) {
        if (!report) throw error;
        report(error);
      }
    }
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
}

/** `select` must return a part of the state, not a new object: the component renders when it changes. */
export function useStore<T, S>(store: Observable<T>, select: (state: T) => S): S {
  return useSyncExternalStore(
    store.subscribe,
    () => select(store.state),
    () => select(store.state),
  );
}
