import { v2, type Rect } from "@takten/math";
import type { GamepadSnapshot } from "@takten/platform";

import { centerOf, intersect, localRect, screenRect } from "./geometry";
import { isOrphanedSeatOverlay } from "./multiFocus";
import { isInside, markStyle, type Direction, type UiNode } from "./node";
import { batch } from "@takten/signals";
import type { Ui } from "./ui";

const REPEAT_DELAY = 0.4;
const REPEAT_INTERVAL = 0.09;
/** Pushing the stick past the first starts a move, letting it back below the second ends it. */
const STICK_ON = 0.6;
const STICK_OFF = 0.35;
/** Units per second at full deflection of the right stick. */
const STICK_SCROLL_SPEED = 900;

const ARROWS: Readonly<Record<string, Direction>> = {
  ArrowUp: "up",
  ArrowDown: "down",
  ArrowLeft: "left",
  ArrowRight: "right",
};
const CONFIRM_KEYS = new Set(["Enter", "NumpadEnter", "Space"]);
const BACK_KEYS = new Set(["Escape"]);
/** Keys that always edit text (including modifier chords like Ctrl+Backspace) when a field is focused. */
const EDITING_KEYS = new Set(["Backspace", "Delete"]);
const PAD = { confirm: 0, back: 1, hold: 2, previous: 4, next: 5 } as const;
const PAD_ENTRIES: readonly (readonly [string, number])[] = Object.entries(PAD);

/** Keybindings (`KeyboardEvent.code`) for focus navigation, activation, and back actions. */
export interface UiNavigationKeys {
  /** Key codes mapped to focus navigation directions. Defaults to arrow keys. */
  readonly directions?: Readonly<Record<string, Direction>>;
  /** Key codes that activate the focused control. Defaults to Enter, NumpadEnter, and Space. */
  readonly confirm?: readonly string[];
  /** Key codes that trigger back navigation or close a scope. Defaults to Escape. */
  readonly back?: readonly string[];
  /**
   * Buttons of a gamepad, by their index in the standard mapping, for what they do in menus. What is not given keeps
   * its default: confirm `[0]`, back `[1]`, hold `[2]`, previous `[4]`, next `[5]`. `back: [1, 9]` makes Start go back
   * as well, so that the button that opened a pause menu also closes it.
   */
  readonly pad?: Partial<Readonly<Record<PadControl, readonly number[]>>>;
}

export type PadControl = keyof typeof PAD;
export const PAD_DIRECTIONS: readonly (readonly [number, Direction])[] = [
  [12, "up"],
  [13, "down"],
  [14, "left"],
  [15, "right"],
];

/**
 * Who gets a key that went down: the game, or the interface. `later` is for the game as well, if it is still held when
 * the interface lets go of the keyboard: what was only kept from it, and directions.
 */
export type KeyOwner = "game" | "interface" | "later";

export type FocusShortcutNavigation = boolean | "takeover" | "yield";

export interface FocusShortcutBinding {
  /** Physical key codes (`KeyboardEvent.code`). */
  readonly keys?: readonly string[];
  /** Gamepad button indices in the standard mapping. */
  readonly gamepadButtons?: readonly number[];
  /**
   * Declares navigation intent for this shortcut:
   * - `true` or `"takeover"`: runs before focus navigation and switches input modality to focus-visible when handled.
   * - `"yield"`: lets active focus navigation handle overlapping keys/buttons first, firing only when navigation does not consume it, and switches to focus-visible when handled.
   */
  readonly navigation?: FocusShortcutNavigation;
}

export type FocusShortcuts = Readonly<
  Record<
    string,
    FocusShortcutBinding & {
      /** Return false to let the press continue to navigation and the game router. */
      readonly onPress: () => boolean | void;
    }
  >
>;

/** Whether a key changes a text, as `KeyboardEvent.key` names it. */
const writes = (key: string): boolean =>
  [...key].length === 1 || ["Backspace", "Delete", "Dead", "Process"].includes(key);

/** @internal */
export type ShortcutPhase = "all" | "takeover" | "yield";

const nodeShortcutsMap = new WeakMap<UiNode, FocusShortcuts>();
const shortcutNodes = new WeakMap<Ui, Set<UiNode>>();

/** @internal Attaches widget-scoped shortcuts (e.g. `Tabs` paging) to `node` without overwriting `bindShortcuts`. */
export function attachNodeShortcuts(
  node: UiNode,
  shortcuts: FocusShortcuts | undefined,
): () => void {
  let nodes = shortcutNodes.get(node.ui);
  if (!shortcuts) {
    nodeShortcutsMap.delete(node);
    nodes?.delete(node);
    return () => {};
  }
  if (!nodes) {
    nodes = new Set();
    shortcutNodes.set(node.ui, nodes);
  }
  nodeShortcutsMap.set(node, shortcuts);
  nodes.add(node);
  return () => {
    if (nodeShortcutsMap.get(node) === shortcuts) {
      nodeShortcutsMap.delete(node);
      nodes?.delete(node);
    }
  };
}

function shortcutNavMode(binding: FocusShortcutBinding): "none" | "takeover" | "yield" {
  if (binding.navigation === "yield") return "yield";
  if (binding.navigation === true || binding.navigation === "takeover") return "takeover";
  return "none";
}

function matchesPhase(binding: FocusShortcutBinding, phase: ShortcutPhase): boolean {
  if (phase === "all") return true;
  const mode = shortcutNavMode(binding);
  return phase === "yield" ? mode === "yield" : mode !== "yield";
}

/** A menu or dialog. The newest one owns keyboard and gamepad; the game gets nothing until it closes. */
export interface FocusScopeEntry {
  readonly node: UiNode;
  /** The focus to return to, and where the arrow keys started. */
  focused: UiNode | undefined;
  origin: UiNode | undefined;
  readonly wrap: boolean;
  shortcuts: FocusShortcuts | undefined;
}

interface Candidate {
  readonly node: UiNode;
  readonly rect: Rect;
}

/** @internal Only automatic focus is limited to the list of navigation candidates. */
export interface FocusRequest {
  owner: FocusController;
  readonly intent: "auto" | "reveal" | "keep-scroll";
}

/** An initial choice can be confirmed, but navigation starts after it has been shown. */
type FocusState = "waiting" | "initial" | "ready";

/**
 * How far `to` is from `from` in a direction, or undefined if it is not that way. Being beside the line of
 * movement costs more than distance along it, so the next row wins over a nearer neighbour of a neighbour.
 */
export function navigationDistance(from: Rect, to: Rect, direction: Direction): number | undefined {
  const horizontal = direction === "left" || direction === "right";
  const forward = direction === "right" || direction === "down" ? 1 : -1;
  const a = centerOf(from);
  const b = centerOf(to);
  const ahead = (horizontal ? b.x - a.x : b.y - a.y) * forward;
  if (ahead <= 0.5) return undefined;
  const halfSizes = (horizontal ? from.width + to.width : from.height + to.height) / 2;
  const along = Math.max(0, ahead - halfSizes);
  const aside = Math.abs(horizontal ? b.y - a.y : b.x - a.x);
  const gap = Math.max(
    0,
    aside - (horizontal ? from.height + to.height : from.width + to.width) / 2,
  );
  // Overlapping boxes such as a list and its own rows are only neighbours if they are beside each other.
  if (along === 0 && gap === 0 && ahead < halfSizes * 0.5) return undefined;
  return along + gap * 4 + aside * 0.2;
}

export interface FocusControllerOptions {
  /** Whether `Tab` / `Shift+Tab` steps through focusable controls. Default true. */
  readonly acceptTab?: boolean;
  /** Whether unhandled keys are kept from the game while a scope is open. Default true. */
  readonly exclusive?: boolean;
  /** Initial visibility for an opening scope. */
  readonly visibleOnOpen?: () => boolean;
  /** Whether going past the last control leads back to the first, where a scope does not say. Default false. */
  readonly wrap?: boolean;
  /** Whether a control the mouse moves onto takes the focus. Default false. */
  readonly focusOnHover?: boolean;
}

export class FocusController {
  /** The last input came from a keyboard or gamepad, so the focus should be seen. */
  visible = false;
  focused: UiNode | undefined;
  private readonly scopes: FocusScopeEntry[] = [];
  /** Where the arrow keys start when nothing is focused: the last thing touched. */
  private origin: UiNode | undefined;
  /** What the mouse last pressed, until the focus goes elsewhere: the mouse coming back onto it is not news. */
  private pressed: UiNode | undefined;
  /** Where the focus was when its node disappeared. */
  private lost: Rect | undefined;
  private confirming: UiNode | undefined;
  private repeat:
    { readonly direction: Direction; readonly source: string; wait: number } | undefined;
  private readonly heldKeys = new Set<string>();
  private padHeld = new Set<string>();
  private padHeldScratch = new Set<string>();
  private readonly directions: Readonly<Record<string, Direction>>;
  private readonly confirmKeys: ReadonlySet<string>;
  private readonly backKeys: ReadonlySet<string>;
  private readonly padEntries: readonly (readonly [string, number])[];
  private readonly acceptTab: boolean;
  private readonly exclusiveScopes: boolean;
  private readonly visibleOnOpen: (() => boolean) | undefined;
  private readonly wrap: boolean;
  private readonly focusOnHover: boolean;

  constructor(
    private readonly ui: Ui,
    navigation?: UiNavigationKeys,
    options?: FocusControllerOptions,
  ) {
    this.directions = navigation?.directions ?? ARROWS;
    this.confirmKeys = navigation?.confirm ? new Set(navigation.confirm) : CONFIRM_KEYS;
    this.backKeys = navigation?.back ? new Set(navigation.back) : BACK_KEYS;
    this.padEntries = navigation?.pad
      ? PAD_ENTRIES.flatMap(([control, index]) =>
          (navigation.pad?.[control as PadControl] ?? [index]).map((button) => {
            if (!Number.isInteger(button) || button < 0) {
              throw new Error(
                `[ui] navigation.pad.${control}: a gamepad button is a whole number from 0, got ${button}`,
              );
            }
            return [control, button] as const;
          }),
        )
      : PAD_ENTRIES;
    this.acceptTab = options?.acceptTab ?? true;
    this.exclusiveScopes = options?.exclusive ?? true;
    this.visibleOnOpen = options?.visibleOnOpen;
    this.wrap = options?.wrap ?? false;
    this.focusOnHover = options?.focusOnHover ?? false;
  }

  get scope(): FocusScopeEntry | undefined {
    return this.scopes.at(-1);
  }

  private get navigationRoot(): UiNode {
    return this.scope?.node ?? this.ui.root;
  }

  /** A retained scope still owns its keys while hidden, but cannot handle them. */
  private get inputScope(): FocusScopeEntry | undefined {
    const scope = this.scope;
    return scope && this.reachable(scope.node) ? scope : undefined;
  }

  get scopeCount(): number {
    return this.scopes.length;
  }

  /** Keyboard and gamepad belong to the interface. */
  get active(): boolean {
    return this.focused !== undefined || this.scopes.length > 0 || this.ui.keysHeld;
  }

  /** Also the keys that it has no use for. */
  get exclusive(): boolean {
    return (this.exclusiveScopes && this.scopes.length > 0) || this.ui.keysHeld;
  }

  isBoundKey(code: string): boolean {
    return (
      Object.hasOwn(this.directions, code) ||
      this.confirmKeys.has(code) ||
      this.backKeys.has(code) ||
      (this.acceptTab && code === "Tab")
    );
  }

  hasHeldKey(code: string): boolean {
    return this.heldKeys.has(code);
  }

  /** `wrap` undefined takes the controller's default. */
  openScope(node: UiNode, wrap: boolean | undefined, shortcuts?: FocusShortcuts): () => void {
    const entry: FocusScopeEntry = {
      node,
      focused: this.focused,
      origin: this.origin,
      wrap: wrap ?? this.wrap,
      shortcuts,
    };
    this.scopes.push(entry);
    this.repeat = undefined;
    // Suspending the old scope must preserve requests made while constructing the new one.
    this.setMounted(undefined, false);
    if (this.visibleOnOpen) this.visible = this.visibleOnOpen();
    return () => {
      const idx = this.scopes.indexOf(entry);
      if (idx < 0) return;
      this.clearPending(node);
      this.scopes.splice(idx, 1);
      const above = this.scopes[idx];
      if (above) {
        above.focused = entry.focused;
        above.origin = entry.origin;
        return;
      }
      if (this.focused && isInside(this.focused, node)) this.setMounted(undefined, false);
      this.repeat = undefined;
      this.lost = undefined;
      this.origin = entry.origin;
      if (!this.visible) this.clearPending(this.navigationRoot);
      else if (entry.focused && this.reachable(entry.focused, true))
        this.focusWhenReady(entry.focused);
    };
  }

  /** Active binding for a prompt. Use the key code or button index with `bindingLabel` from `@takten/input`. */
  shortcutBinding(name: string): FocusShortcutBinding | undefined {
    const shortcuts = this.inputScope?.shortcuts;
    return shortcuts && Object.hasOwn(shortcuts, name) ? shortcuts[name] : undefined;
  }

  /** Assigns the bindings for the active scope. They are released when that scope closes. */
  bindShortcuts(shortcuts: FocusShortcuts): void {
    const scope = this.scope;
    if (!scope) throw new Error("[ui] bindShortcuts requires an open focus scope");
    scope.shortcuts = shortcuts;
  }

  /** @internal */
  isPadNavButton(button: number): boolean {
    for (let i = 0; i < this.padEntries.length; i++) {
      if (this.padEntries[i]![1] === button) return true;
    }
    for (let i = 0; i < PAD_DIRECTIONS.length; i++) {
      if (PAD_DIRECTIONS[i]![0] === button) return true;
    }
    return false;
  }

  /** @internal */
  gamepadShortcut(button: number, phase: ShortcutPhase = "all"): boolean {
    return (
      !this.ui.keysHeld &&
      this.runShortcut((binding) => binding.gamepadButtons?.includes(button) === true, phase)
    );
  }

  private excluded(node: UiNode, includeConcealed: boolean): boolean {
    return (
      node.disposed ||
      node.layout.display === "none" ||
      (node.concealed && !includeConcealed) ||
      node.hit === "ignoreAll" ||
      this.ui.leaving.has(node) ||
      isOrphanedSeatOverlay(node) ||
      (this === this.ui.focus &&
        !this.scope &&
        this.ui.attachedMultiFocus?.channelAtScope(node) !== undefined)
    );
  }

  /** A portaled scope can be hidden by a parent outside its own navigation boundary. */
  private reachable(node: UiNode, includeConcealed = false): boolean {
    const scope = this.scope?.node;
    let inScope = !scope;
    for (let cur: UiNode | null = node; cur; cur = cur.parent) {
      if (this.excluded(cur, includeConcealed)) return false;
      if (cur === scope) inScope = true;
      if (cur === this.ui.root) return inScope;
    }
    return false;
  }

  private collectNodeShortcuts(out: FocusShortcuts[]): void {
    const nodes = shortcutNodes.get(this.ui);
    if (!nodes || nodes.size === 0) return;
    const scopeRoot = this.scope?.node;
    const anchor = this.focused ?? this.origin;
    for (const node of nodes) {
      if (!this.reachable(node)) continue;
      if (!scopeRoot && (!anchor || !isInside(anchor, node))) continue;
      const s = nodeShortcutsMap.get(node);
      if (s) out.push(s);
    }
  }

  private runShortcutGroup(
    shortcuts: FocusShortcuts,
    matches: (binding: FocusShortcutBinding) => boolean,
    phase: ShortcutPhase,
    onMatch?: () => void,
  ): boolean {
    for (const shortcut of Object.values(shortcuts)) {
      if (!matchesPhase(shortcut, phase) || !matches(shortcut)) continue;
      const nav = shortcutNavMode(shortcut);
      const prevVisible = this.visible;
      if (nav !== "none") this.visible = true;
      const result = batch(() => {
        onMatch?.();
        return shortcut.onPress();
      });
      if (result === false) {
        if (nav !== "none" && !prevVisible) this.visible = false;
        continue;
      }
      if (nav !== "none") {
        this.visible = prevVisible;
        this.setVisible(true);
        if (
          !this.focused &&
          (this.scope || this.origin) &&
          this.resolveFocus("navigation") === "ready"
        ) {
          this.focusFirst();
        }
      }
      return true;
    }
    return false;
  }

  private runShortcut(
    matches: (binding: FocusShortcutBinding) => boolean,
    phase: ShortcutPhase,
    onMatch?: () => void,
  ): boolean {
    const shortcuts = this.inputScope?.shortcuts;
    if (shortcuts && this.runShortcutGroup(shortcuts, matches, phase, onMatch)) return true;
    const extra: FocusShortcuts[] = [];
    this.collectNodeShortcuts(extra);
    for (let i = 0; i < extra.length; i++) {
      if (this.runShortcutGroup(extra[i]!, matches, phase, onMatch)) return true;
    }
    return false;
  }

  /** @internal Checks shortcuts without taking ownership of navigation keys. */
  keyShortcut(code: string, key = "", onMatch?: () => void, phase: ShortcutPhase = "all"): boolean {
    return (
      !this.ui.keysHeld &&
      !this.ui.focus.modified &&
      !this.isTyping(code, key) &&
      this.runShortcut((binding) => binding.keys?.includes(code) === true, phase, onMatch)
    );
  }

  private isTyping(code: string, key: string): boolean {
    return Boolean(
      this.focused?.on.onType &&
      (EDITING_KEYS.has(code) || (writes(key) && !this.isShortcut(code))),
    );
  }

  /** Detaches an existing scope entry for `node` without restoring prior focus state. */
  removeScope(node: UiNode): FocusScopeEntry | undefined {
    if (this.focused && isInside(this.focused, node)) this.setMounted(undefined, false);
    this.forgetSubtree(node);
    this.lost = undefined;
    const idx = this.scopes.findIndex((entry) => entry.node === node);
    if (idx < 0) return undefined;
    const [entry] = this.scopes.splice(idx, 1);
    return entry;
  }

  /** Focuses the node as soon as it has a place on the screen. */
  focusWhenReady(node: UiNode): void {
    this.request(node, "auto");
  }

  private request(node: UiNode, intent: FocusRequest["intent"]): void {
    this.ui.focusRequests.delete(node);
    this.ui.focusRequests.set(node, { owner: this, intent });
  }

  /** @internal A snapshot supersedes this controller's requests. A scope clears only its subtree. */
  clearPending(root?: UiNode): void {
    if (!this.ui.focusRequests.size) return;
    for (const [node, request] of this.ui.focusRequests) {
      if (request.owner === this && (!root || isInside(node, root)))
        this.ui.focusRequests.delete(node);
    }
  }

  /** @internal Restores focus target and focus-visible modality without triggering scroll-into-view. */
  restoreFocus(node: UiNode | undefined, visible: boolean): void {
    this.visible = visible;
    if (this.focused === node) {
      if (node) {
        node.interaction?.focused.set(visible);
        markStyle(node);
      }
      return;
    }
    this.setMounted(node, false);
  }

  set(node: UiNode | undefined, reveal = true): void {
    // A ref runs before the parent has attached the control or assigned its seat.
    if (node && !isInside(node, this.ui.root)) {
      if (node.ui === this.ui && !node.disposed)
        this.request(node, reveal ? "reveal" : "keep-scroll");
      return;
    }
    if (this.ui.focusRequests.size && (!node || this.reachable(node))) {
      this.clearPending(this.navigationRoot);
    }
    this.setMounted(node, reveal);
  }

  private setMounted(node: UiNode | undefined, reveal: boolean): void {
    const before = this.focused;
    if (before === node) return;
    if (this.confirming && node && !this.reachable(node)) return;
    this.endConfirm();
    // onPressEnd can hide or remove either view, or move focus itself.
    if (node && !this.reachable(node)) return;
    if (this.focused && this.focused !== before) return;
    this.focused = node;
    if (node) this.origin = node;
    if (node !== this.pressed) this.pressed = undefined;
    if (before) this.apply(before, false);
    if (node && this.focused === node) {
      this.apply(node, true);
      if (reveal) this.reveal(node);
    }
  }

  /**
   * The mouse moved onto `node`, the deepest focusable control under it: with `focusOnHover` it takes the focus, so
   * keys and the pad go on from there. Nothing scrolls, and what is outside the open scope is left alone.
   */
  hover(node: UiNode): void {
    if (!this.focusOnHover || node === this.focused || !this.candidates().includes(node)) return;
    // What a click just hid the focus of is not new to the player: no second focus sound.
    if (node !== this.pressed) this.playFocusSound(node);
    this.set(node, false);
  }

  blur(): void {
    this.set(undefined);
  }

  pointerUsed(): void {
    // A press also supersedes queued requests when the focus ring is already hidden.
    this.clearPending(this.navigationRoot);
    this.setVisible(false);
  }

  remember(node: UiNode): void {
    this.origin = node;
    this.pressed = node;
  }

  /** @internal Return targets belong to a continuous mount, even when a dialog has focus. */
  forgetSubtree(root: UiNode): void {
    if (this.origin && isInside(this.origin, root)) this.origin = undefined;
    if (this.pressed && isInside(this.pressed, root)) this.pressed = undefined;
    for (const entry of this.scopes) {
      if (entry.focused && isInside(entry.focused, root)) entry.focused = undefined;
      if (entry.origin && isInside(entry.origin, root)) entry.origin = undefined;
    }
  }

  release(node: UiNode): void {
    if (this.ui.focusRequests.get(node)?.owner === this) this.ui.focusRequests.delete(node);
    const hadFocus = this.focused === node;
    if (hadFocus) {
      // Press-end handlers can synchronously route more input.
      this.lost = screenRect(node);
      this.focused = undefined;
    }
    if (this.confirming === node) {
      // Pointers let go of what is gone or disabled; this is for what only lost the focus.
      if (node.pressed) this.endConfirm();
      else this.confirming = undefined;
    }
    if (hadFocus && this.focused !== node) this.apply(node, false);
  }

  /** The window lost the focus, so held keys will not be released. */
  cancel(): void {
    this.heldKeys.clear();
    this.repeat = undefined;
    this.endConfirm();
  }

  /** Releases all scope, focus, and input state held by this controller. */
  reset(): void {
    this.cancel();
    this.setMounted(undefined, false);
    this.scopes.length = 0;
    this.origin = undefined;
    this.pressed = undefined;
    this.clearPending();
    this.lost = undefined;
    this.padHeld.clear();
    this.padHeldScratch.clear();
    this.visible = false;
  }

  keydown(code: string, key = ""): KeyOwner {
    this.heldKeys.add(code);
    if (this.ui.keysHeld) return "interface";
    if (!this.active) return "game";
    const onType = this.focused?.on.onType;
    const typing = this.isTyping(code, key);
    const navigationBlocked = typing || this.modified;
    const direction = navigationBlocked ? undefined : this.directions[code];
    const confirm = !navigationBlocked && !direction && this.confirmKeys.has(code);
    // Focus handlers can retire the initial choice before we batch the press.
    if (confirm && this.resolveFocus(this.shifted ? "navigation" : "confirm") === "waiting")
      return "interface";
    let handled = true;
    batch(() => {
      if (typing) onType?.();
      else if (direction) {
        if (this.tryMove(direction) || !this.keyShortcut(code, key, undefined, "yield")) {
          this.repeat = { direction, source: `key:${code}`, wait: REPEAT_DELAY };
        }
      } else if (confirm) {
        const acted = this.shifted ? this.longPress() : this.startConfirm();
        if (!acted) this.keyShortcut(code, key, undefined, "yield");
      } else if (!navigationBlocked && this.backKeys.has(code)) {
        if (!this.back()) this.keyShortcut(code, key, undefined, "yield");
      } else if (this.acceptTab && code === "Tab") {
        if (!this.step(this.shifted ? -1 : 1)) {
          this.keyShortcut(code, key, undefined, "yield");
        }
      } else {
        handled = this.keyShortcut(code, key, undefined, "yield");
      }
    });
    if (direction) return "later";
    if (handled) return "interface";
    return this.exclusiveScopes && this.scopes.length > 0 ? "later" : "game";
  }

  private get shifted(): boolean {
    return this.heldKeys.has("ShiftLeft") || this.heldKeys.has("ShiftRight");
  }

  private get modified(): boolean {
    const { heldKeys: held } = this;
    return ["ControlLeft", "ControlRight", "MetaLeft", "MetaRight", "AltLeft"].some((k) =>
      held.has(k),
    );
  }

  /** Of the browser or the system, except for pasting. The right Alt key with Control writes characters on Windows. */
  private isShortcut(code: string): boolean {
    const { heldKeys: held } = this;
    if (held.has("AltRight") || code === "KeyV") return false;
    return ["ControlLeft", "ControlRight", "MetaLeft", "MetaRight"].some((k) => held.has(k));
  }

  keyup(code: string): void {
    this.heldKeys.delete(code);
    if (this.repeat?.source === `key:${code}`) this.repeat = undefined;
    if (this.confirmKeys.has(code)) batch(() => this.endConfirm());
  }

  /** Settles pending focus without polling gamepads. */
  settleOnly(): void {
    this.resolveFocus("layout");
  }

  /** Once per frame, after layout. */
  update(dt: number, pads: readonly GamepadSnapshot[]): void {
    const state = this.resolveFocus("layout");
    this.pollPads(pads, dt, state);
    if (!this.active || this.ui.keysHeld) {
      this.repeat = undefined;
      return;
    }
    if (!this.repeat || state !== "ready") return;
    this.repeat.wait -= dt;
    if (this.repeat.wait > 0) return;
    this.repeat.wait = REPEAT_INTERVAL;
    const { direction } = this.repeat;
    batch(() => this.move(direction));
  }

  move(direction: Direction): void {
    this.tryMove(direction);
  }

  private tryMove(direction: Direction, state: FocusState = "ready"): boolean {
    this.setVisible(true);
    if (state !== "ready" || this.resolveFocus("navigation") !== "ready") return true;
    const { focused } = this;
    if (focused?.on.onNavigate?.(direction)) return true;
    if (!focused) {
      // After the mouse the keys go on from what it touched; with nothing touched they only show the focus.
      const { origin } = this;
      this.focusFirst();
      if (!origin || this.focused !== origin) return this.focused !== undefined;
      return this.tryMove(direction);
    }
    const override = focused.nav?.[direction];
    if (override === "none") return true;
    if (override !== undefined) {
      const next = this.byId(override);
      if (!next) {
        // The destination can still exist in this scope while its follower is hidden.
        if (this.candidates(true).some((node) => node.focusId === override)) return true;
        throw new Error(
          `[ui] nav.${direction} leads to "${override}", but no node has that focusId`,
        );
      }
      this.go(next);
      return true;
    }
    const next = this.neighbour(focused, direction) ?? this.opposite(focused, direction);
    if (next && next !== focused) {
      this.go(next);
      return true;
    }
    return false;
  }

  private go(node: UiNode): void {
    if (node !== this.focused) this.playFocusSound(node);
    this.set(node);
  }

  private playFocusSound(node: UiNode): void {
    const sound = node.theme.current().sounds.focus;
    if (sound) this.ui.services.playSound(sound);
  }

  /** The focusable node whose `focusId` this is, in the open scope. */
  byId(id: string): UiNode | undefined {
    return this.candidates().find((n) => n.focusId === id);
  }

  back(): boolean {
    this.setVisible(true);
    for (let n: UiNode | null = this.focused ?? this.inputScope?.node ?? null; n; n = n.parent) {
      if (n.on.onBack?.()) return true;
      if (n === this.scope?.node) return false;
    }
    return false;
  }

  /** Tab order is the order of the tree. */
  step(by: -1 | 1): boolean {
    this.setVisible(true);
    if (this.resolveFocus("navigation") !== "ready") return true;
    const list = this.candidates();
    if (list.length === 0) return false;
    const at = this.focused ? list.indexOf(this.focused) : by > 0 ? -1 : 0;
    this.go(list[(at + by + list.length) % list.length] as UiNode);
    return true;
  }

  private setVisible(visible: boolean): void {
    if (this.visible === visible) return;
    this.visible = visible;
    const { focused } = this;
    if (!focused) return;
    // A press with the mouse moves on; text fields keep their focus, buttons do not need one.
    if (!visible && !this.ui.keysHeld) {
      this.setMounted(undefined, false);
      return;
    }
    focused.interaction?.focused.set(visible);
    markStyle(focused);
  }

  private apply(node: UiNode, focused: boolean): void {
    if (node.focused === focused) return;
    node.focused = focused;
    node.interaction?.focused.set(focused && this.visible);
    markStyle(node);
    node.on.onFocusChange?.(focused);
  }

  private reveal(node: UiNode): void {
    for (let n = node.parent; n; n = n.parent) {
      if (!n.scroller) continue;
      const rect = localRect(node, n);
      n.scroller.reveal(rect.x + n.scrollX, rect.y + n.scrollY, rect.width, rect.height);
    }
  }

  /** What is in the open scope, without what is hidden or ignored together with its content. */
  private *present(includeConcealed = false): Generator<UiNode> {
    const root = this.navigationRoot;
    if (this.reachable(root, includeConcealed)) yield* this.visit(root, includeConcealed);
  }

  private *visit(node: UiNode, includeConcealed: boolean): Generator<UiNode> {
    yield node;
    for (const child of node.children) {
      if (!this.excluded(child, includeConcealed)) yield* this.visit(child, includeConcealed);
    }
  }

  private isCandidate(node: UiNode): boolean {
    const focusable = node.focusable === "menu" ? this.scope !== undefined : node.focusable;
    return focusable && !node.disabled && node.hit !== "ignoreSelf" && node !== this.navigationRoot;
  }

  private candidates(includeConcealed = false): UiNode[] {
    return [...this.present(includeConcealed)].filter((node) => this.isCandidate(node));
  }

  /** What a candidate looks like from `from`: lists it is not in only show what is scrolled into view. */
  private rectFrom(from: UiNode | undefined, node: UiNode): Rect | undefined {
    let rect: Rect | undefined = screenRect(node);
    for (let n = node.parent; n && rect; n = n.parent) {
      if (n.clip && !(from && isInside(from, n))) rect = intersect(rect, screenRect(n));
    }
    return rect;
  }

  private visibleCandidates(from: UiNode | undefined): Candidate[] {
    return this.candidates().flatMap((node) => {
      const rect = node === from ? undefined : this.rectFrom(from, node);
      return rect && rect.width > 0 && rect.height > 0 ? [{ node, rect }] : [];
    });
  }

  /** Focusable candidates currently reachable in the active scope, for debug visualization. */
  debugCandidates(): readonly UiNode[] {
    return this.candidates();
  }

  /** Target neighbor in `direction` from `from` (respecting `nav` overrides and `navigationDistance`). */
  debugNeighbor(from: UiNode, direction: Direction): UiNode | undefined {
    const override = from.nav?.[direction];
    if (override === "none") return undefined;
    if (override !== undefined) return this.byId(override);
    return this.neighbour(from, direction);
  }

  private neighbour(from: UiNode, direction: Direction): UiNode | undefined {
    const start = screenRect(from);
    let best: UiNode | undefined;
    let bestDistance = Infinity;
    for (const { node, rect } of this.visibleCandidates(from)) {
      const distance = navigationDistance(start, rect, direction);
      if (distance !== undefined && distance < bestDistance) {
        best = node;
        bestDistance = distance;
      }
    }
    return best;
  }

  /** With `wrap`, going past the last item leads to the first of that line. */
  private opposite(from: UiNode, direction: Direction): UiNode | undefined {
    if (!(this.scope?.wrap ?? this.wrap)) return undefined;
    const reverse = { up: "down", down: "up", left: "right", right: "left" } as const;
    let at = from;
    for (const seen = new Set([from]); ;) {
      const next = this.neighbour(at, reverse[direction]);
      if (!next || seen.has(next)) return at === from ? undefined : at;
      seen.add(next);
      at = next;
    }
  }

  private focusNearest(to: Rect): void {
    const target = centerOf(to);
    let best: UiNode | undefined;
    let bestDistance = Infinity;
    for (const { node, rect } of this.visibleCandidates(undefined)) {
      const c = centerOf(rect);
      const distance = v2.lengthSq(v2.sub(v2.vec2(), c, target));
      if (distance < bestDistance) {
        best = node;
        bestDistance = distance;
      }
    }
    if (best) this.set(best);
  }

  private focusFirst(): void {
    const { origin } = this;
    if (origin && this.candidates().includes(origin)) {
      this.set(origin);
      return;
    }
    // Not what is scrolled out of view.
    const first = this.visibleCandidates(undefined)[0]?.node ?? this.candidates()[0];
    if (first) this.set(first);
  }

  /** Runs after layout, when new nodes have a place. */
  private settle(target: UiNode | undefined): void {
    const { lost } = this;
    this.lost = undefined;
    if (target) {
      if (this.focusPending(target)) return;
      // Wait through an empty scope. Once it has a choice, a late arrival must not steal it.
      if (!this.focused && this.candidates().length === 0) return;
      this.clearPending(this.navigationRoot);
    }
    if (!this.focused && this.visible) {
      if (lost && this.active) this.focusNearest(lost);
      else if (this.scope) this.focusFirst();
    }
  }

  private pendingTarget(): UiNode | undefined {
    if (!this.ui.focusRequests.size) return;
    const root = this.navigationRoot;
    if (!isInside(root, this.ui.root)) return;
    let target: UiNode | undefined;
    for (const [node, request] of this.ui.focusRequests) {
      if (request.owner === this && isInside(node, root)) target = node;
    }
    return target;
  }

  private focusPending(target: UiNode): boolean {
    const { intent } = this.ui.focusRequests.get(target)!;
    if (!this.reachable(target) || (intent === "auto" && !this.isCandidate(target))) return false;
    this.clearPending(this.navigationRoot);
    this.setMounted(target, intent !== "keep-scroll");
    return true;
  }

  /** Layout can choose a fallback. Early confirmation can only use the requested control. */
  private resolveFocus(phase: "layout" | "navigation" | "confirm"): FocusState {
    const saved = this.ui.pendingFocusId(this);
    const restoring =
      (!this.focused && this.lost !== undefined) ||
      (saved !== undefined && this.focused?.focusId !== saved);
    const target = phase === "layout" || !this.focused ? this.pendingTarget() : undefined;
    if (phase === "layout") this.settle(target);
    else if (phase === "confirm" && target && !restoring) {
      this.setVisible(true);
      this.focusPending(target);
    }
    if (restoring || (target && this.focused !== target)) return "waiting";
    return target ? "initial" : "ready";
  }

  private startConfirm(): boolean {
    this.setVisible(true);
    if (!this.focused) {
      this.focusFirst();
      // The player does not see yet what would be pressed, unless there is only one thing to do.
      if (!this.scope || (this.candidates().length !== 1 && !this.isHarmless())) return false;
    }
    const { focused } = this;
    // Something else may hold it down already.
    if (!focused || focused.disabled || focused.pressed || !this.reachable(focused)) return false;
    const mayActivate = focused.on.canPress?.() !== false;
    if (this.focused !== focused) return true;
    this.confirming = focused;
    focused.pressed = true;
    focused.interaction?.pressed.set(true);
    markStyle(focused);
    focused.on.onPressStart?.(mayActivate);
    if (this.confirming === focused) this.ui.press(focused, mayActivate);
    return true;
  }

  private isHarmless(): boolean {
    return this.focused?.harmless ?? false;
  }

  /** Holding down is for fingers; here a button of its own does the same. */
  private longPress(): boolean {
    this.setVisible(true);
    for (let n: UiNode | null = this.focused ?? null; n; n = n.parent) {
      if (n.on.onLongPress && !n.disabled && n.hit !== "ignoreSelf") {
        const { x, y } = centerOf(screenRect(n));
        n.on.onLongPress(x, y);
        return true;
      }
      if (n === this.scope?.node) return false;
    }
    return false;
  }

  private endConfirm(): void {
    const node = this.confirming;
    if (!node) return;
    this.confirming = undefined;
    node.pressed = false;
    node.interaction?.pressed.set(false);
    markStyle(node);
    node.on.onPressEnd?.();
  }

  private shoulder(step: -1 | 1): boolean {
    for (let n: UiNode | null = this.focused ?? this.inputScope?.node ?? null; n; n = n.parent) {
      if (n.on.onShoulder?.(step)) return true;
      if (n === this.scope?.node) return false;
    }
    return false;
  }

  private tryYieldControl(pads: readonly GamepadSnapshot[], control: string): boolean {
    for (let p = 0; p < pads.length; p++) {
      const pad = pads[p]!;
      for (let i = 0; i < this.padEntries.length; i++) {
        const [name, btn] = this.padEntries[i]!;
        if (
          name === control &&
          pad.buttons[btn]?.pressed &&
          !this.ui.input.shortcutConsumed(pad.index, btn) &&
          this.gamepadShortcut(btn, "yield")
        ) {
          return true;
        }
      }
      for (let i = 0; i < PAD_DIRECTIONS.length; i++) {
        const [btn, dir] = PAD_DIRECTIONS[i]!;
        if (
          dir === control &&
          pad.buttons[btn]?.pressed &&
          !this.ui.input.shortcutConsumed(pad.index, btn) &&
          this.gamepadShortcut(btn, "yield")
        ) {
          return true;
        }
      }
    }
    return false;
  }

  private pollPadControl(
    pad: GamepadSnapshot,
    control: string,
    index: number,
    held: Set<string>,
  ): void {
    if (!pad.buttons[index]?.pressed || this.ui.input.shortcutConsumed(pad.index, index)) return;
    held.add(control);
    // The press that opened a menu does nothing in it.
    if (this.ui.input.gameHas(pad.index, index)) this.padHeld.add(control);
  }

  private pollStickDirection(direction: Direction, value: number, held: Set<string>): void {
    const threshold = this.padHeld.has(direction) ? STICK_OFF : STICK_ON;
    if (value > threshold) held.add(direction);
  }

  private pollPads(pads: readonly GamepadSnapshot[], dt: number, state: FocusState): void {
    if (pads.length === 0 && this.padHeld.size === 0) return;
    const scope = this.scope;
    const held = this.padHeldScratch;
    held.clear();
    for (let p = 0; p < pads.length; p++) {
      const pad = pads[p]!;
      for (let i = 0; i < this.padEntries.length; i++) {
        const entry = this.padEntries[i]!;
        this.pollPadControl(pad, entry[0], entry[1], held);
      }
      for (let i = 0; i < PAD_DIRECTIONS.length; i++) {
        const entry = PAD_DIRECTIONS[i]!;
        this.pollPadControl(pad, entry[1], entry[0], held);
      }
      const x = pad.axes[0] ?? 0;
      const y = pad.axes[1] ?? 0;
      const scrollY = pad.axes[3] ?? 0;
      if (Math.abs(x) > Math.abs(y)) {
        this.pollStickDirection(x > 0 ? "right" : "left", Math.abs(x), held);
      } else {
        this.pollStickDirection(y > 0 ? "down" : "up", Math.abs(y), held);
      }
      if (this.active && Math.abs(scrollY) > STICK_OFF) {
        if (this.ui.inputDevice.peek() !== "gamepad") this.ui.inputDevice.set("gamepad");
        this.scrollBy(scrollY * STICK_SCROLL_SPEED * dt);
      }
    }
    const before = this.padHeld;
    this.padHeld = held;
    this.padHeldScratch = before;
    if (held.size > 0 && this.ui.inputDevice.peek() !== "gamepad") {
      this.ui.inputDevice.set("gamepad");
    }
    if (before.size > 0) {
      for (const control of before) {
        if (held.has(control)) continue;
        if (this.repeat?.source === `pad:${control}`) this.repeat = undefined;
        if (control === "confirm") batch(() => this.endConfirm());
      }
    }
    if (!this.active || this.ui.keysHeld || held.size === 0) return;
    for (const control of held) {
      // One pad sample belongs to the scope that received it, including release callbacks.
      if (this.scope !== scope) return;
      if (before.has(control)) continue;
      if (state === "waiting" && (control === "confirm" || control === "hold")) continue;
      batch(() => {
        if (control === "confirm") {
          if (!this.startConfirm()) this.tryYieldControl(pads, control);
        } else if (control === "back") {
          if (!this.back()) this.tryYieldControl(pads, control);
        } else if (control === "hold") {
          if (!this.longPress()) this.tryYieldControl(pads, control);
        } else if (control === "previous") {
          if (!this.shoulder(-1)) this.tryYieldControl(pads, control);
        } else if (control === "next") {
          if (!this.shoulder(1)) this.tryYieldControl(pads, control);
        } else if (
          this.tryMove(control as Direction, state) ||
          !this.tryYieldControl(pads, control)
        ) {
          this.repeat = {
            direction: control as Direction,
            source: `pad:${control}`,
            wait: REPEAT_DELAY,
          };
        }
      });
    }
  }

  private scrollBy(dy: number): void {
    for (let n: UiNode | null = this.focused ?? null; n; n = n.parent) {
      if (n.scroller?.by(0, dy)) return;
    }
    if (this.focused) return;
    for (const node of this.present()) if (node.scroller?.by(0, dy)) return;
  }
}
