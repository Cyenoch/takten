import * as stylex from "@stylexjs/stylex";

import type { DarkFlavor, ThemeFlavor } from "./catppuccin";
import { color, font, palette, size } from "./tokens.stylex";

export type { DarkFlavor, ThemeFlavor };
export type Scheme = "system" | "light" | "dark";
export type Density = "compact" | "roomy";

const roomy = stylex.createTheme(size, {
  control: "30px",
  row: "30px",
  bar: "42px",
  tab: "34px",
  gap: "4px",
  inset: "10px",
  field: "6px",
  label: "104px",
  text: "13px",
  small: "12px",
});

export const macchiatoColor = stylex.createTheme(color, {
  frame: "light-dark(#dce0e8, #181926)",
  rail: "light-dark(#e6e9ef, #1e2030)",
  panel: "light-dark(#eff1f5, #24273a)",
  canvas: "light-dark(#dce0e8, #1e2030)",
  raised: "light-dark(#ffffff, #363a4f)",
  field: "light-dark(#e2e6ee, #363a4f)",
  hover: "light-dark(rgb(76 79 105 / 0.065), rgb(202 211 245 / 0.065))",
  pressed: "light-dark(rgb(76 79 105 / 0.12), rgb(202 211 245 / 0.12))",
  scrollbar: "light-dark(rgb(76 79 105 / 0.24), rgb(165 173 203 / 0.24))",
  scrollbarHover: "light-dark(rgb(76 79 105 / 0.40), rgb(165 173 203 / 0.40))",
  outline: "light-dark(rgb(76 79 105 / 0.30), rgb(202 211 245 / 0.24))",
  line: "light-dark(rgb(76 79 105 / 0.12), rgb(202 211 245 / 0.09))",
  lineStrong: "light-dark(rgb(76 79 105 / 0.22), rgb(202 211 245 / 0.17))",

  ink: "light-dark(#4c4f69, #cad3f5)",
  inkSecondary: "light-dark(#5c5f77, #b8c0e0)",
  muted: "light-dark(#5c5f77, #a5adcb)",
  disabled: "light-dark(#8c8fa1, #6e738d)",

  accent: "light-dark(#1856d6, #8aadf4)",
  accentHover: "light-dark(#1448b8, #b7bdf8)",
  accentSoft: "light-dark(#dce6fa, #363e5c)",
  onAccent: "light-dark(#ffffff, #181926)",
  prefab: "light-dark(#7c2ee0, #c6a0f6)",
  run: "light-dark(#a83f00, #f5a97f)",
  runSoft: "light-dark(#f8e4d7, #463b45)",
  onRun: "light-dark(#ffffff, #181926)",
  error: "light-dark(#c20e35, #ed8796)",
  errorSoft: "light-dark(#f6dde4, #443348)",
  dangerSolid: "light-dark(#c20e35, #ed8796)",
  onDanger: "light-dark(#ffffff, #181926)",
  warning: "light-dark(#8a5508, #eed49f)",
  warningSoft: "light-dark(#f5ead8, #44404a)",
  success: "light-dark(#256e18, #a6da95)",
  successSoft: "light-dark(#dcefe0, #38424a)",
  info: "light-dark(#11697c, #7dc4e4)",
  infoSoft: "light-dark(#d9ecf2, #323f56)",

  shadow:
    "0 0 0 1px light-dark(rgb(76 79 105 / 0.12), rgb(202 211 245 / 0.10)), 0 10px 28px light-dark(rgb(76 79 105 / 0.16), rgb(24 25 38 / 0.56))",
  scrim: "light-dark(rgb(76 79 105 / 0.30), rgb(24 25 38 / 0.56))",
});

export const macchiatoPalette = stylex.createTheme(palette, {
  blue: "light-dark(#1e66f5, #8aadf4)",
  lavender: "light-dark(#5a70e8, #b7bdf8)",
  sapphire: "light-dark(#178296, #7dc4e4)",
  sky: "light-dark(#0385b8, #91d7e3)",
  teal: "light-dark(#158b92, #8bd5ca)",
  green: "light-dark(#348722, #a6da95)",
  yellow: "light-dark(#b5700d, #eed49f)",
  peach: "light-dark(#d65104, #f5a97f)",
  red: "light-dark(#d20f39, #ed8796)",
  maroon: "light-dark(#cc3342, #ee99a0)",
  pink: "light-dark(#c44ca6, #f5bde6)",
  mauve: "light-dark(#8839ef, #c6a0f6)",
  flamingo: "light-dark(#c25555, #f0c6c6)",
  rosewater: "light-dark(#b56556, #f4dbd6)",
  muted: "light-dark(#6c6f85, #939ab7)",
});

export const frappeColor = stylex.createTheme(color, {
  frame: "light-dark(#dce0e8, #232634)",
  rail: "light-dark(#e6e9ef, #292c3c)",
  panel: "light-dark(#eff1f5, #303446)",
  canvas: "light-dark(#dce0e8, #292c3c)",
  raised: "light-dark(#ffffff, #414559)",
  field: "light-dark(#e2e6ee, #414559)",
  hover: "light-dark(rgb(76 79 105 / 0.065), rgb(198 208 245 / 0.065))",
  pressed: "light-dark(rgb(76 79 105 / 0.12), rgb(198 208 245 / 0.12))",
  scrollbar: "light-dark(rgb(76 79 105 / 0.24), rgb(165 173 206 / 0.24))",
  scrollbarHover: "light-dark(rgb(76 79 105 / 0.40), rgb(165 173 206 / 0.40))",
  outline: "light-dark(rgb(76 79 105 / 0.30), rgb(198 208 245 / 0.24))",
  line: "light-dark(rgb(76 79 105 / 0.12), rgb(198 208 245 / 0.10))",
  lineStrong: "light-dark(rgb(76 79 105 / 0.22), rgb(198 208 245 / 0.18))",

  ink: "light-dark(#4c4f69, #c6d0f5)",
  inkSecondary: "light-dark(#5c5f77, #b5bfe2)",
  muted: "light-dark(#5c5f77, #b5bfe2)",
  disabled: "light-dark(#8c8fa1, #737994)",

  accent: "light-dark(#1856d6, #8caaee)",
  accentHover: "light-dark(#1448b8, #babbf1)",
  accentSoft: "light-dark(#dce6fa, #404968)",
  onAccent: "light-dark(#ffffff, #232634)",
  prefab: "light-dark(#7c2ee0, #ca9ee6)",
  run: "light-dark(#a83f00, #ef9f76)",
  runSoft: "light-dark(#f8e4d7, #4f444f)",
  onRun: "light-dark(#ffffff, #232634)",
  error: "light-dark(#c20e35, #e78284)",
  errorSoft: "light-dark(#f6dde4, #4d3e4f)",
  dangerSolid: "light-dark(#c20e35, #e78284)",
  onDanger: "light-dark(#ffffff, #232634)",
  warning: "light-dark(#8a5508, #e5c890)",
  warningSoft: "light-dark(#f5ead8, #4d4954)",
  success: "light-dark(#256e18, #a6d189)",
  successSoft: "light-dark(#dcefe0, #424c55)",
  info: "light-dark(#11697c, #85c1dc)",
  infoSoft: "light-dark(#d9ecf2, #3d4a62)",

  shadow:
    "0 0 0 1px light-dark(rgb(76 79 105 / 0.12), rgb(198 208 245 / 0.10)), 0 10px 28px light-dark(rgb(76 79 105 / 0.16), rgb(35 38 52 / 0.56))",
  scrim: "light-dark(rgb(76 79 105 / 0.30), rgb(35 38 52 / 0.52))",
});

export const frappePalette = stylex.createTheme(palette, {
  blue: "light-dark(#1e66f5, #8caaee)",
  lavender: "light-dark(#5a70e8, #babbf1)",
  sapphire: "light-dark(#178296, #85c1dc)",
  sky: "light-dark(#0385b8, #99d1db)",
  teal: "light-dark(#158b92, #81c8be)",
  green: "light-dark(#348722, #a6d189)",
  yellow: "light-dark(#b5700d, #e5c890)",
  peach: "light-dark(#d65104, #ef9f76)",
  red: "light-dark(#d20f39, #e78284)",
  maroon: "light-dark(#cc3342, #ea999c)",
  pink: "light-dark(#c44ca6, #f4b8e4)",
  mauve: "light-dark(#8839ef, #ca9ee6)",
  flamingo: "light-dark(#c25555, #eebebe)",
  rosewater: "light-dark(#b56556, #f2d5cf)",
  muted: "light-dark(#6c6f85, #949cbb)",
});

const styles = stylex.create({
  page: {
    backgroundColor: color.frame,
    color: color.ink,
    fontFamily: font.ui,
    fontSize: size.text,
    lineHeight: 1.45,
    accentColor: color.accent,
    scrollbarColor: `${color.scrollbar} transparent`,
    "--tk-muted": color.muted,
    "--tk-accent": color.accent,
    "--tk-accent-soft": color.accentSoft,
    "--tk-ink": color.ink,
    "--tk-scrollbar": color.scrollbar,
    "--tk-scrollbar-hover": color.scrollbarHover,
  },
});

export function resolveFlavor(
  scheme: Scheme,
  darkFlavor: DarkFlavor = "mocha",
  page?: Document,
): ThemeFlavor {
  if (scheme === "light") return "latte";
  if (scheme === "dark") return darkFlavor;
  const view = page?.defaultView ?? (typeof window !== "undefined" ? window : undefined);
  if (view && typeof view.matchMedia === "function") {
    return view.matchMedia("(prefers-color-scheme: dark)").matches ? darkFlavor : "latte";
  }
  return "latte";
}

/** On the page itself, because menus and dialogs are not inside the editor's element. */
export function applyTheme(
  scheme: Scheme,
  density: Density,
  page: Document = document,
  darkFlavor: DarkFlavor = "mocha",
): void {
  page.documentElement.style.colorScheme = scheme === "system" ? "" : scheme;
  if (page.documentElement.dataset) {
    page.documentElement.dataset.flavor = resolveFlavor(scheme, darkFlavor, page);
  }
  page.body.className =
    stylex.props(
      styles.page,
      density === "roomy" && roomy,
      darkFlavor === "macchiato" && [macchiatoColor, macchiatoPalette],
      darkFlavor === "frappe" && [frappeColor, frappePalette],
    ).className ?? "";
}
