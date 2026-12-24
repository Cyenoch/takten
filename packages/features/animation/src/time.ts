import { v2 } from "@takten/math";

export const LOOP_MODES = ["none", "loop", "pingPong"] as const;
export type LoopMode = (typeof LOOP_MODES)[number];

/**
 * Playback time is a whole number of ticks, so a clip played at 0.1 speed reaches a key on the exact step.
 * Speeds are rounded to thousandths.
 */
export const TICKS_PER_STEP = 1000;
/** Twice this (a ping-pong period) still fits an `i32`. */
export const MAX_TICKS = 0x3fffffff;

export function toTicks(seconds: number, stepDt: number, what: string): number {
  const ticks = Math.round((seconds / stepDt) * TICKS_PER_STEP);
  if (!(ticks >= 0 && ticks <= MAX_TICKS)) {
    throw new Error(`[animation] ${what}: ${seconds} seconds is negative or too long`);
  }
  return ticks;
}

/** Fades are counted in whole steps and stored in `u16` fields. */
export function toFadeSteps(seconds: number, stepDt: number): number {
  const steps = Math.round(seconds / stepDt);
  if (!(steps >= 0 && steps <= 0xffff)) {
    throw new Error(`[animation] a fade of ${seconds} seconds is negative or too long`);
  }
  return steps;
}

/** Ticks until playback repeats itself. */
export const periodOf = (length: number, loop: LoopMode): number =>
  loop === "pingPong" ? 2 * length : length;

/** Position inside the clip for a playback time in `[0, period]`. */
export const clipTimeAt = (time: number, length: number, loop: LoopMode): number =>
  loop === "pingPong" && time > length ? 2 * length - time : time;

export function advanceTime(time: number, delta: number, length: number, loop: LoopMode): number {
  const next = time + delta;
  if (loop === "none") return v2.clamp(next, 0, length);
  const period = periodOf(length, loop);
  return next - period * Math.floor(next / period);
}

/** Whether this advance reaches the end of the clip, or completes a round of a looping one. */
export function reachesEnd(time: number, delta: number, length: number, loop: LoopMode): boolean {
  return delta > 0 ? time + delta >= periodOf(length, loop) : time + delta <= 0;
}

/**
 * Visits the cues an advance from `from` by `delta` passes, in the order it passes them, however many rounds it
 * covers. The start is excluded and the end included, so consecutive advances visit each cue once per pass.
 * Where a loop wraps, the cues at its end and at its start are both visited; where a ping-pong turns, once.
 * `scale` converts cue times to the unit of `length`.
 */
export function eachCue<T extends { readonly time: number }>(
  cues: readonly T[],
  length: number,
  loop: LoopMode,
  from: number,
  delta: number,
  scale: number,
  visit: (cue: T, position: number, ascending: boolean) => void,
): void {
  if (cues.length === 0 || delta === 0) return;
  const forward = delta > 0;
  const to = loop === "none" ? v2.clamp(from + delta, 0, length) : from + delta;
  const pingPong = loop === "pingPong";
  const passOf = (time: number) =>
    forward ? Math.floor(time / length) : Math.ceil(time / length) - 1;
  const first = passOf(from);
  const last = loop === "none" ? 0 : passOf(to);
  const step = forward ? 1 : -1;
  for (let pass = first; forward ? pass <= last : pass >= last; pass += step) {
    const start = pass * length;
    const mirrored = pingPong && (pass & 1) !== 0;
    const ascending = forward !== mirrored;
    const entry = pass === first ? from - start : forward ? 0 : length;
    // A loop enters its next pass on the cue at that edge; a ping-pong has just visited it.
    const inclusive = pass !== first && !pingPong;
    // Reverse time groups, keeping authored track order for simultaneous events.
    let cursor = ascending ? 0 : cues.length;
    while (ascending ? cursor < cues.length : cursor > 0) {
      const end = ascending ? cursor + 1 : cursor;
      let firstCue = end - 1;
      if (!ascending)
        while (firstCue > 0 && cues[firstCue - 1]!.time === cues[end - 1]!.time) firstCue--;
      cursor = ascending ? end : firstCue;
      const cue = cues[firstCue]!;
      const at = cue.time * scale;
      const x = mirrored ? length - at : at;
      const entered = inclusive || (forward ? x > entry : x < entry);
      const reached = forward ? start + x <= to : start + x >= to;
      if (entered && reached)
        for (let i = firstCue; i < end; i++) visit(cues[i]!, start + x, ascending);
    }
  }
}
