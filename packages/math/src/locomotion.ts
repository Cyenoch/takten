import { detHypot } from "./detMath";
import { set, vec2, type Vec2 } from "./vec2";

/** Limit the length of a velocity change, including diagonal steering. Zero means immediate. */
export function approachVelocity(
  x: number,
  y: number,
  desiredX: number,
  desiredY: number,
  limits: { readonly acceleration: number; readonly braking: number },
  dt: number,
  out: Vec2 = vec2(),
): Vec2 {
  const limit = (desiredX || desiredY ? limits.acceleration : limits.braking) * dt;
  const dx = desiredX - x,
    dy = desiredY - y;
  const distance = detHypot(dx, dy);
  if (limit === 0 || distance <= limit) return set(out, desiredX, desiredY);
  return set(out, x + (dx * limit) / distance, y + (dy * limit) / distance);
}

interface JumpState {
  readonly graceSteps: number;
  readonly jumpSpeed: number;
  readonly releaseSpeed: number;
  buffered: number;
  grace: number;
  cut: boolean;
}

/** One eligible decision. A press starts with N + 1 decisions including this one. */
export function advanceJump(
  state: JumpState,
  supported: boolean,
  speed: number,
  gravityDelta: number,
) {
  if (supported) state.grace = state.graceSteps;
  const takeoff = state.jumpSpeed > 0 && state.buffered > 0 && (supported || state.grace > 0);
  if (takeoff) {
    state.buffered = state.grace = 0;
    speed = state.jumpSpeed;
  } else {
    if (state.buffered > 0) state.buffered--;
    if (!supported && state.grace > 0) state.grace--;
    speed = supported ? 0 : speed + gravityDelta;
  }
  if (state.cut && state.releaseSpeed > 0 && speed > state.releaseSpeed) speed = state.releaseSpeed;
  if (!state.buffered) state.cut = false;
  return { takeoff, speed };
}
