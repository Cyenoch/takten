/** Colours with alpha are one unsigned integer, 0xRRGGBBAA, not premultiplied. `mixColor` in `@takten/tween` mixes them. */
export const WHITE = 0xffffffff;

/** "#rrggbb" or "#rrggbbaa" as 0xRRGGBBAA. */
export function parseColor(text: string): number {
  if (!/^#(?:[\da-f]{6}|[\da-f]{8})$/i.test(text)) {
    throw new Error(`expected a color like "#ff8800" or "#ff880080", got "${text}"`);
  }
  return Number.parseInt(text.slice(1).padEnd(8, "f"), 16);
}

/** The way back: "#rrggbbaa" for 0xRRGGBBAA, or "#rrggbb" for 0xRRGGBB, which fields without alpha hold. */
export const colorText = (color: number, alpha: boolean): string =>
  `#${color.toString(16).padStart(alpha ? 8 : 6, "0")}`;

/** Multiplies two 0xRRGGBBAA colours. */
export function multiplyColors(a: number, b: number): number {
  if (a === WHITE) return b;
  if (b === WHITE) return a;
  let out = 0;
  for (let shift = 0; shift < 32; shift += 8) {
    out |= Math.round((((a >>> shift) & 0xff) * ((b >>> shift) & 0xff)) / 255) << shift;
  }
  return out >>> 0;
}
