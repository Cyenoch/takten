import type { FrameHistory } from "@takten/debug";

/** Target frame budget at 60 Hz (ms). */
export const FRAME_BUDGET_MS = 1000 / 60;
/** Severe budget threshold at 30 Hz (ms). */
export const FRAME_SEVERE_MS = 1000 / 30;

export function formatMs(value: number): string {
  if (value < 10) return value.toFixed(2);
  if (value < 100) return value.toFixed(1);
  return String(Math.round(value));
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) {
    const kb = bytes / 1024;
    return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Maps an x coordinate in `[0, width]` to a frame index in `[0, length - 1]`.
 * Bars are right-aligned across `capacity` slots so each bar keeps a steady width.
 */
export function barIndexAtX(x: number, width: number, length: number, capacity: number): number {
  if (length <= 0 || width <= 0 || capacity <= 0) return -1;
  const offset = capacity - length;
  const raw = Math.floor((x / width) * capacity) - offset;
  return Math.max(0, Math.min(length - 1, raw));
}

/** Horizontal pixel span of bar `index` inside a canvas of `width` pixels. */
export function barRangeX(
  index: number,
  width: number,
  length: number,
  capacity: number,
): { readonly x: number; readonly w: number } {
  const slot = capacity - length + index;
  const x = (slot / capacity) * width;
  const next = ((slot + 1) / capacity) * width;
  return { x, w: Math.max(1, next - x) };
}

/**
 * Maps a click `(x, y)` on the bar canvas to a painted bar index in `[0, length - 1]`.
 * If the exact narrow bar does not reach up to `y`, snaps to the tallest bar within ±3 px
 * so clicking the upper body of a thin spike bar does not miss by a pixel.
 */
export function barIndexAtPoint(
  x: number,
  y: number,
  width: number,
  height: number,
  length: number,
  capacity: number,
  cpuAt: (index: number) => number,
  maxMs: number,
): number {
  const exact = barIndexAtX(x, width, length, capacity);
  if (exact < 0) return -1;
  const slotWidth = width / capacity;
  if (slotWidth >= 4 || maxMs <= 0 || height <= 2) return exact;
  const barTop = (idx: number) =>
    height - Math.max(2, Math.min(height - 2, (cpuAt(idx) / maxMs) * (height - 2)));
  if (y >= barTop(exact) - 2) return exact;
  const span = Math.ceil(3 / slotWidth);
  const lo = Math.max(0, exact - span);
  const hi = Math.min(length - 1, exact + span);
  let best = exact;
  let bestCpu = cpuAt(exact);
  for (let i = lo; i <= hi; i++) {
    const cpu = cpuAt(i);
    if (y >= barTop(i) - 3 && cpu > bestCpu) {
      best = i;
      bestCpu = cpu;
    }
  }
  return best;
}

/** Index of the frame with the largest CPU time, preferring non-stale frames. */
export function slowestFrameIndex(history: FrameHistory): number {
  const { length } = history;
  if (length === 0) return -1;
  let bestValid = -1;
  let bestValidCpu = -1;
  let bestAny = 0;
  let bestAnyCpu = -1;
  for (let i = 0; i < length; i++) {
    const cpu = history.cpuAt(i);
    if (cpu > bestAnyCpu) {
      bestAnyCpu = cpu;
      bestAny = i;
    }
    if (!history.isStaleAt(i) && cpu > bestValidCpu) {
      bestValidCpu = cpu;
      bestValid = i;
    }
  }
  return bestValid >= 0 ? bestValid : bestAny;
}
