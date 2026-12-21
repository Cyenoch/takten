import { DET_TRIG_MAX, xxHash32Words } from "@takten/math";
import type { Frame2D } from "@takten/physics2d";

/**
 * Hash of the numbers in `floats`, never 0, which is the one of nothing. A change that the instance has not seen yet shows
 * by a different print; both are part of the state.
 */
export function printer(numbers: number) {
  const floats = new Float64Array(numbers);
  const words = new Int32Array(floats.buffer);
  return { floats, words, print: () => xxHash32Words(words) || 1 };
}

/** Strictly ascending list of slots currently live in Box2D, preserving exact slot-order removal. */
export class ActiveSlots {
  readonly slots: Uint16Array;
  private readonly present: Uint8Array;
  count = 0;

  constructor(capacity: number) {
    this.slots = new Uint16Array(capacity);
    this.present = new Uint8Array(capacity);
  }

  add(slot: number): void {
    if (this.present[slot] === 1) return;
    this.present[slot] = 1;
    let i = this.count++;
    const slots = this.slots;
    while (i > 0 && slots[i - 1]! > slot) {
      slots[i] = slots[i - 1]!;
      i--;
    }
    slots[i] = slot;
  }

  clear(slot: number): void {
    this.present[slot] = 0;
  }

  reset(): void {
    this.present.fill(0);
    this.count = 0;
  }

  append(slot: number): void {
    this.present[slot] = 1;
    this.slots[this.count++] = slot;
  }
}

/** Box2D would never return from a step with such a number, also if it only got too large for its 32 bits. */
export function requireFinite(entity: number, what: string, ...numbers: readonly number[]): void {
  let sum = 0;
  for (let i = 0; i < numbers.length; i++) sum += Math.abs(Math.fround(numbers[i]!));
  if (Number.isFinite(sum)) return;
  throw new Error(`[physics2d-box2d] entity ${entity}: ${what} is not finite`);
}

export function requirePlace(entity: number, { rotation, x, y }: Readonly<Frame2D>): void {
  requireFinite(entity, "Transform2D", x, y, rotation);
  if (Math.abs(rotation) <= DET_TRIG_MAX) return;
  throw new Error(`[physics2d-box2d] entity ${entity}: rotation ${rotation} is out of range`);
}
