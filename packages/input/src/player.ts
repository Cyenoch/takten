import { v2 } from "@takten/math";
import type {
  GamepadSnapshot,
  MotionEvent,
  PlatformInput,
  PointerInputEvent,
  ZoomEvent,
} from "@takten/platform";

import type { ActionDefs, Actions, DeltaDef } from "./actions";
import { Bindings } from "./bindings";
import { axisIndex, controlsOf, stickAxes, type Control, type DeviceId } from "./controls";
import { GestureRecognizer, type GestureDef, type GestureSample } from "./gestures";
import { Joystick } from "./joystick";
import {
  getBit,
  GESTURE_SCALE,
  OFFSET,
  PIXEL_SCALE,
  POINTER3D_TAG,
  POINTER_BUTTONS,
  setBit,
  STRENGTH_SCALE,
  VALUE_SCALE,
  viewOf,
} from "./layout";
import type { Pointer3DSample } from "./reader";
import { applyTuning, clampLength, ZERO, type Vec } from "./stick";
import {
  isInside,
  placeOn,
  shapeOf,
  type ControlShape,
  type JoystickDef,
  type Surface,
  type VirtualButtonDef,
} from "./touch";
import { Tilt } from "./tilt";
import { WheelNotches } from "./wheel";

/** Something that is pressed or not: a button action or one direction of an axis or vector. */
interface Switch {
  /** How many bindings and on-screen buttons hold it. */
  held: number;
  /** Since the last sample. */
  downs: number;
  wentUp: boolean;
  /** The same since the last frame, for what is read where no step runs. */
  frameDowns: number;
  frameUp: boolean;
  /** As of the last frame. */
  frame: FrameEdge;
}

/** A button action in a frame: whether it is down, and whether it went down or up since the frame before. */
export interface FrameEdge {
  down: boolean;
  pressed: boolean;
  released: boolean;
}

interface Binding {
  readonly text: string;
  readonly slot: string;
  readonly controls: readonly Control[];
  readonly trigger: Control;
  readonly target: Switch;
}

export interface OnScreenButton {
  readonly action: string;
  readonly def: VirtualButtonDef;
  readonly target: Switch;
  readonly fingers: Set<number>;
}

/** Where a button is for this player, in canvas CSS px. */
export interface PlacedButton extends ControlShape {
  readonly x: number;
  readonly y: number;
}

interface SamplePlan {
  /** `presses` is the offset of the number of presses, or -1 for a button of the pointer. */
  readonly switches: readonly {
    readonly s: Switch;
    readonly bit: number;
    readonly presses: number;
  }[];
  readonly strengths: readonly { readonly name: string; readonly offset: number }[];
  readonly values: readonly {
    readonly name: string;
    readonly offset: number;
    readonly isVector: boolean;
  }[];
  readonly gestures: readonly {
    readonly offset: number;
    readonly bit: number;
    readonly def: GestureDef;
    readonly recognizer: GestureRecognizer;
  }[];
  /** `pending`: px since the last sample, and what was carried over. */
  readonly deltas: readonly {
    readonly offset: number;
    readonly def: DeltaDef;
    readonly pending: { x: number; y: number };
  }[];
}

const toValue = (value: number) => Math.round(v2.clamp(value, -1, 1) * VALUE_SCALE);

const newSwitch = (): Switch => ({
  held: 0,
  downs: 0,
  wentUp: false,
  frameDowns: 0,
  frameUp: false,
  frame: { down: false, pressed: false, released: false },
});

/** An axis counts as pressed beyond the first value, until it is back below the second. */
const AXIS_PRESS = 0.5;
const AXIS_RELEASE = 0.4;

/** The names of the controls of a gamepad, so that polling makes no text. */
const PAD_CONTROLS: Control[] = [];
const PAD_DEVICES: DeviceId[] = [];
const padDevice = (i: number): DeviceId => (PAD_DEVICES[i] ??= `pad:${i}`);
const AXIS_CONTROLS: { readonly "-": Control; readonly "+": Control }[] = [];
const padControl = (i: number): Control => (PAD_CONTROLS[i] ??= `pad:${i}`);
const axisControls = (i: number) => (AXIS_CONTROLS[i] ??= { "-": `axis:${i}-`, "+": `axis:${i}+` });

/** Resolves planar and/or spatial world pointer coordinates from the routed logical canvas position. */
export type ToWorld = (
  x: number,
  y: number,
  player: number,
) => { readonly planar?: Vec; readonly spatial?: Pointer3DSample };

const f32Canonical = (v: number): number => {
  const rounded = Math.fround(v);
  return rounded === 0 ? 0 : rounded;
};

/** Writes a `Pointer3DSample` into a seat block with `-0` canonicalization and post-f32 validation. */
export function writePointer3DSample(
  block: Uint8Array,
  view: DataView,
  offset: number,
  mode: "ray" | "plane",
  sample: Pointer3DSample,
): void {
  const size = mode === "ray" ? 36 : 16;
  block.fill(0, offset, offset + size);
  switch (sample.kind) {
    case "absent":
      block[offset] = POINTER3D_TAG.absent;
      return;
    case "noView":
      block[offset] = POINTER3D_TAG.noView;
      return;
    case "outside":
      block[offset] = POINTER3D_TAG.outside;
      return;
    case "miss":
      block[offset] = POINTER3D_TAG.miss;
      return;
    case "ray": {
      if (mode !== "ray") {
        block[offset] = POINTER3D_TAG.miss;
        return;
      }
      const { origin, direction, near, far } = sample.ray;
      const ox = f32Canonical(origin.x);
      const oy = f32Canonical(origin.y);
      const oz = f32Canonical(origin.z);
      const dx = f32Canonical(direction.x);
      const dy = f32Canonical(direction.y);
      const dz = f32Canonical(direction.z);
      const n = f32Canonical(near);
      const f = f32Canonical(far);
      const lenSq = dx * dx + dy * dy + dz * dz;
      if (!(
        Number.isFinite(ox) &&
        Number.isFinite(oy) &&
        Number.isFinite(oz) &&
        Number.isFinite(dx) &&
        Number.isFinite(dy) &&
        Number.isFinite(dz) &&
        Number.isFinite(n) &&
        Number.isFinite(f) &&
        n >= 0 &&
        f > n &&
        Math.abs(lenSq - 1) <= 0.0001
      )) {
        block[offset] = POINTER3D_TAG.miss;
        return;
      }
      block[offset] = POINTER3D_TAG.ray;
      view.setFloat32(offset + 4, ox, true);
      view.setFloat32(offset + 8, oy, true);
      view.setFloat32(offset + 12, oz, true);
      view.setFloat32(offset + 16, dx, true);
      view.setFloat32(offset + 20, dy, true);
      view.setFloat32(offset + 24, dz, true);
      view.setFloat32(offset + 28, n, true);
      view.setFloat32(offset + 32, f, true);
      return;
    }
    case "point": {
      if (mode !== "plane") {
        block[offset] = POINTER3D_TAG.miss;
        return;
      }
      const px = f32Canonical(sample.position.x);
      const py = f32Canonical(sample.position.y);
      const pz = f32Canonical(sample.position.z);
      if (!(Number.isFinite(px) && Number.isFinite(py) && Number.isFinite(pz))) {
        block[offset] = POINTER3D_TAG.miss;
        return;
      }
      block[offset] = POINTER3D_TAG.point;
      view.setFloat32(offset + 4, px, true);
      view.setFloat32(offset + 8, py, true);
      view.setFloat32(offset + 12, pz, true);
      return;
    }
  }
}

/** One player's devices, turned into the bytes of one step. Lives outside the Arena. */
export class PlayerInput {
  readonly bindings: Bindings;
  readonly buttons: readonly OnScreenButton[];
  readonly sticks: ReadonlyMap<JoystickDef, Joystick>;
  private devices: ReadonlySet<DeviceId> | "all";

  /** Controls that are down, each with the devices it is down on. */
  private readonly down = new Map<Control, Set<DeviceId>>();
  /** Bindings that are held. */
  private readonly active = new Set<Binding>();
  /** Pressed since the last sample but one, for `triggers`. */
  private tapped: Binding[] = [];
  private lastTapped: readonly Binding[] = [];
  private byTrigger = new Map<Control, Binding[]>();
  private readonly switches = new Map<string, Switch>();
  private readonly pointerSwitches = POINTER_BUTTONS.map(newSwitch);
  private readonly gestures = new Map<string, GestureRecognizer>();

  private pads: readonly GamepadSnapshot[] = [];
  /** What was pressed on each gamepad at the last poll, and a second set to fill at the next one. */
  private readonly padStates = new Map<DeviceId, { on: Set<Control>; spare: Set<Control> }>();
  private pointer: Vec = ZERO;
  private pointerSeen = false;
  /** True only when the routed pointer is active (not absent, cancelled, blurred, or captured by UI/touch controls). */
  private pointerSpatialActive = false;
  private pointerId: number | undefined;
  private pointerDevice: "mouse" | "touch" | undefined;
  private pointerButtons = 0;
  private lastStep = -1;
  private readonly wheel = new WheelNotches();
  readonly tilt = new Tilt();
  /** The layout as lists, because looping over a map creates an object per entry. */
  private readonly plan: SamplePlan;
  /** Held bits of the step before, reused. */
  private readonly wasHeld: Uint8Array;
  private readonly allSwitches: readonly Switch[];

  private readonly gesture: GestureSample = {
    held: false,
    began: false,
    ended: false,
    x: 0,
    y: 0,
    dx: 0,
    dy: 0,
    progress: 0,
  };

  constructor(
    private readonly actions: Actions,
    private readonly platform: PlatformInput,
    devices: readonly DeviceId[] | "all",
    private readonly player: number,
    private readonly toWorld: ToWorld,
  ) {
    this.devices = devices === "all" ? "all" : new Set(devices);
    this.bindings = new Bindings<ActionDefs>(actions, () => this.bindAll(), player);
    const buttons: OnScreenButton[] = [];
    const sticks = new Map<JoystickDef, Joystick>();
    for (const slot of this.bindings.slotNames) this.switches.set(slot, newSwitch());
    for (const [action, def] of Object.entries(actions.defs)) {
      if (def.kind === "button" && def.touch) {
        const target = this.switches.get(action) as Switch;
        buttons.push({ action, def: def.touch, target, fingers: new Set() });
      } else if (def.kind === "vector" && def.joystick && !sticks.has(def.joystick)) {
        const stick = new Joystick(def.joystick, () => this.bindings.touchLayout(action));
        sticks.set(def.joystick, stick);
      } else if (def.kind === "gesture") {
        this.gestures.set(action, new GestureRecognizer(def));
      }
    }
    this.buttons = buttons;
    this.sticks = sticks;
    const { bits, presses, strengths, values, gestures, deltas, bitBytes } = actions.layout;
    this.allSwitches = [...this.switches.values(), ...this.pointerSwitches];
    this.wasHeld = new Uint8Array(bitBytes);
    this.plan = {
      switches: [
        ...this.pointerSwitches.map((s, bit) => ({ s, bit, presses: -1 })),
        ...[...presses].map(([name, offset]) => ({
          s: this.switches.get(name) as Switch,
          bit: bits.get(name) as number,
          presses: offset,
        })),
      ],
      strengths: [...strengths].map(([name, offset]) => ({ name, offset })),
      values: [...values].map(([name, offset]) => ({
        name,
        offset,
        isVector: actions.defs[name]?.kind === "vector",
      })),
      gestures: [...gestures].map(([name, offset]) => ({
        offset,
        bit: bits.get(name) as number,
        def: actions.defs[name] as GestureDef,
        recognizer: this.gestures.get(name) as GestureRecognizer,
      })),
      deltas: [...deltas].map(([name, offset]) => {
        return { offset, def: actions.defs[name] as DeltaDef, pending: { x: 0, y: 0 } };
      }),
    };
    this.bindAll();
  }

  has(device: DeviceId): boolean {
    return this.devices === "all" || this.devices.has(device);
  }

  assign(devices: readonly DeviceId[] | "all"): void {
    this.devices = devices === "all" ? "all" : new Set(devices);
    for (const [control, on] of this.down) {
      for (const device of on) if (!this.has(device)) this.setControl(device, control, false);
    }
    if (!this.has("mouse")) this.releasePointers("mouse");
    if (!this.has("touch")) this.releasePointers("touch");
  }

  blur(): void {
    for (const [control, on] of this.down) {
      // Gamepads are polled, so they are never stuck.
      for (const device of on) {
        if (!device.startsWith("pad:")) this.setControl(device, control, false);
      }
    }
    this.releasePointers();
    if (this.platform.isEnabled?.() === false) {
      this.setPads([]);
      this.discardPending();
    }
  }

  clearAim(): void {
    this.pointerSpatialActive = false;
  }

  /** Forgets presses that no step has seen yet. */
  discardPending(): void {
    this.clearEdges();
    this.pointerSpatialActive = false;
    for (const gesture of this.gestures.values()) gesture.discard();
    for (const { pending } of this.plan.deltas) {
      pending.x = 0;
      pending.y = 0;
    }
  }

  /** Marks the pointer as captured by UI so spatial sampling emits `absent` until a fresh routed pointer arrives. */
  markPointerCaptured(event: PointerInputEvent): void {
    const device = event.pointerType === "touch" ? "touch" : "mouse";
    if (this.pointerDevice === device && this.pointerId === event.id)
      this.pointerSpatialActive = false;
  }

  setControl(device: DeviceId, control: Control, down: boolean): void {
    const on = this.down.get(control) ?? new Set();
    if (on.has(device) === down) return;
    if (down) {
      if (on.size === 0) this.down.set(control, on);
      on.add(device);
      if (on.size === 1) this.press(control);
      return;
    }
    on.delete(device);
    if (on.size > 0) return;
    this.down.delete(control);
    for (const binding of this.active) {
      if (!binding.controls.includes(control)) continue;
      this.active.delete(binding);
      this.hold(binding.target, -1);
    }
  }

  /** The gamepads this player has. Presses come first: changing buttons within a poll is no edge of the action. */
  setPads(pads: readonly GamepadSnapshot[]): void {
    this.pads = pads;
    for (const state of this.padStates.values()) {
      [state.on, state.spare] = [state.spare, state.on];
      state.on.clear();
    }
    for (const pad of pads) {
      const device = padDevice(pad.index);
      let state = this.padStates.get(device);
      if (!state) this.padStates.set(device, (state = { on: new Set(), spare: new Set() }));
      const { on } = state;
      for (let i = 0; i < pad.buttons.length; i++) {
        if (pad.buttons[i]?.pressed) on.add(padControl(i));
      }
      for (let i = 0; i < pad.axes.length; i++) {
        const value = pad.axes[i] as number;
        const names = axisControls(i);
        if (value > this.axisLimit(names["+"], device)) on.add(names["+"]);
        if (-value > this.axisLimit(names["-"], device)) on.add(names["-"]);
      }
      for (const control of on) this.setControl(device, control, true);
    }
    for (const [device, { on, spare: before }] of this.padStates) {
      for (const control of before) if (!on.has(control)) this.setControl(device, control, false);
    }
  }

  private axisLimit(control: Control, device: DeviceId): number {
    return this.down.get(control)?.has(device) ? AXIS_RELEASE : AXIS_PRESS;
  }

  handleWheel(dx: number, dy: number): void {
    this.moveDeltas("scroll", dx, dy);
    const notches = this.wheel.add(dy);
    const control: Control = notches < 0 ? "wheel:up" : "wheel:down";
    for (let i = 0; i < Math.abs(notches); i++) {
      this.setControl("mouse", control, true);
      this.setControl("mouse", control, false);
    }
  }

  handleZoom(e: ZoomEvent): void {
    for (const gesture of this.gestures.values()) gesture.zoom(e);
  }

  handleMotion({ gravity, rotation }: MotionEvent): void {
    this.tilt.handle(gravity);
    if (!rotation) return;
    for (const { def, pending } of this.plan.deltas) {
      // About the axis that points down, to the right is positive; about the one to the right, up is.
      pending.x += rotation.y * (def.gyro ?? 0);
      pending.y -= rotation.x * (def.gyro ?? 0);
    }
  }

  private moveDeltas(source: DeltaDef["source"], dx: number, dy: number): void {
    for (const { def, pending } of this.plan.deltas) {
      if (def.source !== source) continue;
      pending.x += dx;
      pending.y += dy;
    }
  }

  handlePointer(e: PointerInputEvent): void {
    this.moveDeltas("look", e.dx ?? 0, e.dy ?? 0);
    const size = this.platform.getViewport();
    if (this.handleButtons(e, size)) {
      this.markPointerCaptured(e);
      return;
    }
    const on = [...this.sticks].find(([, stick]) => stick.handle(e, size))?.[0];
    for (const gesture of this.gestures.values()) {
      if (gesture.on === on) gesture.handle(e, this.lastStep + 1);
    }
    if (on) {
      this.markPointerCaptured(e);
      return;
    }

    const device: "mouse" | "touch" = e.pointerType === "touch" ? "touch" : "mouse";
    // One pointer at a time: the first finger down, or the mouse. Others are ignored until it lets go.
    if (e.id !== this.pointerId || device !== this.pointerDevice) {
      const starts = e.type === "pointerdown" || (e.type === "pointermove" && e.buttons === 0);
      if (this.pointerButtons !== 0 || !starts) return;
      this.pointerId = e.id;
      this.pointerDevice = device;
    }
    // A cancelled touch reports no meaningful position.
    if (e.type === "pointercancel") {
      this.pointerSpatialActive = false;
    } else {
      this.pointer = { x: e.x, y: e.y };
      this.pointerSpatialActive = true;
    }
    this.pointerSeen = true;
    this.setPointerButtons(e.buttons, device);
    if (e.type === "pointercancel" || (e.type === "pointerup" && e.buttons === 0)) {
      this.pointerId = undefined;
      this.pointerDevice = undefined;
    }
  }

  /** Writes the input of step `step` into the player's block, which still holds the previous step's input. */
  sample(block: Uint8Array, step: number, consume = true): void {
    if (consume) this.lastStep = step;

    const { bitBytes } = this.actions.layout;
    const { wasHeld, plan } = this;
    wasHeld.set(block.subarray(OFFSET.bits, OFFSET.bits + bitBytes));
    block.fill(0);
    if (this.platform.isEnabled?.() === false) {
      if (consume) this.discardPending();
      return;
    }
    const view = viewOf(block);

    const { worldPointer, worldPointer3D, worldPointer3DMode } = this.actions.layout;
    // Sample routed unquantized logical coordinates before packing the independent planar pixel fields.
    if (worldPointer3D >= 0 && worldPointer3DMode !== "none") {
      if (!this.pointerSpatialActive) {
        block[worldPointer3D] = POINTER3D_TAG.absent;
      } else {
        const sampled = this.toWorld(this.pointer.x, this.pointer.y, this.player);
        if (worldPointer >= 0 && sampled.planar) {
          const px = f32Canonical(sampled.planar.x);
          const py = f32Canonical(sampled.planar.y);
          if (Number.isFinite(px) && Number.isFinite(py)) {
            view.setFloat32(worldPointer, px, true);
            view.setFloat32(worldPointer + 4, py, true);
          }
        }
        writePointer3DSample(
          block,
          view,
          worldPointer3D,
          worldPointer3DMode,
          sampled.spatial ?? { kind: "noView" },
        );
      }
    } else if (worldPointer >= 0 && this.pointerSeen) {
      const sampled = this.toWorld(this.pointer.x, this.pointer.y, this.player);
      if (sampled.planar) {
        view.setFloat32(worldPointer, f32Canonical(sampled.planar.x), true);
        view.setFloat32(worldPointer + 4, f32Canonical(sampled.planar.y), true);
      }
    }

    const size = this.platform.getViewport();
    view.setInt32(OFFSET.pointerX, Math.round(this.pointer.x * PIXEL_SCALE), true);
    view.setInt32(OFFSET.pointerY, Math.round(this.pointer.y * PIXEL_SCALE), true);
    view.setUint16(OFFSET.width, Math.round(size.width), true);
    view.setUint16(OFFSET.height, Math.round(size.height), true);
    view.setUint8(OFFSET.pointerSeen, this.pointerSeen ? 1 : 0);

    for (const { s, bit, presses } of plan.switches) {
      this.writeBit(block, bit, s.held > 0, s.downs > 0, s.wentUp);
      if (presses >= 0 && getBit(block, OFFSET.bits + bitBytes, bit)) {
        block[presses] = v2.clamp(s.downs, 1, 255);
      }
    }
    for (const { name, offset } of plan.strengths) {
      block[offset] = Math.round(this.strengthOf(name) * STRENGTH_SCALE);
    }
    for (const { name, offset, isVector } of plan.values) {
      const v = this.valueOf(name);
      view.setInt16(offset, toValue(v.x), true);
      if (isVector) view.setInt16(offset + 2, toValue(v.y), true);
    }

    const g = this.gesture;
    for (const { offset, bit, def, recognizer } of plan.gestures) {
      recognizer.sample(g, consume);
      this.writeBit(block, bit, g.held, g.began, g.ended);
      view.setInt32(offset, Math.round(g.x * PIXEL_SCALE), true);
      view.setInt32(offset + 4, Math.round(g.y * PIXEL_SCALE), true);
      let a = 0;
      if (def.gesture === "swipe") {
        a = g.dx * PIXEL_SCALE;
        view.setInt32(offset + 12, Math.round(g.dy * PIXEL_SCALE), true);
      } else if (def.gesture === "pinch") a = (g.dx - 1) * GESTURE_SCALE;
      else if (def.gesture === "rotate") a = g.dx * GESTURE_SCALE;
      else if (def.gesture === "longPress") a = g.progress;
      view.setInt32(offset + 8, Math.round(a), true);
    }
    for (const { offset, def, pending } of plan.deltas) {
      const { max } = def;
      // Cut to `max` in its direction; towards 0, so that the bytes stay within it.
      const fit = Math.min(1, max / (Math.sqrt(pending.x ** 2 + pending.y ** 2) || 1));
      const x = Math.trunc(pending.x * fit * PIXEL_SCALE);
      const y = Math.trunc(pending.y * fit * PIXEL_SCALE);
      view.setInt32(offset, x, true);
      view.setInt32(offset + 4, y, true);
      if (!consume) continue;
      // The rest of a fast flick, and what was rounded off, counts for the next step: at most one step's worth.
      pending.x -= x / PIXEL_SCALE;
      pending.y -= y / PIXEL_SCALE;
      const left = Math.min(1, max / (Math.sqrt(pending.x ** 2 + pending.y ** 2) || 1));
      pending.x *= left;
      pending.y *= left;
    }
    if (!consume) return;
    this.lastTapped = this.tapped;
    this.tapped = [];
    // Gestures have cleared theirs, and keep what spans steps: the first tap of a double tap.
    this.clearEdges();
  }

  private writeBit(
    block: Uint8Array,
    bit: number,
    now: boolean,
    wentDown: boolean,
    wentUp: boolean,
  ): void {
    const { bitBytes } = this.actions.layout;
    const before = getBit(this.wasHeld, 0, bit);
    // The comparison with the last step covers edges whose events were discarded or came before a restore.
    if (now) setBit(block, OFFSET.bits, bit);
    if (wentDown || (now && !before)) setBit(block, OFFSET.bits + bitBytes, bit);
    if (wentUp || (before && !now)) setBit(block, OFFSET.bits + 2 * bitBytes, bit);
  }

  private clearEdges(): void {
    for (const s of this.allSwitches) {
      s.downs = 0;
      s.wentUp = false;
    }
  }

  private bindAll(): void {
    for (const binding of this.active) this.hold(binding.target, -1);
    this.active.clear();
    this.byTrigger = new Map();
    for (const slot of this.bindings.slotNames) {
      for (const text of this.bindings.get(slot)) {
        if (axisIndex(text) !== undefined || stickAxes(text)) continue;
        const controls = controlsOf(text);
        const trigger = controls[controls.length - 1] as Control;
        const list = this.byTrigger.get(trigger) ?? [];
        this.byTrigger.set(trigger, list);
        list.push({ text, slot, controls, trigger, target: this.switches.get(slot) as Switch });
      }
    }
  }

  /** The longest chords that `control` completes count, and shorter ones do not. */
  private press(control: Control): void {
    const complete = (this.byTrigger.get(control) ?? []).filter((b) =>
      b.controls.every((c) => this.down.has(c)),
    );
    const longest = Math.max(0, ...complete.map((b) => b.controls.length));
    for (const binding of complete) {
      if (binding.controls.length < longest) continue;
      this.active.add(binding);
      this.tapped.push(binding);
      this.hold(binding.target, 1);
    }
  }

  /** Only the first one down and the last one up are edges. */
  private hold(s: Switch, change: 1 | -1): void {
    if (s.held === 0) {
      s.downs++;
      s.frameDowns++;
    }
    s.held += change;
    if (s.held === 0) s.wentUp = s.frameUp = true;
  }

  /** Once a frame: what the button actions did since the frame before. A step in between changes nothing of it. */
  beginFrame(): void {
    for (const s of this.switches.values()) {
      const { frame } = s;
      const down = s.held > 0;
      frame.pressed = s.frameDowns > 0 || (down && !frame.down);
      frame.released = s.frameUp || (!down && frame.down);
      frame.down = down;
      s.frameDowns = 0;
      s.frameUp = false;
    }
  }

  /** What `beginFrame` found for a button action. */
  frameEdge(action: string): FrameEdge {
    const s = this.switches.get(action);
    if (!s || this.actions.defs[action]?.kind !== "button") {
      throw new Error(`[input] there is no button action "${action}"`);
    }
    return s.frame;
  }

  /** The bindings behind what an action did in the last sample. */
  triggers(action: string): readonly string[] {
    const own = [...this.active, ...this.lastTapped].filter((b) => b.slot.split(".")[0] === action);
    const found = new Set(own.map((b) => b.text));
    const def = this.actions.defs[action];
    const analog =
      def?.kind === "axis" ? `${action}.axis` : def?.kind === "vector" ? `${action}.stick` : "";
    for (const binding of analog ? this.bindings.get(analog as never) : []) {
      const axes = stickAxes(binding) ?? [axisIndex(binding) ?? -1];
      const tuning = this.bindings.tuning(action);
      const isPushed = this.pads.some(
        (pad) =>
          v2.length(
            applyTuning({ x: pad.axes[axes[0]] ?? 0, y: pad.axes[axes[1] ?? -1] ?? 0 }, tuning),
          ) > 0,
      );
      if (isPushed) found.add(binding);
    }
    const stick = def?.kind === "vector" && def.joystick && this.sticks.get(def.joystick);
    const isTouched = this.buttons.some((b) => b.action === action && b.fingers.size > 0);
    if (isTouched || (stick && v2.length(stick.value) > 0)) found.add("touch");
    return [...found];
  }

  placeButton({ action, def }: OnScreenButton, surface: Surface): PlacedButton {
    const { offset = def.offset, scale } = this.bindings.touchLayout(action);
    const shape = shapeOf(def, scale);
    return { ...placeOn(surface, { anchor: def.anchor, offset }, shape), ...shape };
  }

  private handleButtons(e: PointerInputEvent, surface: Surface): boolean {
    const isOn = (button: OnScreenButton) => isInside(this.placeButton(button, surface), e);
    const press = ({ fingers, target }: OnScreenButton) => {
      fingers.add(e.id);
      if (fingers.size === 1) this.hold(target, 1);
    };
    if (e.type === "pointerdown") {
      const hit = e.pointerType === "touch" ? this.buttons.find(isOn) : undefined;
      if (hit) press(hit);
      return hit !== undefined;
    }
    const current = this.buttons.find((b) => b.fingers.has(e.id));
    if (!current) return false;
    if (e.type === "pointermove") {
      const next = isOn(current) ? undefined : this.buttons.find((b) => b.def.slide && isOn(b));
      if (!next || next === current) return true;
      press(next);
    }
    current.fingers.delete(e.id);
    if (current.fingers.size === 0) this.hold(current.target, -1);
    return true;
  }

  private setPointerButtons(buttons: number, device: DeviceId): void {
    this.pointerButtons = buttons;
    POINTER_BUTTONS.forEach((name, i) => {
      const down = (buttons & (1 << i)) !== 0;
      const s = this.pointerSwitches[i] as Switch;
      if (down !== s.held > 0) this.hold(s, down ? 1 : -1);
      this.setControl(device, `pointer:${name}`, down);
    });
  }

  private releasePointers(device?: "mouse" | "touch"): void {
    if (device === undefined) {
      this.pointerSpatialActive = false;
      this.setPointerButtons(0, "mouse");
      this.setPointerButtons(0, "touch");
      this.pointerId = undefined;
      this.pointerDevice = undefined;
      for (const { fingers, target } of this.buttons) {
        if (fingers.size > 0) this.hold(target, -1);
        fingers.clear();
      }
      for (const stick of this.sticks.values()) stick.release();
      for (const gesture of this.gestures.values()) gesture.cancel();
      return;
    }
    if (this.pointerDevice === device) {
      this.pointerSpatialActive = false;
      this.setPointerButtons(0, device);
      this.pointerId = undefined;
      this.pointerDevice = undefined;
    } else {
      POINTER_BUTTONS.forEach((name) => this.setControl(device, `pointer:${name}`, false));
    }
    if (device === "touch") {
      for (const { fingers, target } of this.buttons) {
        if (fingers.size > 0) this.hold(target, -1);
        fingers.clear();
      }
      for (const stick of this.sticks.values()) stick.release();
    }
    for (const gesture of this.gestures.values()) gesture.cancelDevice(device);
  }

  /** 0 to 1. Keys and chords are on or off; a gamepad button says how far it is pressed. */
  private strengthOf(name: string): number {
    const { held, downs } = this.switches.get(name) as Switch;
    const isAnalog = (binding: string) => /^(?:pad:\d+|axis:\d+[+-])$/.test(binding);
    const isOn = [...this.active].some((b) => b.slot === name && !isAnalog(b.text));
    const onScreen = this.buttons.some((b) => b.action === name && b.fingers.size > 0);
    if (isOn || onScreen || (held === 0 && downs > 0)) return 1;
    const tuning = this.bindings.tuning(name);
    let best = 0;
    for (const binding of this.bindings.get(name as never)) {
      if (!isAnalog(binding)) continue;
      const index = Number.parseInt(binding.slice(binding.indexOf(":") + 1), 10);
      for (const pad of this.pads) {
        const pull = binding.startsWith("pad:")
          ? (pad.buttons[index]?.value ?? 0)
          : (pad.axes[index] ?? 0) * (binding.endsWith("-") ? -1 : 1);
        best = Math.max(best, applyTuning({ x: Math.max(0, pull), y: 0 }, tuning).x);
      }
    }
    return best;
  }

  private valueOf(name: string): Vec {
    const def = this.actions.defs[name];
    const on = (part: string) => {
      const s = this.switches.get(`${name}.${part}`) as Switch;
      // A quick tap also moves an axis for one step.
      return Number(s.held > 0 || s.downs > 0);
    };
    const tuning = this.bindings.tuning(name);
    let best: Vec = ZERO;
    const consider = (v: Vec) => {
      if (v2.length(v) > v2.length(best)) best = v;
    };
    const considerPads = (slot: string, read: (pad: GamepadSnapshot, binding: string) => Vec) => {
      for (const binding of this.bindings.get(slot as never)) {
        for (const pad of this.pads) consider(applyTuning(read(pad, binding), tuning));
      }
    };
    if (def?.kind === "axis") {
      consider({ x: on("positive") - on("negative"), y: 0 });
      considerPads(`${name}.axis`, (pad, b) => ({ x: pad.axes[axisIndex(b) ?? -1] ?? 0, y: 0 }));
    } else if (def?.kind === "vector") {
      consider(clampLength({ x: on("right") - on("left"), y: on("down") - on("up") }));
      if (def.joystick) consider((this.sticks.get(def.joystick) as Joystick).value);
      if (def.tilt) consider(applyTuning(this.tilt.value(def.tilt), tuning));
      considerPads(`${name}.stick`, (pad, b) => {
        const [x, y] = stickAxes(b) ?? [-1, -1];
        return { x: pad.axes[x] ?? 0, y: pad.axes[y] ?? 0 };
      });
    }
    return best;
  }
}
