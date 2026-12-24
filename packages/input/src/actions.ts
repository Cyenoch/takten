import { defineRawResource, type RawResourceDef } from "@takten/ecs";
import type { Vec3 } from "@takten/math";

import type { SlotNames } from "./bindings";
import type { PointerButton } from "./controls";
import type { GestureDef } from "./gestures";
import { planHistory, type HistoryLayout } from "./history";
import { planLayout, type InputLayout } from "./layout";
import type { Tuning } from "./stick";
import type { JoystickDef, VirtualButtonDef } from "./touch";

import { isValidInput } from "./validate";

export type { PointerButton };

/** Opts an action set into the v5 per-seat spatial pointer record. */
export type WorldPointer3DOptions =
  | { readonly mode: "ray" }
  | {
      readonly mode: "plane";
      readonly plane: { readonly point: Readonly<Vec3>; readonly normal: Readonly<Vec3> };
    };

interface Rebindable {
  /** Players cannot change its bindings, nor take its controls for something else. E.g. the pause key. */
  readonly fixed?: boolean;
  /** Actions of different contexts (`"menu"`, `"driving"`) may share controls. Without one it clashes with all. */
  readonly context?: string;
}

/**
 * Pressed while any of its bindings is held. Lists of keys here and below take `KeyboardEvent.code` values, and also
 * any other control or chord: `"pad:7"`, `"axis:2+"`, `"ControlLeft&KeyS"`.
 */
export interface ButtonDef extends Rebindable {
  readonly kind: "button";
  readonly keys?: readonly string[];
  /** Standard-mapping button indices (0 = A / Cross). */
  readonly gamepadButtons?: readonly number[];
  readonly pointerButtons?: readonly PointerButton[];
  readonly touch?: VirtualButtonDef;
}

/**
 * A button that also tells how far it is pressed: a gamepad trigger for the gas. Anything that can only be on or off
 * counts as fully pressed. The tuning applies to the strength, not to when it counts as pressed.
 */
export interface TriggerDef extends ButtonDef, Omit<Tuning, "invertX" | "invertY"> {
  readonly analog: true;
}

/** How far something moved since the last step, in px. It has no bindings. */
export interface DeltaDef {
  readonly kind: "delta";
  /** `scroll`: the wheel, or two fingers on a trackpad. `look`: the mouse, and the gyroscope with `gyro`. */
  readonly source: "scroll" | "look";
  /** For `look`: px for each radian the device turns. 0 leaves the gyroscope out. */
  readonly gyro?: number;
  /**
   * How far it may move in one step, in CSS px, in any direction. Sampling cuts off more and carries at most this much
   * over to the next step; `isValidInput` refuses blocks with more.
   */
  readonly max: number;
}

/** 1000 px a step: 60,000 px a second at 60 steps. */
export const DELTA_MAX = 1000;

/** A number in [-1, 1]. The binding pushed furthest wins. */
export interface AxisDef extends Rebindable, Omit<Tuning, "invertY"> {
  readonly kind: "axis";
  readonly negative?: readonly string[];
  readonly positive?: readonly string[];
  /** Standard-mapping axis index (0/1 left stick, 2/3 right stick). */
  readonly gamepadAxis?: number;
}

/** A 2D direction of length <= 1, y down. The binding pushed furthest wins. */
export interface VectorDef extends Rebindable, Tuning {
  readonly kind: "vector";
  readonly left?: readonly string[];
  readonly right?: readonly string[];
  readonly up?: readonly string[];
  readonly down?: readonly string[];
  readonly gamepadStick?: "left" | "right";
  readonly joystick?: JoystickDef;
  /**
   * Radians to tilt the device for a full push, e.g. 0.4, from how it was held at first or at
   * `LiveInput.centerTilt()`. Needs `platform.input.startMotion()`.
   */
  readonly tilt?: number;
}

export type ActionDef = ButtonDef | TriggerDef | AxisDef | VectorDef | DeltaDef | GestureDef;
export type ActionDefs = Readonly<Record<string, ActionDef>>;

/** Names of the actions of one kind. */
export type ActionNames<D extends ActionDefs, K extends ActionDef["kind"]> = {
  [N in keyof D & string]: D[N]["kind"] extends K ? N : never;
}[keyof D & string];

export type TriggerNames<D extends ActionDefs> = {
  [N in keyof D & string]: D[N] extends TriggerDef ? N : never;
}[keyof D & string];

export type Direction =
  "left" | "right" | "up" | "down" | "upLeft" | "upRight" | "downLeft" | "downRight";

/** A press of a button or gesture, or a vector that turns to a direction: `"punch"`, `"move.downRight"`. */
export type ComboStep<D extends ActionDefs> =
  ActionNames<D, "button" | "gesture"> | `${ActionNames<D, "vector">}.${Direction}`;

/** Presses in this order. Others in between do not matter. */
export interface ComboDef<TStep extends string = string> {
  readonly steps: readonly TStep[];
  /** Simulation steps that may pass from one press to the next. */
  readonly within: number;
}
export type ComboDefs = Readonly<Record<string, ComboDef>>;

/** Controls by slot, e.g. `{ "move.left": ["ArrowLeft"], jump: ["ShiftRight"] }`, written as in the definitions. */
export type DefaultBindings<TSlot extends string = string> = Readonly<
  Partial<Record<TSlot, readonly string[]>>
>;

export interface Actions<D extends ActionDefs = ActionDefs, C extends string = string> {
  readonly defs: D;
  readonly combos: Readonly<Record<C, ComboDef>>;
  /** Local players; each has the same actions, with devices and bindings of their own. */
  readonly players: number;
  readonly defaults: readonly (DefaultBindings | undefined)[];
  /** @internal */
  readonly layout: InputLayout;
  /** @internal */
  readonly resource: RawResourceDef;
  /** @internal */
  readonly historyLayout: HistoryLayout;
  /** @internal */
  readonly history: RawResourceDef;
}

export function button(def: Omit<ButtonDef, "kind">): ButtonDef {
  return { kind: "button", ...def };
}

export function trigger(def: Omit<TriggerDef, "kind" | "analog">): TriggerDef {
  return { kind: "button", analog: true, ...def };
}

/** Scrolling as a number, for zooming or long lists of the game itself. `wheel:up` and `wheel:down` are for notches. */
export function scroll({ max = DELTA_MAX }: { readonly max?: number } = {}): DeltaDef {
  return { kind: "delta", source: "scroll", max };
}

/**
 * Looking around: what the mouse moved, also while `platform.input.capturePointer()` holds it, and how far the device
 * turned if `gyro` is given, which needs `platform.input.startMotion()`.
 */
export function look({
  gyro = 0,
  max = DELTA_MAX,
}: { readonly gyro?: number; readonly max?: number } = {}): DeltaDef {
  return { kind: "delta", source: "look", gyro, max };
}

export function axis(def: Omit<AxisDef, "kind">): AxisDef {
  return { kind: "axis", ...def };
}

export function vector(def: Omit<VectorDef, "kind">): VectorDef {
  return { kind: "vector", ...def };
}

const actionSets = new WeakMap<RawResourceDef, Actions>();

/** Look up a recorded action resource without interpreting other raw resources as player input. */
export function actionsForResource(resource: RawResourceDef): Actions | undefined {
  return actionSets.get(resource);
}

/**
 * Declares the game's actions. Define them once at module level and share the result:
 * it carries the Arena resources that `inputPlugin`, `readInput` and replays refer to.
 */
export function defineActions<const D extends ActionDefs, const C extends string = never>(
  defs: D,
  options: {
    /** Default 1. */
    readonly players?: number;
    readonly combos?: Readonly<Record<C, ComboDef<ComboStep<D>>>>;
    /**
     * What players start with, by their number, in place of what the definitions say for these slots. A player whose
     * defaults name keys or the mouse also has that device from the start, so two can share a keyboard.
     */
    readonly defaults?: readonly (DefaultBindings<SlotNames<NoInfer<D>>> | undefined)[];
    /**
     * Adds the point in the world under the pointer, `pointer.world()`, as the player saw it in the last frame: with
     * smoothing, look-ahead and shake of the camera. Needs a render plugin. Leave it out if nothing aims, because the
     * point also changes when only the camera moves, and network games send every change.
     */
    readonly worldPointer?: boolean;
    /**
     * Adds a versioned (v5) spatial pointer sample per seat (`pointer.worldPointer3D()`, `pointer.ray3D()`,
     * `pointer.point3D()`), sampled from the seat's winning published 3D canvas view after UI routing.
     * `true` selects `"ray"` mode; `{ mode: "plane", plane }` intersects that world plane.
     */
    readonly worldPointer3D?: true | WorldPointer3DOptions;
  } = {},
): Actions<D, C> {
  const { players = 1, defaults = [], worldPointer = false, worldPointer3D } = options;
  const combos = (options.combos ?? {}) as Readonly<Record<C, ComboDef>>;
  if (!Number.isInteger(players) || players < 1 || players > 16) {
    throw new Error(`[input] defineActions: players must be 1..16, got ${players}`);
  }
  for (const name of [...Object.keys(defs), ...Object.keys(combos)]) {
    // `move.left` is a direction of the action `move`.
    if (!/^[\w-]+$/.test(name)) throw new Error(`[input] "${name}" is not a valid action name`);
  }
  if (defaults.length > players) {
    throw new Error(`[input] defineActions: defaults for ${defaults.length} of ${players} players`);
  }
  const layout = planLayout(defs, players, worldPointer, worldPointer3D);
  const historyLayout = planHistory(defs, layout, combos);
  const actions: Actions<D, C> = {
    defs,
    combos,
    players,
    defaults,
    layout,
    // The signature is part of the name, so the ECS rejects a snapshot taken with other actions
    // even when the byte length happens to match.
    resource: defineRawResource(`Input:${layout.signature}`, layout.byteLength, {
      isValid(bytes) {
        for (let seat = 0; seat < players; seat++) {
          if (
            !isValidInput(actions, bytes.subarray(seat * layout.stride, (seat + 1) * layout.stride))
          )
            return false;
        }
        return true;
      },
    }),
    historyLayout,
    history: defineRawResource(`InputHistory:${historyLayout.signature}`, historyLayout.byteLength),
  };
  actionSets.set(actions.resource, actions);
  return actions;
}

/**
 * The raw resource holding one step of input (layout in `layout.ts`). Its `byteLength` is the size of a
 * recorded step and its `name` identifies the action set: a recording only fits a resource of the same name.
 */
export function inputResource(actions: Actions): RawResourceDef {
  return actions.resource;
}
