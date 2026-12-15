import type { AssetPath } from "@takten/assets";
import type { BlendMode, ShaderDef } from "@takten/render";
import type { EaseFn, EaseName, SpringOptions } from "@takten/tween";

import { parseColor, TRANSPARENT, type Rgba } from "./color";
import {
  AUTO_TRACK,
  DEFAULT_LAYOUT,
  type ContentAlign,
  type Dim,
  type GridPlacement,
  type ItemAlign,
  type LayoutStyle,
  type Percent,
  type TrackList,
  type TrackMax,
  type TrackSize,
} from "./layout/types";
import type {
  Color,
  ColorToken,
  FontSizeToken,
  MotionToken,
  RadiusToken,
  RawColor,
  Shadow,
  ShadowToken,
  SpaceToken,
  Theme,
} from "./theme";

export type { Color };
export type Length = number | `${number}%`;
export type Size = Length | "auto";
export type Space = number | SpaceToken;
export type Padding = Space | `${number}%`;
export type RadiusValue = number | RadiusToken;
export type RadiusInput =
  RadiusValue | readonly [tl: RadiusValue, tr: RadiusValue, br: RadiusValue, bl: RadiusValue];
export type BorderWidthInput =
  number | readonly [top: number, right: number, bottom: number, left: number];

export interface GradientStop {
  readonly at: number;
  readonly color: Color;
}

export interface LinearGradient {
  readonly kind: "linear";
  /** Angle in degrees (CSS convention: 0 = to top, 90 = to right, 180 = to bottom). Default 180. */
  readonly angle?: number;
  readonly stops: readonly GradientStop[];
  /** Interpolation color space. Default "oklab". */
  readonly space?: "oklab" | "srgb";
}

export interface RadialGradient {
  readonly kind: "radial";
  /** Normalized center in box [0..1] coordinates. Default [0.5, 0.5]. */
  readonly center?: readonly [number, number];
  /** Normalized radius in box [0..1] coordinates. Default 0.5. */
  readonly radius?: number | readonly [number, number];
  readonly stops: readonly GradientStop[];
  /** Interpolation color space. Default "oklab". */
  readonly space?: "oklab" | "srgb";
}

export interface ConicGradient {
  readonly kind: "conic";
  /** Normalized center in box [0..1] coordinates. Default [0.5, 0.5]. */
  readonly center?: readonly [number, number];
  /** Starting angle in degrees (0 = top, clockwise). Default 0. */
  readonly angle?: number;
  readonly stops: readonly GradientStop[];
  /** Interpolation color space. Default "oklab". */
  readonly space?: "oklab" | "srgb";
}

export type Gradient = LinearGradient | RadialGradient | ConicGradient;
export type Background = Color | Gradient;

export type UiBlendMode =
  | (typeof BlendMode)[keyof typeof BlendMode]
  | "normal"
  | "add"
  | "multiply"
  | "screen"
  | "erase"
  | "subtract";

export interface UiMaterial {
  readonly shader: AssetPath<"shader"> | ShaderDef;
  readonly params?: Readonly<Record<string, number | readonly number[]>>;
  readonly map?: AssetPath<"texture"> | number;
  readonly blend?: UiBlendMode;
}

export type TrackBreadth = Length | "auto" | "min-content" | "max-content";
export interface MinMax {
  readonly min: TrackBreadth;
  readonly max: TrackBreadth | `${number}fr`;
}
export type TrackInput = TrackBreadth | `${number}fr` | MinMax;
export interface AutoFillInput {
  readonly autoFill: readonly TrackInput[];
}
export type TracksInput = number | readonly (TrackInput | AutoFillInput)[];

/** Grid lines count from 1, negative ones from the end. */
export type PlacementInput =
  number | `span ${number}` | `${number} / ${number}` | `${number} / span ${number}`;

interface TimingBase {
  /** Seconds or a motion token. A spring looks as if it had arrived after this time. Default "normal". */
  readonly duration?: number | MotionToken;
  readonly delay?: number;
  /** Poses per second, for a hand-drawn look: 12 to 20. Default: as smooth as the screen. */
  readonly fps?: number;
}
/** Either a curve, or a spring, which goes on with the speed it has when its target changes. */
export type Timing = TimingBase &
  (
    | { readonly ease?: EaseName | EaseFn; readonly bounce?: undefined }
    /** 0 does not swing over its target; below 1. */
    | { readonly bounce: number; readonly ease?: undefined }
  );
export type TransitionSpec = Timing & {
  /** Also slide and grow to a new place when the layout changes. */
  readonly layout?: boolean;
  /** Keep previous shared element visible while fading out during FLIP transition. */
  readonly crossfade?: boolean;
};
export type Transition = MotionToken | TransitionSpec;

export type TextAlign = "start" | "center" | "end";

/** Passed on to children that do not set them. */
export interface InheritedStyle {
  readonly color?: Color;
  /** Font asset handle. */
  readonly font?: number;
  readonly fontSize?: number | FontSizeToken;
  readonly fontWeight?: "normal" | "bold";
  readonly italic?: boolean;
  /** Digits of equal width, for numbers that change. */
  readonly tabularNumbers?: boolean;
  /** Multiple of the font size. */
  readonly lineHeight?: number;
  readonly letterSpacing?: number;
  readonly textAlign?: TextAlign;
  /** Keeps text readable on top of the game. `width` is how far it reaches out; "none" ends it. */
  readonly textOutline?: { readonly color: Color; readonly width: number } | "none";
  readonly textShadow?: { readonly color: Color; readonly x?: number; readonly y: number } | "none";
}

export interface LayoutProps {
  readonly display?: "flex" | "grid" | "stack" | "none";
  /** `absolute` leaves the flow; its insets refer to the parent. */
  readonly position?: "relative" | "absolute";
  readonly inset?: Length;
  readonly top?: Length;
  readonly right?: Length;
  readonly bottom?: Length;
  readonly left?: Length;
  readonly width?: Size;
  readonly height?: Size;
  readonly minWidth?: Size;
  readonly minHeight?: Size;
  readonly maxWidth?: Size;
  readonly maxHeight?: Size;
  /**
   * Smallest width and height, before all other sizes. Unlike `minWidth` it does not let the box shrink below its
   * content.
   */
  readonly leastSize?: number;
  /** Width divided by height. */
  readonly aspectRatio?: number;
  readonly margin?: Space | "auto";
  readonly marginX?: Space | "auto";
  readonly marginY?: Space | "auto";
  readonly marginTop?: Space | "auto";
  readonly marginRight?: Space | "auto";
  readonly marginBottom?: Space | "auto";
  readonly marginLeft?: Space | "auto";
  readonly padding?: Padding;
  readonly paddingX?: Padding;
  readonly paddingY?: Padding;
  readonly paddingTop?: Padding;
  readonly paddingRight?: Padding;
  readonly paddingBottom?: Padding;
  readonly paddingLeft?: Padding;
  readonly borderWidth?: BorderWidthInput;
  readonly borderTopWidth?: number;
  readonly borderRightWidth?: number;
  readonly borderBottomWidth?: number;
  readonly borderLeftWidth?: number;
  /** `hidden` clips children to the box. */
  readonly overflow?: "visible" | "hidden";
  readonly direction?: "row" | "column" | "row-reverse" | "column-reverse";
  readonly wrap?: boolean | "reverse";
  readonly grow?: number;
  readonly shrink?: number;
  readonly basis?: Size;
  /** Along the flow (flex), of the columns (grid) or of the children, horizontally (stack). */
  readonly justify?: ContentAlign;
  /** Of the children, across the flow (flex) or vertically (grid, stack). */
  readonly align?: ItemAlign;
  readonly alignSelf?: ItemAlign;
  readonly alignContent?: ContentAlign;
  readonly justifyItems?: ItemAlign;
  readonly justifySelf?: ItemAlign;
  readonly gap?: Space;
  readonly rowGap?: Space;
  readonly columnGap?: Space;
  /** A number is that many equal columns. */
  readonly columns?: TracksInput;
  readonly rows?: TracksInput;
  readonly autoColumns?: TrackInput;
  readonly autoRows?: TrackInput;
  readonly autoFlow?: "row" | "column" | "row dense" | "column dense";
  readonly gridColumn?: PlacementInput;
  readonly gridRow?: PlacementInput;
}

export interface PaintProps {
  readonly background?: Background;
  readonly borderColor?: Color;
  readonly radius?: RadiusInput;
  readonly radiusTopLeft?: RadiusValue;
  readonly radiusTopRight?: RadiusValue;
  readonly radiusBottomRight?: RadiusValue;
  readonly radiusBottomLeft?: RadiusValue;
  readonly shadow?: ShadowToken | Shadow | readonly Shadow[];
  /** Backdrop blur radius in UI units, gated by QualityTier. */
  readonly backdropBlur?: number;
  /** Fallback tint used on low quality tier when backdrop blur is disabled. */
  readonly backdropFallback?: Color;
  /** How `opacity < 1` is applied: `"group"` uses an offscreen render target; `"cascade"` multiplies child alpha. */
  readonly opacityMode?: "group" | "cascade";
  /** Custom shader material routed through the UI renderer. */
  readonly material?: UiMaterial;
  /** Drawn around the box without taking space. */
  readonly outlineColor?: Color;
  readonly outlineWidth?: number;
  readonly outlineOffset?: number;
  /** Of the box with all that is in it. Between 0 and 1 it is drawn as one picture first, which needs a render target. */
  readonly opacity?: number;
  /** A colour over the box and all that is in it, as far as it is opaque: "surface/50" washes out. Costs nothing. */
  readonly wash?: Color;
  /** Moves the box without affecting the layout. */
  readonly x?: number;
  readonly y?: number;
  readonly scale?: number;
  /** Horizontal scale multiplier around the centre. Default 1. */
  readonly scaleX?: number;
  /** Vertical scale multiplier around the centre. Default 1. */
  readonly scaleY?: number;
  /** Radians, around the centre. */
  readonly rotate?: number;
  /** The part of the box, and of what is in it, that is drawn: 0 to 1. Fills a bar without running the layout. */
  readonly reveal?: number;
  /** The side that `reveal` starts at. Default "left". */
  readonly revealFrom?: "left" | "right" | "top" | "bottom";
  /** Siblings with a higher one are drawn, and touched, in front. */
  readonly zIndex?: number;
}

export interface Style extends LayoutProps, PaintProps, InheritedStyle {
  /**
   * How changes of colours, opacity, transforms, radius and border animate. Nodes with state styles use
   * "fast" unless they say otherwise; others change at once.
   */
  readonly transition?: Transition;
}

export const repeat = (count: number, ...tracks: readonly TrackInput[]): TrackInput[] =>
  Array.from({ length: count }, () => tracks).flat();

export const minmax = (min: TrackBreadth, max: MinMax["max"]): MinMax => ({ min, max });

/** As many repetitions as fit the width (or height). */
export const autoFill = (...tracks: readonly TrackInput[]): AutoFillInput => ({ autoFill: tracks });

/** Keys in here change the layout; all others only the picture. */
const LAYOUT_KEYS: Readonly<Record<keyof LayoutProps, true>> = {
  display: true,
  position: true,
  inset: true,
  top: true,
  right: true,
  bottom: true,
  left: true,
  width: true,
  height: true,
  minWidth: true,
  minHeight: true,
  maxWidth: true,
  maxHeight: true,
  leastSize: true,
  aspectRatio: true,
  margin: true,
  marginX: true,
  marginY: true,
  marginTop: true,
  marginRight: true,
  marginBottom: true,
  marginLeft: true,
  padding: true,
  paddingX: true,
  paddingY: true,
  paddingTop: true,
  paddingRight: true,
  paddingBottom: true,
  paddingLeft: true,
  borderWidth: true,
  borderTopWidth: true,
  borderRightWidth: true,
  borderBottomWidth: true,
  borderLeftWidth: true,
  overflow: true,
  direction: true,
  wrap: true,
  grow: true,
  shrink: true,
  basis: true,
  justify: true,
  align: true,
  alignSelf: true,
  alignContent: true,
  justifyItems: true,
  justifySelf: true,
  gap: true,
  rowGap: true,
  columnGap: true,
  columns: true,
  rows: true,
  autoColumns: true,
  autoRows: true,
  autoFlow: true,
  gridColumn: true,
  gridRow: true,
};
const OTHER_KEYS: Readonly<Record<Exclude<keyof Style, keyof LayoutProps>, true>> = {
  background: true,
  borderColor: true,
  radius: true,
  radiusTopLeft: true,
  radiusTopRight: true,
  radiusBottomRight: true,
  radiusBottomLeft: true,
  shadow: true,
  backdropBlur: true,
  backdropFallback: true,
  opacityMode: true,
  material: true,
  outlineColor: true,
  outlineWidth: true,
  outlineOffset: true,
  opacity: true,
  wash: true,
  x: true,
  y: true,
  scale: true,
  scaleX: true,
  scaleY: true,
  rotate: true,
  reveal: true,
  revealFrom: true,
  zIndex: true,
  color: true,
  font: true,
  fontSize: true,
  fontWeight: true,
  italic: true,
  tabularNumbers: true,
  lineHeight: true,
  letterSpacing: true,
  textAlign: true,
  textOutline: true,
  textShadow: true,
  transition: true,
};

export const layoutKeys = Object.keys(LAYOUT_KEYS) as readonly (keyof LayoutProps)[];

export const isStyleKey = (key: string): key is keyof Style =>
  Object.hasOwn(LAYOUT_KEYS, key) || Object.hasOwn(OTHER_KEYS, key);

function dim(value: Size | undefined): Dim {
  if (value === undefined || value === "auto") return undefined;
  if (typeof value === "number") return value;
  const percent = Number(value.slice(0, -1));
  if (!value.endsWith("%") || Number.isNaN(percent)) {
    throw new Error(`[ui] "${value}" is not a length; use a number of pixels or "50%"`);
  }
  return { fraction: percent / 100 };
}

function track(input: TrackInput): TrackSize {
  const max = (v: MinMax["max"]): TrackMax => {
    if (typeof v === "string" && v.endsWith("fr")) return { fr: Number(v.slice(0, -2)) };
    return breadth(v as TrackBreadth);
  };
  if (typeof input === "object") return { min: breadth(input.min), max: max(input.max) };
  if (typeof input === "string" && input.endsWith("fr")) return { min: "auto", max: max(input) };
  const size = breadth(input as TrackBreadth);
  return { min: size, max: size };
}

const breadth = (v: TrackBreadth): TrackSize["min"] =>
  v === "auto" || v === "min-content" || v === "max-content" ? v : (dim(v) ?? "auto");

const tracks = (input: TracksInput | undefined): TrackList => {
  if (input === undefined) return [];
  if (typeof input === "number") return repeat(input, "1fr").map(track);
  return input.map((t) =>
    typeof t === "object" && "autoFill" in t ? { fill: t.autoFill.map(track) } : track(t),
  );
};

function placement(input: PlacementInput | undefined): GridPlacement {
  if (input === undefined) return DEFAULT_LAYOUT.gridColumn;
  if (typeof input === "number") return { start: input, end: undefined, span: 1 };
  const match = /^(?:(-?\d+) \/ )?(span )?(-?\d+)$/.exec(input);
  const last = Number(match?.[3]);
  if (!match || last === 0 || (match[2] && last < 0)) {
    throw new Error(
      `[ui] "${input}" is not a grid position; use 2, "span 2", "1 / 3" or "1 / span 2"`,
    );
  }
  const start = match[1] === undefined ? undefined : Number(match[1]);
  return match[2]
    ? { start, end: undefined, span: last }
    : { start, end: start === undefined ? undefined : last, span: 1 };
}

export function resolveBorderWidths(s: Style): readonly [number, number, number, number] {
  const base = s.borderWidth;
  const top = s.borderTopWidth ?? (Array.isArray(base) ? base[0] : (base ?? 0));
  const right = s.borderRightWidth ?? (Array.isArray(base) ? base[1] : (base ?? 0));
  const bottom = s.borderBottomWidth ?? (Array.isArray(base) ? base[2] : (base ?? 0));
  const left = s.borderLeftWidth ?? (Array.isArray(base) ? base[3] : (base ?? 0));
  return [top, right, bottom, left];
}

export function resolveRadii(s: Style, theme: Theme): readonly [number, number, number, number] {
  const single = (v: RadiusValue | undefined, fallback: number): number =>
    v === undefined ? fallback : typeof v === "number" ? v : theme.radius[v];
  const base = s.radius;
  const baseTl = Array.isArray(base)
    ? single(base[0], 0)
    : single(base as RadiusValue | undefined, 0);
  const baseTr = Array.isArray(base) ? single(base[1], 0) : baseTl;
  const baseBr = Array.isArray(base) ? single(base[2], 0) : baseTl;
  const baseBl = Array.isArray(base) ? single(base[3], 0) : baseTl;
  return [
    single(s.radiusTopLeft, baseTl),
    single(s.radiusTopRight, baseTr),
    single(s.radiusBottomRight, baseBr),
    single(s.radiusBottomLeft, baseBl),
  ];
}

export function toLayoutStyle(s: Style, theme: Theme): LayoutStyle {
  const space = (v: Space | undefined): number =>
    v === undefined ? 0 : typeof v === "number" ? v : theme.space[v];
  const paddingEdge = (v: Padding | undefined): number | Percent => {
    if (v === undefined) return 0;
    if (typeof v === "number") return v;
    if (v.endsWith("%")) return dim(v as `${number}%`) as Percent;
    const token = theme.space[v as SpaceToken];
    if (token === undefined) {
      throw new Error(`[ui] "${v}" is not a padding length; use a number, space token, or "10%"`);
    }
    return token;
  };
  const pTop = paddingEdge(s.paddingTop ?? s.paddingY ?? s.padding);
  const pRight = paddingEdge(s.paddingRight ?? s.paddingX ?? s.padding);
  const pBottom = paddingEdge(s.paddingBottom ?? s.paddingY ?? s.padding);
  const pLeft = paddingEdge(s.paddingLeft ?? s.paddingX ?? s.padding);
  const hasPercentPadding =
    typeof pTop !== "number" ||
    typeof pRight !== "number" ||
    typeof pBottom !== "number" ||
    typeof pLeft !== "number";
  const margin = (v: Space | "auto" | undefined) => (v === "auto" ? v : space(v));
  const [borderTop, borderRight, borderBottom, borderLeft] = resolveBorderWidths(s);
  const display = s.display ?? "flex";
  const inset = dim(s.inset);
  const direction = s.direction ?? "column";
  const justify = s.justify;
  const alongStack =
    justify === "start" || justify === "center" || justify === "end" ? justify : undefined;
  return {
    display,
    absolute: s.position === "absolute",
    inset: {
      top: dim(s.top) ?? inset,
      right: dim(s.right) ?? inset,
      bottom: dim(s.bottom) ?? inset,
      left: dim(s.left) ?? inset,
    },
    width: dim(s.width),
    height: dim(s.height),
    minWidth: dim(s.minWidth),
    minHeight: dim(s.minHeight),
    maxWidth: dim(s.maxWidth),
    maxHeight: dim(s.maxHeight),
    leastSize: s.leastSize ?? 0,
    aspectRatio: s.aspectRatio,
    margin: {
      top: margin(s.marginTop ?? s.marginY ?? s.margin),
      right: margin(s.marginRight ?? s.marginX ?? s.margin),
      bottom: margin(s.marginBottom ?? s.marginY ?? s.margin),
      left: margin(s.marginLeft ?? s.marginX ?? s.margin),
    },
    padding: {
      top: typeof pTop === "number" ? pTop : 0,
      right: typeof pRight === "number" ? pRight : 0,
      bottom: typeof pBottom === "number" ? pBottom : 0,
      left: typeof pLeft === "number" ? pLeft : 0,
    },
    ...(hasPercentPadding && {
      paddingSpec: { top: pTop, right: pRight, bottom: pBottom, left: pLeft },
    }),
    border: { top: borderTop, right: borderRight, bottom: borderBottom, left: borderLeft },
    clips: s.overflow === "hidden",
    column: direction.startsWith("column"),
    reverse: direction.endsWith("reverse"),
    wrap: s.wrap === true || s.wrap === "reverse",
    wrapReverse: s.wrap === "reverse",
    grow: s.grow ?? 0,
    shrink: s.shrink ?? 1,
    basis: dim(s.basis),
    justifyContent:
      display === "stack" ? "stretch" : (justify ?? (display === "grid" ? "stretch" : "start")),
    alignContent: display === "stack" ? "stretch" : (s.alignContent ?? "stretch"),
    alignItems: s.align ?? "stretch",
    alignSelf: s.alignSelf,
    justifyItems: s.justifyItems ?? (display === "stack" ? alongStack : undefined) ?? "stretch",
    justifySelf: s.justifySelf,
    rowGap: space(s.rowGap ?? s.gap),
    columnGap: space(s.columnGap ?? s.gap),
    columns: tracks(s.columns),
    rows: tracks(s.rows),
    autoColumns: [s.autoColumns === undefined ? AUTO_TRACK : track(s.autoColumns)],
    autoRows: [s.autoRows === undefined ? AUTO_TRACK : track(s.autoRows)],
    flowByColumn: s.autoFlow?.startsWith("column") ?? false,
    dense: s.autoFlow?.endsWith("dense") ?? false,
    gridColumn: placement(s.gridColumn),
    gridRow: placement(s.gridRow),
  };
}

export function resolveColor(color: Color | undefined, theme: Theme): Rgba {
  if (color === undefined || color === "transparent") return TRANSPARENT;
  if (typeof color === "number" || color.startsWith("#")) return parseColor(color as RawColor);
  const [name = "", percent] = color.split("/");
  const token = theme.colors[name as ColorToken];
  if (token === undefined) throw new Error(`[ui] theme "${theme.name}" has no colour "${name}"`);
  const [r, g, b, a] = parseColor(token);
  return [r, g, b, percent === undefined ? a : (a * Number(percent)) / 100];
}

export interface ResolvedTransition {
  readonly duration: number;
  readonly ease: EaseName | EaseFn;
  /** `ease` does not count then. */
  readonly spring: SpringOptions | undefined;
  readonly delay: number;
  readonly fps: number;
  readonly layout: boolean;
}

export function resolveTransition(
  transition: Transition | undefined,
  theme: Theme,
): ResolvedTransition {
  const spec: TransitionSpec =
    typeof transition === "object" ? transition : { duration: transition ?? "none" };
  const { duration = "normal" } = spec;
  const token = typeof duration === "number" ? theme.motion.normal : theme.motion[duration];
  const { ease, bounce } = spec.ease === undefined && spec.bounce === undefined ? token : spec;
  if (bounce !== undefined && !(bounce >= 0 && bounce < 1)) {
    throw new Error(`[ui] the bounce of a spring must be at least 0 and below 1, got ${bounce}`);
  }
  const seconds = typeof duration === "number" ? duration : token.duration;
  return {
    duration: seconds,
    ease: ease ?? "linear",
    // One swing takes the duration; without a bounce it has arrived to the eye by then.
    spring: bounce === undefined ? undefined : { frequency: 1 / seconds, damping: 1 - bounce },
    delay: spec.delay ?? 0,
    fps: spec.fps ?? token.fps ?? 0,
    layout: spec.layout ?? false,
  };
}

/** The focus ring of every control. The invisible one it grows from has the same colour. */
export const FOCUS_RING: Style = { outlineWidth: 3, outlineOffset: 2, outlineColor: "focus" };
export const NO_RING: Style = { outlineWidth: 3, outlineOffset: 0, outlineColor: "focus/0" };
