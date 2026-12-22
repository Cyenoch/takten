import { tickOf } from "../../ui/timelineScale";

/** Least pixels between two ticks of the scrubber. */
const TICK_ROOM = 8;

/** Steps as time of the game: `1:02.50`. */
export function formatStepTime(step: number, stepRate: number): string {
  const hundredths = Math.round((step * 100) / stepRate);
  const minutes = Math.floor(hundredths / 6000);
  const seconds = (hundredths % 6000) / 100;
  return `${minutes}:${seconds.toFixed(2).padStart(5, "0")}`;
}

export interface ScrubberTicks {
  /** Steps between two ticks: one step, or 1, 2, 5, 10, ... tenths of a second. */
  readonly every: number;
  /** Every how many ticks one is long. */
  readonly longEvery: number;
  readonly steps: readonly number[];
}

/** Ticks at round times that are at least `TICK_ROOM` pixels apart on a track of `width` pixels. */
export function scrubberTicks(
  first: number,
  end: number,
  width: number,
  stepRate: number,
): ScrubberTicks {
  const span = end - first;
  if (span <= 0 || width <= 0) return { every: 1, longEvery: 5, steps: [] };
  const tenth = stepRate / 10;
  const perStep = width / span;
  // Every step when there is room for that, else round tenths of a second.
  const every =
    perStep >= TICK_ROOM ? 1 : Math.max(1, Math.round(tickOf(tenth, perStep * tenth, TICK_ROOM)));
  const steps: number[] = [];
  for (let step = Math.ceil(first / every) * every; step <= end; step += every) steps.push(step);
  // 1 and 2 are long every 10 and 5, 5 every 2: the long ones are round again.
  const leading = every === 1 ? 1 : Number(String(Math.round(every / tenth))[0]);
  return { every, longEvery: leading === 5 ? 2 : leading === 2 ? 5 : 10, steps };
}

/** The step under the pointer, on a track whose ends are half a thumb inside of `left` and `left + width`. */
export function stepAtPointer(
  clientX: number,
  track: { readonly left: number; readonly width: number },
  first: number,
  end: number,
  inset: number,
  lane: "input" | "ruler" = "ruler",
): number {
  const usable = Math.max(1, track.width - 2 * inset);
  const pixels = Math.min(usable, Math.max(0, clientX - track.left - inset));
  const at = first + (pixels * (end - first)) / usable;
  // Input N spans (N − 1, N]. The ruler seeks to the nearest boundary.
  return lane === "input" ? Math.ceil(at) : Math.round(at);
}
