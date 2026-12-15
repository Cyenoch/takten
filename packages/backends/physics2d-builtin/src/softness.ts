/** Coefficients of a constraint that behaves like a damped spring, solved implicitly so that it never blows up. */
export interface Softness {
  /** Turns the position error into a velocity to correct. */
  readonly biasRate: number;
  readonly massScale: number;
  readonly impulseScale: number;
}

export const RIGID: Softness = { biasRate: 0, massScale: 1, impulseScale: 0 };

/** A spring with this many oscillations per second, at a step of `h` seconds. */
export function softness(hertz: number, damping: number, h: number): Softness {
  const omega = 2 * Math.PI * hertz;
  const a1 = 2 * damping + h * omega;
  const a2 = h * omega * a1;
  const a3 = 1 / (1 + a2);
  return { biasRate: omega / a1, massScale: a2 * a3, impulseScale: a3 };
}
