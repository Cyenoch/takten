import type { Actions } from "./actions";
import { getBit, OFFSET, setBit, viewOf } from "./layout";

/**
 * The input of the next step if nothing changes: the same controls held, nothing just pressed or released. Taps and
 * swipes do not repeat; a long press goes on counting and begins when its time has come. Rollback netcode predicts a
 * remote player with it. Takes the block of one player or those of all, and `out` may be `bytes` itself.
 *
 * An axis, vector or trigger keeps its value, and nothing scrolls on. One moved by a key that was tapped and released within a single step
 * is the exception where live input differs: the bytes do not tell such a tap from a held key.
 */
export function holdInput(actions: Actions, bytes: Uint8Array, out: Uint8Array): void {
  const { byteLength, stride, bitBytes, bits, presses, strengths, gestures, deltas } =
    actions.layout;
  const { length } = bytes;
  if ((length !== stride && length !== byteLength) || out.length !== length) {
    throw new RangeError(
      `[input] holdInput: got ${length} bytes and ${out.length} for the result; a player has ${stride}, all have ${byteLength}`,
    );
  }
  if (out !== bytes) out.set(bytes);
  const view = viewOf(out);
  for (let block = 0; block < length; block += stride) {
    const held = block + OFFSET.bits;
    const down = held + bitBytes;
    for (const [name, offset] of strengths) {
      const bit = bits.get(name) as number;
      // A key that was tapped. A trigger that is pulled a little is not pressed either, but did not go down.
      if (getBit(out, down, bit) && !getBit(out, held, bit)) out[block + offset] = 0;
    }
    out.fill(0, down, down + 2 * bitBytes + presses.size);
    for (const offset of deltas.values()) out.fill(0, block + offset, block + offset + 8);
    for (const [name, offset] of gestures) {
      const def = actions.defs[name];
      const a = block + offset + 8;
      if (def?.kind !== "gesture" || def.gesture !== "longPress") {
        view.setInt32(a, 0, true);
        view.setInt32(a + 4, 0, true);
        continue;
      }
      const progress = view.getInt32(a, true);
      if (progress === 0 || progress >= def.steps) continue;
      view.setInt32(a, progress + 1, true);
      if (progress + 1 < def.steps) continue;
      const bit = bits.get(name) as number;
      if (!getBit(out, held, bit)) setBit(out, down, bit);
      setBit(out, held, bit);
    }
  }
}
