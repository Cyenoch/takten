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

interface StoreDomain {
  readonly nodes: WeakMap<object, StoreNode>;
}

interface StoreNode {
  readonly raw: Raw;
  readonly proxy: Raw;
  /** Where the node was first reached, for errors. */
  readonly path: string;
  /** The store domain this node belongs to; only that store's setter may change it. */
  readonly domain: StoreDomain;
  /** Lazily made per property, and only when read by a binding. */
  sources: Map<PropertyKey, Signal<number>> | undefined;
  /** Keys added or removed (`Object.keys`, `in`). */
  shape: Signal<number> | undefined;
}

const proxyInfo = new WeakMap<object, { readonly raw: Raw; readonly domain: StoreDomain }>();
/** Tracks which store domain owns each raw wrappable object so raw objects are never aliased across stores. */
const owners = new WeakMap<object, StoreDomain>();
/** Store domains whose setter is currently running. */
const writable = new Set<StoreDomain>();

const isWrappable = (value: unknown): value is Raw => {
  if (value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) return true;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

const unwrap = (value: unknown): unknown =>
  value !== null && typeof value === "object" ? (proxyInfo.get(value)?.raw ?? value) : value;

/**
 * Takes a value into `domain`: proxies from the same store unwrap to keep identity; proxies or raw objects
 * owned by another store are deep-cloned so raw objects are never aliased across stores.
 */
function adopt(value: unknown, domain: StoreDomain): unknown {
  if (value !== null && typeof value === "object") {
    const info = proxyInfo.get(value);
    if (info) {
      return info.domain === domain ? info.raw : copy(info.raw, domain);
    }
  }
  if (!isWrappable(value)) return value;
  const owner = owners.get(value);
  if (owner === domain) return value;
  if (owner !== undefined) return copy(value, domain);
  owners.set(value, domain);
  for (const key of Object.keys(value)) {
    const inner = value[key];
    const adopted = adopt(inner, domain);
    if (adopted !== inner) value[key] = adopted;
  }
  return value;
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

function wrap(raw: Raw, path: string, domain: StoreDomain): Raw {
  const existing = domain.nodes.get(raw);
  if (existing) return existing.proxy;
  const node: StoreNode = {
    raw,
    path,
    domain,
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
        return isWrappable(value) ? wrap(value, join(path, key), domain) : value;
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
        if (!writable.has(domain)) rejectWrite(node, key);
        write(node, key, adopt(value, domain));
        return true;
      },
      deleteProperty(_target, key) {
        if (!writable.has(domain)) rejectWrite(node, key);
        remove(node, key);
        return true;
      },
    }) as Raw,
  };
  domain.nodes.set(raw, node);
  proxyInfo.set(node.proxy, { raw, domain });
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
  const domain: StoreDomain = { nodes: new WeakMap() };
  const root = adopt(initial, domain) as Raw;
  const state = wrap(root, "", domain);
  const set: SetStore<T> = (change) =>
    batch(() =>
      untrack(() => {
        const nested = writable.has(domain);
        writable.add(domain);
        try {
          change(state as T);
        } finally {
          if (!nested) writable.delete(domain);
        }
      }),
    );
  return [state as Store<T>, set];
}

/** A deep copy of plain data owned by `domain`, so a store never holds an object that someone else may change. */
function copy(value: unknown, domain: StoreDomain): unknown {
  const raw = unwrap(value);
  if (!isWrappable(raw)) return raw;
  if (Array.isArray(raw)) {
    const out = raw.map((item) => copy(item, domain));
    owners.set(out, domain);
    return out;
  }
  const out: Raw = {};
  owners.set(out, domain);
  for (const key of Object.keys(raw)) out[key] = copy(raw[key], domain);
  return out;
}

function nodeOf(raw: Raw, path: string, domain: StoreDomain): StoreNode {
  wrap(raw, path, domain);
  return domain.nodes.get(raw) as StoreNode;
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
      merge(nodeOf(match, join(node.path, i), node.domain), incoming as Raw, key);
      write(node, String(i), match);
    } else {
      write(node, String(i), copy(incoming, node.domain));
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
      merge(nodeOf(current as Raw, join(node.path, k), node.domain), incoming as Raw, key);
    else write(node, k, copy(incoming, node.domain));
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
    const info = proxyInfo.get(draft);
    if (!info)
      throw new Error("[signals] reconcile works on the draft that a store's setter passes");
    const { raw, domain } = info;
    const incoming = unwrap(next);
    if (!sameKind(raw, incoming)) {
      throw new Error(
        "[signals] reconcile needs data of the same shape as the store: both arrays or both objects",
      );
    }
    merge(domain.nodes.get(raw) as StoreNode, incoming as Raw, options.key);
  };
}
