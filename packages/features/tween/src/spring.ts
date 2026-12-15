import { DET_EXP_MIN, detCos, detExp, detSin } from "@takten/math";

const safeDecay = (exponent: number): number => (exponent < DET_EXP_MIN ? 0 : detExp(exponent));

export interface SpringState {
  value: number;
  /** Per second. */
  velocity: number;
}

export interface SpringOptions {
  /** Swings per second; higher is stiffer. 0 pulls at nothing. */
  readonly frequency: number;
  /** 0 swings for ever, 1 comes to rest as fast as it can without swinging past, above 1 creeps. */
  readonly damping: number;
}

/** So close to 1 the other formulas divide by almost nothing. */
const CRITICAL = 1e-6;

/** Velocity-to-position scale factor used for spring settlement checks. */
export const SPRING_REST_SPEED = 50;
/** Default positional settlement threshold for springs. */
export const DEFAULT_SPRING_PRECISION = 0.001;

/** Validates spring parameters and throws contextual errors at API boundaries. */
export function validateSpringOptions(options: SpringOptions, prefix = "[tween]"): void {
  if (!Number.isFinite(options.frequency) || options.frequency <= 0) {
    throw new Error(
      `${prefix} spring.frequency must be a finite number > 0, got ${options.frequency}`,
    );
  }
  if (!Number.isFinite(options.damping) || options.damping < 0) {
    throw new Error(
      `${prefix} spring.damping must be a finite number >= 0, got ${options.damping}`,
    );
  }
}

/** Validates spring settlement precision threshold. */
export function validateSpringPrecision(precision: number, prefix = "[tween]"): number {
  if (!Number.isFinite(precision) || precision <= 0) {
    throw new Error(`${prefix} precision must be a finite number > 0, got ${precision}`);
  }
  return precision;
}

/** Returns true when a spring has settled within `precision` of `goal`. */
export function isSpringAtRest(
  value: number,
  goal: number,
  velocity: number,
  precision: number,
): boolean {
  return Math.abs(value - goal) <= precision && Math.abs(velocity) <= precision * SPRING_REST_SPEED;
}

/**
 * Moves `state` on by `dt` seconds on a spring that pulls it to `goal`. Change the goal whenever you like, the value
 * and its velocity go on from where they are. This is the exact solution: one long step ends where many short ones
 * do, and no step is too long. It only uses deterministic math, so it is safe in the simulation.
 */
export function springStep(
  state: SpringState,
  goal: number,
  { frequency, damping }: SpringOptions,
  dt: number,
): void {
  const { velocity } = state;
  const offset = state.value - goal;
  const w = 2 * Math.PI * frequency;
  const drag = damping * w;
  const push = velocity + drag * offset;
  const spread = damping * damping - 1;
  if (Math.abs(spread) < CRITICAL || w === 0) {
    const decay = safeDecay(-drag * dt);
    if (decay === 0) {
      state.value = goal;
      state.velocity = 0;
      return;
    }
    state.value = goal + decay * (offset + push * dt);
    state.velocity = decay * (velocity - drag * push * dt);
    return;
  }
  if (spread < 0) {
    const decay = safeDecay(-drag * dt);
    if (decay === 0) {
      state.value = goal;
      state.velocity = 0;
      return;
    }
    const swing = w * Math.sqrt(-spread);
    const cos = detCos(swing * dt);
    const sin = detSin(swing * dt);
    const side = push / swing;
    state.value = goal + decay * (offset * cos + side * sin);
    state.velocity = decay * (velocity * cos - (swing * offset + drag * side) * sin);
    return;
  }
  const root = w * Math.sqrt(spread);
  // Two decays, a slow and a fast one. The slow rate is written so that nothing cancels out.
  const fast = drag + root;
  const slow = (w * w) / fast;
  const a = (velocity + fast * offset) / (2 * root);
  const b = offset - a;
  const dSlow = safeDecay(-slow * dt);
  const dFast = safeDecay(-fast * dt);
  if (dSlow === 0 && dFast === 0) {
    state.value = goal;
    state.velocity = 0;
    return;
  }
  const slowly = dSlow === 0 ? 0 : a * dSlow;
  const quickly = dFast === 0 ? 0 : b * dFast;
  state.value = goal + slowly + quickly;
  state.velocity = -slow * slowly - fast * quickly;
}
