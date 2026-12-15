/**
 * Brightness of a point light at `distance`, 0 to 1. It reaches 0 at the range with no visible edge when
 * `falloff` is above 1. The shader of every backend computes the same.
 */
export function pointAttenuation(distance: number, range: number, falloff: number): number {
  if (!(distance < range)) return 0;
  const t = distance / range;
  return (1 - t * t) ** falloff;
}

/** Cosines between which a cone fades from dark to full. `cos(angle to the axis)` below the first is dark. */
export function coneLimits(cone: number, softness: number): { outer: number; inner: number } {
  // Below -1, so that every direction passes both.
  if (cone >= 2 * Math.PI) return { outer: -3, inner: -2 };
  const half = cone / 2;
  const outer = Math.cos(half);
  return { outer, inner: Math.max(Math.cos(half * (1 - softness)), outer + 1e-4) };
}
