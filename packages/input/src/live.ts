import type { App } from "@takten/core";
import type {
  GamepadSnapshot,
  PlatformInput,
  PointerInputEvent,
  RawInputEvent,
  Rumble,
} from "@takten/platform";
import { Context } from "effect";

import type { ActionDefs, Actions } from "./actions";
import { readInputBlock, type InputReader } from "./reader";
import { holdInput } from "./hold";
import type { Bindings } from "./bindings";
import { bindingDevice, isKeyboardZoneKey, toBinding, type DeviceId } from "./controls";
import type { JoystickState } from "./joystick";
import { padFamily, type PadFamily } from "./names";
import { PlayerInput, type ToWorld } from "./player";
import {
  anchorPoint,
  placeOn,
  shapeOf,
  type ControlShape,
  type JoystickDef,
  type VirtualButtonDef,
} from "./touch";

/** The kind of device a player used last, for showing the right prompts. */
export type ActiveDevice =
  | { readonly kind: "keyboardMouse" }
  | { readonly kind: "touch" }
  | { readonly kind: "gamepad"; readonly index: number; readonly family: PadFamily };

/** What a UI needs to draw an on-screen button. Canvas CSS px; (x, y) is the centre, `radius` that of the corners. */
export interface VirtualButtonState extends ControlShape {
  readonly x: number;
  readonly y: number;
  readonly opacity: number;
  readonly pressed: boolean;
}

export type VirtualControl =
  | { readonly kind: "button"; readonly action: string; readonly def: VirtualButtonDef }
  | { readonly kind: "stick"; readonly action: string; readonly def: JoystickDef };

/** The players' devices as they are right now. For presentation and menus only; systems use `readInput`. */
export interface LiveInput {
  /** Borrowed until the next preview of this seat. Reads routed input after polling. */
  preview<D extends ActionDefs, C extends string>(
    actions: Actions<D, C>,
    player: number,
  ): Omit<InputReader<D, C>, "consume" | "buffered" | "combo">;
  /** Changes when an input source is cancelled, reassigned or detached. */
  cancellationGeneration(player: number): number;
  /** A network stepper can reserve older steps for the last available intent. */
  deferUntil(step: number): void;
  /** Current state of a virtual stick, for drawing it. */
  joystick(def: JoystickDef, player?: number): JoystickState;
  virtualButton(def: VirtualButtonDef, player?: number): VirtualButtonState;
  /** Every on-screen control with its action, so that one component can draw them all. */
  readonly virtualControls: readonly VirtualControl[];
  /**
   * Moves the on-screen control of an action for a player, e.g. while it is dragged on a settings page, as close to
   * the position as the screen allows. Size, opacity and saving: `Bindings.setTouchLayout`, `save`. A floating stick
   * has no place.
   */
  moveControl(action: string, x: number, y: number, player?: number): void;
  /** How the device is held now is level for the `tilt` of vectors from here on, e.g. when a run starts. */
  centerTilt(player?: number): void;
  /** Forgets taps that no step has seen yet, e.g. when a pause menu closes. */
  discardPending(): void;

  /**
   * Whether a button action is down in this frame, went down or went up since the frame before. Unlike what systems
   * read in a step, this follows the device while no step runs: a game that is held still hears the button that lets
   * it go on. Presentation only: frames differ from machine to machine, so nothing of the simulation may depend on it.
   * A press and release between two frames is both in the next one. Bindings to a trigger or a stick do not count.
   */
  isDown(action: string, player?: number): boolean;
  justPressed(action: string, player?: number): boolean;
  justReleased(action: string, player?: number): boolean;

  /** `playerBindings` is the same with the names of the actions checked. */
  bindings(player?: number): Bindings;
  /**
   * Which devices a player has. A device may belong to several, e.g. a keyboard shared by two players with different
   * bindings. At first a single player has all; of several, player 0 has keyboard, mouse and touch, and each player
   * the gamepad with the player's number and the devices that the player's `defaults` name.
   */
  assignDevices(player: number, devices: readonly DeviceId[] | "all"): void;
  /** Number of local player slots configured in `defineActions`. */
  readonly playerCount?: number;
  readonly gamepads: readonly { readonly index: number; readonly family: PadFamily }[];
  /** Undefined until the player has used one of the assigned devices, be it in a menu. */
  activeDevice(player?: number): ActiveDevice | undefined;
  /**
   * Shakes what the player used last: that gamepad, or the phone with `vibrate` of `inputPlugin`. Nothing happens with
   * keyboard and mouse. Call it from presentation, e.g. `app.onceEvent`, so that a rollback does not repeat it.
   */
  rumble(player: number, effect: Rumble): void;
  /** Returns a function that ends the subscription. */
  onActiveDevice(listener: (player: number, device: ActiveDevice) => void): () => void;

  /**
   * Samples a local player into one block of your own instead of the Arena, for netcode that delays and sends input.
   * `block` still holds the input of `step - 1`. Turn the step hook `input.sample` off meanwhile.
   */
  samplePlayer(player: number, step: number, block: Uint8Array): void;
}
export const LiveInput = Context.Service<LiveInput>("@takten/input/LiveInput");

/** How far the mouse must move, in CSS px, to count as used: it trembles when the table is bumped. */
const MOUSE_WAKE = 12;

function firstDevices({ defaults }: Actions, player: number): readonly DeviceId[] {
  const pad: DeviceId = `pad:${player}`;
  if (player === 0) return ["keyboard", "mouse", "touch", pad];
  const named = Object.values(defaults[player] ?? {}).flatMap((list) =>
    (list ?? []).map((text) => bindingDevice(toBinding(text))),
  );
  return [pad, ...(["keyboard", "mouse"] as const).filter((device) => named.includes(device))];
}

/** Passes device events on to the players who have the device. */
export class Sampler implements LiveInput {
  readonly virtualControls: readonly VirtualControl[];
  private readonly players: readonly PlayerInput[];
  private eligible = 0;
  private readonly cancelled: Uint32Array;
  private readonly previews;
  private readonly active: (ActiveDevice | undefined)[];
  private readonly listeners = new Set<(player: number, device: ActiveDevice) => void>();
  private readonly watchers = new Set<(event: RawInputEvent) => void>();
  private readonly pressedPads = new Set<number>();
  private readonly detached = new Set<number>();
  private connectedPads: readonly GamepadSnapshot[] = [];
  /** Where the mouse is, and how far that is from where it last counted as used. */
  private readonly mouse = { x: NaN, y: NaN, fromX: 0, fromY: 0 };
  /** Tracks the last pointer event delivered through routed `platformInput` to detect UI capture. */
  private lastRoutedPointer: RawInputEvent | undefined;

  constructor(
    private readonly actions: Actions,
    private readonly platform: PlatformInput,
    private readonly vibrate: ((effect: Rumble) => void) | undefined,
    /** Shows which device is in use; may see more than `platform`. */
    private readonly devices: PlatformInput,
    toWorld: ToWorld,
    readonly syncBoundary: () => void,
    private readonly app: App,
  ) {
    this.players = Array.from({ length: actions.players }, (_, i) => {
      const own = actions.players === 1 ? "all" : firstDevices(actions, i);
      return new PlayerInput(actions, platform, own, i, toWorld);
    });
    this.cancelled = new Uint32Array(actions.players);
    this.previews = this.players.map((_, index) => {
      const bytes = new Uint8Array(actions.layout.stride);
      const start = index * bytes.length;
      const previous = app.world
        .readRawResource(actions.resource)
        .subarray(start, start + bytes.length);
      return { bytes, previous, reader: readInputBlock(actions, bytes) };
    });
    this.active = this.players.map(() => undefined);
    this.virtualControls = Object.entries(actions.defs).flatMap(
      ([action, def]): VirtualControl[] =>
        def.kind === "button" && def.touch
          ? [{ kind: "button", action, def: def.touch }]
          : def.kind === "vector" && def.joystick
            ? [{ kind: "stick", action, def: def.joystick }]
            : [],
    );
  }

  joystick(def: JoystickDef, player = 0): JoystickState {
    const stick = this.player(player).sticks.get(def);
    if (!stick) throw new Error("[input] this joystick is not bound to any vector action");
    return stick.state(this.platform.getViewport());
  }

  virtualButton(def: VirtualButtonDef, player = 0): VirtualButtonState {
    const found = this.player(player).buttons.find((b) => b.def === def);
    if (!found) throw new Error("[input] this virtual button is not bound to any button action");
    const owner = this.player(player);
    const { opacity } = owner.bindings.touchLayout(found.action);
    const place = owner.placeButton(found, this.platform.getViewport());
    return { ...place, opacity, pressed: found.fingers.size > 0 };
  }

  moveControl(action: string, x: number, y: number, player = 0): void {
    const { bindings } = this.player(player);
    const { scale } = bindings.touchLayout(action);
    const control = this.virtualControls.find((c) => c.action === action) as VirtualControl;
    const place = control.kind === "button" ? control.def : control.def.place;
    if (!place) throw new Error(`[input] the stick of "${action}" is floating, it has no place`);
    const surface = this.platform.getViewport();
    const from = anchorPoint(surface, place);
    const wanted = { anchor: place.anchor, offset: { x: x - from.x, y: y - from.y } };
    const at = placeOn(surface, wanted, shapeOf(control.def, scale));
    bindings.setTouchLayout(action, { offset: { x: at.x - from.x, y: at.y - from.y } });
  }

  centerTilt(player = 0): void {
    this.player(player).tilt.center();
  }

  clearAim(): void {
    for (const player of this.players) player.clearAim();
  }

  discardPending(): void {
    for (const player of this.players) player.discardPending();
  }

  bindings(player = 0): Bindings {
    return this.player(player).bindings;
  }

  assignDevices(player: number, devices: readonly DeviceId[] | "all"): void {
    const owner = this.player(player);
    owner.assign(devices);
    this.cancelled[player]!++;
    const last = this.active[player];
    const kept =
      last?.kind === "gamepad"
        ? owner.has(`pad:${last.index}`)
        : last?.kind === "touch"
          ? owner.has("touch")
          : owner.has("keyboard") ||
            owner.has("keyboard:wasd") ||
            owner.has("keyboard:arrows") ||
            owner.has("mouse");
    if (!kept) this.active[player] = undefined;
    // A button that is still down, e.g. the one to join with, counts for the new player.
    this.pressedPads.clear();
  }

  get playerCount(): number {
    return this.players.length;
  }

  get gamepads(): readonly { readonly index: number; readonly family: PadFamily }[] {
    return this.platform.getGamepads().map(({ index, id }) => ({ index, family: padFamily(id) }));
  }

  activeDevice(player = 0): ActiveDevice | undefined {
    this.player(player);
    return this.active[player];
  }

  onActiveDevice(listener: (player: number, device: ActiveDevice) => void): () => void {
    const entry = (player: number, device: ActiveDevice) => listener(player, device);
    this.listeners.add(entry);
    return () => this.listeners.delete(entry);
  }

  rumble(player: number, effect: Rumble): void {
    const device = this.activeDevice(player);
    if (device?.kind === "gamepad") this.platform.rumble(device.index, effect);
    else if (device?.kind === "touch") this.vibrate?.(effect);
  }

  /** For `monitorInput`. */
  watch(listener: (event: RawInputEvent) => void): () => void {
    this.watchers.add(listener);
    return () => this.watchers.delete(listener);
  }

  triggers(action: string, player: number): readonly string[] {
    return this.player(player).triggers(action);
  }

  handle(e: RawInputEvent): void {
    for (const watcher of this.watchers) watcher(e);
    switch (e.type) {
      case "keydown":
      case "keyup": {
        const down = e.type === "keydown";
        for (const player of this.players) {
          if (player.has("keyboard")) {
            player.setControl("keyboard", `key:${e.code}`, down);
          } else {
            if (player.has("keyboard:wasd") && isKeyboardZoneKey("keyboard:wasd", e.code)) {
              player.setControl("keyboard:wasd", `key:${e.code}`, down);
            }
            if (player.has("keyboard:arrows") && isKeyboardZoneKey("keyboard:arrows", e.code)) {
              player.setControl("keyboard:arrows", `key:${e.code}`, down);
            }
          }
        }
        return;
      }
      case "blur":
        for (let i = 0; i < this.players.length; i++) {
          this.cancelled[i]!++;
          this.players[i]!.blur();
        }
        return;
      case "wheel":
        for (const player of this.players) if (player.has("mouse")) player.handleWheel(e.dx, e.dy);
        return;
      case "zoom":
        for (const player of this.players) if (player.has("mouse")) player.handleZoom(e);
        return;
      case "motion":
        for (const player of this.players) if (player.has("touch")) player.handleMotion(e);
        return;
      case "pointerdown":
      case "pointermove":
      case "pointerup":
      case "pointercancel": {
        this.lastRoutedPointer = e;
        const device = e.pointerType === "touch" ? "touch" : "mouse";
        for (let i = 0; i < this.players.length; i++) {
          const player = this.players[i]!;
          if (!player.has(device)) continue;
          if (e.type === "pointercancel") this.cancelled[i]!++;
          player.handlePointer(e);
        }
      }
    }
  }

  /** Sees the events of `devices`, before `handle` sees those of `platform`. */
  detect(e: RawInputEvent): void {
    switch (e.type) {
      case "keydown":
        // Codes such as "Ui:jump" come from on-screen buttons, whatever device pressed them.
        if (!e.code.includes(":")) {
          this.use("keyboard", { kind: "keyboardMouse" });
          if (isKeyboardZoneKey("keyboard:wasd", e.code)) {
            this.use("keyboard:wasd", { kind: "keyboardMouse" });
          }
          if (isKeyboardZoneKey("keyboard:arrows", e.code)) {
            this.use("keyboard:arrows", { kind: "keyboardMouse" });
          }
        }
        return;
      case "wheel":
      case "zoom":
        this.use("mouse", { kind: "keyboardMouse" });
        return;
      case "pointerdown":
      case "pointermove":
      case "pointerup":
      case "pointercancel": {
        if (e.pointerType === "touch") this.use("touch", { kind: "touch" });
        else if (this.mouseUsed(e)) this.use("mouse", { kind: "keyboardMouse" });
        // When a UI router sits in front of `platform`, a pointer event that did not reach `handle` was captured by UI.
        if (this.devices !== this.platform && this.lastRoutedPointer !== e) {
          const device = e.pointerType === "touch" ? "touch" : "mouse";
          for (const player of this.players) {
            if (player.has(device)) player.markPointerCaptured(e);
          }
        }
      }
    }
  }

  isDown(action: string, player = 0): boolean {
    return this.player(player).frameEdge(action).down;
  }

  justPressed(action: string, player = 0): boolean {
    return this.player(player).frameEdge(action).pressed;
  }

  justReleased(action: string, player = 0): boolean {
    return this.player(player).frameEdge(action).released;
  }

  /** Once a frame, before anything reads what the buttons did in it. */
  frame(): void {
    this.poll();
    for (const player of this.players) player.beginFrame();
  }

  /** Also called every frame, so that the active device changes while the game is paused. */
  poll(): void {
    const enabled = this.platform.isEnabled?.() !== false;
    const pads = enabled ? this.platform.getGamepads() : [];
    const connected =
      !enabled || this.devices === this.platform ? pads : this.devices.getGamepads();
    for (const before of this.connectedPads) {
      let stillConnected = false;
      for (const pad of connected) {
        if (pad.index === before.index && pad.id === before.id) {
          stillConnected = true;
          break;
        }
      }
      if (stillConnected) continue;
      this.pressedPads.delete(before.index);
      this.detached.add(before.index);
      for (let i = 0; i < this.active.length; i++) {
        if (this.players[i]!.has(`pad:${before.index}`)) this.cancelled[i]!++;
        const device = this.active[i];
        if (device?.kind === "gamepad" && device.index === before.index) this.active[i] = undefined;
      }
    }
    this.connectedPads = connected;
    for (const pad of connected) {
      if (this.detached.delete(pad.index)) {
        for (let i = 0; i < this.players.length; i++)
          if (this.players[i]!.has(`pad:${pad.index}`)) this.cancelled[i]!++;
      }
      const used = pad.buttons.some((b) => b.pressed) || pad.axes.some((v) => Math.abs(v) > 0.5);
      if (used && !this.pressedPads.has(pad.index)) {
        const { index } = pad;
        this.use(`pad:${index}`, { kind: "gamepad", index, family: padFamily(pad.id) });
      }
      if (used) this.pressedPads.add(pad.index);
      else this.pressedPads.delete(pad.index);
    }
    for (const player of this.players) {
      player.setPads(pads.filter((pad) => player.has(`pad:${pad.index}`)));
    }
  }

  preview<D extends ActionDefs, C extends string>(actions: Actions<D, C>, player: number) {
    if (actions !== this.actions)
      throw new Error("[input] preview requires the registered actions");
    this.syncBoundary();
    const seat = this.player(player);
    const { bytes, previous, reader } = this.previews[player]!;
    bytes.set(previous);
    if (this.app.executionPhase === "playing" && this.app.stepHookEnabled("input.sample"))
      seat.sample(bytes, this.app.stepIndex, false);
    return reader;
  }

  cancellationGeneration(player: number) {
    this.player(player);
    return this.cancelled[player]!;
  }

  deferUntil(step: number) {
    this.eligible = step;
  }

  /** Writes the input of step `step` of every player. */
  sample(bytes: Uint8Array, step: number): void {
    if (step < this.eligible) {
      holdInput(this.actions, bytes, bytes);
      return;
    }
    this.poll();
    const { stride } = this.actions.layout;
    this.players.forEach((player, i) =>
      player.sample(bytes.subarray(i * stride, (i + 1) * stride), step),
    );
  }

  samplePlayer(player: number, step: number, block: Uint8Array): void {
    const { stride } = this.actions.layout;
    if (block.length !== stride) {
      throw new RangeError(
        `[input] samplePlayer: the block has ${block.length} bytes, not ${stride}`,
      );
    }
    this.poll();
    this.player(player).sample(block, step);
  }

  private player(index: number): PlayerInput {
    const player = this.players[index];
    if (!player) {
      throw new RangeError(`[input] there is no player ${index}, only ${this.players.length}`);
    }
    return player;
  }

  private mouseUsed(e: PointerInputEvent): boolean {
    const { mouse } = this;
    // While the mouse is captured, only `dx` and `dy` change.
    mouse.fromX += e.dx ?? (Number.isNaN(mouse.x) ? 0 : e.x - mouse.x);
    mouse.fromY += e.dy ?? (Number.isNaN(mouse.y) ? 0 : e.y - mouse.y);
    mouse.x = e.x;
    mouse.y = e.y;
    const moved = Math.abs(mouse.fromX) + Math.abs(mouse.fromY) > MOUSE_WAKE;
    if (moved) mouse.fromX = mouse.fromY = 0;
    return moved || e.buttons !== 0;
  }

  private use(id: DeviceId, device: ActiveDevice): void {
    this.players.forEach((player, i) => {
      if (!player.has(id)) return;
      const before = this.active[i];
      const same =
        before?.kind === device.kind &&
        (before.kind !== "gamepad" || device.kind !== "gamepad" || before.index === device.index);
      if (same) return;
      this.active[i] = device;
      for (const listener of this.listeners) listener(i, device);
    });
  }
}

/** The bindings of a local player, for a settings page. */
export function playerBindings<D extends ActionDefs>(
  app: App,
  _actions: Actions<D>,
  player = 0,
): Bindings<D> {
  return app.get(LiveInput).bindings(player) as unknown as Bindings<D>;
}
