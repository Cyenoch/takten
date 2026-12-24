import type { App } from "@takten/core";
import type { Vec3 } from "@takten/math";
import type { ScreenRay3D } from "@takten/render";

import type { ActionDefs, ActionNames, Actions, PointerButton, TriggerNames } from "./actions";
import {
  getBit,
  GESTURE_SCALE,
  OFFSET,
  PIXEL_SCALE,
  POINTER3D_TAG,
  POINTER_BUTTONS,
  STRENGTH_SCALE,
  VALUE_SCALE,
  viewOf,
} from "./layout";

export type Pointer3DSample =
  | { readonly kind: "absent" | "noView" | "outside" | "miss" }
  | { readonly kind: "ray"; readonly ray: ScreenRay3D }
  | { readonly kind: "point"; readonly position: Readonly<Vec3> };

/** The main pointer: the mouse, or the first finger that no virtual stick took. */
export interface PointerReader {
  /** Canvas CSS px. */
  readonly x: number;
  readonly y: number;
  /** False until a pointer has been seen; `x` and `y` are 0 before that. */
  readonly seen: boolean;
  /** Canvas size in CSS px during this step. */
  readonly canvasWidth: number;
  readonly canvasHeight: number;
  /**
   * The point in the world under the pointer, as the player saw it when the step was sampled; 0, 0 until one has been
   * seen. Needs `worldPointer` of `defineActions`. Writes into `out` when given.
   */
  world(out?: { x: number; y: number }): { x: number; y: number };
  /**
   * The recorded spatial pointer sample for this seat, distinguishing absent, noView, outside, miss, ray, and point.
   * Needs `worldPointer3D` of `defineActions`.
   */
  worldPointer3D(): Pointer3DSample;
  /** Fills `out` and returns true only when the recorded spatial sample is a `"ray"`. */
  ray3D(out: { origin: Vec3; direction: Vec3; near: number; far: number }): boolean;
  /** Fills `out` and returns true only when the recorded spatial sample is a `"point"`. */
  point3D(out: Vec3): boolean;
  pressed(button?: PointerButton): boolean;
  justPressed(button?: PointerButton): boolean;
  justReleased(button?: PointerButton): boolean;
}

/** Where a gesture is and what it did in this step. */
export interface GestureValue {
  /** The finger, or the middle between two, in canvas CSS px. */
  x: number;
  y: number;
  /** Swipe: the way it went, in CSS px. */
  dx: number;
  dy: number;
  /** Pinch: factor of this step, 1 for no change. */
  scale: number;
  /** Rotate: radians turned in this step, clockwise on screen. */
  angle: number;
}

/** Reads one player's input of the current step from the Arena. */
export interface InputReader<D extends ActionDefs, C extends string = string> {
  /**
   * Held when the step was sampled. False for a tap that was already over; that one is `justPressed` only. Taps and
   * swipes are never held, a long press is from when it is recognized, pinch and rotate while the fingers move.
   */
  pressed(name: ActionNames<D, "button" | "gesture">): boolean;
  /** Went down, or the gesture was recognized, since the previous step. */
  justPressed(name: ActionNames<D, "button" | "gesture">): boolean;
  /** Went up since the previous step. True together with `justPressed` for a quick tap. */
  justReleased(name: ActionNames<D, "button" | "gesture">): boolean;
  /** How often it went down since the previous step: several notches of the wheel can come within one step. */
  presses(name: ActionNames<D, "button">): number;
  /** How far a `trigger` is pulled, 0 to 1. Above 0 before it counts as pressed. */
  strength(name: TriggerNames<D>): number;
  /** How far it moved since the previous step, in CSS px, positive right and down. */
  delta(name: ActionNames<D, "delta">, out?: { x: number; y: number }): { x: number; y: number };
  axis(name: ActionNames<D, "axis">): number;
  /** Writes into `out` when given, to avoid allocating. */
  vector(name: ActionNames<D, "vector">, out?: { x: number; y: number }): { x: number; y: number };
  gesture(name: ActionNames<D, "gesture">, out?: GestureValue): GestureValue;
  /** Pressed in this step or at most `within` steps ago, and not consumed since. E.g. a jump pressed before landing. */
  buffered(name: ActionNames<D, "button" | "gesture"> | C, within: number): boolean;
  /** The last press was used: `buffered` is false until the next one. `justPressed` does not change. */
  consume(name: ActionNames<D, "button" | "gesture"> | C): void;
  /** The combo was completed in this step and not consumed. `buffered` takes combos too. */
  combo(name: C): boolean;
  readonly pointer: PointerReader;
}

function lookup(map: ReadonlyMap<string, number>, kind: string, name: string): number {
  const found = map.get(name);
  if (found === undefined) throw new Error(`[input] no ${kind} action named "${name}"`);
  return found;
}

/**
 * The live view of one player's block (see `layout.ts`), e.g. for writing the input of a remote player before a step.
 * Its length is the size of a block.
 */
export function playerInput(app: App, actions: Actions, player: number): Uint8Array {
  const block = playerBlock(app, actions, player);
  app.world.markMutated();
  return block;
}

function playerBlock(app: App, actions: Actions, player: number): Uint8Array {
  const { stride, players } = actions.layout;
  if (!Number.isInteger(player) || player < 0 || player >= players) {
    throw new RangeError(`[input] there is no player ${player}, only ${players}`);
  }
  return app.world
    .readRawResource(actions.resource)
    .subarray(player * stride, (player + 1) * stride);
}

/** @internal All players' history words. */
export function historyWords(app: App, actions: Actions): Uint32Array {
  const bytes = app.world.readRawResource(actions.history);
  return new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
}

/** The reader always shows the current step, also after a restore: create it once, next to a system's queries. */
export function readInput<D extends ActionDefs, C extends string>(
  app: App,
  actions: Actions<D, C>,
  player = 0,
): InputReader<D, C> {
  const bytes = playerBlock(app, actions, player);
  const { bits } = actions.layout;
  const { stride, combos } = actions.historyLayout;
  const history = historyWords(app, actions).subarray(player * stride, (player + 1) * stride);
  const wordOf = (name: string) =>
    bits.get(name) ?? lookup(combos, "button, gesture or combo", name);
  const buffered = (name: string, within: number) => {
    const last = history[wordOf(name)] as number;
    return last > 0 && app.stepIndex + 1 - last <= within;
  };
  return {
    ...readInputBlock(actions, bytes),
    buffered,
    consume(name) {
      const word = wordOf(name);
      if (history[word] === 0) return;
      app.world.markMutated();
      history[word] = 0;
    },
    combo: (name) => buffered(name, 0),
  };
}

/** Reads a single player's step directly from its byte block, including recorded input outside a World. */
export function readInputBlock(actions: Actions, bytes: Uint8Array) {
  if (bytes.length !== actions.layout.stride)
    throw new RangeError(
      `[input] expected ${actions.layout.stride} bytes for one player, got ${bytes.length}`,
    );
  const view = viewOf(bytes);
  const { bitBytes, bits, presses, strengths, values, gestures, deltas } = actions.layout;
  const HELD = OFFSET.bits;
  const DOWN = HELD + bitBytes;
  const UP = DOWN + bitBytes;

  const action = (set: number) => (name: string) =>
    getBit(bytes, set, lookup(bits, "button or gesture", name));
  const pointerButton =
    (set: number) =>
    (name: PointerButton = "primary") =>
      getBit(bytes, set, POINTER_BUTTONS.indexOf(name));
  const value = (offset: number) => view.getInt16(offset, true) / VALUE_SCALE;
  return {
    pressed: action(HELD),
    justPressed: action(DOWN),
    justReleased: action(UP),
    presses: (name: string) => bytes[lookup(presses, "button", name)] as number,
    strength: (name: string) =>
      (bytes[lookup(strengths, "trigger", name)] as number) / STRENGTH_SCALE,
    delta(name: string, out = { x: 0, y: 0 }) {
      const offset = lookup(deltas, "delta", name);
      out.x = view.getInt32(offset, true) / PIXEL_SCALE;
      out.y = view.getInt32(offset + 4, true) / PIXEL_SCALE;
      return out;
    },
    axis: (name: string) => value(lookup(values, "axis", name)),
    vector(name: string, out = { x: 0, y: 0 }) {
      const offset = lookup(values, "vector", name);
      out.x = value(offset);
      out.y = value(offset + 2);
      return out;
    },
    gesture(name: string, out = { x: 0, y: 0, dx: 0, dy: 0, scale: 1, angle: 0 }) {
      const offset = lookup(gestures, "gesture", name);
      const def = actions.defs[name];
      const kind = def?.kind === "gesture" ? def.gesture : undefined;
      const a = view.getInt32(offset + 8, true);
      out.x = view.getInt32(offset, true) / PIXEL_SCALE;
      out.y = view.getInt32(offset + 4, true) / PIXEL_SCALE;
      out.dx = kind === "swipe" ? a / PIXEL_SCALE : 0;
      out.dy = kind === "swipe" ? view.getInt32(offset + 12, true) / PIXEL_SCALE : 0;
      out.scale = kind === "pinch" ? 1 + a / GESTURE_SCALE : 1;
      out.angle = kind === "rotate" ? a / GESTURE_SCALE : 0;
      return out;
    },
    pointer: {
      get x() {
        return view.getInt32(OFFSET.pointerX, true) / PIXEL_SCALE;
      },
      get y() {
        return view.getInt32(OFFSET.pointerY, true) / PIXEL_SCALE;
      },
      get seen() {
        return view.getUint8(OFFSET.pointerSeen) !== 0;
      },
      get canvasWidth() {
        return view.getUint16(OFFSET.width, true);
      },
      get canvasHeight() {
        return view.getUint16(OFFSET.height, true);
      },
      world(out = { x: 0, y: 0 }) {
        const { worldPointer } = actions.layout;
        if (worldPointer < 0) {
          throw new Error(
            "[input] pointer.world() needs defineActions(defs, { worldPointer: true })",
          );
        }
        out.x = view.getFloat32(worldPointer, true);
        out.y = view.getFloat32(worldPointer + 4, true);
        return out;
      },
      worldPointer3D(): Pointer3DSample {
        const offset = actions.layout.worldPointer3D;
        if (offset < 0) {
          throw new Error(
            "[input] pointer.worldPointer3D() needs defineActions(defs, { worldPointer3D: true | ... })",
          );
        }
        const tag = bytes[offset]!;
        switch (tag) {
          case POINTER3D_TAG.absent:
            return { kind: "absent" };
          case POINTER3D_TAG.noView:
            return { kind: "noView" };
          case POINTER3D_TAG.outside:
            return { kind: "outside" };
          case POINTER3D_TAG.miss:
            return { kind: "miss" };
          case POINTER3D_TAG.ray:
            return {
              kind: "ray",
              ray: {
                origin: {
                  x: view.getFloat32(offset + 4, true),
                  y: view.getFloat32(offset + 8, true),
                  z: view.getFloat32(offset + 12, true),
                },
                direction: {
                  x: view.getFloat32(offset + 16, true),
                  y: view.getFloat32(offset + 20, true),
                  z: view.getFloat32(offset + 24, true),
                },
                near: view.getFloat32(offset + 28, true),
                far: view.getFloat32(offset + 32, true),
              },
            };
          case POINTER3D_TAG.point:
            return {
              kind: "point",
              position: {
                x: view.getFloat32(offset + 4, true),
                y: view.getFloat32(offset + 8, true),
                z: view.getFloat32(offset + 12, true),
              },
            };
          default:
            return { kind: "absent" };
        }
      },
      ray3D(out: { origin: Vec3; direction: Vec3; near: number; far: number }): boolean {
        const offset = actions.layout.worldPointer3D;
        if (offset < 0) {
          throw new Error(
            "[input] pointer.ray3D() needs defineActions(defs, { worldPointer3D: true | ... })",
          );
        }
        if (bytes[offset] !== POINTER3D_TAG.ray) return false;
        out.origin.x = view.getFloat32(offset + 4, true);
        out.origin.y = view.getFloat32(offset + 8, true);
        out.origin.z = view.getFloat32(offset + 12, true);
        out.direction.x = view.getFloat32(offset + 16, true);
        out.direction.y = view.getFloat32(offset + 20, true);
        out.direction.z = view.getFloat32(offset + 24, true);
        out.near = view.getFloat32(offset + 28, true);
        out.far = view.getFloat32(offset + 32, true);
        return true;
      },
      point3D(out: Vec3): boolean {
        const offset = actions.layout.worldPointer3D;
        if (offset < 0) {
          throw new Error(
            "[input] pointer.point3D() needs defineActions(defs, { worldPointer3D: true | ... })",
          );
        }
        if (bytes[offset] !== POINTER3D_TAG.point) return false;
        out.x = view.getFloat32(offset + 4, true);
        out.y = view.getFloat32(offset + 8, true);
        out.z = view.getFloat32(offset + 12, true);
        return true;
      },
      pressed: pointerButton(HELD),
      justPressed: pointerButton(DOWN),
      justReleased: pointerButton(UP),
    },
  };
}
