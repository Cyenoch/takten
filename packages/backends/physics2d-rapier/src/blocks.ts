/** Side of a block. Static ground comes into the simulated world, and leaves it, by blocks. */
export const BLOCK = 64;
const BIAS = 32768;

export const blockKey = (bx: number, by: number): number => (by + BIAS) * 65536 + (bx + BIAS);

/** Sides of static ground that nothing covers: x0, y0, x1, y1 each, the solid on their right on the screen. */
export interface Outline {
  readonly segments: Float32Array;
  /** Hash of the segments. Tells whether the collider in the simulated world is still right. */
  readonly version: number;
}

export function outlineOf(segments: readonly number[]): Outline {
  const array = Float32Array.from(segments);
  let version = 0x811c9dc5;
  for (const word of new Uint32Array(array.buffer)) {
    version = Math.imul(version ^ word, 0x01000193) >>> 0;
    version = (version ^ (version >>> 15)) >>> 0;
  }
  return { segments: array, version };
}
