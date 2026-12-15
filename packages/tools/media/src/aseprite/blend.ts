import type { BlendMode } from "./file";
import { assertFits } from "./sizes";

type Blend = (backdrop: number, source: number) => number;

const multiply: Blend = (b, s) => b * s;
const screen: Blend = (b, s) => b + s - b * s;
const hardLight: Blend = (b, s) => (s <= 0.5 ? multiply(b, 2 * s) : screen(b, 2 * s - 1));

/** Of one channel, 0 to 1. The formulas are those of the W3C compositing specification. */
const BLENDS: Partial<Record<BlendMode, Blend>> = {
  normal: (_b, s) => s,
  multiply,
  screen,
  overlay: (b, s) => hardLight(s, b),
  darken: Math.min,
  lighten: Math.max,
  "color-dodge": (b, s) => (b === 0 ? 0 : s === 1 ? 1 : Math.min(1, b / (1 - s))),
  "color-burn": (b, s) => (b === 1 ? 1 : s === 0 ? 0 : 1 - Math.min(1, (1 - b) / s)),
  "hard-light": hardLight,
  "soft-light": (b, s) => {
    if (s <= 0.5) return b - (1 - 2 * s) * b * (1 - b);
    const d = b <= 0.25 ? ((16 * b - 12) * b + 4) * b : Math.sqrt(b);
    return b + (2 * s - 1) * (d - b);
  },
  difference: (b, s) => Math.abs(b - s),
  exclusion: (b, s) => b + s - 2 * b * s,
  addition: (b, s) => Math.min(1, b + s),
  subtract: (b, s) => Math.max(0, b - s),
  divide: (b, s) => (b === 0 ? 0 : b >= s ? 1 : b / s),
};

/** Straight alpha, 4 bytes per pixel. */
export interface Picture {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

export function emptyPicture(width: number, height: number): Picture {
  assertFits(`a picture of ${width} x ${height} pixels`, width * height * 4);
  return { width, height, data: new Uint8Array(width * height * 4) };
}

/** Draws `source` onto `target` with its corner at x, y. `opacity` is 0 to 1. Undefined for modes it does not know. */
export function drawOnto(
  target: Picture,
  source: Picture,
  { x, y, opacity, mode }: { x: number; y: number; opacity: number; mode: BlendMode },
): boolean {
  const blend = BLENDS[mode];
  if (!blend) return false;
  const [from, to] = [source.data, target.data];
  const lastRow = Math.min(source.height, target.height - y);
  const lastColumn = Math.min(source.width, target.width - x);
  for (let row = Math.max(0, -y); row < lastRow; row++) {
    for (let column = Math.max(0, -x); column < lastColumn; column++) {
      const s = (row * source.width + column) * 4;
      const alpha = ((from[s + 3] as number) / 255) * opacity;
      if (alpha === 0) continue;
      const t = ((row + y) * target.width + column + x) * 4;
      const below = (to[t + 3] as number) / 255;
      const total = alpha + below * (1 - alpha);
      for (let channel = 0; channel < 3; channel++) {
        const b = (to[t + channel] as number) / 255;
        const c = (from[s + channel] as number) / 255;
        const mixed = (1 - below) * c + below * blend(b, c);
        const value = (alpha * mixed + (1 - alpha) * below * b) / total;
        to[t + channel] = Math.round(value * 255);
      }
      to[t + 3] = Math.round(total * 255);
    }
  }
  return true;
}
