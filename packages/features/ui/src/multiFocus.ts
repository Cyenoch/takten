import { rectContains, type Rect, type Vec2 } from "@takten/math";
import type { GamepadSnapshot, KeyEvent, PointerInputEvent } from "@takten/platform";
import {
  createScope,
  onCleanup,
  read,
  signal,
  type Reactive,
  type ReadSignal,
} from "@takten/signals";

import {
  FocusController,
  type FocusShortcuts,
  type KeyOwner,
  type ShortcutPhase,
  type UiNavigationKeys,
} from "./focus";
import { isInside, walk, type UiNode } from "./node";
import type { Ui } from "./ui";

export type PlayerSlot = 0 | 1 | 2 | 3;

/** Portaled overlays can outlive the seat that opened them while their UI owner is still mounted. */
const portalSeat = new WeakMap<UiNode, PlayerSlot>();

/** @internal */
export function isOrphanedSeatOverlay(node: UiNode): boolean {
  const slot = portalSeat.get(node);
  return (
    slot !== undefined && node.ui.attachedMultiFocus?.channelAtScope(node)?.playerSlot !== slot
  );
}

export type FocusInputDevice =
  | { readonly kind: "keyboard" | "touch" }
  | { readonly kind: "gamepad"; readonly index: number; readonly id: string | undefined };

const KEYBOARD: FocusInputDevice = { kind: "keyboard" };
const TOUCH: FocusInputDevice = { kind: "touch" };

export const PLAYER_SLOTS: readonly PlayerSlot[] = [0, 1, 2, 3];

const MODIFIER_KEYS = new Set([
  "ShiftLeft",
  "ShiftRight",
  "ControlLeft",
  "ControlRight",
  "MetaLeft",
  "MetaRight",
  "AltLeft",
  "AltRight",
]);
const EDITING_KEYS = new Set(["Backspace", "Delete"]);
const writes = (key: string): boolean =>
  [...key].length === 1 || ["Backspace", "Delete", "Dead", "Process"].includes(key);

export type FocusChannelKeyboardFilter =
  | { readonly kind: "none" }
  | { readonly kind: "navigation"; readonly acceptTab?: boolean }
  | { readonly kind: "all"; readonly acceptTab?: boolean }
  | {
      readonly kind: "custom";
      readonly match: (event: KeyEvent) => boolean;
      readonly acceptTab?: boolean;
    };

export type FocusChannelGamepadFilter =
  | { readonly kind: "none" }
  | { readonly kind: "index"; readonly index: number }
  | { readonly kind: "custom"; readonly match: (pad: GamepadSnapshot) => boolean };

export interface FocusChannelOptions {
  /** Player slot in `0..3`. */
  readonly playerSlot: PlayerSlot;
  /** Dedicated `FocusScope` (or container) subtree controlled by this channel. */
  readonly scope: UiNode;
  /** Wrap focus when moving past the last control in this scope. Defaults to the detached `FocusScope` wrap setting, then the UI's `wrapFocus`. */
  readonly wrapFocus?: boolean;
  /** Optional keyboard bindings for this player channel. */
  readonly navigation?: UiNavigationKeys;
  readonly shortcuts?: FocusShortcuts;
  /** Keyboard routing filter. Defaults to `"navigation"` when `navigation` is provided, otherwise `"none"`. */
  readonly keyboard?: FocusChannelKeyboardFilter;
  /** Gamepad routing filter. Defaults to `{ kind: "index", index: playerSlot }`. */
  readonly gamepad?: FocusChannelGamepadFilter;
  /** Optional pointer hit region in UI units restricting pointer hit-testing and channel pointer ownership. */
  readonly pointerRegion?: Reactive<Rect | undefined>;
  /** Optional pointer predicate filtering pointer events by id, pointerType, or UI coordinates. */
  readonly pointerFilter?: (event: PointerInputEvent, point: Readonly<Vec2>) => boolean;
  /** Whether unhandled keys inside this channel are withheld from the game. Default false. */
  readonly exclusive?: boolean;
}

export interface FocusChannel {
  readonly playerSlot: PlayerSlot;
  readonly scope: UiNode;
  readonly focus: FocusController;
  readonly active: boolean;
  /** Last prompt device routed to this seat, initialized from its assignment. */
  readonly inputDevice: ReadSignal<FocusInputDevice>;
  /** The part of the screen whose pointers belong to this seat, if it has one. */
  readonly pointerRegion: Reactive<Rect | undefined> | undefined;
  acceptsKey(event: KeyEvent): boolean;
  acceptsGamepad(pad: GamepadSnapshot): boolean;
  acceptsPointer(event: PointerInputEvent, x: number, y: number): boolean;
  containsPointer(x: number, y: number): boolean;
  /** Opens a nested scope on this seat, including a node mounted in the overlay layer. */
  openScope(
    node: UiNode,
    options?: { readonly wrapFocus?: boolean; readonly shortcuts?: FocusShortcuts },
  ): () => void;
  release(): void;
}

function assertPlayerSlot(slot: number): PlayerSlot {
  if (!Number.isInteger(slot) || slot < 0 || slot > 3) {
    throw new RangeError(`[ui] playerSlot must be an integer in 0..3, got ${String(slot)}`);
  }
  return slot as PlayerSlot;
}

function isFinitePositiveRect(r: Rect): boolean {
  return (
    Number.isFinite(r.x) &&
    Number.isFinite(r.y) &&
    Number.isFinite(r.width) &&
    Number.isFinite(r.height) &&
    r.width > 0 &&
    r.height > 0
  );
}

function combineOwners(a: KeyOwner, b: KeyOwner): KeyOwner {
  if (a === "later" || b === "later") return "later";
  if (a === "interface" || b === "interface") return "interface";
  return "game";
}

function resolveKeyboardFilter(options: FocusChannelOptions): FocusChannelKeyboardFilter {
  if (options.keyboard) return options.keyboard;
  return options.navigation ? { kind: "navigation", acceptTab: false } : { kind: "none" };
}

function resolveGamepadFilter(
  slot: PlayerSlot,
  gamepad?: FocusChannelGamepadFilter,
): FocusChannelGamepadFilter {
  if (!gamepad) return { kind: "index", index: slot };
  if (gamepad.kind === "index" && (!Number.isInteger(gamepad.index) || gamepad.index < 0)) {
    throw new RangeError(
      `[ui] gamepad index must be a non-negative integer, got ${String(gamepad.index)}`,
    );
  }
  return gamepad;
}

class ChannelEntry implements FocusChannel {
  readonly playerSlot: PlayerSlot;
  readonly scope: UiNode;
  readonly focus: FocusController;
  readonly keyboard: FocusChannelKeyboardFilter;
  readonly keyboardShortcuts: "owned" | "fallback" | "disabled";
  readonly gamepad: FocusChannelGamepadFilter;
  readonly pointerRegion: Reactive<Rect | undefined> | undefined;
  readonly pointerFilter:
    ((event: PointerInputEvent, point: Readonly<Vec2>) => boolean) | undefined;
  readonly exclusive: boolean;
  active = true;
  disposeOwnerHook: (() => void) | undefined;
  private readonly closeScope: () => void;
  readonly overlays = new Map<UiNode, () => void>();
  readonly inputDevice = signal<FocusInputDevice>(KEYBOARD);
  private navigationActive: boolean;

  readonly useKeyboard = (): void => {
    this.navigationActive = true;
    this.inputDevice.set(KEYBOARD);
  };

  keydown(event: KeyEvent): KeyOwner {
    this.useKeyboard();
    return this.focus.keydown(event.code, event.key);
  }

  useGamepad({ index, id }: GamepadSnapshot): void {
    this.navigationActive = true;
    const last = this.inputDevice.peek();
    if (last.kind !== "gamepad" || last.index !== index || last.id !== id) {
      this.inputDevice.set({ kind: "gamepad", index, id });
    }
  }

  usePointer(type: PointerInputEvent["pointerType"]): void {
    this.navigationActive = false;
    this.inputDevice.set(type === "touch" ? TOUCH : KEYBOARD);
    this.focus.pointerUsed();
  }

  constructor(
    private readonly manager: MultiFocusManager,
    options: FocusChannelOptions,
    slot: PlayerSlot,
    keyboard: FocusChannelKeyboardFilter,
    gamepad: FocusChannelGamepadFilter,
    wrapFocus: boolean | undefined,
    shortcuts: FocusShortcuts | undefined,
  ) {
    this.playerSlot = slot;
    this.scope = options.scope;
    this.keyboard = keyboard;
    this.keyboardShortcuts =
      keyboard.kind !== "none" ? "owned" : options.keyboard ? "disabled" : "fallback";
    this.gamepad = gamepad;
    this.pointerRegion = options.pointerRegion;
    this.pointerFilter = options.pointerFilter;
    this.exclusive = options.exclusive ?? false;
    const ui = manager.ui;
    const device = ui.inputDevice.peek();
    const pad =
      keyboard.kind === "none" || device === "gamepad"
        ? ui.input.allGamepads().find((candidate) => this.acceptsGamepad(candidate))
        : undefined;
    this.navigationActive = keyboard.kind !== "none" && ui.input.navigationActive;
    if (pad) this.useGamepad(pad);
    else if (device === "touch") this.inputDevice.set(TOUCH);
    const acceptTab = keyboard.kind === "none" ? false : (keyboard.acceptTab ?? false);
    this.focus = new FocusController(ui, options.navigation, {
      acceptTab,
      exclusive: this.exclusive,
      visibleOnOpen: () => this.navigationActive,
      wrap: ui.wrapFocus,
      focusOnHover: ui.focusOnHover,
    });
    this.closeScope = this.focus.openScope(this.scope, wrapFocus, shortcuts);
  }

  acceptsKey(event: KeyEvent): boolean {
    if (!this.active) return false;
    switch (this.keyboard.kind) {
      case "none":
        return false;
      case "navigation":
        return this.focus.isBoundKey(event.code);
      case "all":
        return true;
      case "custom":
        return this.keyboard.match(event);
    }
  }

  acceptsGamepad(pad: GamepadSnapshot): boolean {
    if (!this.active) return false;
    switch (this.gamepad.kind) {
      case "none":
        return false;
      case "index":
        return pad.index === this.gamepad.index;
      case "custom":
        return this.gamepad.match(pad);
    }
  }

  containsPointer(x: number, y: number): boolean {
    if (!this.active || this.pointerRegion === undefined) return false;
    const rect = read(this.pointerRegion);
    if (!rect || !isFinitePositiveRect(rect)) return false;
    return rectContains(rect, x, y);
  }

  acceptsPointer(event: PointerInputEvent, x: number, y: number): boolean {
    if (!this.active) return false;
    if (this.pointerRegion !== undefined && !this.containsPointer(x, y)) return false;
    if (this.pointerFilter !== undefined && !this.pointerFilter(event, { x, y })) return false;
    return true;
  }

  allowsHover(x: number, y: number): boolean {
    if (!this.active) return false;
    if (this.pointerRegion !== undefined && !this.containsPointer(x, y)) return false;
    return true;
  }

  release(): void {
    this.manager.release(this.playerSlot);
  }

  openScope(
    node: UiNode,
    options?: { readonly wrapFocus?: boolean; readonly shortcuts?: FocusShortcuts },
  ): () => void {
    return this.manager.openSeatScope(this, node, options);
  }

  teardown(): void {
    if (!this.active) return;
    this.active = false;
    for (const close of this.overlays.values()) close();
    const disposeHook = this.disposeOwnerHook;
    this.disposeOwnerHook = undefined;
    disposeHook?.();
    this.focus.reset();
    this.closeScope();
  }
}

/**
 * Coordinates up to 4 independent scoped focus channels (`playerSlot` `0 | 1 | 2 | 3`) for local
 * multiplayer lobbies, shops, and split-screen HUDs without interfering with single-player `ui.focus`.
 */
export class MultiFocusManager {
  readonly ui: Ui;
  private readonly bySlot = new Map<PlayerSlot, ChannelEntry>();
  private readonly byScope = new Map<UiNode, ChannelEntry>();
  private readonly padScratch: GamepadSnapshot[] = [];
  private isDisposed = false;

  constructor(ui: Ui) {
    this.ui = ui;
    ui.attachMultiFocus(this);
  }

  get disposed(): boolean {
    return this.isDisposed;
  }

  get size(): number {
    return this.bySlot.size;
  }

  /** @internal */
  get active(): boolean {
    if (this.ui.keysHeld) return true;
    for (const entry of this.bySlot.values()) {
      if (entry.exclusive && entry.focus.active) return true;
    }
    return false;
  }

  /** @internal */
  get exclusive(): boolean {
    if (this.ui.keysHeld) return true;
    for (const entry of this.bySlot.values()) {
      if (entry.exclusive && entry.focus.exclusive) return true;
    }
    return false;
  }

  register(options: FocusChannelOptions): FocusChannel {
    if (this.isDisposed) {
      throw new Error("[ui] MultiFocusManager has been disposed");
    }
    const slot = assertPlayerSlot(options.playerSlot);
    if (this.bySlot.has(slot)) {
      throw new Error(`[ui] focus channel for playerSlot ${slot} is already registered`);
    }
    const { scope } = options;
    if (!scope || scope.disposed) {
      throw new Error(`[ui] cannot bind a missing or disposed scope to playerSlot ${slot}`);
    }
    if (scope.ui !== this.ui) {
      throw new Error(`[ui] scope node for playerSlot ${slot} belongs to a different Ui instance`);
    }
    for (const existing of this.bySlot.values()) {
      if (existing.scope === scope) {
        throw new Error(
          `[ui] FocusScope node is already bound to playerSlot ${existing.playerSlot}`,
        );
      }
      if (isInside(scope, existing.scope) || isInside(existing.scope, scope)) {
        throw new Error(
          `[ui] scope for playerSlot ${slot} overlaps existing scope for playerSlot ${existing.playerSlot}`,
        );
      }
    }

    const gamepad = resolveGamepadFilter(slot, options.gamepad);
    const detached = this.ui.focus.removeScope(scope);
    const wrapFocus = options.wrapFocus ?? detached?.wrap;
    const shortcuts = options.shortcuts ?? detached?.shortcuts;
    const keyboard = resolveKeyboardFilter(options);

    const entry = new ChannelEntry(this, options, slot, keyboard, gamepad, wrapFocus, shortcuts);
    this.bySlot.set(slot, entry);
    this.byScope.set(scope, entry);
    this.ui.updateFocusChannels(scope);

    let autoFocusTarget: UiNode | undefined;
    for (const node of walk(scope)) {
      if (node !== scope && node.autoFocus && !node.disposed) autoFocusTarget = node;
    }
    if (autoFocusTarget) entry.focus.focusWhenReady(autoFocusTarget);

    if (scope.owner && !scope.owner.disposed) {
      entry.disposeOwnerHook = createScope((dispose) => {
        onCleanup(() => {
          if (entry.active && this.bySlot.get(slot) === entry) this.release(slot);
        });
        return dispose;
      }, scope.owner);
    }

    return entry;
  }

  /** @internal */
  openSeatScope(
    entry: ChannelEntry,
    node: UiNode,
    options?: Parameters<FocusChannel["openScope"]>[1],
  ): () => void {
    if (
      !entry.active ||
      node.ui !== this.ui ||
      node.disposed ||
      !node.owner ||
      node.owner.disposed
    ) {
      throw new Error(
        `[ui] cannot open an overlay on playerSlot ${entry.playerSlot} with an inactive channel or node`,
      );
    }
    for (const [scope, owner] of this.byScope) {
      if (scope === node || (owner !== entry && (isInside(node, scope) || isInside(scope, node)))) {
        throw new Error(
          `[ui] overlay for playerSlot ${entry.playerSlot} overlaps an existing scope`,
        );
      }
    }
    const closeFocus = entry.focus.openScope(node, options?.wrapFocus, options?.shortcuts);
    if (!isInside(node, entry.scope)) portalSeat.set(node, entry.playerSlot);
    this.byScope.set(node, entry);
    this.ui.updateFocusChannels(node);
    const close = createScope((dispose) => {
      onCleanup(() => {
        if (entry.active) portalSeat.delete(node);
        for (const child of walk(node)) this.ui.pointer.release(child);
        this.byScope.delete(node);
        this.ui.updateFocusChannels(node);
        entry.overlays.delete(node);
        closeFocus();
      });
      return dispose;
    }, node.owner);
    entry.overlays.set(node, close);
    return close;
  }

  get(slot: PlayerSlot): FocusChannel | undefined {
    assertPlayerSlot(slot);
    return this.bySlot.get(slot);
  }

  has(slot: PlayerSlot): boolean {
    assertPlayerSlot(slot);
    return this.bySlot.has(slot);
  }

  channels(): readonly FocusChannel[] {
    const out: FocusChannel[] = [];
    for (const slot of PLAYER_SLOTS) {
      const entry = this.bySlot.get(slot);
      if (entry) out.push(entry);
    }
    return out;
  }

  release(slot: PlayerSlot): boolean {
    assertPlayerSlot(slot);
    const entry = this.bySlot.get(slot);
    if (!entry) return false;
    this.bySlot.delete(slot);
    this.byScope.delete(entry.scope);
    this.ui.updateFocusChannels(entry.scope);
    entry.teardown();
    return true;
  }

  dispose(): void {
    if (this.isDisposed) return;
    for (const slot of PLAYER_SLOTS) this.release(slot);
    this.isDisposed = true;
    this.ui.detachMultiFocus(this);
  }

  /** @internal */
  keydown(event: KeyEvent): KeyOwner {
    if (this.bySlot.size === 0) return "game";
    if (
      this.consumeKeyShortcut(event, "owned", "takeover") ||
      this.consumeKeyShortcut(event, "fallback", "takeover")
    ) {
      return "interface";
    }
    const isModifier = MODIFIER_KEYS.has(event.code);
    let owner: KeyOwner = "game";
    let matched = false;
    for (const slot of PLAYER_SLOTS) {
      const entry = this.bySlot.get(slot);
      if (!entry) continue;
      if (isModifier) {
        if (entry.keyboard.kind !== "none") {
          owner = combineOwners(owner, entry.focus.keydown(event.code, event.key));
        }
        continue;
      }
      if (!entry.acceptsKey(event)) continue;
      matched = true;
      owner = combineOwners(owner, entry.keydown(event));
    }
    if (matched || isModifier) return owner === "game" && this.exclusive ? "later" : owner;

    const isTextInput = EDITING_KEYS.has(event.code) || writes(event.key ?? "");
    if (isTextInput) {
      for (const slot of PLAYER_SLOTS) {
        const entry = this.bySlot.get(slot);
        if (!entry || entry.keyboard.kind !== "navigation") continue;
        if (!entry.focus.focused?.on.onType) continue;
        owner = combineOwners(owner, entry.keydown(event));
      }
    }
    if (
      owner === "game" &&
      (this.consumeKeyShortcut(event, "owned", "yield") ||
        this.consumeKeyShortcut(event, "fallback", "yield"))
    ) {
      return "interface";
    }
    return owner === "game" && this.exclusive ? "later" : owner;
  }

  private consumeKeyShortcut(
    event: KeyEvent,
    ownership: "owned" | "fallback",
    phase: ShortcutPhase,
  ): boolean {
    for (const slot of PLAYER_SLOTS) {
      const entry = this.bySlot.get(slot);
      if (entry?.keyboardShortcuts !== ownership) continue;
      if (entry.keyboard.kind === "custom" && !entry.acceptsKey(event)) continue;
      if (entry.focus.keyShortcut(event.code, event.key, entry.useKeyboard, phase)) return true;
    }
    return false;
  }

  /** @internal */
  isPadNavButton(pad: GamepadSnapshot, button: number): boolean {
    for (const slot of PLAYER_SLOTS) {
      const entry = this.bySlot.get(slot);
      if (entry?.acceptsGamepad(pad) && entry.focus.isPadNavButton(button)) return true;
    }
    return false;
  }

  /** @internal */
  gamepadShortcut(pad: GamepadSnapshot, button: number, phase: ShortcutPhase = "all"): boolean {
    for (const slot of PLAYER_SLOTS) {
      const entry = this.bySlot.get(slot);
      if (entry?.acceptsGamepad(pad) && entry.focus.gamepadShortcut(button, phase)) {
        entry.useGamepad(pad);
        return true;
      }
    }
    return false;
  }

  /** @internal */
  gamepadUsed(pad: GamepadSnapshot): void {
    for (const entry of this.bySlot.values()) if (entry.acceptsGamepad(pad)) entry.useGamepad(pad);
  }

  /** @internal */
  pointerUsed(channel: FocusChannel, type: PointerInputEvent["pointerType"]): void {
    this.bySlot.get(channel.playerSlot)?.usePointer(type);
  }

  /** @internal */
  holdsKey(code: string): boolean {
    for (const entry of this.bySlot.values()) {
      if (entry.focus.hasHeldKey(code)) return true;
    }
    return false;
  }

  /** @internal */
  channelAtScope(node: UiNode): FocusChannel | undefined {
    return this.byScope.get(node);
  }

  /** @internal */
  keyup(code: string): void {
    for (const entry of this.bySlot.values()) {
      if (entry.focus.hasHeldKey(code)) entry.focus.keyup(code);
    }
  }

  /** @internal */
  cancel(): void {
    for (const entry of this.bySlot.values()) entry.focus.cancel();
  }

  /** @internal */
  settleOnly(): void {
    for (const slot of PLAYER_SLOTS) this.bySlot.get(slot)?.focus.settleOnly();
  }

  /** @internal */
  update(dt: number, pads: readonly GamepadSnapshot[]): void {
    for (const slot of PLAYER_SLOTS) {
      const entry = this.bySlot.get(slot);
      if (!entry) continue;
      const filtered = this.padScratch;
      filtered.length = 0;
      for (let i = 0; i < pads.length; i++) {
        const pad = pads[i]!;
        if (entry.acceptsGamepad(pad)) filtered.push(pad);
      }
      entry.focus.update(dt, filtered);
      filtered.length = 0;
    }
  }

  /** @internal */
  isGamepadActive(pad: GamepadSnapshot): boolean {
    for (const entry of this.bySlot.values()) {
      if (entry.focus.active && entry.acceptsGamepad(pad)) return true;
    }
    return false;
  }

  /** @internal */
  isFocusVisibleFor(node: UiNode): boolean | undefined {
    const channel = this.channelEntryForNode(node);
    return channel ? channel.focus.visible : undefined;
  }

  /** @internal */
  releaseNode(node: UiNode): void {
    const channel = this.channelEntryForNode(node);
    if (channel) {
      channel.focus.release(node);
      return;
    }
    for (const entry of this.bySlot.values()) entry.focus.release(node);
  }

  /** @internal */
  allowsPointerOnSubtree(node: UiNode, event: PointerInputEvent, x: number, y: number): boolean {
    const entry = this.byScope.get(node);
    return entry
      ? (entry.scope === node || isInside(entry.focus.scope?.node ?? null, node)) &&
          entry.acceptsPointer(event, x, y)
      : true;
  }

  /** @internal */
  allowsHoverOnSubtree(node: UiNode, x: number, y: number): boolean {
    const entry = this.byScope.get(node);
    return entry
      ? (entry.scope === node || isInside(entry.focus.scope?.node ?? null, node)) &&
          entry.allowsHover(x, y)
      : true;
  }

  /** @internal */
  allowsRegionOnSubtree(node: UiNode, x: number, y: number): boolean {
    return this.allowsHoverOnSubtree(node, x, y);
  }

  /** @internal */
  channelForNode(node: UiNode): FocusChannel | undefined {
    return this.channelEntryForNode(node);
  }

  /** @internal Pointer events stop at a seat's modal overlay, if any. */
  pointerBoundary(node: UiNode): UiNode | undefined {
    const channel = this.channelEntryForNode(node);
    const top = channel?.focus.scope?.node;
    return top === channel?.scope ? undefined : top;
  }

  /** @internal The inactive base absorbs input without running any of its handlers. */
  blocksBasePointer(node: UiNode): boolean {
    const channel = this.byScope.get(node);
    return channel?.scope === node && channel.focus.scope?.node !== node;
  }

  /** @internal */
  channelForPointer(event: PointerInputEvent, x: number, y: number): FocusChannel | undefined {
    for (const slot of PLAYER_SLOTS) {
      const entry = this.bySlot.get(slot);
      if (entry && entry.pointerRegion !== undefined && entry.acceptsPointer(event, x, y)) {
        return entry;
      }
    }
    return undefined;
  }

  /** @internal The mouse moved onto `node`. False when no seat owns it. */
  hover(node: UiNode): boolean {
    const channel = this.channelEntryForNode(node);
    channel?.focus.hover(node);
    return channel !== undefined;
  }

  private channelEntryForNode(node: UiNode): ChannelEntry | undefined {
    if (this.byScope.size === 0) return undefined;
    for (let n: UiNode | null = node; n; n = n.parent) {
      const entry = this.byScope.get(n);
      if (entry) return entry;
    }
    return undefined;
  }
}
