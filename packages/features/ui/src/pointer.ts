import type { PointerInputEvent } from "@takten/platform";

import { contains, hitTest, reacts, toLocal } from "./geometry";
import {
  isConcealed,
  isInside,
  markStyle,
  type UiNode,
  type UiPointerEvent,
  type ViewLifetime,
} from "./node";
import { batch } from "@takten/signals";
import type { Ui } from "./ui";

const LONG_PRESS_SECONDS = 0.5;
/** A finger that moves further than this is dragging, not holding. */
export const DRAG_SLOP = 8;
const SECONDARY = 2;

interface Press {
  readonly id: number;
  /** Release handlers can still cancel the activation before it reaches the button. */
  phase: "held" | "releasing" | "cancelled";
  readonly pointerType: PointerInputEvent["pointerType"];
  readonly target: UiNode;
  /** A released listener leaves its slot empty so reentrant dispatch keeps its position. */
  readonly path: (UiNode | undefined)[];
  /** Number of entries from `path` that have entered `"down"` dispatch so reentrant cancel skips unvisited ancestors. */
  downCount: number;
  readonly startX: number;
  readonly startY: number;
  x: number;
  y: number;
  buttons: number;
  /** The button being pressed, until something else takes the press over. */
  pressable: UiNode | undefined;
  mayActivate: boolean;
  captured: UiNode | undefined;
  longPress: { readonly node: UiNode; readonly at: number } | undefined;
}

function setPressed(node: UiNode, pressed: boolean, mayActivate = true): void {
  if (node.pressed === pressed) return;
  node.pressed = pressed;
  node.interaction?.pressed.set(pressed);
  markStyle(node);
  if (pressed) node.on.onPressStart?.(mayActivate);
  else node.on.onPressEnd?.();
}

function setHovered(node: UiNode, hovered: boolean): void {
  if (node.hovered === hovered) return;
  node.hovered = hovered;
  node.interaction?.hovered.set(hovered);
  markStyle(node);
  node.on.onHoverChange?.(hovered);
}

/** A node and what it is in, without what ignores the pointer. */
function fillPath(target: UiNode | undefined, out: UiNode[]): void {
  if (target && target.ui.attachedMultiFocus?.blocksBasePointer(target)) {
    out.length = 0;
    return;
  }
  const scope = target && target.ui.attachedMultiFocus?.pointerBoundary(target);
  let len = 0;
  for (let n: UiNode | null = target ?? null; n; n = n.parent) {
    if (n.hit !== "ignoreSelf") out[len++] = n;
    if (n === scope) break;
  }
  out.length = len;
}

/** Mouse, touch and pen. Every finger has a press of its own. */
export class PointerController {
  private readonly presses = new Map<number, Press>();
  /** Pointers the UI consumed through dismissal or cancellation, until physical release. */
  private readonly spent = new Set<number>();
  private hovered: UiNode[] = [];
  /** Keys or a pad were used last: a resting mouse hovers nothing until it moves again. */
  private resting = false;
  private hoveredScratch: UiNode[] = [];
  private hoveredLeftScratch: UiNode[] = [];
  private mouse: { readonly x: number; readonly y: number } | undefined;

  /** Where the mouse last was, in UI units; undefined before it moved or after it left. */
  get mousePosition(): { readonly x: number; readonly y: number } | undefined {
    return this.mouse;
  }
  private suspended = false;
  private suspendEpoch = 0;

  constructor(private readonly ui: Ui) {}

  /** Deepest currently hovered node, or undefined when pointer is outside interactive UI. */
  get hoveredNode(): UiNode | undefined {
    return this.hovered[0];
  }

  /** Keys or a pad were used: the last input wins, so what the resting mouse is on stops looking chosen. */
  keysUsed(): void {
    if (this.resting) return;
    this.resting = true;
    this.leaveHover();
  }

  suspend(): void {
    if (this.suspended) return;
    this.suspended = true;
    this.suspendEpoch++;
    this.cancelAll();
    this.leaveHover();
  }

  resume(): void {
    this.suspended = false;
  }

  /** Returns whether the event belongs to the interface, so the game must not see it. */
  handle(e: PointerInputEvent): boolean {
    if (this.suspended) return false;
    if (e.pointerType === "mouse") this.resting = false;
    const scale = this.ui.viewport.peek().scale;
    const x = e.x / scale;
    const y = e.y / scale;
    return batch(() => {
      if (e.type === "pointerdown") return this.down(e, x, y);
      const press = this.presses.get(e.id);
      if (e.pointerType === "mouse") this.mouse = { x, y };
      if (this.spent.has(e.id)) {
        if (e.type !== "pointermove") this.spent.delete(e.id);
        return true;
      }
      if (press?.phase !== "held") {
        if (e.type === "pointermove" && e.buttons === 0) {
          this.updateHover();
          // Hover is where the mouse last was, so only the mouse moves the focus with it.
          if (e.pointerType === "mouse") this.focusHovered();
        }
        return false;
      }
      if (e.type !== "pointercancel") {
        press.x = x;
        press.y = y;
      }
      press.buttons = e.buttons;
      if (e.type === "pointermove") this.move(press);
      else this.end(press, e.type === "pointerup");
      return true;
    });
  }

  /** Focus of the window was lost: nothing that is held will be released. */
  cancelAll(): void {
    this.spent.clear();
    batch(() => {
      for (const press of this.presses.values()) {
        if (press.phase === "held") this.end(press, false);
      }
    });
  }

  /** A target lost on the long-press deadline must release its gesture before it can fire. */
  updateLongPresses(): void {
    if (this.presses.size === 0) return;
    for (const press of this.presses.values()) {
      const hold = press.longPress;
      if (!hold || hold.at > this.ui.time) continue;
      batch(() => {
        // onPressEnd can cancel the hold, including by unmounting its view.
        this.letGo(press);
        if (!press.longPress) return;
        press.longPress = undefined;
        hold.node.on.onLongPress?.(press.x, press.y);
      });
    }
  }

  /** Things can move under a resting mouse. */
  updateHover(): void {
    if (this.suspended || this.resting || !this.mouse || this.presses.size > 0) return;
    const path = this.hoveredScratch;
    const multi = this.ui.attachedMultiFocus;
    const mouse = this.mouse;
    const allowsSubtree = multi
      ? (node: UiNode) => multi.allowsHoverOnSubtree(node, mouse.x, mouse.y)
      : undefined;
    fillPath(hitTest(this.ui.root, mouse.x, mouse.y, reacts, allowsSubtree), path);
    const prev = this.hovered;
    if (path.length === prev.length) {
      let same = true;
      for (let i = 0; i < path.length; i++) {
        if (path[i] !== prev[i]) {
          same = false;
          break;
        }
      }
      if (same) return;
    }
    const left = this.hoveredLeftScratch;
    let leftCount = 0;
    for (let i = 0; i < prev.length; i++) {
      const node = prev[i]!;
      if (!path.includes(node)) left[leftCount++] = node;
    }
    left.length = leftCount;
    this.hovered = path;
    this.hoveredScratch = prev;
    const epoch = this.suspendEpoch;
    for (let i = 0; i < leftCount; i++) {
      setHovered(left[i]!, false);
      if (this.aborted(epoch) || this.hovered !== path) {
        left.length = 0;
        return;
      }
    }
    left.length = 0;
    for (let i = 0; i < path.length;) {
      const node = path[i]!;
      setHovered(node, true);
      if (this.aborted(epoch) || this.hovered !== path) return;
      // A handler can remove itself and its descendants from the front of the active path.
      i = path[i] === node ? i + 1 : 0;
    }
  }

  /** Only for a mouse that moves: what appears under a resting one does not take the focus from the keys. */
  private focusHovered(): void {
    const node = this.hovered.find((n) => n.focusable && !n.disabled);
    if (!node) return;
    if (!this.ui.attachedMultiFocus?.hover(node)) this.ui.focus.hover(node);
  }

  release(node: UiNode): void {
    const at = this.hovered.indexOf(node);
    if (at >= 0) this.hovered.splice(at, 1);
    setHovered(node, false);
    for (const press of this.presses.values()) {
      if (press.phase !== "held") continue;
      if (press.longPress?.node === node) press.longPress = undefined;
      if (press.pressable === node) press.pressable = undefined;
      if (press.captured && press.captured !== node) continue;
      const index = press.path.indexOf(node);
      if (index < 0) continue;
      press.captured = undefined;
      this.cancel(press, index);
    }
    setPressed(node, false);
  }

  /** A capture may have transferred the gesture to an ancestor outside the hidden subtree. */
  releaseSubtree(root: UiNode): void {
    for (const press of this.presses.values()) {
      if (!isInside(press.captured ?? press.target, root)) continue;
      if (press.phase === "held") {
        this.spent.add(press.id);
        this.end(press, false);
      } else if (press.phase === "releasing") {
        press.phase = "cancelled";
        this.letGo(press);
      }
    }
    while (this.hovered[0] && isInside(this.hovered[0], root)) {
      setHovered(this.hovered.shift()!, false);
    }
  }

  /** Drop the old press path but keep its eventual release out of the next scene. */
  discardView(lifetime: ViewLifetime): void {
    for (const press of this.presses.values()) {
      if (press.phase !== "held" || press.target.lifetime !== lifetime) continue;
      press.phase = "cancelled";
      press.longPress = undefined;
      this.presses.delete(press.id);
      this.spent.add(press.id);
    }
  }

  private aborted(epoch: number): boolean {
    return this.suspended || this.suspendEpoch !== epoch;
  }

  private down(e: PointerInputEvent, x: number, y: number): boolean {
    const { ui } = this;
    const epoch = this.suspendEpoch;
    if (e.pointerType === "mouse") this.mouse = { x, y };
    this.updateHover();
    if (this.aborted(epoch)) return false;
    const multi = ui.attachedMultiFocus;
    const allowsSubtree = multi
      ? (node: UiNode) => multi.allowsPointerOnSubtree(node, e, x, y)
      : undefined;
    const target = hitTest(ui.root, x, y, reacts, allowsSubtree);
    const targetChannel = multi
      ? ((target ? multi.channelForNode(target) : undefined) ?? multi.channelForPointer(e, x, y))
      : undefined;
    if (targetChannel) multi?.pointerUsed(targetChannel, e.pointerType);
    else ui.focus.pointerUsed();
    // Dismiss first: a press on a seat's base behind its overlay closes what is open and is blocked as well. A press
    // belongs to the seat whose pointer region holds it, not to the seat of what it lands on.
    const dismissed = ui.dismissFor(target, multi?.channelForPointer(e, x, y));
    if (dismissed || (target && multi?.blocksBasePointer(target))) {
      this.spent.add(e.id);
      return true;
    }
    if (!target) return false;
    if (e.pointerType === "touch") {
      this.leaveHover();
      if (this.aborted(epoch)) return false;
    }
    if (target.disposed || isConcealed(target)) {
      this.spent.add(e.id);
      return true;
    }
    const path: UiNode[] = [];
    fillPath(target, path);
    const press: Press = {
      id: e.id,
      phase: "held",
      pointerType: e.pointerType,
      target,
      path,
      downCount: 0,
      startX: x,
      startY: y,
      x,
      y,
      buttons: e.buttons,
      pressable: undefined,
      mayActivate: true,
      captured: undefined,
      longPress: undefined,
    };
    this.presses.set(e.id, press);

    let holdable: UiNode | undefined;
    for (const n of path) {
      const { on } = n;
      if (on.onLongPress && !n.disabled) holdable ??= n;
      if (!on.onPress && !on.onPressStart && !on.onPressEnd) continue;
      if (!n.disabled) press.pressable = n;
      break;
    }
    if (e.buttons === SECONDARY) {
      press.downCount = path.length;
      press.pressable = undefined;
      holdable?.on.onLongPress?.(x, y);
      return true;
    }
    if (holdable) press.longPress = { node: holdable, at: ui.time + LONG_PRESS_SECONDS };
    if (press.pressable) {
      press.mayActivate = press.pressable.on.canPress?.() !== false;
      if (this.aborted(epoch)) return false;
      if (!press.pressable) return true;
      const pressChannel = multi?.channelForNode(press.pressable);
      (pressChannel?.focus ?? ui.focus).remember(press.pressable);
      setPressed(press.pressable, true, press.mayActivate);
      if (this.aborted(epoch)) return false;
    }
    this.dispatch(press, "down");
    if (this.aborted(epoch)) return false;
    press.downCount = path.length;
    return true;
  }

  private leaveHover(): void {
    const prev = this.hovered;
    this.hovered = this.hoveredScratch;
    this.hovered.length = 0;
    this.hoveredScratch = prev;
    this.mouse = undefined;
    for (let i = 0; i < prev.length; i++) setHovered(prev[i]!, false);
    prev.length = 0;
  }

  private move(press: Press): void {
    const epoch = this.suspendEpoch;
    const distance = Math.max(Math.abs(press.x - press.startX), Math.abs(press.y - press.startY));
    if (distance > DRAG_SLOP) press.longPress = undefined;
    this.dispatch(press, "move");
    if (this.aborted(epoch)) return;
    const { pressable } = press;
    if (pressable)
      setPressed(
        pressable,
        contains(pressable, press.x, press.y, DRAG_SLOP * 2),
        press.mayActivate,
      );
  }

  private end(press: Press, released: boolean): void {
    press.longPress = undefined;
    const { pressable } = press;
    const epoch = this.suspendEpoch;
    // A release can arrive without an intervening move, even after a large drag.
    const pressed =
      released && pressable?.pressed && contains(pressable, press.x, press.y, DRAG_SLOP * 2);
    press.phase = released ? "releasing" : "cancelled";
    try {
      this.dispatch(press, released ? "up" : "cancel");
      if (released && press.pressable) setPressed(press.pressable, false);
      else this.letGo(press);
    } finally {
      if (this.presses.get(press.id) === press) this.presses.delete(press.id);
    }
    if (
      pressed &&
      press.phase === "releasing" &&
      !this.aborted(epoch) &&
      press.pressable === pressable &&
      !pressable.disabled
    ) {
      this.ui.press(pressable, press.mayActivate);
    }
    // Concealment can run midway through placement. Hover the final geometry after all followers move.
    if (press.pointerType === "mouse" && !this.spent.has(press.id) && !this.aborted(epoch)) {
      this.updateHover();
    }
  }

  private letGo(press: Press): void {
    const { pressable } = press;
    press.pressable = undefined;
    if (pressable) setPressed(pressable, false);
  }

  private dispatch(press: Press, type: UiPointerEvent["type"]): void {
    const handler = (
      {
        down: "onPointerDown",
        move: "onPointerMove",
        up: "onPointerUp",
        cancel: "onPointerCancel",
      } as const
    )[type];
    const epoch = this.suspendEpoch;
    let stopped = false;
    const deliver = (current: UiNode) => {
      const fn = current.on[handler];
      if (!fn || current.disposed || current.disabled) return;
      fn({
        type,
        id: press.id,
        pointerType: press.pointerType,
        buttons: press.buttons,
        x: press.x,
        y: press.y,
        startX: press.startX,
        startY: press.startY,
        target: press.target,
        current,
        local: () => toLocal(current, press.x, press.y),
        stop: () => void (stopped = true),
        capture: () => {
          stopped = true;
          if (press.phase === "cancelled" || press.captured === current) return;
          press.captured = current;
          press.longPress = undefined;
          this.letGo(press);
          this.cancelOthers(press, current);
        },
      });
    };
    if (press.captured) {
      deliver(press.captured);
      return;
    }
    const limit =
      type === "cancel" ? Math.min(press.downCount, press.path.length) : press.path.length;
    for (let i = 0; i < limit; i++) {
      if (stopped || (type !== "cancel" && this.aborted(epoch))) return;
      // An earlier handler can hide the target and end this gesture synchronously.
      if (press.phase === "cancelled" && (type === "down" || type === "move")) return;
      if (type === "down") press.downCount = i + 1;
      const current = press.path[i];
      if (!current) continue;
      if (type === "up" && press.phase === "cancelled") this.cancel(press, i);
      else deliver(current);
    }
  }

  /** Nodes that were following the press learn that it is no longer theirs. */
  private cancelOthers(press: Press, owner: UiNode): void {
    for (let i = 0; i < press.path.length; i++) {
      if (press.path[i] !== owner) this.cancel(press, i);
    }
  }

  private cancel(press: Press, index: number): void {
    const current = press.path[index];
    if (!current) return;
    press.path[index] = undefined;
    if (current.disposed) return;
    current.on.onPointerCancel?.({
      type: "cancel",
      id: press.id,
      pointerType: press.pointerType,
      buttons: press.buttons,
      x: press.x,
      y: press.y,
      startX: press.startX,
      startY: press.startY,
      target: press.target,
      current,
      local: () => toLocal(current, press.x, press.y),
      stop: () => {},
      capture: () => {},
    });
  }
}
