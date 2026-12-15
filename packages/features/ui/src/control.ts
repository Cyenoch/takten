import type { Content, Region, UiChild } from "./element";
import { commit, makeSlot, markAppeared, mount, type Slot } from "./mount";
import type { UiNode } from "./node";
import {
  batch,
  computed,
  createScope,
  getOwner,
  onCleanup,
  provideContext,
  read,
  runWithOwner,
  signal,
  untrack,
  watch,
  type Context,
  type Owner,
  type Reactive,
  type ReadSignal,
  type Signal,
} from "@takten/signals";
import type { Theme } from "./theme";
import { createThemeScope, ThemeContext } from "./themeScope";

export interface ShowProps<T> {
  readonly when: Reactive<T>;
  readonly fallback?: Content | UiChild;
  readonly children: ((value: ReadSignal<NonNullable<T>>) => UiChild) | UiChild;
}

/**
 * Its content exists only while the condition holds, and gets the value as a signal. A new truthy value does
 * not rebuild it.
 */
export function Show<T>(props: ShowProps<T>): UiChild;
export function Show<T>(
  when: Reactive<T>,
  content: ((value: ReadSignal<NonNullable<T>>) => UiChild) | UiChild,
  fallback?: Content | UiChild,
): UiChild;
export function Show<T>(
  whenOrProps: Reactive<T> | ShowProps<T>,
  content?: ((value: ReadSignal<NonNullable<T>>) => UiChild) | UiChild,
  fallback?: Content | UiChild,
): UiChild {
  let when: Reactive<T>;
  let body: ((value: ReadSignal<NonNullable<T>>) => UiChild) | UiChild;
  let empty: Content | UiChild | undefined;
  if (
    content === undefined &&
    typeof whenOrProps === "object" &&
    whenOrProps !== null &&
    "when" in whenOrProps &&
    "children" in whenOrProps
  ) {
    when = whenOrProps.when;
    body = whenOrProps.children;
    empty = whenOrProps.fallback;
  } else {
    when = whenOrProps as Reactive<T>;
    body = content;
    empty = fallback;
  }
  const value = computed(() => read(when));
  const on = computed(() => Boolean(value()));
  return () => {
    if (!on()) return typeof empty === "function" ? untrack(empty) : empty;
    return untrack(() => {
      if (typeof body !== "function") return body;
      let last = value() as NonNullable<T>;
      // Content animating out may read it once more after the value is gone.
      return body(() => {
        const now = value();
        if (now) last = now as NonNullable<T>;
        return last;
      });
    });
  };
}

export interface SwitchProps<K extends string | number> {
  readonly value: Reactive<K>;
  readonly cases: { readonly [P in K]?: Content | UiChild };
  readonly fallback?: Content | UiChild;
}

/** Shows the content whose key is the value: `Switch(page, { home: () => Home(), shop: () => Shop() })`. */
export function Switch<K extends string | number>(props: SwitchProps<K>): UiChild;
export function Switch<K extends string | number>(
  value: Reactive<K>,
  cases: { readonly [P in K]?: Content | UiChild },
  fallback?: Content | UiChild,
): UiChild;
export function Switch<K extends string | number>(
  valueOrProps: Reactive<K> | SwitchProps<K>,
  cases?: { readonly [P in K]?: Content | UiChild },
  fallback?: Content | UiChild,
): UiChild {
  const isProps = cases === undefined;
  const source = isProps ? (valueOrProps as SwitchProps<K>).value : (valueOrProps as Reactive<K>);
  const map = isProps ? (valueOrProps as SwitchProps<K>).cases : cases;
  const empty = isProps ? (valueOrProps as SwitchProps<K>).fallback : fallback;
  const key = computed(() => read(source));
  return () => {
    const content = map[key()] ?? empty;
    return typeof content === "function" ? untrack(content) : content;
  };
}

export interface ForOptions<T> {
  /** What makes an item the same one after the list changed. Default: the item itself. */
  readonly by?: (item: T) => unknown;
  /** Shown while the list is empty. */
  readonly fallback?: Content | UiChild;
  /** False: rows come and go without a transition. */
  readonly animate?: boolean;
}

export interface ForProps<T> extends ForOptions<T> {
  readonly each: Reactive<readonly T[]>;
  readonly children: (item: ReadSignal<T>, index: ReadSignal<number>) => UiChild;
}

interface ScopedSlot {
  readonly slot: Slot;
  readonly dispose: () => void;
}

interface Row<T> extends ScopedSlot {
  readonly item: Signal<T>;
  readonly index: Signal<number>;
}

interface IndexRow<T> extends ScopedSlot {
  readonly item: Signal<T>;
}

function buildRowScope<R extends ScopedSlot>(
  parent: UiNode,
  owner: Owner | null,
  first: boolean,
  animate: boolean | undefined,
  create: (slot: Slot, dispose: () => void) => { readonly row: R; readonly child: UiChild },
): R {
  return createScope((dispose) => {
    const slot = makeSlot(parent);
    const { row, child } = create(slot, dispose);
    mount(child, slot);
    if (!first && animate !== false) markAppeared(slot.items);
    if (animate === false) {
      for (const item of slot.items) if ("exit" in item) item.exit ??= false;
    }
    return row;
  }, owner);
}

function updateFallback(
  count: number,
  empty: Content | UiChild | undefined,
  current: ScopedSlot | undefined,
  parent: UiNode,
  owner: Owner | null,
  first: boolean,
): ScopedSlot | undefined {
  if (count > 0 || empty === undefined) {
    current?.dispose();
    return undefined;
  }
  if (current) return current;
  return createScope((dispose) => {
    const slot = makeSlot(parent);
    mount(typeof empty === "function" ? empty() : empty, slot);
    if (!first) markAppeared(slot.items);
    return { slot, dispose };
  }, owner);
}

/**
 * A list whose rows keep their nodes, state and running transitions while it is reordered. `row` runs once per
 * key; `item` and `index` are signals that follow the list.
 */
export function For<T>(props: ForProps<T>): UiChild;
export function For<T>(
  each: Reactive<readonly T[]>,
  row: (item: ReadSignal<T>, index: ReadSignal<number>) => UiChild,
  options?: ForOptions<T>,
): UiChild;
export function For<T>(
  eachOrProps: Reactive<readonly T[]> | ForProps<T>,
  row?: (item: ReadSignal<T>, index: ReadSignal<number>) => UiChild,
  options: ForOptions<T> = {},
): UiChild {
  const isProps = row === undefined;
  const each = isProps
    ? (eachOrProps as ForProps<T>).each
    : (eachOrProps as Reactive<readonly T[]>);
  const renderRow = isProps ? (eachOrProps as ForProps<T>).children : row;
  const { by, fallback: empty, animate } = isProps ? (eachOrProps as ForProps<T>) : options;
  const region: Region = {
    mountInto(outer) {
      const { parent } = outer;
      const list = makeSlot(parent);
      outer.items.push(list);
      const owner = getOwner();
      let rows = new Map<unknown, Row<T>>();
      let fallback: ScopedSlot | undefined;
      let first = true;

      const build = (item: T, index: number): Row<T> =>
        buildRowScope(parent, owner, first, animate, (slot, dispose) => {
          const itemSig = signal(item);
          const indexSig = signal(index);
          return {
            row: { slot, item: itemSig, index: indexSig, dispose },
            child: renderRow(itemSig, indexSig),
          };
        });

      watch(() => {
        // Copied while tracked, so a store's list is followed item by item, not only as a whole.
        const items = read(each).slice();
        untrack(() => {
          // Every key is checked before any row changes, so a rejected list leaves the old one intact.
          const keys = items.map((item) => (by ? by(item) : item));
          const seen = new Set<unknown>();
          for (const key of keys) {
            if (seen.has(key)) {
              throw new Error(
                by
                  ? `[ui] For: two items have the key ${String(key)}`
                  : `[ui] For: the list holds the same item twice; pass "by" to tell them apart`,
              );
            }
            seen.add(key);
          }
          const next = new Map<unknown, Row<T>>();
          batch(() => {
            items.forEach((item, i) => {
              const key = keys[i];
              const old = rows.get(key);
              if (old) {
                old.item.set(item);
                old.index.set(i);
              }
              next.set(key, old ?? build(item, i));
            });
          });
          for (const [key, old] of rows) if (!next.has(key)) old.dispose();
          rows = next;
          fallback = updateFallback(next.size, empty, fallback, parent, owner, first);
          first = false;
          list.items = fallback ? [fallback.slot] : [...next.values()].map((r) => r.slot);
          commit(parent);
        });
      });
    },
  };
  return region;
}

export interface IndexOptions {
  /** Shown while the list is empty. */
  readonly fallback?: Content | UiChild;
  /** False: rows come and go without a transition. */
  readonly animate?: boolean;
}

export interface IndexProps<T> extends IndexOptions {
  readonly each: Reactive<readonly T[]>;
  readonly children: (item: ReadSignal<T>, index: number) => UiChild;
}

/**
 * An index-keyed list: reuses mounted slots by array index and updates each slot's `item` signal in place,
 * disposing trailing scopes when the array shrinks.
 */
export function Index<T>(props: IndexProps<T>): UiChild;
export function Index<T>(
  each: Reactive<readonly T[]>,
  row: (item: ReadSignal<T>, index: number) => UiChild,
  options?: IndexOptions,
): UiChild;
export function Index<T>(
  eachOrProps: Reactive<readonly T[]> | IndexProps<T>,
  row?: (item: ReadSignal<T>, index: number) => UiChild,
  options: IndexOptions = {},
): UiChild {
  const isProps = row === undefined;
  const each = isProps
    ? (eachOrProps as IndexProps<T>).each
    : (eachOrProps as Reactive<readonly T[]>);
  const renderRow = isProps ? (eachOrProps as IndexProps<T>).children : row;
  const { fallback: empty, animate } = isProps ? (eachOrProps as IndexProps<T>) : options;
  const region: Region = {
    mountInto(outer) {
      const { parent } = outer;
      const list = makeSlot(parent);
      outer.items.push(list);
      const owner = getOwner();
      const rows: IndexRow<T>[] = [];
      let fallback: ScopedSlot | undefined;
      let first = true;

      watch(() => {
        // Copied while tracked, so a store's list is followed item by item, not only as a whole.
        const items = read(each).slice();
        untrack(() => {
          for (let i = 0; i < items.length; i++) {
            const val = items[i] as T;
            if (i < rows.length) {
              rows[i]!.item.set(val);
            } else {
              rows.push(
                buildRowScope(parent, owner, first, animate, (slot, dispose) => {
                  const itemSig = signal(val);
                  return {
                    row: { slot, item: itemSig, dispose },
                    child: renderRow(itemSig, i),
                  };
                }),
              );
            }
          }
          while (rows.length > items.length) rows.pop()!.dispose();
          fallback = updateFallback(rows.length, empty, fallback, parent, owner, first);
          first = false;
          list.items = fallback ? [fallback.slot] : rows.map((r) => r.slot);
          commit(parent);
        });
      });
    },
  };
  return region;
}

/** Content with a scope of its own, which also owns what its bindings make later. */
function scoped(prepare: () => void, content: Content | UiChild): UiChild {
  return createScope(() => {
    prepare();
    const owner = getOwner();
    const children = typeof content === "function" ? content() : content;
    const region: Region = {
      mountInto: (slot) => runWithOwner(owner, () => mount(children, slot)),
    };
    return region;
  });
}

export interface ProvideProps<T> {
  readonly context: Context<T>;
  readonly value: T;
  readonly children: Content | UiChild;
}

/** Gives everything made inside `content` a value for `useContext`. */
export function Provide<T>(props: ProvideProps<T>): UiChild;
export function Provide<T>(context: Context<T>, value: T, content: Content | UiChild): UiChild;
export function Provide<T>(
  contextOrProps: Context<T> | ProvideProps<T>,
  value?: T,
  content?: Content | UiChild,
): UiChild {
  if (content === undefined && "context" in contextOrProps && "children" in contextOrProps) {
    return scoped(
      () => provideContext(contextOrProps.context, contextOrProps.value),
      contextOrProps.children,
    );
  }
  return scoped(() => provideContext(contextOrProps as Context<T>, value as T), content);
}

export interface ThemeProviderProps {
  readonly theme: Reactive<Theme>;
  readonly children: Content | UiChild;
}

/** Another theme for everything made inside `content`. */
export function ThemeProvider(props: ThemeProviderProps): UiChild;
export function ThemeProvider(theme: Reactive<Theme>, content: Content | UiChild): UiChild;
export function ThemeProvider(
  themeOrProps: Reactive<Theme> | ThemeProviderProps,
  content?: Content | UiChild,
): UiChild {
  if (
    content === undefined &&
    typeof themeOrProps === "object" &&
    themeOrProps !== null &&
    "theme" in themeOrProps
  ) {
    return scoped(
      () => provideContext(ThemeContext, createThemeScope(themeOrProps.theme)),
      themeOrProps.children,
    );
  }
  return scoped(
    () => provideContext(ThemeContext, createThemeScope(themeOrProps as Reactive<Theme>)),
    content,
  );
}

/** Puts its children somewhere else in the tree, while contexts and disposal follow this place. */
export function portal(into: Slot, children: UiChild): void {
  const slot = makeSlot(into.parent);
  mount(children, slot);
  markAppeared(slot.items);
  into.items.push(slot);
  commit(into.parent);
  onCleanup(() => {
    into.items = into.items.filter((item) => item !== slot);
    commit(into.parent);
  });
}
