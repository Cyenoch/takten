/** Absorbs rounding, so 6 steps of 1/6 frame reach the next frame on the 6th step and not the 7th. */
const EPSILON = 1e-6;

interface AnimationState {
  readonly fps: number;
  readonly loop: boolean;
  playing: boolean;
  position: number;
}

export function advanceAnimation(anim: AnimationState, dt: number, length: number): void {
  const next = anim.position + anim.fps * dt;
  if (anim.loop) {
    anim.position = next - length * Math.floor((next + EPSILON) / length);
  } else if (next + EPSILON >= length && anim.fps > 0) {
    anim.position = length - 1;
    anim.playing = false;
  } else if (next <= EPSILON && anim.fps < 0) {
    anim.position = 0;
    anim.playing = false;
  } else {
    anim.position = next;
  }
}

/** Index of the frame shown at `position`; positions outside the sequence show its first or last frame. */
export function frameAt(position: number, length: number): number {
  return Math.min(length - 1, Math.max(0, Math.floor(position + EPSILON)));
}
