import type { Actions } from "./actions";
import {
  getBit,
  GESTURE_SCALE,
  OFFSET,
  PIXEL_SCALE,
  POINTER3D_TAG,
  VALUE_SCALE,
  viewOf,
} from "./layout";

/**
 * Whether sampling could have written this block. For blocks from other machines: a modified client could send a
 * vector longer than 1 to move faster. It cannot tell whether a person made the input.
 */
export function isValidInput(actions: Actions, block: Uint8Array): boolean {
  const {
    stride,
    bitBytes,
    bitCount,
    bits,
    presses,
    strengths,
    values,
    gestures,
    deltas,
    worldPointer,
    worldPointer3D,
    worldPointer3DMode,
  } = actions.layout;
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
  if (worldPointer3D >= 0) {
    const tag = block[worldPointer3D]!;
    if (tag > POINTER3D_TAG.point) return false;
    if (worldPointer3DMode === "ray" && tag === POINTER3D_TAG.point) return false;
    if (worldPointer3DMode === "plane" && tag === POINTER3D_TAG.ray) return false;
    if (
      worldPointer >= 0 &&
      tag !== POINTER3D_TAG.noView &&
      (view.getUint32(worldPointer, true) !== 0 || view.getUint32(worldPointer + 4, true) !== 0)
    )
      return false;
    used[worldPointer3D] = 1;
    // Bytes worldPointer3D + 1..3 remain unused (must be zero padding).
    if (tag === POINTER3D_TAG.ray) {
      used.fill(1, worldPointer3D + 4, worldPointer3D + 36);
      const ox = view.getFloat32(worldPointer3D + 4, true);
      const oy = view.getFloat32(worldPointer3D + 8, true);
      const oz = view.getFloat32(worldPointer3D + 12, true);
      const dx = view.getFloat32(worldPointer3D + 16, true);
      const dy = view.getFloat32(worldPointer3D + 20, true);
      const dz = view.getFloat32(worldPointer3D + 24, true);
      const near = view.getFloat32(worldPointer3D + 28, true);
      const far = view.getFloat32(worldPointer3D + 32, true);
      if (!(
        Number.isFinite(ox) &&
        Number.isFinite(oy) &&
        Number.isFinite(oz) &&
        Number.isFinite(dx) &&
        Number.isFinite(dy) &&
        Number.isFinite(dz) &&
        Number.isFinite(near) &&
        Number.isFinite(far)
      )) {
        return false;
      }
      if (!(near >= 0 && far > near)) return false;
      const lenSq = dx * dx + dy * dy + dz * dz;
      if (Math.abs(lenSq - 1) > 0.0001) return false;
    } else if (tag === POINTER3D_TAG.point) {
      used.fill(1, worldPointer3D + 4, worldPointer3D + 16);
      const px = view.getFloat32(worldPointer3D + 4, true);
      const py = view.getFloat32(worldPointer3D + 8, true);
      const pz = view.getFloat32(worldPointer3D + 12, true);
      if (!(Number.isFinite(px) && Number.isFinite(py) && Number.isFinite(pz))) return false;
    }
    // For tags 0..3 (absent, noView, outside, miss), all payload bytes stay marked unused and must be 0.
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

/**
 * Validates an injected or remote per-seat input block and layout signature before publishing any seat.
 * Throws a contextual error identifying expected vs received layout signatures or invalid bytes.
 */
export function assertValidInputBlock(
  actions: Actions,
  block: Uint8Array,
  signature: string,
): void {
  const expected = actions.layout.signature;
  if (signature !== expected) {
    throw new Error(
      `[input] incompatible input layout: expected ${expected}, received ${signature}; record or supply matching input bytes`,
    );
  }
  if (!isValidInput(actions, block)) {
    throw new Error(
      `[input] invalid input block (${block.length} bytes, expected stride ${actions.layout.stride} for layout ${expected})`,
    );
  }
}
