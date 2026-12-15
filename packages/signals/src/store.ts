/**
 * Nested state whose every property is its own source: a binding that reads `inventory.slots[3].count` wakes
 * only when that count changes. The state is read-only; it changes through its setter, or by `reconcile`
 * merging plain data into it, which keeps keyed array items (and so the rows of a list) as they were.
 */
import { batch, isTracking, signal, untrack, type Signal } from "./index";

export type Store<T> = T extends (...args: never[]) => unknown
  ? T
  : T extends readonly (infer U)[]
    ? readonly Store<U>[]
    : T extends object
      ? { readonly [K in keyof T]: Store<T[K]> }
      : T;

/** Changes a store: `setInventory((s) => void (s.slots[0].count = 4))`, or `setInventory(reconcile(data))`. */
export type SetStore<T> = (change: (draft: T) => void) => void;

export interface ReconcileOptions {
  /** The property that makes an array item the same one after the data changed, like `"id"`. */
  readonly key?: string;
}

type Raw = Record<PropertyKey, unknown>;

interface StoreNode {
  readonly raw: Raw;
  readonly proxy: Raw;
  /** Where the node was first reached, for errors. */
  readonly path: string;
  /** The raw root of the store it belongs to; only that store's setter may change it. */
  readonly root: object;
  /** Lazily made per property, and only when read by a binding. */
  sources: Map<PropertyKey, Signal<number>> | undefined;
  /** Keys added or removed (`Object.keys`, `in`). */
  shape: Signal<number> | undefined;
}

const nodes = new WeakMap<object, StoreNode>();
const raws = new WeakMap<object, Raw>();
/** Roots of the stores whose setter is running. */
const writable = new Set<object>();

const isWrappable = (value: unknown): value is Raw => {
  if (value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) return true;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

const unwrap = (value: unknown): unknown =>
  value !== null && typeof value === "object" ? (raws.get(value) ?? value) : value;

/** Takes a value into a store: proxies inside new plain data are replaced by what they stand for. */
function adopt(value: unknown): unknown {
  const raw = unwrap(value);
  if (raw !== value || !isWrappable(raw)) return raw;
  for (const key of Object.keys(raw)) {
    const inner = raw[key];
    const adopted = adopt(inner);
    if (adopted !== inner) raw[key] = adopted;
  }
  return raw;
}

const join = (path: string, key: PropertyKey): string =>
  path === "" ? String(key) : `${path}.${String(key)}`;

function bump(source: Signal<number> | undefined): void {
  source?.set(source.peek() + 1);
}

function trackKey(node: StoreNode, key: PropertyKey): void {
  if (!isTracking()) return;
  let source = node.sources?.get(key);
  if (!source) {
    source = signal(0);
    (node.sources ??= new Map()).set(key, source);
  }
  source();
}

function trackShape(node: StoreNode): void {
  if (!isTracking()) return;
  (node.shape ??= signal(0))();
}

function rejectWrite(node: StoreNode, key: PropertyKey): never {
  throw new Error(
    `[signals] store: "${join(node.path, key)}" can only change through the store's setter`,
  );
}

function wrap(raw: Raw, path: string, root: object): Raw {
  const existing = nodes.get(raw);
  if (existing) return existing.proxy;
  const node: StoreNode = {
    raw,
    path,
    root,
    sources: undefined,
    shape: undefined,
    proxy: new Proxy(raw, {
      get(target, key, receiver) {
        const value = Reflect.get(target, key, receiver) as unknown;
        // Methods of Array and Object, and symbols, are not state.
        if (typeof key === "symbol" || (!Object.hasOwn(target, key) && key in target)) {
          return value;
        }
        trackKey(node, key);
        return isWrappable(value) ? wrap(value, join(path, key), root) : value;
      },
      has(target, key) {
        if (typeof key !== "symbol") trackKey(node, key);
        return key in target;
      },
      ownKeys(target) {
        if (Array.isArray(target)) trackKey(node, "length");
        else trackShape(node);
        return Reflect.ownKeys(target);
      },
      set(_target, key, value) {
        if (!writable.has(root)) rejectWrite(node, key);
        write(node, key, adopt(value));
        return true;
      },
      deleteProperty(_target, key) {
        if (!writable.has(root)) rejectWrite(node, key);
        remove(node, key);
        return true;
      },
    }) as Raw,
  };
  nodes.set(raw, node);
  raws.set(node.proxy, raw);
  return node.proxy;
}

function write(node: StoreNode, key: PropertyKey, value: unknown): void {
  const { raw } = node;
  const had = Object.hasOwn(raw, key);
  const previous = raw[key];
  if (had && Object.is(previous, value)) return;
  if (Array.isArray(raw) && key === "length") {
    const before = raw.length;
    raw.length = value as number;
    for (let i = raw.length; i < before; i++) evict(node, String(i));
    bump(node.sources?.get("length"));
    return;
  }
  const length = Array.isArray(raw) ? raw.length : 0;
  raw[key] = value;
  bump(node.sources?.get(key));
  if (!had) bump(node.shape);
  if (Array.isArray(raw) && raw.length !== length) bump(node.sources?.get("length"));
}

/**
 * Wakes the readers of a key that is gone and forgets its source: whoever reads it again subscribes anew, so
 * keys that come and go leave nothing behind.
 */
function evict(node: StoreNode, key: PropertyKey): void {
  const source = node.sources?.get(key);
  if (!source) return;
  node.sources!.delete(key);
  bump(source);
}

function remove(node: StoreNode, key: PropertyKey): void {
  if (!Object.hasOwn(node.raw, key)) return;
  delete node.raw[key];
  evict(node, key);
  bump(node.shape);
}

/**
 * A store over `initial`, which it takes over: change it only through the setter from now on. Reads inside
 * bindings, computeds and `watch` follow exactly the properties they touched. Presentation state, like signals.
 */
export function createStore<T extends object>(initial: T): [Store<T>, SetStore<T>] {
  if (typeof Proxy !== "function") {
    throw new Error(
      "[signals] createStore needs Proxy, which this JavaScript engine does not have",
    );
  }
  if (!isWrappable(initial)) {
    throw new Error("[signals] createStore needs a plain object or an array");
  }
  const root = adopt(initial) as Raw;
  const state = wrap(root, "", root);
  const set: SetStore<T> = (change) =>
    batch(() =>
      untrack(() => {
        const nested = writable.has(root);
        writable.add(root);
        try {
          change(state as T);
        } finally {
          if (!nested) writable.delete(root);
        }
      }),
    );
  return [state as Store<T>, set];
}

/** A deep copy of plain data, so a store never holds an object that someone else may change. */
function copy(value: unknown): unknown {
  const raw = unwrap(value);
  if (!isWrappable(raw)) return raw;
  if (Array.isArray(raw)) return raw.map(copy);
  const out: Raw = {};
  for (const key of Object.keys(raw)) out[key] = copy(raw[key]);
  return out;
}

function nodeOf(raw: Raw, path: string, root: object): StoreNode {
  wrap(raw, path, root);
  return nodes.get(raw) as StoreNode;
}

function keyOf(item: unknown, key: string | undefined): unknown {
  return key !== undefined && isWrappable(item) ? item[key] : undefined;
}

function mergeArray(node: StoreNode, next: readonly unknown[], key: string | undefined): void {
  const old = node.raw as unknown as unknown[];
  // Old items by key, in order, so items that share a key are matched one to one.
  const byKey = new Map<unknown, Raw[]>();
  for (const item of old) {
    const k = keyOf(item, key);
    if (k === undefined) continue;
    const same = byKey.get(k);
    if (same) same.push(item as Raw);
    else byKey.set(k, [item as Raw]);
  }
  // One old object may sit at several places; it is reused for one of them only.
  const used = new Set<Raw>();
  for (let i = 0; i < next.length; i++) {
    const incoming = unwrap(next[i]);
    const k = keyOf(incoming, key);
    const previous = old[i];
    // Items without the key, such as nested rows of a grid, stay matched by their place.
    const match =
      k !== undefined
        ? byKey.get(k)?.shift()
        : keyOf(previous, key) === undefined && isWrappable(previous)
          ? previous
          : undefined;
    if (match !== undefined && !used.has(match) && sameKind(match, incoming)) {
      used.add(match);
      merge(nodeOf(match, join(node.path, i), node.root), incoming as Raw, key);
      write(node, String(i), match);
    } else {
      write(node, String(i), copy(incoming));
    }
  }
  write(node, "length", next.length);
}

const sameKind = (a: unknown, b: unknown): boolean =>
  isWrappable(a) && isWrappable(b) && Array.isArray(a) === Array.isArray(b);

function merge(node: StoreNode, next: Raw, key: string | undefined): void {
  if (Array.isArray(node.raw)) {
    mergeArray(node, next as unknown as readonly unknown[], key);
    return;
  }
  const { raw } = node;
  for (const k of Object.keys(next)) {
    const incoming = unwrap(next[k]);
    const current = raw[k];
    if (sameKind(current, incoming))
      merge(nodeOf(current as Raw, join(node.path, k), node.root), incoming as Raw, key);
    else write(node, k, copy(incoming));
  }
  for (const k of Object.keys(raw)) if (!Object.hasOwn(next, k)) remove(node, k);
}

/**
 * Makes a store equal to `next`, plain data such as what a system read from the World, and wakes only what
 * changed. Array items with the same `key` stay the same items, so lists keep their rows; `next` is copied,
 * never kept.
 */
export function reconcile<T extends object>(
  next: T,
  options: ReconcileOptions = {},
): (draft: T) => void {
  return (draft) => {
    const raw = raws.get(draft);
    if (!raw)
      throw new Error("[signals] reconcile works on the draft that a store's setter passes");
    const incoming = unwrap(next);
    if (!sameKind(raw, incoming)) {
      throw new Error(
        "[signals] reconcile needs data of the same shape as the store: both arrays or both objects",
      );
    }
    merge(nodes.get(raw) as StoreNode, incoming as Raw, options.key);
  };
}
