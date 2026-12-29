/** Squared separation of two unit vectors at a spotlight's half-angle, rounded for the GPU. */
export function spotConeLimit(halfAngle: number): number {
  const chord = 2 * Math.sin(halfAngle * 0.5);
  return Math.fround(chord * chord);
}
