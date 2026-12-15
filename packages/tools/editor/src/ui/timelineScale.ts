/** What part of the time is on the screen. */
export interface TimeView {
  /** Seconds at the left edge. */
  readonly start: number;
  /** Pixels of a second. */
  readonly scale: number;
}

/** Pixels that are free before the start, so that a key there is not cut off. */
export const EDGE = 12;

export const xOf = ({ start, scale }: TimeView, seconds: number): number =>
  EDGE + (seconds - start) * scale;

export const secondsAt = ({ start, scale }: TimeView, x: number): number =>
  start + (x - EDGE) / scale;

/** Everything, with room behind the end to drag something there. */
export const fitting = (length: number, width: number): TimeView => ({
  start: 0,
  scale: Math.max(1, width - 2 * EDGE) / (length * 1.08),
});

/** Closest so that a step of 1/60 s is 160 px wide, farthest so that a minute fits into 300 px. */
const LIMITS = [5, 9600] as const;

/** What is at `x` stays there. */
export function zoomed(view: TimeView, factor: number, x: number): TimeView {
  const scale = Math.min(LIMITS[1], Math.max(LIMITS[0], view.scale * factor));
  const at = secondsAt(view, x);
  return { start: Math.max(0, at - (x - EDGE) / scale), scale };
}

/** The smallest of 1, 2, 5, 10, 20, ... times `unit` that takes at least `pixels`. */
export function tickOf(unit: number, pixelsPerUnit: number, pixels: number): number {
  const least = pixels / pixelsPerUnit;
  if (least <= 1) return unit;
  const ten = 10 ** Math.floor(Math.log10(least));
  const factor = [1, 2, 5, 10].find((n) => n * ten >= least * (1 - 1e-9)) as number;
  return factor * ten * unit;
}

/** Multiples of `tick` that are on the screen, as their numbers. */
export function ticksIn(view: TimeView, width: number, tick: number): readonly number[] {
  const first = Math.max(0, Math.ceil(secondsAt(view, 0) / tick - 1e-9));
  const last = Math.floor(secondsAt(view, width) / tick + 1e-9);
  return Array.from({ length: Math.max(0, last - first + 1) }, (_, i) => first + i);
}
