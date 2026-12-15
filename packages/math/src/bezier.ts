/** Cubic Bezier through `a` and `d` with control values `b` and `c`, at `u` in [0, 1]. One call per axis. */
export function cubicBezier(a: number, b: number, c: number, d: number, u: number): number {
  const v = 1 - u;
  return v * v * v * a + 3 * v * v * u * b + 3 * v * u * u * c + u * u * u * d;
}

/**
 * The `u` at which a curve running from 0 to 1 with control values `b` and `c` reaches `x`.
 * `b` and `c` must be in [0, 1], which makes the curve monotonic.
 */
export function solveCubicBezier(b: number, c: number, x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  let lo = 0;
  let hi = 1;
  let u = x;
  let step = hi - lo;
  for (let i = 0; i < 64; i++) {
    const error = cubicBezier(0, b, c, 1, u) - x;
    if (error === 0) break;
    if (error > 0) hi = u;
    else lo = u;
    const v = 1 - u;
    const slope = 3 * v * v * b + 6 * v * u * (c - b) + 3 * u * u * (1 - c);
    const newton = u - error / slope;
    // Newton leaves the bracket or stalls where the curve is nearly flat (also for a slope of 0).
    if (newton > lo && newton < hi && Math.abs(2 * error) <= Math.abs(step * slope)) {
      step = Math.abs(newton - u);
      u = newton;
      if (step <= 1e-12) break;
    } else {
      step = hi - lo;
      u = (lo + hi) / 2;
      if (step <= 1e-12 || u === lo || u === hi) break;
    }
  }
  return u;
}
