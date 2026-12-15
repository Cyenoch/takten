export type ListenMode = "nearest" | "viewport-pan";

export interface LocatedListeners {
  readonly listeners: readonly Listener[];
  readonly mode: ListenMode;
}

export interface Listener {
  readonly x: number;
  readonly y: number;
  readonly panDistance: number;
  /** Normalized horizontal viewport center in `[0, 1]`. Default: `0.5`. */
  readonly viewportCenterX?: number;
}

export interface Spatialized {
  /** 0..1 */
  readonly gain: number;
  /** -1 left .. 1 right */
  readonly pan: number;
}

export const CENTERED: Spatialized = { gain: 1, pan: 0 };

const clampPan = (pan: number): number => Math.max(-1, Math.min(1, pan));

function attenuation(distance: number, minDistance: number, maxDistance: number): number {
  if (distance <= minDistance) return 1;
  if (distance < maxDistance) return (maxDistance - distance) / (maxDistance - minDistance);
  return 0;
}

/** Linear falloff from `minDistance` to `maxDistance`; pan from the horizontal offset. */
export function spatialize(
  listener: Listener,
  x: number,
  y: number,
  minDistance: number,
  maxDistance: number,
): Spatialized {
  const dx = x - listener.x;
  const gain = attenuation(Math.hypot(dx, y - listener.y), minDistance, maxDistance);
  const pan = listener.panDistance > 0 ? clampPan(dx / listener.panDistance) : 0;
  return { gain, pan };
}

/**
 * Aggregates spatial attenuation and stereo panning across 1+ listeners without double-volume summation.
 * Selects dominant listener `i* = argmax_i g_i` (breaking equal-gain ties by shortest distance).
 */
export function spatializeMany(
  listeners: readonly Listener[],
  x: number,
  y: number,
  minDistance: number,
  maxDistance: number,
  mode: ListenMode = "nearest",
): Spatialized {
  if (listeners.length === 0) return { gain: 0, pan: 0 };
  let best = listeners[0]!;
  let bestGain = -1;
  let bestDistance = Infinity;
  for (let i = 0; i < listeners.length; i++) {
    const listener = listeners[i]!;
    const distance = Math.hypot(x - listener.x, y - listener.y);
    const gain = attenuation(distance, minDistance, maxDistance);
    if (gain > bestGain || (gain === bestGain && distance < bestDistance)) {
      best = listener;
      bestGain = gain;
      bestDistance = distance;
    }
  }
  if (bestGain <= 0) return { gain: 0, pan: 0 };
  const localPan = best.panDistance > 0 ? clampPan((x - best.x) / best.panDistance) : 0;
  if (mode === "viewport-pan") {
    const rawCenter = best.viewportCenterX;
    const center =
      rawCenter !== undefined && Number.isFinite(rawCenter)
        ? Math.max(0, Math.min(1, rawCenter))
        : 0.5;
    return { gain: bestGain, pan: clampPan(0.55 * localPan + 0.45 * (2 * center - 1)) };
  }
  return { gain: bestGain, pan: localPan };
}
