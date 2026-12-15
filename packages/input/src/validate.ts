import type { Actions } from "./actions";
import { getBit, GESTURE_SCALE, OFFSET, PIXEL_SCALE, VALUE_SCALE, viewOf } from "./layout";

/**
 * Whether sampling could have written this block. For blocks from other machines: a modified client could send a
 * vector longer than 1 to move faster. It cannot tell whether a person made the input.
 */
export function isValidInput(actions: Actions, block: Uint8Array): boolean {
  const { stride, bitBytes, bitCount, bits, presses, strengths, values, gestures, deltas } =
    actions.layout;
  const { worldPointer } = actions.layout;
  if (block.length !== stride) return false;
  const view = viewOf(block);
  // Every byte the layout leaves at 0 is compared at the end.
  const used = new Uint8Array(stride);
  used.fill(1, 0, OFFSET.bits + 3 * bitBytes);
  used[OFFSET.pointerSeen + 1] = 0;

  const seen = view.getUint8(OFFSET.pointerSeen);
  if (seen > 1) return false;
  if (seen === 0 && (view.getInt32(OFFSET.pointerX, true) || view.getInt32(OFFSET.pointerY, true)))
    return false;
  if (worldPointer >= 0) {
    used.fill(1, worldPointer, worldPointer + 8);
    for (const offset of [worldPointer, worldPointer + 4]) {
      if (!Number.isFinite(view.getFloat32(offset, true))) return false;
      if (seen === 0 && view.getUint32(offset, true) !== 0) return false;
    }
  }
  for (let bit = 0; bit < bitBytes * 8; bit++) {
    const held = getBit(block, OFFSET.bits, bit);
    const down = getBit(block, OFFSET.bits + bitBytes, bit);
    const up = getBit(block, OFFSET.bits + 2 * bitBytes, bit);
    if (bit >= bitCount && (held || down || up)) return false;
    // Pressed and no longer held, or released and held again, takes both edges.
    if (held ? up && !down : down && !up) return false;
  }
  for (const [name, offset] of presses) {
    used[offset] = 1;
    const down = getBit(block, OFFSET.bits + bitBytes, bits.get(name) as number);
    if ((block[offset] !== 0) !== down) return false;
  }
  for (const offset of strengths.values()) used[offset] = 1;
  for (const [name, offset] of deltas) {
    used.fill(1, offset, offset + 8);
    const def = actions.defs[name];
    const most = (def?.kind === "delta" ? def.max : 0) * PIXEL_SCALE;
    const x = view.getInt32(offset, true);
    const y = view.getInt32(offset + 4, true);
    if (x * x + y * y > most * most) return false;
  }
  for (const [name, offset] of values) {
    const isVector = actions.defs[name]?.kind === "vector";
    const x = view.getInt16(offset, true);
    const y = isVector ? view.getInt16(offset + 2, true) : 0;
    used.fill(1, offset, offset + (isVector ? 4 : 2));
    // Rounding both parts can add almost 1 to the length.
    if (x * x + y * y > (VALUE_SCALE + 1) * (VALUE_SCALE + 1)) return false;
    if (x < -VALUE_SCALE || y < -VALUE_SCALE) return false;
  }
  for (const [name, offset] of gestures) {
    const def = actions.defs[name];
    if (def?.kind !== "gesture") continue;
    used.fill(1, offset, offset + 8);
    if (def.gesture !== "tap") used.fill(1, offset + 8, offset + 12);
    if (def.gesture === "swipe") used.fill(1, offset + 12, offset + 16);
    const a = view.getInt32(offset + 8, true);
    const b = view.getInt32(offset + 12, true);
    const bit = bits.get(name) as number;
    const held = getBit(block, OFFSET.bits, bit);
    const down = getBit(block, OFFSET.bits + bitBytes, bit);
    const up = getBit(block, OFFSET.bits + 2 * bitBytes, bit);
    switch (def.gesture) {
      case "tap":
      case "swipe":
        // Over as soon as they are recognized.
        if (held || down !== up || (!down && (a !== 0 || b !== 0))) return false;
        break;
      case "longPress":
        // Recognized while the finger is down, when all its steps have passed.
        if (down && !held) return false;
        if (held ? a !== 0 && a !== def.steps : a < 0 || a >= def.steps) return false;
        break;
      default:
        if (a !== 0 && !held && !up) return false;
        if (def.gesture === "pinch" && a < -GESTURE_SCALE) return false;
    }
  }
  return block.every((byte, i) => used[i] === 1 || byte === 0);
}
