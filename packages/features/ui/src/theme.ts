import type { AssetPath } from "@takten/assets";
import type { EaseName } from "@takten/tween";

import type { Style } from "./style";

export type ColorToken =
  /** Behind everything. */
  | "background"
  /** Panels and dialogs. */
  | "surface"
  /** Tracks and fields set into a surface. */
  | "sunken"
  | "border"
  /** Outlines of controls; visible enough to find the control by. */
  | "borderStrong"
  | "text"
  | "textMuted"
  | "neutral"
  | "neutralHover"
  | "neutralPressed"
  | "accent"
  | "accentHover"
  | "accentPressed"
  | "onAccent"
  | "danger"
  | "dangerHover"
  | "dangerPressed"
  | "onDanger"
  | "success"
  | "onSuccess"
  | "warning"
  | "onWarning"
  | "focus"
  /** Over the game while a dialog is open. */
  | "scrim";

export type SpaceToken = "none" | "xs" | "sm" | "md" | "lg" | "xl";
export type RadiusToken = "none" | "sm" | "md" | "lg" | "full";
export type FontSizeToken = "xs" | "sm" | "md" | "lg" | "xl" | "xxl";
export type ShadowToken = "none" | "sm" | "md" | "lg";
/** `spring` and `bouncy` go on with the speed they have when their target changes. */
export type MotionToken = "none" | "fast" | "normal" | "slow" | "spring" | "bouncy";
export const SOUND_TOKENS = ["press", "focus"] as const;
export type SoundToken = (typeof SOUND_TOKENS)[number];
export type ControlSize = "sm" | "md" | "lg";

/** 0xRRGGBB, "#rrggbb" or "#rrggbbaa". */
export type RawColor = number | `#${string}`;

/** A token may carry an opacity in percent: "accent/40". */
export type Color = RawColor | ColorToken | `${ColorToken}/${number}` | "transparent";

export interface Shadow {
  readonly color: Color;
  readonly x?: number;
  readonly y: number;
  readonly blur: number;
  readonly spread?: number;
  readonly inset?: boolean;
}

export interface Motion {
  /** Seconds. */
  readonly duration: number;
  readonly ease?: EaseName;
  /** Makes it a spring: 0 does not swing over its target; below 1. */
  readonly bounce?: number;
  /** Poses per second, for a hand-drawn look. */
  readonly fps?: number;
}

export interface Theme {
  readonly name: string;
  readonly colors: Readonly<Record<ColorToken, RawColor>>;
  readonly space: Readonly<Record<SpaceToken, number>>;
  readonly radius: Readonly<Record<RadiusToken, number>>;
  readonly fontSize: Readonly<Record<FontSizeToken, number>>;
  readonly shadow: Readonly<Record<ShadowToken, Shadow | undefined>>;
  readonly motion: Readonly<Record<MotionToken, Motion>>;
  /** Heights of buttons, fields and the like. Touch needs 44 px, so `md` is not smaller. */
  readonly control: Readonly<Record<ControlSize, number>>;
  /** Font asset handle; 0 is the default font. */
  readonly font: number;
  readonly lineHeight: number;
  /** Played through `@takten/audio`. `press` is for every `onPress` without a `pressSound`, `focus` for arrow keys. */
  readonly sounds: { readonly [K in SoundToken]?: AssetPath<"sound"> };
  /**
   * Looks of the named parts of controls, such as the card of a tip: a style, or a function of the part's state.
   * Component libraries say which parts they have and what is in their state; a part not named here keeps the look
   * the library gives it.
   */
  readonly parts?: ThemeParts;
}

/** What a part's look can depend on, such as which card of a tip it is or whether it had to get narrower. */
export type PartState = Readonly<Record<string, string | number | boolean>>;
export type ThemePart = Style | ((state: PartState) => Style);
export type ThemeParts = Readonly<Record<string, ThemePart>>;

const scales = {
  space: { none: 0, xs: 4, sm: 8, md: 12, lg: 20, xl: 32 },
  radius: { none: 0, sm: 6, md: 10, lg: 16, full: 9999 },
  fontSize: { xs: 12, sm: 14, md: 16, lg: 20, xl: 26, xxl: 36 },
  motion: {
    none: { duration: 0, ease: "linear" },
    fast: { duration: 0.12, ease: "quadOut" },
    normal: { duration: 0.2, ease: "cubicOut" },
    slow: { duration: 0.35, ease: "cubicOut" },
    spring: { duration: 0.3, bounce: 0 },
    bouncy: { duration: 0.4, bounce: 0.35 },
  },
  control: { sm: 36, md: 44, lg: 56 },
  font: 0,
  lineHeight: 1.3,
  sounds: {},
} as const;

export const darkTheme: Theme = {
  ...scales,
  name: "dark",
  colors: {
    background: "#101216",
    surface: "#1a1d23",
    sunken: "#0c0e11",
    border: "#30353e",
    borderStrong: "#737b88",
    text: "#f1f3f5",
    textMuted: "#a9b0bb",
    neutral: "#2b3038",
    neutralHover: "#363c46",
    neutralPressed: "#22262d",
    accent: "#ffb938",
    accentHover: "#ffc863",
    accentPressed: "#e09c1a",
    onAccent: "#231600",
    danger: "#ff7a6b",
    dangerHover: "#ff9488",
    dangerPressed: "#e65d4e",
    onDanger: "#2b0500",
    success: "#4fc98a",
    onSuccess: "#00210f",
    warning: "#f2c94c",
    onWarning: "#241b00",
    focus: "#8ecbff",
    scrim: "#000000a6",
  },
  shadow: {
    none: undefined,
    sm: { color: "#00000059", y: 1, blur: 3 },
    md: { color: "#00000073", y: 4, blur: 12 },
    lg: { color: "#0000008c", y: 12, blur: 32 },
  },
};

export const lightTheme: Theme = {
  ...scales,
  name: "light",
  colors: {
    background: "#eef0f3",
    surface: "#ffffff",
    sunken: "#e3e6ea",
    border: "#d0d5dc",
    borderStrong: "#757d89",
    text: "#191c21",
    textMuted: "#565e6a",
    neutral: "#e5e8ec",
    neutralHover: "#d8dce2",
    neutralPressed: "#c8cdd5",
    accent: "#8a4f00",
    accentHover: "#9c5a00",
    accentPressed: "#6e3f00",
    onAccent: "#ffffff",
    danger: "#b3261e",
    dangerHover: "#c4352c",
    dangerPressed: "#931b14",
    onDanger: "#ffffff",
    success: "#196c43",
    onSuccess: "#ffffff",
    warning: "#7a5900",
    onWarning: "#ffffff",
    focus: "#0b62b8",
    scrim: "#10121673",
  },
  shadow: {
    none: undefined,
    sm: { color: "#10182824", y: 1, blur: 3 },
    md: { color: "#1018282e", y: 4, blur: 12 },
    lg: { color: "#1018283d", y: 12, blur: 32 },
  },
};

export type ThemeOverrides = {
  readonly [K in keyof Theme]?: Theme[K] extends Readonly<Record<string, unknown>>
    ? Partial<Theme[K]>
    : Theme[K];
};

/** A theme that differs from `base` in some tokens. */
export function createTheme(base: Theme, overrides: ThemeOverrides): Theme {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(overrides)) {
    const before = base[key as keyof Theme];
    out[key] = typeof before === "object" ? { ...before, ...(value as object) } : value;
  }
  return out as unknown as Theme;
}
