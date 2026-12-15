import { v2 } from "@takten/math";

import type { RawColor } from "./theme";

/** Red, green, blue in 0..255 and alpha in 0..1. */
export type Rgba = readonly [number, number, number, number];

export const TRANSPARENT: Rgba = [0, 0, 0, 0];

export const sameRgba = (a: Rgba, b: Rgba): boolean =>
  a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3];

const fromNumber = (rgb: number, alpha = 1): Rgba => [
  (rgb >> 16) & 255,
  (rgb >> 8) & 255,
  rgb & 255,
  alpha,
];

export function parseColor(color: RawColor): Rgba {
  if (typeof color === "number") return fromNumber(color);
  const digits = color.slice(1);
  if (/^[0-9a-f]{6}$/i.test(digits)) return fromNumber(parseInt(digits, 16));
  if (/^[0-9a-f]{8}$/i.test(digits)) {
    return fromNumber(parseInt(digits.slice(0, 6), 16), parseInt(digits.slice(6), 16) / 255);
  }
  throw new Error(
    `[ui] "${color}" is not a colour; use 0xRRGGBB, "#rrggbb", "#rrggbbaa" or a token`,
  );
}

export const toRgbNumber = (c: Rgba): number =>
  (Math.round(c[0]) << 16) | (Math.round(c[1]) << 8) | Math.round(c[2]);

export function toHex(c: Rgba): RawColor {
  const bytes = [c[0], c[1], c[2], c[3] * 255];
  return `#${bytes.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("")}`;
}

/** WCAG 2 contrast of two opaque colours, 1 to 21. */
export function contrast(a: RawColor, b: RawColor): number {
  const luminance = (color: RawColor) => {
    const linear = (v: number) => {
      const c = v / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    };
    const [r, g, bl] = parseColor(color);
    return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(bl);
  };
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** Writes premultiplied RGBA interpolation into `out` in-place (zero allocations). */
export function mixRgbaInto(
  from: Rgba,
  to: Rgba,
  t: number,
  out: [number, number, number, number],
): void {
  const alpha = v2.lerpScalar(from[3], to[3], t);
  if (alpha <= 0) {
    out[0] = to[0];
    out[1] = to[1];
    out[2] = to[2];
    out[3] = 0;
    return;
  }
  const invA = 1 / alpha;
  out[0] = v2.clamp(v2.lerpScalar(from[0] * from[3], to[0] * to[3], t) * invA, 0, 255);
  out[1] = v2.clamp(v2.lerpScalar(from[1] * from[3], to[1] * to[3], t) * invA, 0, 255);
  out[2] = v2.clamp(v2.lerpScalar(from[2] * from[3], to[2] * to[3], t) * invA, 0, 255);
  out[3] = Math.min(1, alpha);
}
