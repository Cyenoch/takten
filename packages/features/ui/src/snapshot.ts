import { batch, untrack } from "@takten/signals";

import type { FocusController } from "./focus";
import type { UiNode } from "./node";
import type { ScrollNode } from "./scroll";
import type { Ui } from "./ui";

/** Serialized position of a single `Scroll` node. */
export interface UiScrollSnapshot {
  readonly key: string;
  readonly x: number;
  readonly y: number;
}

/** Serialized focus target and focus-visible modality for one seat in a `MultiFocusManager`. */
export interface UiFocusSeatSnapshot {
  readonly seat: number;
  readonly focusId?: string;
  readonly visible: boolean;
}

/** Serialized UI focus state captured across primary focus and optional multi-focus seats. */
export interface UiFocusSnapshot {
  readonly focusId?: string;
  readonly visible: boolean;
  readonly seats?: readonly UiFocusSeatSnapshot[];
}

/** Adapter registered with `ui.registerSnapshotAdapter` to save and restore widget/overlay state. */
export interface UiSnapshotAdapter<T = unknown> {
  readonly capture: () => T;
  readonly restore: (state: T) => void;
}

/** Explicit, deterministic snapshot of UI state outside the ECS World. */
export interface UiSnapshot {
  readonly version: 1;
  readonly scroll: readonly UiScrollSnapshot[];
  readonly focus?: UiFocusSnapshot;
  readonly state?: Readonly<Record<string, unknown>>;
}

/** @internal */
export const isScrollNode = (node: UiNode): node is ScrollNode => "scroll" in node;

/** @internal Deterministic key matching a `Scroll` node across restores and hot swaps. */
export function scrollKeyOf(node: ScrollNode, slot: number): string {
  if (node.focusId !== undefined) return `focusId:${node.focusId}`;
  if (node.label !== undefined) return `label:${node.label}`;
  return `slot:${slot}`;
}

/** @internal Collects `Scroll` nodes under `root` in pre-order traversal order. */
export function collectScrollNodes(root: UiNode, out: ScrollNode[]): void {
  if (isScrollNode(root)) out.push(root);
  for (let i = 0; i < root.children.length; i++) {
    collectScrollNodes(root.children[i]!, out);
  }
}

function captureFocusTarget(focus: FocusController): {
  readonly focusId?: string;
  readonly visible: boolean;
} {
  const focused = focus.focused;
  const focusId = focused?.focusId;
  return {
    ...(focusId !== undefined ? { focusId } : {}),
    visible: focus.visible,
  };
}

function validateUiSnapshot(snapshot: UiSnapshot): void {
  if (!snapshot || typeof snapshot !== "object") {
    throw new TypeError("[ui] invalid snapshot: expected a UiSnapshot object");
  }
  if (snapshot.version !== 1) {
    throw new Error(
      `[ui] unsupported snapshot version: ${String((snapshot as { version?: unknown }).version)}`,
    );
  }
  if (!Array.isArray(snapshot.scroll)) {
    throw new TypeError("[ui] invalid snapshot: expected scroll array");
  }
  for (let i = 0; i < snapshot.scroll.length; i++) {
    const entry = snapshot.scroll[i];
    if (
      !entry ||
      typeof entry !== "object" ||
      typeof entry.key !== "string" ||
      !Number.isFinite(entry.x) ||
      !Number.isFinite(entry.y)
    ) {
      throw new TypeError(`[ui] invalid snapshot scroll entry at index ${i}`);
    }
  }
  if (snapshot.focus !== undefined) {
    const { focus } = snapshot;
    if (!focus || typeof focus !== "object" || typeof focus.visible !== "boolean") {
      throw new TypeError("[ui] invalid snapshot focus field");
    }
    if (focus.focusId !== undefined && typeof focus.focusId !== "string") {
      throw new TypeError("[ui] invalid snapshot focus.focusId");
    }
    if (focus.seats !== undefined) {
      if (!Array.isArray(focus.seats)) {
        throw new TypeError("[ui] invalid snapshot focus.seats");
      }
      for (let i = 0; i < focus.seats.length; i++) {
        const seat = focus.seats[i];
        if (
          !seat ||
          typeof seat !== "object" ||
          typeof seat.seat !== "number" ||
          typeof seat.visible !== "boolean" ||
          (seat.focusId !== undefined && typeof seat.focusId !== "string")
        ) {
          throw new TypeError(`[ui] invalid snapshot focus.seats[${i}]`);
        }
      }
    }
  }
}

/** @internal Captures scroll positions, focus targets/visibility, and registered adapter state. */
export function captureUiSnapshot(
  ui: Ui,
  adapters: ReadonlyMap<string, UiSnapshotAdapter>,
): UiSnapshot {
  const scrollNodes: ScrollNode[] = [];
  collectScrollNodes(ui.root, scrollNodes);
  const scroll: UiScrollSnapshot[] = [];
  for (let i = 0; i < scrollNodes.length; i++) {
    const node = scrollNodes[i]!;
    scroll.push({
      key: scrollKeyOf(node, i),
      x: untrack(node.scroll.x),
      y: untrack(node.scroll.y),
    });
  }

  const primary = captureFocusTarget(ui.focus);
  const multi = ui.attachedMultiFocus;
  let seats: UiFocusSeatSnapshot[] | undefined;
  if (multi) {
    const channels = [...multi.channels()].sort((a, b) => a.playerSlot - b.playerSlot);
    if (channels.length > 0) {
      seats = channels.map((ch) => ({
        seat: ch.playerSlot,
        ...captureFocusTarget(ch.focus),
      }));
    }
  }
  const focus: UiFocusSnapshot = {
    ...primary,
    ...(seats ? { seats } : {}),
  };

  let state: Record<string, unknown> | undefined;
  if (adapters.size > 0) {
    state = {};
    const keys = [...adapters.keys()].sort();
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      const adapter = adapters.get(key)!;
      state[key] = untrack(adapter.capture);
    }
  }

  return {
    version: 1,
    scroll,
    focus,
    ...(state !== undefined ? { state } : {}),
  };
}

function restoreFocusController(
  focus: FocusController,
  target: { readonly focusId?: string; readonly visible: boolean },
  blurMissing: boolean,
): boolean {
  if (target.focusId !== undefined) {
    const node = focus.byId(target.focusId);
    if (node) {
      focus.clearPending();
      focus.restoreFocus(node, target.visible);
      return true;
    }
    focus.visible = target.visible;
    if (blurMissing) focus.restoreFocus(undefined, target.visible);
    return false;
  }
  // An empty snapshot cancels queued focus. A missing ID above still allows the new view's default.
  focus.visible = target.visible;
  focus.blur();
  return true;
}

/**
 * @internal Applies adapter state, scroll offsets, and focus restoration.
 * Returns `true` when every scroll key and focus target was present and applied immediately.
 */
export function applyUiScrollAndFocus(ui: Ui, snapshot: UiSnapshot, finalPass: boolean): boolean {
  let complete = true;

  if (snapshot.scroll.length > 0) {
    const byKey = new Map<string, UiScrollSnapshot>();
    for (let i = 0; i < snapshot.scroll.length; i++) {
      const entry = snapshot.scroll[i]!;
      byKey.set(entry.key, entry);
    }
    const scrollNodes: ScrollNode[] = [];
    collectScrollNodes(ui.root, scrollNodes);
    for (let i = 0; i < scrollNodes.length; i++) {
      const node = scrollNodes[i]!;
      const key = scrollKeyOf(node, i);
      const saved = byKey.get(key);
      if (!saved) continue;
      node.scroll.scrollTo({ x: saved.x, y: saved.y }, false);
      byKey.delete(key);
    }
    if (byKey.size > 0) complete = false;
  }

  const { focus } = snapshot;
  if (focus) {
    if (!restoreFocusController(ui.focus, focus, finalPass)) complete = false;
    const multi = ui.attachedMultiFocus;
    if (multi && focus.seats) {
      for (let i = 0; i < focus.seats.length; i++) {
        const seatSnap = focus.seats[i]!;
        const channel = multi.channels().find((c) => c.playerSlot === seatSnap.seat);
        if (!channel) {
          complete = false;
          continue;
        }
        if (!restoreFocusController(channel.focus, seatSnap, finalPass)) complete = false;
      }
    }
  }

  return complete;
}

/** @internal Validates `snapshot`, restores adapters in sorted key order, and applies scroll/focus. */
export function restoreUiAdapters(
  adapters: ReadonlyMap<string, UiSnapshotAdapter>,
  snapshot: UiSnapshot,
): void {
  validateUiSnapshot(snapshot);
  const { state } = snapshot;
  if (!state || adapters.size === 0) return;
  batch(() => {
    const keys = [...adapters.keys()].sort();
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      if (!Object.hasOwn(state, key)) continue;
      adapters.get(key)!.restore(state[key]);
    }
  });
}
