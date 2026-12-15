/**
 * Fine-grained reactivity: signals, computeds and watchers with an ownership tree.
 *
 * Writes push "maybe dirty" marks down the graph, reads pull: a computed only re-runs when one of its
 * sources really changed, so a diamond never shows a half-updated value.
 */

export type Equals<T> = (a: T, b: T) => boolean;

export interface SignalOptions<T> {
  readonly equals?: Equals<T>;
  readonly name?: string;
}

/** Reading it inside `watch`, a computed or a binding subscribes to it. */
export interface ReadSignal<T> {
  (): T;
  readonly name?: string;
}

export interface Signal<T> {
  (): T;
  set(value: T): void;
  update(fn: (value: T) => T): void;
  /** Reads without subscribing. */
  peek(): T;
  readonly name?: string;
}

/** A prop that is either fixed or read again whenever the signals it uses change. */
export type Reactive<T> = T | (() => T);

const CLEAN = 0;
/** A source of a source changed; whether this one is affected is not known yet. */
const CHECK = 1;
const DIRTY = 2;

interface Source {
  observers: Set<Computation> | undefined;
  /** Brings a computed up to date; plain signals always are. */
  readonly refresh: (() => void) | undefined;
  onEmpty?: (() => void) | undefined;
  readonly name?: string;
  readonly peek?: () => unknown;
}

export interface NamedSignalSource {
  readonly name: string;
  readonly peek: () => unknown;
}

/** Returns named sources subscribed by the currently executing computation, if any. */
export function currentNamedSources(): readonly NamedSignalSource[] | undefined {
  if (!currentObserver) return undefined;
  let result: NamedSignalSource[] | undefined;
  for (const s of currentObserver.sources) {
    if (s.name !== undefined && s.peek !== undefined) {
      (result ??= []).push({ name: s.name, peek: s.peek });
    }
  }
  return result;
}

/** Owns computations, child scopes and cleanups, and disposes them together. */
export interface Owner {
  readonly parent: Owner | null;
  children: Set<Owner> | undefined;
  cleanups: (() => void)[] | undefined;
  contexts: Map<symbol, unknown> | undefined;
  disposed: boolean;
}

interface Computation extends Owner {
  state: number;
  sources: Set<Source>;
  /** Effects are queued when marked; computeds wait until they are read. */
  readonly queued: boolean;
  /** Selector trackers drain before queued effects and computed reads to stay glitch-free. */
  readonly selector?: boolean;
  readonly run: () => void;
  readonly source: Source | undefined;
}

let currentOwner: Owner | null = null;
let currentObserver: Computation | null = null;
let batchDepth = 0;
let flushing = false;
let queue: Computation[] = [];
const pendingSelectors = new Set<Computation>();
const NEG_ZERO = Symbol("-0");
const entryKey = <U>(key: U): U | typeof NEG_ZERO => (Object.is(key, -0) ? NEG_ZERO : key);

/** An effect that keeps writing what it reads would hang the frame. */
const MAX_RUNS_PER_FLUSH = 100_000;

function makeOwner(parent: Owner | null): Owner {
  const owner: Owner = {
    parent,
    children: undefined,
    cleanups: undefined,
    contexts: undefined,
    disposed: false,
  };
  if (parent) (parent.children ??= new Set()).add(owner);
  return owner;
}

function disposeContents(owner: Owner): void {
  const { children, cleanups } = owner;
  owner.children = undefined;
  owner.cleanups = undefined;
  if (children) for (const child of children) disposeOwner(child);
  if (cleanups) {
    const outer = currentObserver;
    currentObserver = null;
    try {
      for (let i = cleanups.length - 1; i >= 0; i--) cleanups[i]?.();
    } finally {
      currentObserver = outer;
    }
  }
}

function isComputation(owner: Owner): owner is Computation {
  return "sources" in owner;
}

export function disposeOwner(owner: Owner): void {
  if (owner.disposed) return;
  owner.disposed = true;
  owner.parent?.children?.delete(owner);
  if (isComputation(owner)) {
    if (owner.selector) pendingSelectors.delete(owner);
    unsubscribe(owner);
  }
  disposeContents(owner);
}

function unsubscribe(c: Computation): void {
  for (const source of c.sources) {
    const { observers } = source;
    if (!observers) continue;
    observers.delete(c);
    if (observers.size === 0) source.onEmpty?.();
  }
  c.sources.clear();
}

function track(source: Source): void {
  if (!currentObserver || currentObserver.disposed) return;
  currentObserver.sources.add(source);
  (source.observers ??= new Set()).add(currentObserver);
}

function mark(c: Computation, state: number): void {
  if (c.state >= state) return;
  const wasClean = c.state === CLEAN;
  c.state = state;
  if (!wasClean) return;
  if (c.selector) pendingSelectors.add(c);
  else if (c.queued) queue.push(c);
  const observers = c.source?.observers;
  if (observers) for (const o of observers) mark(o, CHECK);
}

function notify(source: Source): void {
  if (!source.observers) return;
  for (const o of source.observers) mark(o, DIRTY);
}

/** Runs `c` if any of its sources really changed. */
function settle(c: Computation): void {
  if (c.state === CHECK) {
    for (const source of c.sources) {
      source.refresh?.();
      // A changed source marked this one dirty.
      if ((c.state as number) === DIRTY) break;
    }
  }
  if (c.state === DIRTY) execute(c);
  else c.state = CLEAN;
}

function execute(c: Computation): void {
  disposeContents(c);
  unsubscribe(c);
  const outerOwner = currentOwner;
  const outerObserver = currentObserver;
  currentOwner = c;
  currentObserver = c;
  c.state = CLEAN;
  try {
    c.run();
  } catch (error) {
    // Left dirty, a computed tries again on the next read instead of serving a stale value.
    if (!c.queued && !c.selector) c.state = DIRTY;
    throw error;
  } finally {
    currentOwner = outerOwner;
    currentObserver = outerObserver;
  }
}

/**
 * Outer scopes first: when the value a subtree depends on is gone, the subtree is disposed before any
 * effect inside it can read the missing value.
 */
function settleOutsideIn(c: Computation): void {
  const pending: Computation[] = [c];
  for (let owner = c.parent; owner; owner = owner.parent) {
    if (isComputation(owner) && owner.state !== CLEAN) pending.push(owner);
  }
  for (let i = pending.length - 1; i >= 0; i--) {
    const next = pending[i] as Computation;
    if (!next.disposed) settle(next);
  }
}

function hasDirtyQueuedAncestor(c: Computation): boolean {
  for (let owner = c.parent; owner; owner = owner.parent) {
    if (isComputation(owner) && owner.queued && owner.state !== CLEAN) return true;
  }
  return false;
}

function drainSelectors(errors?: unknown[], countRun?: () => void): void {
  let deferred: Computation[] | undefined;
  try {
    while (pendingSelectors.size > 0) {
      const next = pendingSelectors.values().next();
      if (next.done) break;
      const c = next.value;
      pendingSelectors.delete(c);
      if (c.disposed) continue;
      if (errors) {
        countRun?.();
        try {
          settleOutsideIn(c);
        } catch (error) {
          errors.push(error);
        }
      } else if (batchDepth > 0 && hasDirtyQueuedAncestor(c)) {
        (deferred ??= []).push(c);
      } else {
        settle(c);
      }
    }
  } finally {
    if (deferred) {
      for (const c of deferred) {
        if (!c.disposed) pendingSelectors.add(c);
      }
    }
  }
}

function flush(): void {
  if (flushing || batchDepth > 0) return;
  flushing = true;
  const errors: unknown[] = [];
  let runs = 0;
  const countRun = () => {
    if (++runs > MAX_RUNS_PER_FLUSH) {
      throw new Error(
        "[signals] effects keep triggering each other; one writes a signal it depends on",
      );
    }
  };
  try {
    for (let i = 0; i < queue.length || pendingSelectors.size > 0;) {
      if (pendingSelectors.size > 0) {
        drainSelectors(errors, countRun);
        continue;
      }
      const c = queue[i++] as Computation;
      if (c.disposed) continue;
      countRun();
      try {
        settleOutsideIn(c);
      } catch (error) {
        errors.push(error);
      }
    }
  } finally {
    queue = [];
    pendingSelectors.clear();
    flushing = false;
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, "[signals] several effects failed");
}

export function signal<T>(initial: T, equals?: Equals<NoInfer<T>>): Signal<T>;
export function signal<T>(initial: T, options?: SignalOptions<NoInfer<T>>): Signal<T>;
export function signal<T>(initial: T, options?: Equals<T> | SignalOptions<T>): Signal<T> {
  const equals = typeof options === "function" ? options : (options?.equals ?? Object.is);
  const name = typeof options === "object" && options !== null ? options.name : undefined;
  let value = initial;
  const source: Source = {
    observers: undefined,
    refresh: undefined,
    ...(name !== undefined && { name, peek: () => value }),
  };
  const read = (() => {
    track(source);
    return value;
  }) as Signal<T>;
  read.peek = () => value;
  read.set = (next) => {
    if (equals(value, next)) return;
    value = next;
    notify(source);
    flush();
  };
  read.update = (fn) => read.set(fn(value));
  if (name !== undefined) Object.defineProperty(read, "name", { value: name });
  return read;
}

function makeComputation(
  run: () => void,
  source: Source | undefined,
  owner: Owner | null = currentOwner,
): Computation {
  return Object.assign(makeOwner(owner), {
    state: DIRTY,
    sources: new Set<Source>(),
    queued: source === undefined,
    run,
    source,
  });
}

/** Runs when first read and then only after a source changed. */
export function computed<T>(fn: () => T, equals?: Equals<NoInfer<T>>): ReadSignal<T>;
export function computed<T>(fn: () => T, options?: SignalOptions<NoInfer<T>>): ReadSignal<T>;
export function computed<T>(fn: () => T, options?: Equals<T> | SignalOptions<T>): ReadSignal<T> {
  const equals = typeof options === "function" ? options : (options?.equals ?? Object.is);
  const name = typeof options === "object" && options !== null ? options.name : undefined;
  let value: T;
  let hasValue = false;
  const source: Source = {
    observers: undefined,
    refresh: () => {
      if (c.state !== CLEAN) settle(c);
    },
    ...(name !== undefined && { name, peek: () => (hasValue ? value : untrack(read)) }),
  };
  const c = makeComputation(() => {
    const next = fn();
    if (hasValue && equals(value, next)) return;
    value = next;
    hasValue = true;
    notify(source);
  }, source);
  const read = (() => {
    // After disposal it no longer follows its sources, so compute from scratch.
    if (c.disposed) return untrack(fn);
    if (pendingSelectors.size > 0) drainSelectors();
    source.refresh?.();
    track(source);
    return value;
  }) as ReadSignal<T>;
  if (name !== undefined) Object.defineProperty(read, "name", { value: name });
  return read;
}

/** Runs now and again after any signal it read changed. Disposed with the scope that created it. */
export function watch<T>(fn: () => T): () => void {
  const c = makeComputation(fn, undefined);
  try {
    batch(() => execute(c));
  } catch (error) {
    disposeOwner(c);
    throw error;
  }
  return () => disposeOwner(c);
}

/** Delays effects until `fn` returns, so several writes cause one update. */
export function batch<T>(fn: () => T): T {
  batchDepth++;
  let result: T;
  try {
    result = fn();
  } finally {
    batchDepth--;
    if (batchDepth === 0) flush();
  }
  return result;
}

export function untrack<T>(fn: () => T): T {
  const outer = currentObserver;
  currentObserver = null;
  try {
    return fn();
  } finally {
    currentObserver = outer;
  }
}

/** Runs `fn` when the current scope is disposed, or before its watcher runs again. */
export function onCleanup(fn: () => void): void {
  if (!currentOwner) throw new Error("[signals] onCleanup needs a component, watch or createRoot");
  (currentOwner.cleanups ??= []).push(fn);
}

/** Whether a read here would be followed: inside a binding, computed or `watch`, and not in `untrack`. */
export function isTracking(): boolean {
  return currentObserver !== null && !currentObserver.disposed;
}

export function getOwner(): Owner | null {
  return currentOwner;
}

export function runWithOwner<T>(owner: Owner | null, fn: () => T): T {
  const outerOwner = currentOwner;
  const outerObserver = currentObserver;
  currentOwner = owner;
  currentObserver = null;
  try {
    return fn();
  } finally {
    currentOwner = outerOwner;
    currentObserver = outerObserver;
  }
}

/** A scope of its own inside the current one; nothing in it is tracked by the surrounding effect. */
export function createScope<T>(fn: (dispose: () => void) => T, parent = currentOwner): T {
  const owner = makeOwner(parent);
  return runWithOwner(owner, () => fn(() => disposeOwner(owner)));
}

/** A scope that lives until disposed by hand. */
export function createRoot<T>(fn: (dispose: () => void) => T): T {
  return createScope(fn, null);
}

export interface Context<T> {
  readonly id: symbol;
  readonly name: string;
  readonly defaultValue: T | undefined;
}

/** A value that components pass to everything below them. */
export function createContext<T>(name: string, defaultValue?: T): Context<T> {
  return { id: Symbol(name), name, defaultValue };
}

export function provideContext<T>(context: Context<T>, value: T): void {
  if (!currentOwner)
    throw new Error(`[signals] context "${context.name}" needs a component to live in`);
  (currentOwner.contexts ??= new Map()).set(context.id, value);
}

export function tryUseContext<T>(context: Context<T>): T | undefined {
  for (let owner = currentOwner; owner; owner = owner.parent) {
    if (owner.contexts?.has(context.id)) return owner.contexts.get(context.id) as T;
  }
  return context.defaultValue;
}

export function useContext<T>(context: Context<T>): T {
  const value = tryUseContext(context);
  if (value === undefined) {
    throw new Error(
      `[signals] "${context.name}" is only available below the component that provides it`,
    );
  }
  return value;
}

/** The current value of a prop that may be a binding. */
export function read<T>(value: Reactive<T>): T {
  return typeof value === "function" ? (value as () => T)() : value;
}

interface SelectorEntry<U> {
  readonly key: U;
  selected: boolean;
  readonly source: Source;
}

/**
 * Returns a predicate `isSelected(key)` with O(1) fan-out when `equals` is omitted (`Object.is`):
 * updating `source` notifies at most two key subscribers (the previous and new matching keys).
 */
export function createSelector<T, U = T>(
  source: ReadSignal<T>,
  equals?: (key: U, value: T) => boolean,
): (key: U) => ReadSignal<boolean> {
  const owner = currentOwner;
  const entries = new Map<U | typeof NEG_ZERO, SelectorEntry<U>>();
  let currentValue: T;
  let hasValue = false;
  let tracker: Computation | undefined;

  const match = (key: U, value: T): boolean =>
    equals ? equals(key, value) : Object.is(key, value);

  const stopTracker = () => {
    if (!tracker) return;
    disposeOwner(tracker);
    tracker = undefined;
    hasValue = false;
  };

  if (owner) {
    onCleanup(() => {
      stopTracker();
      entries.clear();
    });
  }

  const ensureTracker = (): void => {
    if (tracker && !tracker.disposed) {
      if (tracker.state !== CLEAN) {
        pendingSelectors.delete(tracker);
        settle(tracker);
      }
      return;
    }
    if (owner?.disposed) return;
    const nextTracker: Computation = Object.assign(
      makeComputation(
        () => {
          const next = source();
          if (hasValue && Object.is(currentValue, next)) return;
          const prev = currentValue;
          currentValue = next;
          if (!hasValue) {
            hasValue = true;
            return;
          }
          if (equals) {
            for (const entry of entries.values()) {
              const selected = equals(entry.key, next);
              if (entry.selected !== selected) {
                entry.selected = selected;
                notify(entry.source);
              }
            }
            return;
          }
          const prevEntry = entries.get(entryKey(prev as unknown as U));
          if (prevEntry && prevEntry.selected) {
            prevEntry.selected = false;
            notify(prevEntry.source);
          }
          const nextEntry = entries.get(entryKey(next as unknown as U));
          if (nextEntry && !nextEntry.selected && Object.is(nextEntry.key, next)) {
            nextEntry.selected = true;
            notify(nextEntry.source);
          }
        },
        undefined,
        owner,
      ),
      { queued: false, selector: true },
    );
    try {
      batch(() => execute(nextTracker));
    } catch (error) {
      disposeOwner(nextTracker);
      hasValue = false;
      throw error;
    }
    tracker = nextTracker;
  };

  return (key: U): ReadSignal<boolean> => {
    return () => {
      if (!currentObserver || currentObserver.disposed || owner?.disposed) {
        return match(key, untrack(source));
      }
      ensureTracker();
      const mapKey = entryKey(key);
      let entry = entries.get(mapKey);
      if (!entry) {
        entry = {
          key,
          selected: match(key, currentValue),
          source: {
            observers: undefined,
            refresh: undefined,
            onEmpty: () => {
              entries.delete(mapKey);
              if (entries.size === 0) stopTracker();
            },
          },
        };
        entries.set(mapKey, entry);
      }
      track(entry.source);
      return entry.selected;
    };
  };
}

type SignalValues<Deps extends readonly ReadSignal<unknown>[]> = {
  readonly [K in keyof Deps]: Deps[K] extends ReadSignal<infer V> ? V : never;
};

export interface OnOptions {
  readonly defer?: boolean;
}

/** Tracks only `deps` explicitly and runs `fn(value, prevValue, prevReturn)` inside `untrack`. */
export function on<T, R>(
  deps: ReadSignal<T>,
  fn: (value: T, prevValue: T | undefined, prevReturn: NoInfer<R> | undefined) => R,
  options?: { readonly defer?: false },
): () => R;
export function on<T, R>(
  deps: ReadSignal<T>,
  fn: (value: T, prevValue: T | undefined, prevReturn: NoInfer<R> | undefined) => R,
  options: { readonly defer: true },
): () => R | undefined;
export function on<T, R>(
  deps: ReadSignal<T>,
  fn: (value: T, prevValue: T | undefined, prevReturn: NoInfer<R> | undefined) => R,
  options?: OnOptions,
): () => R | undefined;
export function on<const Deps extends readonly ReadSignal<unknown>[], R>(
  deps: Deps,
  fn: (
    value: SignalValues<Deps>,
    prevValue: SignalValues<Deps> | undefined,
    prevReturn: NoInfer<R> | undefined,
  ) => R,
  options?: { readonly defer?: false },
): () => R;
export function on<const Deps extends readonly ReadSignal<unknown>[], R>(
  deps: Deps,
  fn: (
    value: SignalValues<Deps>,
    prevValue: SignalValues<Deps> | undefined,
    prevReturn: NoInfer<R> | undefined,
  ) => R,
  options: { readonly defer: true },
): () => R | undefined;
export function on<const Deps extends readonly ReadSignal<unknown>[], R>(
  deps: Deps,
  fn: (
    value: SignalValues<Deps>,
    prevValue: SignalValues<Deps> | undefined,
    prevReturn: NoInfer<R> | undefined,
  ) => R,
  options?: OnOptions,
): () => R | undefined;
export function on<R>(
  deps: ReadSignal<unknown> | readonly ReadSignal<unknown>[],
  fn: (value: never, prevValue: never, prevReturn: R | undefined) => R,
  options?: OnOptions,
): () => R | undefined {
  let prevValue: unknown;
  let prevReturn: R | undefined;
  let initialized = false;
  let deferred = options?.defer === true;
  return () => {
    const value = Array.isArray(deps) ? deps.map((dep) => dep()) : (deps as ReadSignal<unknown>)();
    if (deferred) {
      deferred = false;
      prevValue = value;
      initialized = true;
      return prevReturn;
    }
    const prev = initialized ? prevValue : undefined;
    const nextReturn = untrack(() => fn(value as never, prev as never, prevReturn));
    prevValue = value;
    initialized = true;
    prevReturn = nextReturn;
    return nextReturn;
  };
}

export { createStore, reconcile, type ReconcileOptions, type SetStore, type Store } from "./store";
