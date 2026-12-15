import * as stylex from "@stylexjs/stylex";

/** Every colour of the interface, light and dark (Catppuccin Latte / Mocha). Colour only says what state something is in. */
export const color = stylex.defineVars({
  /** Behind and between the panels (Catppuccin crust). */
  frame: "light-dark(#dce0e8, #11111b)",
  /** Sidebar rail and titlebar surface (Catppuccin mantle). */
  rail: "light-dark(#e6e9ef, #181825)",
  /** Primary dock panels and active tab surface (Catppuccin base). */
  panel: "light-dark(#eff1f5, #1e1e2e)",
  /** Edit viewport backdrop behind game camera. */
  canvas: "light-dark(#dce0e8, #181825)",
  /** Whatever floats above the panels. */
  raised: "light-dark(#ffffff, #313244)",
  /** Control fill (inputs and secondary buttons). */
  field: "light-dark(#e2e6ee, #313244)",
  /** Interactive surface shifts. */
  hover: "light-dark(rgb(76 79 105 / 0.065), rgb(205 214 244 / 0.065))",
  pressed: "light-dark(rgb(76 79 105 / 0.12), rgb(205 214 244 / 0.12))",
  scrollbar: "light-dark(rgb(76 79 105 / 0.24), rgb(166 173 200 / 0.24))",
  scrollbarHover: "light-dark(rgb(76 79 105 / 0.40), rgb(166 173 200 / 0.40))",
  /** Around a patch of any colour, also one like the surface it is on. */
  outline: "light-dark(rgb(76 79 105 / 0.30), rgb(205 214 244 / 0.24))",
  line: "light-dark(rgb(76 79 105 / 0.12), rgb(205 214 244 / 0.09))",
  lineStrong: "light-dark(rgb(76 79 105 / 0.22), rgb(205 214 244 / 0.17))",

  ink: "light-dark(#4c4f69, #cdd6f4)",
  inkSecondary: "light-dark(#5c5f77, #bac2de)",
  muted: "light-dark(#5c5f77, #a6adc8)",
  disabled: "light-dark(#8c8fa1, #6c7086)",

  /** Selection, focus and what was switched on. */
  accent: "light-dark(#1856d6, #89b4fa)",
  accentHover: "light-dark(#1448b8, #b4befe)",
  accentSoft: "light-dark(#dce6fa, #313953)",
  onAccent: "light-dark(#ffffff, #11111b)",
  /** What comes from a prefab or differs from it. */
  prefab: "light-dark(#7c2ee0, #cba6f7)",
  /** A running game. */
  run: "light-dark(#a83f00, #fab387)",
  runSoft: "light-dark(#f8e4d7, #41363c)",
  onRun: "light-dark(#ffffff, #11111b)",
  error: "light-dark(#c20e35, #f38ba8)",
  errorSoft: "light-dark(#f6dde4, #402f42)",
  dangerSolid: "light-dark(#c20e35, #f38ba8)",
  onDanger: "light-dark(#ffffff, #11111b)",
  warning: "light-dark(#8a5508, #f9e2af)",
  warningSoft: "light-dark(#f5ead8, #3f3b41)",
  success: "light-dark(#256e18, #a6e3a1)",
  successSoft: "light-dark(#dcefe0, #323c3f)",
  info: "light-dark(#11697c, #74c7ec)",
  infoSoft: "light-dark(#d9ecf2, #2c394c)",

  shadow:
    "0 0 0 1px light-dark(rgb(76 79 105 / 0.12), rgb(205 214 244 / 0.10)), 0 10px 28px light-dark(rgb(76 79 105 / 0.16), rgb(17 17 27 / 0.56))",
  scrim: "light-dark(rgb(76 79 105 / 0.30), rgb(17 17 27 / 0.60))",
});

/** 15 Catppuccin icon hues for file/folder icons and semantic glyphs (WCAG >= 3.0:1 on panel & accentSoft). */
export const palette = stylex.defineVars({
  blue: "light-dark(#1e66f5, #89b4fa)",
  lavender: "light-dark(#5a70e8, #b4befe)",
  sapphire: "light-dark(#178296, #74c7ec)",
  sky: "light-dark(#0385b8, #89dceb)",
  teal: "light-dark(#158b92, #94e2d5)",
  green: "light-dark(#348722, #a6e3a1)",
  yellow: "light-dark(#b5700d, #f9e2af)",
  peach: "light-dark(#d65104, #fab387)",
  red: "light-dark(#d20f39, #f38ba8)",
  maroon: "light-dark(#cc3342, #eba0ac)",
  pink: "light-dark(#c44ca6, #f5c2e7)",
  mauve: "light-dark(#8839ef, #cba6f7)",
  flamingo: "light-dark(#c25555, #f2cdcd)",
  rosewater: "light-dark(#b56556, #f5e0dc)",
  muted: "light-dark(#6c6f85, #9399b2)",
});

/** What density changes. The values are the compact ones; `theme.ts` has the roomy ones. */
export const size = stylex.defineVars({
  control: "26px",
  row: "26px",
  bar: "38px",
  tab: "30px",
  /** Between panels, and around them. */
  gap: "4px",
  /** From the edge of a panel to what is in it. */
  inset: "8px",
  /** Between fields. */
  field: "3px",
  /** The column with the names of fields; wider panels give it more. */
  label: "96px",
  text: "12px",
  small: "11px",
});

export const space = stylex.defineConsts({
  xs: "2px",
  s: "4px",
  m: "6px",
  l: "8px",
  xl: "12px",
});

export const radius = stylex.defineConsts({
  sm: "4px",
  control: "6px",
  panel: "8px",
});

export const font = stylex.defineConsts({
  ui: '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif',
  /** For code, never for numbers. */
  code: 'ui-monospace, "SF Mono", "Cascadia Code", Menlo, Consolas, monospace',
  regular: 400,
  strong: 600,
});

export const motion = stylex.defineConsts({
  fast: "120ms",
  normal: "160ms",
  ease: "cubic-bezier(0.2, 0.8, 0.2, 1)",
});
