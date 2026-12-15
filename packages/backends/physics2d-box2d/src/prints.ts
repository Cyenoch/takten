import { DET_TRIG_MAX, xxHash32Words } from "@takten/math";
import type { Frame2D } from "@takten/physics2d";

/**
 * Hash of the numbers in `floats`, never 0, which is the one of nothing. A change that the instance has not seen yet shows
 * by a different print; both are part of the state.
 */
export function printer(numbers: number) {
  const floats = new Float64Array(numbers);
  const words = new Int32Array(floats.buffer);
  return { floats, print: () => xxHash32Words(words) || 1 };
}

/** Box2D would never return from a step with such a number, also if it only got too large for its 32 bits. */
export function requireFinite(entity: number, what: string, ...numbers: readonly number[]): void {
  if (Number.isFinite(numbers.reduce((sum, n) => sum + Math.abs(Math.fround(n)), 0))) return;
  throw new Error(`[physics2d-box2d] entity ${entity}: ${what} is not finite`);
}

export function requirePlace(entity: number, { rotation, x, y }: Readonly<Frame2D>): void {
  requireFinite(entity, "Transform2D", x, y, rotation);
  if (Math.abs(rotation) <= DET_TRIG_MAX) return;
  throw new Error(`[physics2d-box2d] entity ${entity}: rotation ${rotation} is out of range`);
}
