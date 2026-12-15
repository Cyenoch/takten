import {
  Emitter,
  type GamepadSnapshot,
  type MotionOptions,
  type PlatformInput,
  type Rumble,
  type RawInputEvent,
  type Unsubscribe,
  type Viewport,
} from "@takten/platform";

import { PAD_DIRECTIONS } from "./focus";
import type { Ui } from "./ui";

type KeyDown = Extract<RawInputEvent, { readonly code: string }>;

/** Like a stick they count as soon as the menu is gone. */
const CROSS = new Set(PAD_DIRECTIONS.map(([button]) => button));

const VIRTUAL_PREFIX = "Ui:";

/**
 * The control that on-screen buttons press: bind it next to the physical ones, then `action="jump"` on a
 * `Button` drives the same action.
 *
 *     jump: button({ keys: ["Space", uiKey("jump")], gamepadButtons: [0] })
 */
export const uiKey = (action: string): string => VIRTUAL_PREFIX + action;

/**
 * The devices as the game may see them: without what the interface used, plus what its buttons press.
 * Everything still goes through `inputPlugin`, so presses are sampled per step, recorded and replayed.
 */
export class InputRouter implements PlatformInput {
  private readonly events = new Emitter<RawInputEvent>();
  /** Held keys that the game knows of. */
  private readonly passedKeys = new Set<string>();
  /** Held keys that it gets when the interface lets go of the keyboard. */
  private readonly waiting = new Map<string, KeyDown>();
  /** How many on-screen buttons hold each action. */
  private readonly actions = new Map<string, number>();
  /** Buttons that were held when a menu closed; the game sees them once they were let go. */
  private readonly masked = new Set<string>();
  /** Held buttons that the game has seen. */
  private readonly seen = new Set<string>();
  private heldButtons = new Set<string>();
  private heldButtonsScratch = new Set<string>();
  private heldAxes = new Map<number, number>();
  private heldAxesScratch = new Map<number, number>();
  /** Shortcut presses stay consumed until released, even if they close their scope. */
  private readonly consumedButtons = new Set<string>();
  private pointerLast = false;
  private ui: Ui | undefined;

  /** `devices`: what they do, with what the interface took. `inputPlugin` tells from it which one is in use. */
  constructor(readonly devices: PlatformInput) {}

  attach(ui: Ui): void {
    if (this.ui)
      throw new Error("[ui] this uiPlugin is already part of an App; create another one");
    this.ui = ui;
    this.pointerLast = this.devices.touchPrimary ?? false;
    const stop = this.devices.onEvent((event) => this.route(event, ui));
    ui.onDispose(() => {
      stop();
      this.ui = undefined;
    });
  }

  readonly onEvent = (listener: (event: RawInputEvent) => void): Unsubscribe =>
    this.events.on(listener);

  getViewport(): Viewport {
    return this.devices.getViewport();
  }

  rumble(index: number, effect: Rumble): void {
    this.devices.rumble(index, effect);
  }

  getKeyNames(): ReturnType<PlatformInput["getKeyNames"]> {
    return this.devices.getKeyNames();
  }

  capturePointer(): ReturnType<PlatformInput["capturePointer"]> {
    return this.devices.capturePointer();
  }

  releasePointer(): void {
    this.devices.releasePointer();
  }

  startMotion(options?: MotionOptions): ReturnType<PlatformInput["startMotion"]> {
    return this.devices.startMotion(options);
  }

  stopMotion(): void {
    this.devices.stopMotion();
  }

  /** For the interface itself. */
  allGamepads(): readonly GamepadSnapshot[] {
    return this.devices.getGamepads();
  }

  /** @internal Mouse and pen share keyboard prompts. Focus entry needs the actual input mode. */
  get navigationActive(): boolean {
    return !this.pointerLast;
  }

  private gamepadUsed(ui: Ui, pad: GamepadSnapshot): void {
    this.pointerLast = false;
    ui.pointer.keysUsed();
    if (ui.focus.scopeCount === 0 && !ui.keysHeld) ui.attachedMultiFocus?.gamepadUsed(pad);
  }

  /** @internal Before simulation steps sample routed input. */
  pollShortcuts(ui: Ui): readonly GamepadSnapshot[] {
    const pads = this.allGamepads();
    const held = this.heldButtonsScratch;
    const axes = this.heldAxesScratch;
    held.clear();
    axes.clear();
    for (const pad of pads) {
      let used = false;
      for (let i = 0; i < pad.buttons.length; i++) {
        if (!pad.buttons[i]?.pressed) continue;
        const key = `${pad.index}:${i}`;
        held.add(key);
        if (this.heldButtons.has(key)) continue;
        if (!used) this.gamepadUsed(ui, pad);
        used = true;
        if (this.gameHas(pad.index, i)) continue;
        const isNav =
          ui.focus.scopeCount > 0 || ui.keysHeld
            ? ui.focus.isPadNavButton(i)
            : (ui.attachedMultiFocus?.isPadNavButton(pad, i) ?? false);
        const phase = isNav ? "takeover" : "all";
        const consumed =
          ui.focus.scopeCount > 0 || ui.keysHeld
            ? ui.focus.gamepadShortcut(i, phase)
            : ui.attachedMultiFocus?.gamepadShortcut(pad, i, phase);
        if (consumed) {
          this.consumedButtons.add(key);
          ui.inputDevice.set("gamepad");
        }
      }
      const before = this.heldAxes.get(pad.index) ?? 0;
      let active = 0;
      // UI navigation uses the two standard sticks. Ignore extra host axes.
      for (let i = 0; i < 4; i++) {
        const value = pad.axes[i] ?? 0;
        const direction = value < 0 ? 1 : 2;
        const bit = direction << (2 * i);
        if (Math.abs(value) > (before & bit ? 0.35 : 0.6)) active |= bit;
      }
      if (active) axes.set(pad.index, active);
      if (!used && (active & ~before) !== 0) this.gamepadUsed(ui, pad);
    }
    this.heldButtonsScratch = this.heldButtons;
    this.heldButtons = held;
    this.heldAxesScratch = this.heldAxes;
    this.heldAxes = axes;
    for (const key of this.consumedButtons) if (!held.has(key)) this.consumedButtons.delete(key);
    return pads;
  }

  /** @internal */
  shortcutConsumed(gamepad: number, button: number): boolean {
    return this.consumedButtons.has(`${gamepad}:${button}`);
  }

  getGamepads(): readonly GamepadSnapshot[] {
    const pads = this.devices.getGamepads();
    const globalActive = this.ui?.focus.active ?? false;
    const multi = this.ui?.attachedMultiFocus;
    return pads.map((pad) => {
      const active = globalActive || (multi?.isGamepadActive(pad) ?? false);
      return {
        ...pad,
        axes: active ? pad.axes.map(() => 0) : pad.axes,
        buttons: pad.buttons.map((button, i) => {
          const key = `${pad.index}:${i}`;
          if (button.pressed && this.consumedButtons.has(key)) return { pressed: false, value: 0 };
          if (!button.pressed) this.seen.delete(key);
          else if (!active && !this.masked.has(key)) this.seen.add(key);
          if (active && CROSS.has(i)) return { pressed: false, value: 0 };
          if (active && button.pressed) this.masked.add(key);
          else if (!button.pressed) this.masked.delete(key);
          return this.masked.has(key) ? { pressed: false, value: 0 } : button;
        }),
      };
    });
  }

  /** @internal */
  gameHas(gamepad: number, button: number): boolean {
    return this.seen.has(`${gamepad}:${button}`);
  }

  press(action: string): void {
    const count = this.actions.get(action) ?? 0;
    this.actions.set(action, count + 1);
    if (count === 0) this.events.emit({ type: "keydown", code: uiKey(action) });
  }

  release(action: string): void {
    const count = (this.actions.get(action) ?? 0) - 1;
    if (count > 0) this.actions.set(action, count);
    else if (this.actions.delete(action)) {
      this.events.emit({ type: "keyup", code: uiKey(action) });
    }
  }

  /**
   * @internal Once per frame. What the game knew as held when a menu opened ends, and counts again only after it was
   * released: it can be the key that opened the menu.
   */
  handOver(): void {
    const { focus, attachedMultiFocus: multi } = this.ui as Ui;
    if (focus.exclusive || (multi?.exclusive ?? false)) {
      for (const code of this.passedKeys) this.events.emit({ type: "keyup", code });
      this.passedKeys.clear();
    } else if (!focus.active) {
      for (const [code, event] of this.waiting) {
        if (multi?.holdsKey(code)) continue;
        this.waiting.delete(code);
        this.passedKeys.add(code);
        this.events.emit(event);
      }
    }
  }

  private route(event: RawInputEvent, ui: Ui): void {
    const multi = ui.attachedMultiFocus;
    switch (event.type) {
      case "keydown": {
        this.pointerLast = false;
        ui.inputDevice.set("keyboard");
        ui.pointer.keysUsed();
        if (ui.focus.keyShortcut(event.code, event.key, undefined, "takeover")) return;
        let owner = ui.focus.keydown(event.code, event.key);
        if (owner === "game" && multi) owner = multi.keydown(event);
        if (owner === "later") this.waiting.set(event.code, event);
        if (owner !== "game") return;
        this.passedKeys.add(event.code);
        break;
      }
      case "keyup":
        ui.inputDevice.set("keyboard");
        ui.focus.keyup(event.code);
        multi?.keyup(event.code);
        this.waiting.delete(event.code);
        // The game never saw it go down.
        if (!this.passedKeys.delete(event.code)) return;
        break;
      case "blur":
        ui.pointer.cancelAll();
        ui.focus.cancel();
        multi?.cancel();
        this.passedKeys.clear();
        this.waiting.clear();
        break;
      case "wheel": {
        ui.inputDevice.set("keyboard");
        const { scale } = ui.viewport.peek();
        const { x, y, dx, dy } = event;
        if (ui.scrollAt(x / scale, y / scale, dx / scale, dy / scale)) return;
        break;
      }
      case "pointerdown":
      case "pointermove":
      case "pointerup":
      case "pointercancel":
        if (event.type === "pointerdown") {
          this.pointerLast = true;
          ui.inputDevice.set(event.pointerType === "touch" ? "touch" : "keyboard");
        }
        if (ui.pointer.handle(event)) return;
    }
    this.events.emit(event);
  }
}
