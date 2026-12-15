/** Index of the point closest to (`x`, `y`). */
export function nearestPoint(
  xs: readonly number[],
  ys: readonly number[],
  x: number,
  y: number,
): number {
  let best = 0;
  let bestDistance = Infinity;
  for (let i = 0; i < xs.length; i++) {
    const dx = x - (xs[i] as number);
    const dy = y - (ys[i] as number);
    const distance = dx * dx + dy * dy;
    if (distance < bestDistance) {
      bestDistance = distance;
      best = i;
    }
  }
  return best;
}

/**
 * Weights of the points of a blend space at (`x`, `y`); they add up to 1. With the points on a line this is linear
 * interpolation between the two neighbours. In the plane it is gradient band interpolation (Johansen 2009): each
 * point's influence falls to 0 on the way to every other point. It needs no triangles, so any arrangement of points
 * works, the result has no creases, and outside the points it holds the closest mix.
 */
export function blendWeights(
  xs: readonly number[],
  ys: readonly number[],
  x: number,
  y: number,
  nearest: boolean,
  out: number[],
): void {
  if (nearest) {
    for (let i = 0; i < xs.length; i++) out[i] = 0;
    out[nearestPoint(xs, ys, x, y)] = 1;
    return;
  }
  let total = 0;
  for (let i = 0; i < xs.length; i++) {
    const px = xs[i] as number;
    const py = ys[i] as number;
    let influence = 1;
    for (let j = 0; j < xs.length && influence > 0; j++) {
      if (j === i) continue;
      const dx = (xs[j] as number) - px;
      const dy = (ys[j] as number) - py;
      const along = ((x - px) * dx + (y - py) * dy) / (dx * dx + dy * dy);
      influence = Math.min(influence, 1 - along);
    }
    influence = Math.max(0, influence);
    out[i] = influence;
    total += influence;
  }
  for (let i = 0; i < xs.length; i++) out[i] = (out[i] as number) / total;
}
