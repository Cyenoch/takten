import type { ActionDefs } from "./actions";

/**
 * Bytes of one step of input: one block per local player, all of the same length (`stride`), player 0 first.
 * A block says everything about its player, so a network peer sends just its own. Little-endian.
 *
 * | offset | type      | content                                                                 |
 * | ------ | --------- | ----------------------------------------------------------------------- |
 * | 0      | i32       | pointer x, 1/16 CSS px from the canvas left edge                        |
 * | 4      | i32       | pointer y, 1/16 CSS px from the canvas top edge                         |
 * | 8      | u16       | canvas width, whole CSS px                                              |
 * | 10     | u16       | canvas height, whole CSS px                                             |
 * | 12     | u8        | 1 once a pointer has been seen, else 0                                  |
 * | 13     | u8        | 0                                                                       |
 * | 14     | u8[B]     | held bits                                                               |
 * | 14+B   | u8[B]     | justPressed bits                                                        |
 * | 14+2B  | u8[B]     | justReleased bits                                                       |
 * | P      | u8[K]     | how often each button action was pressed since the last step, at most 255 |
 * | S      | u8[T]     | strength of the triggers among them, value * 255                        |
 * | V      | i16[N]    | axis (1 value) and vector (x, y) actions, value * 32767                 |
 * | G      | i32[4][M] | gestures: x, y in 1/16 CSS px, then `a` and `b`, see below              |
 * | D      | i32[2][L] | deltas: x, y in 1/16 CSS px, each at most `max` of the action          |
 * | W      | f32[2]    | only with `worldPointer`: the point in the world under the pointer      |
 *
 * Bit `i` is bit `i & 7` of byte `i >> 3`. Bits 0 to 4 are the pointer's primary, secondary, middle, back and forward
 * button; button actions follow from bit 5, then gestures. Actions of each kind are ordered by name (UTF-16 code units), so
 * moving them around in the source does not change the layout. `B = ceil((5 + buttons + gestures) / 8)`; `P` is
 * `14 + 3B`, `S` is `P + K`, `V` is `S + T` rounded up to even, `G` is the end of the values rounded up to a multiple of
 * 4, `D` follows the gestures, and `W` the deltas.
 *
 * `a` and `b` are 0 when nothing happens. Swipe: the way in 1/16 px. Pinch: `a` = (scale change - 1) * 65536.
 * Rotate: `a` = radians * 65536. Long press: `a` = steps held so far.
 */
const LAYOUT_VERSION = 4;

export const OFFSET = {
  pointerX: 0,
  pointerY: 4,
  width: 8,
  height: 10,
  pointerSeen: 12,
  bits: 14,
} as const;

export const POINTER_BUTTONS = ["primary", "secondary", "middle", "back", "forward"] as const;

export const PIXEL_SCALE = 16;
export const VALUE_SCALE = 32767;
export const GESTURE_SCALE = 65536;
const GESTURE_BYTES = 16;
const DELTA_BYTES = 8;
const POINT_BYTES = 8;
export const STRENGTH_SCALE = 255;

export interface InputLayout {
  readonly signature: string;
  /** Bytes of all players. */
  readonly byteLength: number;
  /** Bytes of one player. */
  readonly stride: number;
  readonly players: number;
  /** Pointer buttons, button actions and gestures. */
  readonly bitCount: number;
  /** Bytes of one bit set. */
  readonly bitBytes: number;
  /** Button or gesture action name to bit index. */
  readonly bits: ReadonlyMap<string, number>;
  /** Button action name to the offset of its number of presses in the block. */
  readonly presses: ReadonlyMap<string, number>;
  /** Trigger action name to the offset of its strength in the block. */
  readonly strengths: ReadonlyMap<string, number>;
  /** Axis or vector action name to the offset of its first value in the block. */
  readonly values: ReadonlyMap<string, number>;
  /** Gesture action name to the offset of its data in the block. */
  readonly gestures: ReadonlyMap<string, number>;
  /** Delta action name to the offset of its data in the block. */
  readonly deltas: ReadonlyMap<string, number>;
  /** Offset of the pointer's point in the world, or -1. */
  readonly worldPointer: number;
}

export function planLayout(defs: ActionDefs, players: number, worldPointer = false): InputLayout {
  const entries = Object.entries(defs).sort(([a], [b]) => (a < b ? -1 : 1));
  const bits = new Map<string, number>();
  for (const kind of ["button", "gesture"]) {
    for (const [name, def] of entries) {
      if (def.kind === kind) bits.set(name, POINTER_BUTTONS.length + bits.size);
    }
  }
  const bitCount = POINTER_BUTTONS.length + bits.size;
  const bitBytes = Math.ceil(bitCount / 8);

  const presses = new Map<string, number>();
  const values = new Map<string, number>();
  let offset = OFFSET.bits + 3 * bitBytes;
  for (const [name, def] of entries) if (def.kind === "button") presses.set(name, offset++);
  const strengths = new Map<string, number>();
  for (const [name, def] of entries) if ("analog" in def) strengths.set(name, offset++);
  offset += offset % 2;
  for (const [name, def] of entries) {
    if (def.kind !== "axis" && def.kind !== "vector") continue;
    values.set(name, offset);
    offset += def.kind === "vector" ? 4 : 2;
  }
  offset = Math.ceil(offset / 4) * 4;
  const gestures = new Map<string, number>();
  for (const [name, def] of entries) {
    if (def.kind !== "gesture") continue;
    gestures.set(name, offset);
    offset += GESTURE_BYTES;
  }
  const deltas = new Map<string, number>();
  for (const [name, def] of entries) {
    if (def.kind !== "delta") continue;
    // It must fit an i32 in 1/16 px.
    if (!(def.max > 0 && def.max <= 1e6)) {
      throw new Error(`[input] action "${name}": max must be in (0, 1e6] px, got ${def.max}`);
    }
    deltas.set(name, offset);
    offset += DELTA_BYTES;
  }
  const world = worldPointer ? offset : -1;
  if (worldPointer) offset += POINT_BYTES;
  const kinds = entries.map(([name, def]) => [
    name,
    def.kind === "gesture"
      ? def.gesture
      : "analog" in def
        ? "trigger"
        : // Peers must agree on what is valid.
          def.kind === "delta"
          ? `delta${def.max}`
          : def.kind,
  ]);
  return {
    signature: `v${LAYOUT_VERSION}x${players}${JSON.stringify(kinds)}${worldPointer ? "+world" : ""}`,
    byteLength: offset * players,
    stride: offset,
    players,
    bitCount,
    bitBytes,
    bits,
    presses,
    strengths,
    values,
    gestures,
    deltas,
    worldPointer: world,
  };
}

export function getBit(bytes: Uint8Array, offset: number, index: number): boolean {
  return ((bytes[offset + (index >> 3)] ?? 0) & (1 << (index & 7))) !== 0;
}

export function setBit(bytes: Uint8Array, offset: number, index: number): void {
  const at = offset + (index >> 3);
  bytes[at] = (bytes[at] ?? 0) | (1 << (index & 7));
}

/** The raw view is a window into the whole Arena, so its offset matters. */
export function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}
