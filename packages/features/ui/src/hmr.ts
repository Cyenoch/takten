import {
  batch,
  createContext,
  getOwner,
  onCleanup,
  provideContext,
  signal,
  tryUseContext,
  untrack,
  type Equals,
  type Owner,
  type Signal,
  type SignalOptions,
} from "@takten/signals";

import type { UiChild } from "./element";
import type { FocusController } from "./focus";
import { isInside, markLayout, type UiNode } from "./node";
import type { ScrollNode } from "./scroll";
import { collectScrollNodes, scrollKeyOf } from "./snapshot";
import { Ui, type MountOptions } from "./ui";

const devUiCtor = process.env.NODE_ENV === "production" ? undefined : Ui;

function isUiInstance(target: unknown): target is Ui {
  return devUiCtor !== undefined && target instanceof devUiCtor;
}

function forwardPlainMount<V extends (props: never) => UiChild>(
  target: unknown,
  view: V,
  render?: (view: V) => UiChild,
  options?: MountOptions,
): () => void {
  const arg0 = render ? () => render(view) : view;
  const host = target as { mount: (first: unknown, opts?: MountOptions) => () => void };
  return options !== undefined ? host.mount(arg0, options) : host.mount(arg0);
}

/** Build-derived source location of a hot-mounted view export. */
export interface HotMountMeta {
  readonly modulePath: string;
  readonly exportName: string;
}

export interface HotSwapFailure {
  readonly id: string;
  readonly exportName: string;
  readonly reason: "missing-export" | "not-a-function" | "throw";
  readonly error?: unknown;
}

export type HotModuleSwapStatus = "swapped" | "partial" | "unmatched" | "error";

export interface HotModuleSwapResult {
  readonly modulePath: string;
  readonly status: HotModuleSwapStatus;
  /** True only when at least one active mount matched `modulePath` and every matching mount swapped cleanly. */
  readonly ok: boolean;
  readonly swappedIds: readonly string[];
  readonly unmatchedIds: readonly string[];
  readonly failed: readonly HotSwapFailure[];
}

export type HotSignalOptions<T> = SignalOptions<T> & {
  /** Explicit preservation key across hot swaps; falls back to `name` or deterministic slot index. */
  readonly key?: string;
};

type StagingPhase = "staging" | "committing" | "done";

interface StagedEntry {
  readonly live: Signal<unknown>;
  stagedTick: Signal<number> | undefined;
  stagedValue: unknown;
  dirty: boolean;
}

interface HotScopeState {
  readonly signals: Map<string, Signal<unknown>>;
  readonly stagedSignals: Map<string, Signal<unknown>>;
  readonly stagedEntries: Map<string, StagedEntry>;
  readonly usedKeys: Set<string>;
  readonly isSwap: boolean;
  isMounting: boolean;
  phase: StagingPhase;
  slotIndex: number;
}

let hotScopeContext: ReturnType<typeof createContext<HotScopeState>> | undefined;

function getHotScopeContext() {
  return (hotScopeContext ??= createContext<HotScopeState>("ui.hmr.scope"));
}

interface SavedScroll {
  readonly key: string;
  readonly x: number;
  readonly y: number;
}

interface SavedSeatFocus {
  readonly seat: number;
  readonly focusId: string;
  readonly visible: boolean;
}

interface SavedFocus {
  readonly focusId?: string;
  readonly visible: boolean;
  readonly seats?: readonly SavedSeatFocus[];
}

interface HotMountEntry {
  readonly id: string;
  readonly ui: Ui;
  readonly options: MountOptions;
  readonly signals: Map<string, Signal<unknown>>;
  readonly hasProps: boolean;
  readonly props: unknown;
  readonly render: ((view: (props?: unknown) => UiChild) => UiChild) | undefined;
  readonly modulePath: string | undefined;
  readonly exportName: string | undefined;
  factoryName: string | undefined;
  mountOwner: Owner | undefined;
  viewNode: UiNode | undefined;
  pendingScrolls: readonly SavedScroll[] | undefined;
  pendingFocus: SavedFocus | undefined;
  disposeMount: () => void;
  swapping: boolean;
  disposed: boolean;
}

export interface HotUiRegistry {
  /** Mounts a hot-reloadable UI view identified by `id` and returns an unmount disposer. */
  mountHot(ui: Ui, id: string, view: () => UiChild, options?: MountOptions): () => void;
  /** Mounts a hot-reloadable UI view with `props` identified by `id` and returns an unmount disposer. */
  mountHot<P>(
    ui: Ui,
    id: string,
    view: (props: P) => UiChild,
    props: P,
    options?: MountOptions,
  ): () => void;
  /** @internal Mounts a hot-reloadable UI view with build-derived source metadata. */
  mountHot<P = undefined>(
    ui: Ui,
    id: string,
    view: (props: P) => UiChild,
    propsOrOptions?: unknown,
    options?: MountOptions,
    meta?: HotMountMeta,
  ): () => void;
  /** @internal Auto-registers an ordinary `ui.mount(...)` view with build-derived metadata. */
  mountAutoHot?<V extends (props: never) => UiChild>(
    ui: Ui,
    view: V,
    render?: (view: V) => UiChild,
    options?: MountOptions,
    meta?: HotMountMeta,
  ): () => void;
  /** Replaces an active hot mount with `nextFactory`, preserving signals and scroll positions. */
  hotSwap(id: string, nextFactory: () => UiChild): void;
  /**
   * Hot-swaps all active mounts belonging to `modulePath` using `nextExports`, preserving signals and scroll positions.
   * Reports truthful status: `ok` is true only when every matching active mount swapped cleanly.
   */
  swapModule(modulePath: string, nextExports: Record<string, unknown>): HotModuleSwapResult;
  /** Returns true when `id` currently has an active hot mount in this registry. */
  has(id: string): boolean;
  /** Lists all active hot mount IDs in registration order. */
  ids(): readonly string[];
  /** Returns build-derived source metadata (`{ modulePath, exportName }`) for `id`, if available. */
  metaOf(id: string): HotMountMeta | undefined;
  /** Returns the original/latest factory function name for `id`, if non-anonymous. */
  factoryNameOf?(id: string): string | undefined;
  /** Unmounts and disposes the hot mount for `id` if present. */
  unmount(id: string): void;
  /** Unmounts all active hot mounts in this registry. */
  clear(): void;
}

function isMountOptionsLike(value: unknown): value is MountOptions {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return (
    keys.length > 0 &&
    keys.every((k) => k === "safeArea") &&
    (typeof (value as MountOptions).safeArea === "boolean" ||
      (value as MountOptions).safeArea === undefined)
  );
}

function resolveMountHotArgs(
  view: (props?: unknown) => UiChild,
  propsOrOptions?: unknown,
  options?: MountOptions,
): {
  readonly factory: () => UiChild;
  readonly hasProps: boolean;
  readonly props: unknown;
  readonly mountOptions: MountOptions;
} {
  let hasProps = false;
  let props: unknown;
  let mountOptions: MountOptions = {};
  if (options !== undefined) {
    hasProps = propsOrOptions !== undefined;
    props = propsOrOptions;
    mountOptions = options;
  } else if (
    propsOrOptions !== undefined &&
    view.length === 0 &&
    isMountOptionsLike(propsOrOptions)
  ) {
    mountOptions = propsOrOptions;
  } else if (propsOrOptions !== undefined) {
    hasProps = true;
    props = propsOrOptions;
  }
  return {
    factory: hasProps ? () => view(props) : () => view(),
    hasProps,
    props,
    mountOptions,
  };
}

function isOwnedBy(node: UiNode, mountOwner: Owner | undefined): boolean {
  if (!mountOwner) return false;
  for (let owner: Owner | null | undefined = node.owner; owner; owner = owner.parent) {
    if (owner === mountOwner) return true;
  }
  return false;
}

function findOwnedViewNode(
  content: UiNode | undefined,
  mountOwner: Owner | undefined,
): UiNode | undefined {
  if (!content || !mountOwner) return undefined;
  for (let i = content.children.length - 1; i >= 0; i--) {
    const child = content.children[i]!;
    if (isOwnedBy(child, mountOwner)) return child;
  }
  return undefined;
}

function collectMountScrollNodes(
  ui: Ui,
  mountOwner: Owner | undefined,
  fallbackViewNode: UiNode | undefined,
  out: ScrollNode[],
): void {
  let matchedContent = false;
  const content = ui.root.children[0];
  if (content && mountOwner) {
    for (let i = 0; i < content.children.length; i++) {
      const child = content.children[i]!;
      if (isOwnedBy(child, mountOwner)) {
        matchedContent = true;
        collectScrollNodes(child, out);
      }
    }
  }
  if (!matchedContent && fallbackViewNode && isOwnedBy(fallbackViewNode, mountOwner)) {
    collectScrollNodes(fallbackViewNode, out);
  }
  const overlays = ui.root.children[1];
  if (!overlays || !mountOwner) return;
  for (let i = 0; i < overlays.children.length; i++) {
    const child = overlays.children[i]!;
    if (isOwnedBy(child, mountOwner)) collectScrollNodes(child, out);
  }
}

function snapshotScrolls(entry: HotMountEntry): readonly SavedScroll[] {
  const nodes: ScrollNode[] = [];
  collectMountScrollNodes(entry.ui, entry.mountOwner, entry.viewNode, nodes);
  const saved: SavedScroll[] = [];
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!;
    saved.push({
      key: scrollKeyOf(node, i),
      x: untrack(node.scroll.x),
      y: untrack(node.scroll.y),
    });
  }
  return saved;
}

function mergePendingScrolls(entry: HotMountEntry): readonly SavedScroll[] {
  const live = snapshotScrolls(entry);
  const pending = entry.pendingScrolls;
  if (!pending || pending.length === 0) return live;
  const byKey = new Map<string, SavedScroll>();
  for (let i = 0; i < pending.length; i++) {
    const item = pending[i]!;
    byKey.set(item.key, item);
  }
  const merged: SavedScroll[] = [];
  for (let i = 0; i < live.length; i++) {
    const item = live[i]!;
    const prev = byKey.get(item.key);
    if (prev) {
      byKey.delete(item.key);
      merged.push(item.x !== 0 || item.y !== 0 ? item : prev);
    } else {
      merged.push(item);
    }
  }
  for (const leftover of byKey.values()) {
    merged.push(leftover);
  }
  return merged;
}

function scheduleScrollRestore(
  entry: HotMountEntry,
  mountOwnerOfMount: () => Owner | undefined,
  viewNodeOfMount: () => UiNode | undefined,
  saved: readonly SavedScroll[],
): void {
  if (saved.length === 0) {
    entry.pendingScrolls = undefined;
    return;
  }
  entry.pendingScrolls = saved;
  const byKey = new Map<string, SavedScroll>();
  for (let i = 0; i < saved.length; i++) {
    const item = saved[i]!;
    if (!byKey.has(item.key)) byKey.set(item.key, item);
  }
  let restored = false;
  const stop = entry.ui.onLayout(() => {
    if (restored) return;
    restored = true;
    stop();
    if (entry.pendingScrolls === saved) {
      entry.pendingScrolls = undefined;
    }
    const nodes: ScrollNode[] = [];
    collectMountScrollNodes(entry.ui, mountOwnerOfMount(), viewNodeOfMount(), nodes);
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i]!;
      const match = byKey.get(scrollKeyOf(node, i));
      if (!match) continue;
      if (match.x !== 0 || match.y !== 0) {
        node.scroll.scrollTo({ x: match.x, y: match.y }, false);
        markLayout(node);
      }
    }
  });
  onCleanup(stop);
}

function isNodeInMount(
  node: UiNode,
  mountOwner: Owner | undefined,
  viewNode: UiNode | undefined,
): boolean {
  return isOwnedBy(node, mountOwner) || (viewNode !== undefined && isInside(node, viewNode));
}

function clearMountAutoFocusPending(
  ui: Ui,
  mountOwner: Owner | undefined,
  viewNode: UiNode | undefined,
  focus: FocusController,
): void {
  const clearTree = (node: UiNode): void => {
    if (node.autoFocus) focus.clearPending(node);
    for (let i = 0; i < node.children.length; i++) clearTree(node.children[i]!);
  };
  if (viewNode) clearTree(viewNode);
  const overlays = ui.root.children[1];
  if (!overlays || !mountOwner) return;
  for (let i = 0; i < overlays.children.length; i++) {
    const child = overlays.children[i]!;
    if (isOwnedBy(child, mountOwner)) clearTree(child);
  }
}

function snapshotFocus(entry: HotMountEntry): SavedFocus | undefined {
  const primary = entry.ui.focus.focused;
  const primaryFocusId =
    primary &&
    primary.focusId !== undefined &&
    isNodeInMount(primary, entry.mountOwner, entry.viewNode)
      ? primary.focusId
      : undefined;

  let seats: SavedSeatFocus[] | undefined;
  const multi = entry.ui.attachedMultiFocus;
  if (multi) {
    for (const channel of multi.channels()) {
      const seatFocused = channel.focus.focused;
      if (
        seatFocused &&
        seatFocused.focusId !== undefined &&
        isNodeInMount(seatFocused, entry.mountOwner, entry.viewNode)
      ) {
        seats ??= [];
        seats.push({
          seat: channel.playerSlot,
          focusId: seatFocused.focusId,
          visible: channel.focus.visible,
        });
      }
    }
  }

  if (primaryFocusId === undefined && (!seats || seats.length === 0)) {
    return undefined;
  }
  return {
    ...(primaryFocusId !== undefined ? { focusId: primaryFocusId } : {}),
    visible: entry.ui.focus.visible,
    ...(seats && seats.length > 0 ? { seats } : {}),
  };
}

function mergePendingFocus(entry: HotMountEntry): SavedFocus | undefined {
  const live = snapshotFocus(entry);
  const pending = entry.pendingFocus;
  if (!pending) return live;
  if (!live) return pending;

  const focusId = live.focusId ?? pending.focusId;
  const visible = live.focusId !== undefined ? live.visible : pending.visible;
  let seats: SavedSeatFocus[] | undefined;
  if (live.seats || pending.seats) {
    const bySeat = new Map<number, SavedSeatFocus>();
    for (const s of pending.seats ?? []) bySeat.set(s.seat, s);
    for (const s of live.seats ?? []) bySeat.set(s.seat, s);
    seats = [...bySeat.values()];
  }
  if (focusId === undefined && (!seats || seats.length === 0)) return undefined;
  return {
    ...(focusId !== undefined ? { focusId } : {}),
    visible,
    ...(seats && seats.length > 0 ? { seats } : {}),
  };
}

function scheduleFocusRestore(
  entry: HotMountEntry,
  mountOwnerOfMount: () => Owner | undefined,
  viewNodeOfMount: () => UiNode | undefined,
  savedFocus: SavedFocus | undefined,
): void {
  if (!savedFocus) {
    entry.pendingFocus = undefined;
    return;
  }
  entry.pendingFocus = savedFocus;
  let restored = false;
  const stop = entry.ui.onLayout(() => {
    if (restored) return;
    restored = true;
    stop();
    if (entry.pendingFocus === savedFocus) {
      entry.pendingFocus = undefined;
    }
    const mountOwner = mountOwnerOfMount();
    const viewNode = viewNodeOfMount();
    if (savedFocus.focusId !== undefined && !entry.ui.focus.focused) {
      const target = entry.ui.focus.byId(savedFocus.focusId);
      if (target) {
        clearMountAutoFocusPending(entry.ui, mountOwner, viewNode, entry.ui.focus);
        entry.ui.focus.restoreFocus(target, savedFocus.visible);
      } else {
        entry.ui.focus.visible = savedFocus.visible;
      }
    }
    if (savedFocus.seats && entry.ui.attachedMultiFocus) {
      for (const seatSnap of savedFocus.seats) {
        const channel = entry.ui.attachedMultiFocus
          .channels()
          .find((c) => c.playerSlot === seatSnap.seat);
        if (!channel || channel.focus.focused) continue;
        const target = channel.focus.byId(seatSnap.focusId);
        if (target) {
          clearMountAutoFocusPending(entry.ui, mountOwner, viewNode, channel.focus);
          channel.focus.restoreFocus(target, seatSnap.visible);
        } else {
          channel.focus.visible = seatSnap.visible;
        }
      }
    }
  });
  onCleanup(stop);
}

function suppressExitTree(node: UiNode): void {
  node.exit = false;
  for (let i = 0; i < node.children.length; i++) suppressExitTree(node.children[i]!);
}

function suppressOwnedExit(entry: HotMountEntry): void {
  if (entry.viewNode && isOwnedBy(entry.viewNode, entry.mountOwner)) {
    suppressExitTree(entry.viewNode);
  }
  const content = entry.ui.root.children[0];
  if (content && entry.mountOwner) {
    for (let i = 0; i < content.children.length; i++) {
      const child = content.children[i]!;
      if (child !== entry.viewNode && isOwnedBy(child, entry.mountOwner)) {
        suppressExitTree(child);
      }
    }
  }
  const overlays = entry.ui.root.children[1];
  if (!overlays || !entry.mountOwner) return;
  for (let i = 0; i < overlays.children.length; i++) {
    const child = overlays.children[i]!;
    if (isOwnedBy(child, entry.mountOwner)) suppressExitTree(child);
  }
}

/** Creates an isolated registry for hot-reloadable UI mounts and preserved signal state. */
export function createHotUiRegistry(): HotUiRegistry {
  const entries = new Map<string, HotMountEntry>();
  let autoIdSeq = 0;

  function runMount(
    entry: HotMountEntry,
    factory: () => UiChild,
    scopeState: HotScopeState,
    savedScrolls: readonly SavedScroll[],
    savedFocus: SavedFocus | undefined,
  ): {
    readonly mountOwner: Owner | undefined;
    readonly viewNode: UiNode | undefined;
    readonly dispose: () => void;
    commit(): void;
  } {
    let mountOwner: Owner | undefined;
    let viewNode: UiNode | undefined;
    let committed = false;
    try {
      const dispose = entry.ui.mount(() => {
        provideContext(getHotScopeContext(), scopeState);
        const owner = getOwner();
        mountOwner = owner?.parent ?? owner ?? undefined;
        onCleanup(() => {
          if (!committed || entry.swapping || entry.disposed || entries.get(entry.id) !== entry) {
            return;
          }
          entry.disposed = true;
          entry.pendingScrolls = undefined;
          entry.pendingFocus = undefined;
          entries.delete(entry.id);
          entry.signals.clear();
        });
        // Run factory untracked so reading hotSignal directly during setup does not
        // subscribe the outer mountBinding computation and re-run/dispose the view.
        const result = untrack(factory);
        scheduleScrollRestore(
          entry,
          () => mountOwner,
          () => viewNode,
          savedScrolls,
        );
        scheduleFocusRestore(
          entry,
          () => mountOwner,
          () => viewNode,
          savedFocus,
        );
        return result;
      }, entry.options);
      const content = entry.ui.root.children[0];
      viewNode = findOwnedViewNode(content, mountOwner);
      return {
        mountOwner,
        viewNode,
        dispose,
        commit() {
          committed = true;
        },
      };
    } finally {
      scopeState.isMounting = false;
    }
  }

  function mountEntry(
    registry: HotUiRegistry,
    id: string,
    ui: Ui,
    view: (props?: unknown) => UiChild,
    factory: () => UiChild,
    hasProps: boolean,
    props: unknown,
    mountOptions: MountOptions,
    meta: HotMountMeta | undefined,
    render: ((view: (props?: unknown) => UiChild) => UiChild) | undefined,
  ): () => void {
    if (entries.has(id)) {
      registry.unmount(id);
    }
    const signals = new Map<string, Signal<unknown>>();
    const entry: HotMountEntry = {
      id,
      ui,
      options: mountOptions,
      signals,
      hasProps,
      props,
      render,
      modulePath: meta?.modulePath,
      exportName: meta?.exportName,
      factoryName: meta?.exportName ?? (view.name || undefined),
      mountOwner: undefined,
      viewNode: undefined,
      pendingScrolls: undefined,
      pendingFocus: undefined,
      disposeMount: () => {},
      swapping: false,
      disposed: false,
    };
    const scopeState: HotScopeState = {
      signals,
      stagedSignals: new Map(),
      stagedEntries: new Map(),
      usedKeys: new Set(),
      isSwap: false,
      isMounting: true,
      phase: "done",
      slotIndex: 0,
    };
    entries.set(id, entry);
    try {
      const mounted = runMount(entry, factory, scopeState, [], undefined);
      for (const [k, sig] of scopeState.stagedSignals) signals.set(k, sig);
      entry.mountOwner = mounted.mountOwner;
      entry.viewNode = mounted.viewNode;
      entry.disposeMount = mounted.dispose;
      mounted.commit();
    } catch (error) {
      scopeState.phase = "done";
      scopeState.stagedEntries.clear();
      entry.disposed = true;
      entry.pendingScrolls = undefined;
      entry.pendingFocus = undefined;
      entries.delete(id);
      signals.clear();
      throw error;
    }
    return () => {
      if (entries.get(id) === entry) registry.unmount(id);
    };
  }

  return {
    mountHot<P = undefined>(
      ui: Ui,
      id: string,
      view: (props: P) => UiChild,
      propsOrOptions?: unknown,
      options?: MountOptions,
      meta?: HotMountMeta,
    ) {
      const resolved = resolveMountHotArgs(
        view as (props?: unknown) => UiChild,
        propsOrOptions,
        options,
      );
      return mountEntry(
        this,
        id,
        ui,
        view as (props?: unknown) => UiChild,
        resolved.factory,
        resolved.hasProps,
        resolved.props,
        resolved.mountOptions,
        meta,
        undefined,
      );
    },

    mountAutoHot(ui, view, render, options, meta) {
      if (!isUiInstance(ui)) {
        return forwardPlainMount(ui, view, render, options);
      }
      const prefix = meta ? `${meta.modulePath}#${meta.exportName}` : view.name || "view";
      const id = `__auto:${prefix}:${++autoIdSeq}`;
      const viewFn = view as unknown as (props?: unknown) => UiChild;
      const renderFn = render as unknown as
        ((v: (props?: unknown) => UiChild) => UiChild) | undefined;
      const factory = renderFn ? () => renderFn(viewFn) : () => viewFn();
      return mountEntry(
        this,
        id,
        ui,
        viewFn,
        factory,
        false,
        undefined,
        options ?? {},
        meta,
        renderFn,
      );
    },

    hotSwap(id, nextFactory) {
      const entry = entries.get(id);
      if (!entry || entry.disposed) {
        throw new Error(`[ui/hmr] no active hot mount registered for "${id}"`);
      }
      const prevPendingScrolls = entry.pendingScrolls;
      const prevPendingFocus = entry.pendingFocus;
      const savedScrolls = mergePendingScrolls(entry);
      const savedFocus = mergePendingFocus(entry);
      const scopeState: HotScopeState = {
        signals: entry.signals,
        stagedSignals: new Map(),
        stagedEntries: new Map(),
        usedKeys: new Set(),
        isSwap: true,
        isMounting: true,
        phase: "staging",
        slotIndex: 0,
      };
      const oldDispose = entry.disposeMount;
      let mounted: ReturnType<typeof runMount>;
      try {
        // Mount the replacement first so a throwing factory leaves the previous UI and signals intact.
        mounted = runMount(entry, nextFactory, scopeState, savedScrolls, savedFocus);
      } catch (error) {
        scopeState.phase = "done";
        for (const stagedEntry of scopeState.stagedEntries.values()) {
          stagedEntry.dirty = false;
          stagedEntry.stagedValue = undefined;
          stagedEntry.stagedTick = undefined;
        }
        scopeState.stagedEntries.clear();
        entry.pendingScrolls = prevPendingScrolls;
        entry.pendingFocus = prevPendingFocus;
        throw error;
      }

      entry.swapping = true;
      try {
        suppressOwnedExit(entry);
        oldDispose();
      } finally {
        entry.swapping = false;
      }

      for (const key of entry.signals.keys()) {
        if (!scopeState.usedKeys.has(key)) entry.signals.delete(key);
      }
      for (const [key, sig] of scopeState.stagedSignals) {
        entry.signals.set(key, sig);
      }
      const releasedEntries =
        scopeState.stagedEntries.size > 0
          ? Array.from(scopeState.stagedEntries.values())
          : undefined;
      batch(() => {
        scopeState.phase = "committing";
        if (releasedEntries) {
          for (let i = 0; i < releasedEntries.length; i++) {
            const stagedEntry = releasedEntries[i]!;
            if (!stagedEntry.dirty) continue;
            const nextValue = stagedEntry.stagedValue;
            stagedEntry.stagedValue = undefined;
            stagedEntry.dirty = false;
            stagedEntry.live.set(nextValue);
            stagedEntry.stagedTick?.update((n) => n + 1);
          }
        }
        scopeState.phase = "done";
      });
      if (releasedEntries) {
        for (let i = 0; i < releasedEntries.length; i++) {
          const stagedEntry = releasedEntries[i]!;
          stagedEntry.dirty = false;
          stagedEntry.stagedValue = undefined;
          stagedEntry.stagedTick = undefined;
        }
        scopeState.stagedEntries.clear();
      }
      entry.mountOwner = mounted.mountOwner;
      entry.viewNode = mounted.viewNode;
      entry.disposeMount = mounted.dispose;
      entry.factoryName = nextFactory.name || entry.factoryName;
      mounted.commit();
    },

    swapModule(modulePath, nextExports) {
      const matching: HotMountEntry[] = [];
      for (const entry of entries.values()) {
        if (!entry.disposed && entry.modulePath === modulePath) {
          matching.push(entry);
        }
      }
      if (matching.length === 0) {
        return {
          modulePath,
          status: "unmatched",
          ok: false,
          swappedIds: [],
          unmatchedIds: [],
          failed: [],
        };
      }
      const swappedIds: string[] = [];
      const unmatchedIds: string[] = [];
      const failed: HotSwapFailure[] = [];
      for (const entry of matching) {
        const exportName = entry.exportName;
        if (
          !exportName ||
          !Object.hasOwn(nextExports, exportName) ||
          nextExports[exportName] === undefined
        ) {
          unmatchedIds.push(entry.id);
          failed.push({ id: entry.id, exportName: exportName ?? "", reason: "missing-export" });
          continue;
        }
        const candidate = nextExports[exportName];
        if (typeof candidate !== "function") {
          unmatchedIds.push(entry.id);
          failed.push({ id: entry.id, exportName, reason: "not-a-function" });
          continue;
        }
        const nextView = candidate as (props?: unknown) => UiChild;
        const nextFactory = entry.render
          ? () => entry.render!(nextView)
          : entry.hasProps
            ? () => nextView(entry.props)
            : () => nextView();
        try {
          this.hotSwap(entry.id, nextFactory);
          swappedIds.push(entry.id);
        } catch (error) {
          failed.push({ id: entry.id, exportName, reason: "throw", error });
        }
      }
      const status: HotModuleSwapStatus =
        failed.length === 0 && swappedIds.length > 0
          ? "swapped"
          : swappedIds.length > 0
            ? "partial"
            : failed.some((item) => item.reason === "throw")
              ? "error"
              : "unmatched";
      return {
        modulePath,
        status,
        ok: status === "swapped",
        swappedIds,
        unmatchedIds,
        failed,
      };
    },

    has(id) {
      return entries.has(id);
    },

    ids() {
      return [...entries.keys()];
    },

    metaOf(id) {
      const entry = entries.get(id);
      if (!entry || entry.disposed || !entry.modulePath || !entry.exportName) return undefined;
      return { modulePath: entry.modulePath, exportName: entry.exportName };
    },

    factoryNameOf(id) {
      return entries.get(id)?.factoryName;
    },

    unmount(id) {
      const entry = entries.get(id);
      if (!entry || entry.disposed) return;
      entry.disposed = true;
      entry.pendingScrolls = undefined;
      entry.pendingFocus = undefined;
      entries.delete(id);
      entry.disposeMount();
      entry.signals.clear();
    },

    clear() {
      const allIds = Array.from(entries.keys());
      for (let i = 0; i < allIds.length; i++) {
        this.unmount(allIds[i]!);
      }
      if (this === defaultRegistry) {
        moduleSignals?.clear();
      }
    },
  };
}

let defaultRegistry: HotUiRegistry | undefined;
let moduleSignals: Map<string, Signal<unknown>> | undefined;

function getDefaultRegistry(): HotUiRegistry {
  return (defaultRegistry ??= createHotUiRegistry());
}

type MountHotFn = {
  (ui: Ui, id: string, view: () => UiChild, options?: MountOptions): () => void;
  <P>(
    ui: Ui,
    id: string,
    view: (props: P) => UiChild,
    props: P,
    options?: MountOptions,
  ): () => void;
};

type HotSignalFn = {
  <T>(initial: T, equals?: Equals<NoInfer<T>>): Signal<T>;
  <T>(initial: T, options?: HotSignalOptions<NoInfer<T>>): Signal<T>;
};

/**
 * Mounts a hot-reloadable UI view into the default HMR registry.
 * In production builds (`process.env.NODE_ENV === "production"`), degrades directly to `ui.mount`.
 */
export const mountHot: MountHotFn =
  process.env.NODE_ENV === "production"
    ? (function mountHotProd<P = undefined>(
        ui: Ui,
        _id: string,
        view: (props: P) => UiChild,
        propsOrOptions?: unknown,
        options?: MountOptions,
      ): () => void {
        const resolved = resolveMountHotArgs(
          view as (props?: unknown) => UiChild,
          propsOrOptions,
          options,
        );
        return ui.mount(resolved.factory, resolved.mountOptions);
      } as MountHotFn)
    : (function mountHotDev<P = undefined>(
        ui: Ui,
        id: string,
        view: (props: P) => UiChild,
        propsOrOptions?: unknown,
        options?: MountOptions,
        meta?: HotMountMeta,
      ): () => void {
        return getDefaultRegistry().mountHot(ui, id, view, propsOrOptions, options, meta);
      } as MountHotFn);

type MountAutoHotFn = <V extends (props: never) => UiChild>(
  ui: Ui,
  view: V,
  render?: (view: V) => UiChild,
  options?: MountOptions,
  meta?: HotMountMeta,
) => () => void;

/**
 * @internal Auto-registers an ordinary `ui.mount(...)` call in dev mode for Fast Refresh.
 * In production builds, degrades directly to `ui.mount`.
 */
export const mountAutoHot: MountAutoHotFn =
  process.env.NODE_ENV === "production"
    ? function mountAutoHotProd(ui, view, render, options) {
        return forwardPlainMount(ui, view, render, options);
      }
    : function mountAutoHotDev(ui, view, render, options, meta) {
        if (!isUiInstance(ui)) {
          return forwardPlainMount(ui, view, render, options);
        }
        return getDefaultRegistry().mountAutoHot!(ui, view, render, options, meta);
      };

/**
 * @internal Creates or reuses a module-scoped signal keyed by `key` across hot module reloads.
 * In production builds, degrades directly to `signal`.
 */
export const hotModuleSignal: <T>(
  key: string,
  initial: T,
  options?: Equals<NoInfer<T>> | SignalOptions<NoInfer<T>>,
) => Signal<T> =
  process.env.NODE_ENV === "production"
    ? function hotModuleSignalProd<T>(
        _key: string,
        initial: T,
        options?: Equals<T> | SignalOptions<T>,
      ): Signal<T> {
        return typeof options === "function" ? signal(initial, options) : signal(initial, options);
      }
    : function hotModuleSignalDev<T>(
        key: string,
        initial: T,
        options?: Equals<T> | SignalOptions<T>,
      ): Signal<T> {
        moduleSignals ??= new Map();
        const existing = moduleSignals.get(key) as Signal<T> | undefined;
        if (existing) return existing;
        const created =
          typeof options === "function" ? signal(initial, options) : signal(initial, options);
        moduleSignals.set(key, created as Signal<unknown>);
        return created;
      };

/** Hot-swaps an existing mount in the default HMR registry while preserving state. */
export const hotSwap: (id: string, nextFactory: () => UiChild) => void =
  process.env.NODE_ENV === "production"
    ? () => {}
    : (id, nextFactory) => {
        getDefaultRegistry().hotSwap(id, nextFactory);
      };

/** Hot-swaps all active mounts registered from `modulePath` in the default HMR registry. */
export const swapHotModule: (
  modulePath: string,
  nextExports: Record<string, unknown>,
) => HotModuleSwapResult =
  process.env.NODE_ENV === "production"
    ? (modulePath) => ({
        modulePath,
        status: "unmatched",
        ok: false,
        swappedIds: [],
        unmatchedIds: [],
        failed: [],
      })
    : (modulePath, nextExports) => getDefaultRegistry().swapModule(modulePath, nextExports);

/** Unmounts a hot-reloadable UI mount from the default HMR registry. */
export const unmountHot: (id: string) => void =
  process.env.NODE_ENV === "production"
    ? () => {}
    : (id) => {
        getDefaultRegistry().unmount(id);
      };

/** Lists active hot mount IDs in the default HMR registry. */
export const hotMountIds: () => readonly string[] =
  process.env.NODE_ENV === "production" ? () => [] : () => getDefaultRegistry().ids();

/** Returns true when `id` currently has an active hot mount in the default HMR registry. */
export const hasHotMount: (id: string) => boolean =
  process.env.NODE_ENV === "production" ? () => false : (id) => getDefaultRegistry().has(id);

/** Returns build-derived source metadata (`{ modulePath, exportName }`) for `id`, if present. */
export const hotMountMeta: (id: string) => HotMountMeta | undefined =
  process.env.NODE_ENV === "production" ? () => undefined : (id) => getDefaultRegistry().metaOf(id);

/** Returns the tracked factory function name for `id` in the default HMR registry, if any. */
export const hotMountFactoryName: (id: string) => string | undefined =
  process.env.NODE_ENV === "production"
    ? () => undefined
    : (id) => getDefaultRegistry().factoryNameOf?.(id);

/**
 * Creates a signal whose value is preserved across `hotSwap` within an active `mountHot` scope.
 * Falls back to a normal `signal` when called outside any hot mount or in production builds.
 */
export const hotSignal: HotSignalFn =
  process.env.NODE_ENV === "production"
    ? (function hotSignalProd<T>(initial: T, options?: Equals<T> | HotSignalOptions<T>): Signal<T> {
        return typeof options === "function" ? signal(initial, options) : signal(initial, options);
      } as HotSignalFn)
    : (function hotSignalDev<T>(initial: T, options?: Equals<T> | HotSignalOptions<T>): Signal<T> {
        const scope = tryUseContext(getHotScopeContext());
        if (!scope) {
          return typeof options === "function"
            ? signal(initial, options)
            : signal(initial, options);
        }
        const opts = typeof options === "object" && options !== null ? options : undefined;
        const key =
          opts?.key !== undefined
            ? `key:${opts.key}`
            : opts?.name !== undefined
              ? `name:${opts.name}`
              : `slot:${scope.slotIndex++}`;
        scope.usedKeys.add(key);

        const existing = (scope.stagedSignals.get(key) ?? scope.signals.get(key)) as
          Signal<T> | undefined;
        if (existing) {
          if (!scope.isSwap || scope.phase !== "staging") return existing;
          let entry = scope.stagedEntries.get(key) as
            | {
                readonly live: Signal<T>;
                stagedTick: Signal<number> | undefined;
                stagedValue: T | undefined;
                dirty: boolean;
              }
            | undefined;
          if (!entry) {
            entry = {
              live: existing,
              stagedTick: signal(0),
              stagedValue: undefined,
              dirty: false,
            };
            scope.stagedEntries.set(key, entry as unknown as StagedEntry);
          }
          const stagedEntry = entry;
          const read = (): T => {
            const liveVal = stagedEntry.live();
            if (scope.phase === "staging" && stagedEntry.stagedTick !== undefined) {
              stagedEntry.stagedTick();
              return stagedEntry.dirty ? (stagedEntry.stagedValue as T) : liveVal;
            }
            return liveVal;
          };
          const peek = (): T => {
            if (scope.phase === "staging" && stagedEntry.dirty) {
              return stagedEntry.stagedValue as T;
            }
            return stagedEntry.live.peek();
          };
          const set = (value: T): void => {
            if (scope.phase !== "staging") {
              stagedEntry.live.set(value);
              return;
            }
            const prev = stagedEntry.dirty ? stagedEntry.stagedValue : stagedEntry.live.peek();
            if (Object.is(prev, value)) return;
            stagedEntry.dirty = true;
            stagedEntry.stagedValue = value;
            stagedEntry.stagedTick?.update((n) => n + 1);
          };
          const update = (fn: (value: T) => T): void => {
            if (scope.phase !== "staging") {
              stagedEntry.live.update(fn);
              return;
            }
            set(fn(peek()));
          };
          const wrapped = Object.assign(read, {
            set,
            update,
            peek,
          });
          if (existing.name !== undefined) {
            Object.defineProperty(wrapped, "name", { value: existing.name, configurable: true });
          }
          return wrapped;
        }

        const created =
          typeof options === "function" ? signal(initial, options) : signal(initial, options);
        if (scope.isMounting) {
          scope.stagedSignals.set(key, created as Signal<unknown>);
        } else {
          scope.signals.set(key, created as Signal<unknown>);
        }
        return created;
      } as HotSignalFn);
