/** Official Catppuccin v1.8.0 Mocha palette subset for the desktop shell. */
export const CATPPUCCIN_MOCHA = {
  rosewater: "#f5e0dc",
  flamingo: "#f2cdcd",
  pink: "#f5c2e7",
  mauve: "#cba6f7",
  red: "#f38ba8",
  maroon: "#eba0ac",
  peach: "#fab387",
  yellow: "#f9e2af",
  green: "#a6e3a1",
  teal: "#94e2d5",
  sky: "#89dceb",
  sapphire: "#74c7ec",
  blue: "#89b4fa",
  lavender: "#b4befe",
  text: "#cdd6f4",
  subtext1: "#bac2de",
  subtext0: "#a6adc8",
  overlay2: "#9399b2",
  overlay1: "#7f849c",
  overlay0: "#6c7086",
  surface2: "#585b70",
  surface1: "#45475a",
  surface0: "#313244",
  base: "#1e1e2e",
  mantle: "#181825",
  crust: "#11111b",
} as const;

const HEX_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;

/** Converts a `#rrggbb` hex color and alpha `[0, 1]` to a CSS `rgba(...)` string. */
export function hexToRgba(hex: string, alpha: number): string {
  if (!HEX_COLOR_PATTERN.test(hex)) {
    throw new Error(`Invalid #rrggbb hex color: ${JSON.stringify(hex)}`);
  }
  if (!Number.isFinite(alpha) || alpha < 0 || alpha > 1) {
    throw new Error(`Invalid alpha value: ${String(alpha)}`);
  }
  const value = Number.parseInt(hex.slice(1), 16);
  const r = (value >>> 16) & 0xff;
  const g = (value >>> 8) & 0xff;
  const b = value & 0xff;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}
