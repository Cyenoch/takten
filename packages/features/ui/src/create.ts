import { animateNode } from "./motion/animate";
import { isInside, makeNode, markPaint, markStyle, type UiNode, type ViewLifetime } from "./node";
import {
  createContext,
  createStore,
  getOwner,
  onCleanup,
  signal,
  tryUseContext,
  untrack,
  reconcile,
  useContext,
  type ReadSignal,
  type ReconcileOptions,
  type Store,
} from "@takten/signals";
import { ThemeContext } from "./themeScope";
import type { Ui } from "./ui";

export const UiContext = createContext<Ui>("ui");
export const ViewContext = createContext<ViewLifetime>("ui.view");

/** The interface this component belongs to: viewport, focus, timers, overlays. */
export function useUi(): Ui {
  return useContext(UiContext);
}

/** For sizes of what is pressed: the given one, or on a phone what a finger needs if that is more. */
export function useTouchSize(): (size: number) => number {
  const ui = useUi();
  return (size) => Math.max(size, ui.viewport().touchTarget);
}

/** Runs `fn` every frame while the component exists, with the seconds of real time since the last one. */
export function useFrame(fn: (dt: number) => void): void {
  onCleanup(useUi().onFrame(fn));
}

/**
 * Follows something that is not a signal, such as a component or a resource of the World. It is read once per
 * frame, and only a change reaches the bindings that use it: `const hp = poll(() => player.hp)`.
 */
export function poll<T>(read: () => T): ReadSignal<T> {
  const value = signal(untrack(read));
  useFrame(() => value.set(read()));
  return value;
}

/**
 * `poll` for lists and records: the data is read once per frame and merged into a store, so only the bindings
 * that read a part that changed run again, and items with the same `key` keep their rows in `For`:
 * `const bag = pollStore(() => readInventory(app.world), { key: "id" })`.
 */
export function pollStore<T extends object>(read: () => T, options?: ReconcileOptions): Store<T> {
  const first = untrack(read);
  const [state, set] = createStore((Array.isArray(first) ? [] : {}) as T);
  set(reconcile(first, options));
  useFrame(() => set(reconcile(read(), options)));
  return state;
}

/** A node that belongs to the current component. */
export function createNode(name: string): UiNode {
  const ui = useUi();
  const theme = useContext(ThemeContext);
  const node = makeNode(ui, theme, name, animateNode);
  node.owner = getOwner() ?? undefined;
  node.lifetime = tryUseContext(ViewContext);
  theme.nodes.add(node);
  markStyle(node);
  onCleanup(() => {
    node.disposed = true;
    if (node.vector && !isInside(node, ui.root)) node.vector = undefined;
    node.owner = undefined;
    node.signalBindings?.clear();
    node.signalBindings = undefined;
    node.signals = undefined;
    // They will never start; whoever waits for them hears about it.
    for (const start of node.queued.splice(0)) start();
    theme.nodes.delete(node);
    ui.releaseNode(node);
    ui.dirtyStyles.delete(node);
    ui.dirtyPaints.delete(node);
    markPaint(node);
  });
  return node;
}
