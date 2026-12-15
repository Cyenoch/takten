/** Hue, saturation and value, each from 0 to 1. */
export type Hsv = readonly [hue: number, saturation: number, value: number];

/** Of `#rrggbb`. Grey has the hue 0. */
export function hsvOf(hex: string): Hsv {
  const [r, g, b] = [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16) / 255) as [
    number,
    number,
    number,
  ];
  const most = Math.max(r, g, b);
  const range = most - Math.min(r, g, b);
  if (range === 0) return [0, 0, most];
  const sector =
    most === r ? (g - b) / range : most === g ? (b - r) / range + 2 : (r - g) / range + 4;
  return [((sector + 6) % 6) / 6, range / most, most];
}

export function hexOf([hue, saturation, value]: Hsv): string {
  const channel = (offset: number) => {
    const k = (offset + hue * 6) % 6;
    const part = value - value * saturation * Math.max(0, Math.min(k, 4 - k, 1));
    return Math.round(part * 255)
      .toString(16)
      .padStart(2, "0");
  };
  return `#${channel(5)}${channel(3)}${channel(1)}`;
}
