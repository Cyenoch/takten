const TAU = 2 * Math.PI;

/** The same direction in [-PI, PI). */
export const wrapAngle = (a: number): number =>
  a >= -Math.PI && a < Math.PI ? a : a - TAU * Math.floor((a + Math.PI) / TAU);

/** Signed turn from `from` to `to`, the shorter way round. */
export const angleDelta = (from: number, to: number): number => wrapAngle(to - from);
