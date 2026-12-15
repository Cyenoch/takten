import { detExp, detLog, v2, type Vec2 } from "@takten/math";

export type Vec = Readonly<Vec2>;

export const ZERO: Vec = Object.freeze(v2.vec2());

/** How a gamepad stick, axis or trigger is read. Players may change it, see `Bindings.tune`. */
export interface Tuning {
  /** Pushes below this read as 0; the rest is rescaled to start at 0. Radial for sticks. Default 0.2. */
  readonly deadzone?: number;
  /** Pushes beyond this read as 1, for worn sticks that never get there. Default 1. */
  readonly saturation?: number;
  /** Response curve: the rescaled push to this power. Above 1 gives finer control near the centre. Default 1. */
  readonly exponent?: number;
  /** Also inverts a single axis. */
  readonly invertX?: boolean;
  readonly invertY?: boolean;
}

export const DEFAULT_TUNING: Required<Tuning> = {
  deadzone: 0.2,
  saturation: 1,
  exponent: 1,
  invertX: false,
  invertY: false,
};

/** What is wrong with the values, or undefined. */
export function tuningProblem(tuning: Required<Tuning>): string | undefined {
  const { deadzone, saturation, exponent } = tuning;
  if (!(deadzone >= 0 && deadzone < saturation && saturation <= 1)) {
    return `needs 0 <= deadzone < saturation <= 1, got ${deadzone} and ${saturation}`;
  }
  return exponent >= 0.1 && exponent <= 10
    ? undefined
    : `exponent must be in [0.1, 10], got ${exponent}`;
}

export function clampLength(v: Vec): Vec {
  return v2.length(v) > 1 ? v2.normalize(v2.vec2(), v) : v;
}

/** Radial, so a diagonal push is not pulled towards an axis. Rescaled so the output starts at 0. */
export function applyDeadzone(v: Vec, deadzone: number, saturation = 1, exponent = 1): Vec {
  const len = v2.length(v);
  if (len <= deadzone) return ZERO;
  const push = Math.min(1, (len - deadzone) / (saturation - deadzone));
  const shaped = exponent === 1 ? push : detExp(exponent * detLog(push));
  return v2.scale(v2.vec2(), v, shaped / len);
}

export function applyTuning(v: Vec, t: Required<Tuning>): Vec {
  const { x, y } = applyDeadzone(v, t.deadzone, t.saturation, t.exponent);
  return { x: t.invertX ? -x : x, y: t.invertY ? -y : y };
}
