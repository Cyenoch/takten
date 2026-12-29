import { isJsxElement, isRegion, JSX_TAG, type JsxElement, type UiChild } from "./element";
import {
  isInside,
  isUiNode,
  markLayout,
  markStyle,
  updatePainted,
  walk,
  type UiNode,
} from "./node";
import { getOwner, runWithOwner, untrack, watch } from "@takten/signals";
import { removeTrack } from "./motion/track";
import { endExit, startExit } from "./restyle";
import { setText, textLeaf } from "./text";

/** One stretch of a parent's children whose content may change. Slots nest; flattened they are the children. */
export interface Slot {
  readonly parent: UiNode;
  items: (UiNode | Slot)[];
}

const isSlot = (item: UiNode | Slot): item is Slot => "items" in item;

export function makeSlot(parent: UiNode): Slot {
  return { parent, items: [] };
}

const roots = new WeakMap<UiNode, Slot>();

/** The slot that holds everything inside a node made by `mountChildren`. */
export function rootSlot(node: UiNode): Slot {
  const slot = roots.get(node);
  if (!slot) throw new Error(`[ui] ${node.name} ${node.id} cannot have children`);
  return slot;
}

/** Returns the single direct `UiNode` child of `node` when its root slot has no reactive sub-slots. */
export function staticChildOf(node: UiNode): UiNode | undefined {
  const root = roots.get(node);
  if (!root || root.items.length !== 1) return undefined;
  const item = root.items[0]!;
  return isSlot(item) ? undefined : item;
}

function flatten(slot: Slot, out: UiNode[]): UiNode[] {
  for (const item of slot.items) {
    if (isSlot(item)) flatten(item, out);
    else out.push(item);
  }
  return out;
}

/** Makes the parent's children what its slots say. Nodes that stay keep their identity and state. */
export function commit(parent: UiNode): void {
  const root = roots.get(parent);
  // Still being filled for the first time.
  if (!root) return;
  const before = parent.children;
  const next = flatten(root, []);
  if (next.length === before.length && next.every((n, i) => n === before[i])) return;
  const kept = new Set(next);
  if (kept.size < next.length)
    throw new Error(`[ui] a node is twice in ${parent.name} ${parent.id}`);
  const present = new Set(before);
  let entered = 0;
  for (const node of next) if (!present.has(node)) enter(node, parent, entered++);
  parent.children = next;
  const painted = parent.painted;
  for (const node of before) if (!kept.has(node)) leave(node);
  updatePainted(
    parent,
    painted.filter((n) => n.parent === parent),
  );
  markLayout(parent);
}

function enter(node: UiNode, parent: UiNode, index: number): void {
  const { ui } = node;
  if (node.disposed) {
    throw new Error(`[ui] ${node.name} ${node.id} went away with the content that made it`);
  }
  const leaving = ui.leaving.delete(node);
  if (node.parent && !(leaving && node.parent === parent)) {
    throw new Error(
      `[ui] ${node.name} ${node.id} is already in ${node.parent.name} ${node.parent.id} and cannot be attached to ${parent.name} ${parent.id}. Create nodes inside the reactive factory that places them.`,
    );
  }
  node.parent = parent;
  node.enterIndex = index;
  if (!isInside(parent, ui.root)) return;
  // Nothing is styled before it is in the tree, because it takes over what it does not say from there.
  for (const n of walk(node)) {
    ui.updateFocusChannel(n);
    // On its way out it turns round; once it was gone it comes in like the first time.
    if (leaving && n.styled) endExit(n);
    else n.styled = false;
    markStyle(n);
    if (n.follow) {
      // A retained node can re-enter with a stale pose while its exit is still painting.
      n.concealed = true;
      n.follow.aligned = -1;
      ui.followers.add(n);
    }
    if (n.sharedId !== undefined) ui.shared.entered(n, n.sharedId);
  }
}

/** Takes a node out of layout and input. It stays in the picture until its exit transition is over. */
function leave(node: UiNode): void {
  const { ui } = node;
  ui.focus.forgetSubtree(node);
  const multi = ui.attachedMultiFocus;
  if (multi) for (const channel of multi.channels()) channel.focus.forgetSubtree(node);
  for (const n of walk(node)) {
    if (n.follow) ui.followers.delete(n);
    ui.pointer.release(n);
    ui.releaseFocusNode(n);
    if (n.sharedId !== undefined) ui.shared.left(n, n.sharedId);
    // Cancel authored runs immediately so paused/long runs never hold pool slots or ui.leaving.
    for (let i = n.tracks.length - 1; i >= 0; i--) {
      const track = n.tracks[i]!;
      if (track.run !== undefined) removeTrack(n, track, false, false, false);
    }
    if (n.tracks.length === 0) ui.animating.delete(n);
  }
  if (!node.lifetime?.discarded) {
    const exiting = [...walk(node)].filter((n) => startExit(n, n === node));
    if (exiting.length > 0) {
      ui.leaving.set(node, exiting);
      return;
    }
  }
  detach(node);
}

/** Finish removal without waiting for any remaining transitions. */
export function detach(node: UiNode): void {
  node.parent = null;
  for (const n of walk(node)) {
    if (n.disposed) n.vector = undefined;
    for (let i = n.tracks.length - 1; i >= 0; i--) {
      removeTrack(n, n.tracks[i]!, false, false, false);
    }
    node.ui.animating.delete(n);
  }
}

/** @internal Materializes a deferred JSX descriptor inside the active owner & context scope. */
export function materializeJsx(desc: JsxElement): UiChild {
  const type = desc[JSX_TAG] as (props: Record<string, unknown>) => UiChild;
  const { props } = desc;
  const origRef =
    typeof props.ref === "function" ? (props.ref as (node: UiNode) => void) : undefined;
  let called = false;
  let result = type(
    origRef
      ? (Object.defineProperties(
          {},
          {
            ...Object.getOwnPropertyDescriptors(props),
            ref: {
              value: (node: UiNode) => {
                called = true;
                origRef(node);
              },
              enumerable: true,
              configurable: true,
              writable: true,
            },
          },
        ) as Record<string, unknown>)
      : props,
  );
  while (isJsxElement(result)) result = materializeJsx(result);
  if (origRef && !called && isUiNode(result)) origRef(result);
  return result;
}

/** Puts `child` at the end of `slot`. */
export function mount(child: UiChild, slot: Slot): void {
  if (child === null || child === undefined || typeof child === "boolean") return;
  if (typeof child === "string" || typeof child === "number") {
    slot.items.push(textLeaf(String(child)));
    return;
  }
  if (typeof child === "function") {
    mountBinding(child, slot);
    return;
  }
  if (Array.isArray(child)) {
    for (const c of child as readonly UiChild[]) mount(c, slot);
    return;
  }
  const single = child as Exclude<typeof child, readonly UiChild[]>;
  if (isJsxElement(single)) {
    mount(materializeJsx(single), slot);
    return;
  }
  if (isRegion(single)) single.mountInto(slot);
  else slot.items.push(single);
}

/** Nodes added while the interface is running appear with a transition. */
export function markAppeared(items: readonly (UiNode | Slot)[]): void {
  for (const item of items) {
    if (isSlot(item)) markAppeared(item.items);
    else item.appeared = true;
  }
}

function mountBinding(fn: () => UiChild, slot: Slot): void {
  const inner = makeSlot(slot.parent);
  slot.items.push(inner);
  const owner = getOwner();
  let first = true;
  /** Text that changes stays one node, so it does not cross-fade with itself. */
  let label: UiNode | undefined;
  watch(() => {
    const value = fn();
    untrack(() => {
      const items = makeSlot(slot.parent);
      if (typeof value === "string" || typeof value === "number") {
        if (label) setText(label, String(value));
        else label = runWithOwner(owner, () => textLeaf(String(value)));
        items.items.push(label);
      } else {
        mount(value, items);
      }
      if (!first) markAppeared(items.items);
      first = false;
      inner.items = items.items;
      commit(slot.parent);
    });
  });
}

/** Fills a new node with its children. */
export function mountChildren(node: UiNode, children: UiChild): void {
  const root = makeSlot(node);
  mount(children, root);
  roots.set(node, root);
  commit(node);
}
