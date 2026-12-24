import type { TextStyle } from "@takten/text";

import { sameRgba, TRANSPARENT, type Rgba } from "./color";
import type { Run } from "./motion/run";
import { isMoving, send, setTarget, startFrom, type TrackMotion } from "./motion/track";
import {
  markLayout,
  markPaint,
  markStyle,
  NO_MOTION,
  updatePainted,
  type Inherited,
  type Paint,
  type PaintKey,
  type ResolvedGradient,
  type ResolvedShadow,
  type UiNode,
} from "./node";
import {
  layoutKeys,
  resolveBorderWidths,
  resolveColor,
  resolveRadii,
  resolveTransition,
  toLayoutStyle,
  type Gradient,
  type Style,
} from "./style";
import type { Color, Shadow, Theme } from "./theme";

/** Later styles win; keys set to undefined do not count. */
export function mergeStyles(...styles: readonly (Style | undefined)[]): Style {
  const out: Record<string, unknown> = {};
  for (const style of styles) {
    if (!style) continue;
    for (const [key, value] of Object.entries(style)) if (value !== undefined) out[key] = value;
  }
  return out;
}

function inherit(
  parent: Inherited | undefined,
  s: Style,
  theme: Theme,
  motion: TrackMotion,
): Inherited {
  const from: Inherited = parent ?? {
    text: { font: theme.font, size: theme.fontSize.md, lineHeight: theme.lineHeight },
    textAlign: "start",
    color: resolveColor("text", theme),
    colorMotion: NO_MOTION,
    outline: undefined,
    shadow: undefined,
  };
  const { fontSize, textOutline, textShadow } = s;
  const text: TextStyle = {
    font: s.font ?? from.text.font,
    size:
      fontSize === undefined
        ? from.text.size
        : typeof fontSize === "number"
          ? fontSize
          : theme.fontSize[fontSize],
    lineHeight: s.lineHeight ?? from.text.lineHeight ?? theme.lineHeight,
    letterSpacing: s.letterSpacing ?? from.text.letterSpacing ?? 0,
    weight: s.fontWeight ?? from.text.weight ?? "normal",
    italic: s.italic ?? from.text.italic ?? false,
    tabularNumbers: s.tabularNumbers ?? from.text.tabularNumbers ?? false,
  };
  return {
    text,
    textAlign: s.textAlign ?? from.textAlign,
    color: s.color === undefined ? from.color : resolveColor(s.color, theme),
    colorMotion: s.color === undefined ? from.colorMotion : motion,
    outline:
      textOutline === undefined
        ? from.outline
        : textOutline === "none"
          ? undefined
          : { color: resolveColor(textOutline.color, theme), width: textOutline.width },
    shadow:
      textShadow === undefined
        ? from.shadow
        : textShadow === "none"
          ? undefined
          : { color: resolveColor(textShadow.color, theme), x: textShadow.x ?? 0, y: textShadow.y },
  };
}

const sameText = (a: TextStyle, b: TextStyle): boolean =>
  a.font === b.font &&
  a.size === b.size &&
  a.lineHeight === b.lineHeight &&
  a.letterSpacing === b.letterSpacing &&
  a.weight === b.weight &&
  a.italic === b.italic &&
  a.tabularNumbers === b.tabularNumbers;

const sameInherited = (a: Inherited, b: Inherited): boolean =>
  sameText(a.text, b.text) &&
  a.textAlign === b.textAlign &&
  a.outline === b.outline &&
  a.shadow === b.shadow &&
  a.color.every((v, i) => v === b.color[i]);

function resolveGradient(bg: Gradient, theme: Theme): ResolvedGradient {
  if (bg.stops.length > 16) {
    throw new Error(`[ui] gradient supports at most 16 stops, got ${bg.stops.length}`);
  }
  const stops = bg.stops.map((stop) => ({
    at: stop.at,
    color: resolveColor(stop.color, theme),
  }));
  // Ensure stops are ordered ascending by `at` without mutating caller input.
  for (let i = 1; i < stops.length; i++) {
    if ((stops[i] as { at: number }).at < (stops[i - 1] as { at: number }).at) {
      stops.sort((a, b) => a.at - b.at);
      break;
    }
  }
  const rad =
    ((bg.kind === "linear" ? (bg.angle ?? 180) : bg.kind === "conic" ? (bg.angle ?? 0) : 0) *
      Math.PI) /
    180;
  const cx = bg.kind === "linear" ? 0.5 : (bg.center?.[0] ?? 0.5);
  const cy = bg.kind === "linear" ? 0.5 : (bg.center?.[1] ?? 0.5);
  const radiusInput = bg.kind === "radial" ? bg.radius : undefined;
  const rx = Array.isArray(radiusInput) ? radiusInput[0] : (radiusInput ?? 0.5);
  const ry = Array.isArray(radiusInput) ? radiusInput[1] : (radiusInput ?? 0.5);
  return {
    kind: bg.kind,
    angle: rad,
    centerX: cx,
    centerY: cy,
    radiusX: rx,
    radiusY: ry,
    space: bg.space ?? "oklab",
    stops,
  };
}

function gradientSummaryColor(gradient: ResolvedGradient): Rgba {
  const first = gradient.stops[0]?.color;
  if (!first) return TRANSPARENT;
  let maxAlpha = first[3];
  for (let i = 1; i < gradient.stops.length; i++) {
    const a = gradient.stops[i]!.color[3];
    if (a > maxAlpha) maxAlpha = a;
  }
  return [first[0], first[1], first[2], maxAlpha];
}

function sameGradient(a: ResolvedGradient | undefined, b: ResolvedGradient | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (
    a.kind !== b.kind ||
    a.angle !== b.angle ||
    a.centerX !== b.centerX ||
    a.centerY !== b.centerY ||
    a.radiusX !== b.radiusX ||
    a.radiusY !== b.radiusY ||
    a.space !== b.space ||
    a.stops.length !== b.stops.length
  ) {
    return false;
  }
  for (let i = 0; i < a.stops.length; i++) {
    const sa = a.stops[i]!;
    const sb = b.stops[i]!;
    if (sa.at !== sb.at || !sameRgba(sa.color, sb.color)) return false;
  }
  return true;
}

function resolveShadows(
  raw: Style["shadow"],
  theme: Theme,
): {
  readonly primary: Shadow | undefined;
  readonly resolved: readonly ResolvedShadow[] | undefined;
} {
  if (raw === undefined || raw === "none") return { primary: undefined, resolved: undefined };
  const list: readonly Shadow[] =
    typeof raw === "string"
      ? theme.shadow[raw]
        ? [theme.shadow[raw] as Shadow]
        : []
      : Array.isArray(raw)
        ? raw
        : [raw as Shadow];
  if (list.length === 0) return { primary: undefined, resolved: undefined };
  return {
    primary: list[0],
    resolved: list.map((s) => ({
      color: resolveColor(s.color, theme),
      x: s.x ?? 0,
      y: s.y,
      blur: Math.max(0, s.blur),
      spread: s.spread ?? 0,
      inset: s.inset ?? false,
    })),
  };
}

function sameShadows(
  a: readonly ResolvedShadow[] | undefined,
  b: readonly ResolvedShadow[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const sa = a[i]!;
    const sb = b[i]!;
    if (
      sa.x !== sb.x ||
      sa.y !== sb.y ||
      sa.blur !== sb.blur ||
      sa.spread !== sb.spread ||
      sa.inset !== sb.inset ||
      !sameRgba(sa.color, sb.color)
    ) {
      return false;
    }
  }
  return true;
}

const RADIUS_SIDE_KEYS = new Set<keyof Paint>([
  "radiusTopLeft",
  "radiusTopRight",
  "radiusBottomRight",
  "radiusBottomLeft",
]);

const BORDER_SIDE_KEYS = new Set<keyof Paint>([
  "borderTopWidth",
  "borderRightWidth",
  "borderBottomWidth",
  "borderLeftWidth",
]);

function paintTargets(
  node: UiNode,
  s: Style,
  theme: Theme,
  gradient?: ResolvedGradient,
): Partial<Paint> {
  const [rtl, rtr, rbr, rbl] = resolveRadii(s, theme);
  const [bt, br, bb, bl] = resolveBorderWidths(s);
  const hasBorder = bt > 0 || br > 0 || bb > 0 || bl > 0;
  const bg =
    s.background !== undefined && typeof s.background === "object"
      ? gradientSummaryColor(gradient ?? resolveGradient(s.background, theme))
      : resolveColor(s.background, theme);
  return {
    opacity: s.opacity ?? 1,
    x: s.x ?? 0,
    y: s.y ?? 0,
    scale: s.scale ?? 1,
    scaleX: s.scaleX ?? 1,
    scaleY: s.scaleY ?? 1,
    rotate: s.rotate ?? 0,
    reveal: s.reveal ?? 1,
    flash: resolveColor(s.wash, theme),
    radius: rtl,
    radiusTopLeft: rtl,
    radiusTopRight: rtr,
    radiusBottomRight: rbr,
    radiusBottomLeft: rbl,
    borderWidth: bt,
    borderTopWidth: bt,
    borderRightWidth: br,
    borderBottomWidth: bb,
    borderLeftWidth: bl,
    outlineWidth: s.outlineWidth ?? 0,
    outlineOffset: s.outlineOffset ?? 0,
    background: bg,
    borderColor: resolveColor(s.borderColor ?? (hasBorder ? "border" : undefined), theme),
    outlineColor: resolveColor(s.outlineColor ?? (s.outlineWidth ? "focus" : undefined), theme),
    color:
      s.color === undefined ? (node.inherited as Inherited).color : resolveColor(s.color, theme),
  };
}

/** A node that appeared fades in, one that disappears fades out, unless it says how (or `false`). */
const FADE: Style = { opacity: 0 };

export function enterStyle(node: UiNode): Style | undefined {
  if (node.enter === false) return undefined;
  return node.enter ?? (node.appeared ? FADE : undefined);
}

export function exitStyle(node: UiNode, top: boolean): Style | undefined {
  if (node.exit === false) return undefined;
  return node.exit ?? (top ? FADE : undefined);
}

/** How a node comes or goes: as that style says, or its own transition, or the theme's. */
function presenceMotion(node: UiNode, style: Style | undefined): TrackMotion {
  const transition = style?.transition ?? node.resolved.transition ?? "normal";
  return resolveTransition(transition, node.theme.current());
}

/** Puts a node where other nodes say, if that is not where it is already. */
export function setPlaced(node: UiNode, placed: Style): void {
  const before = node.sources.placed as Readonly<Record<string, unknown>> | undefined;
  const changed = Object.entries(placed).some(([key, value]) => {
    const old = before?.[key];
    if (typeof value === "number" && typeof old === "number") {
      const eps =
        key === "rotate" ||
        key === "scale" ||
        key === "scaleX" ||
        key === "scaleY" ||
        key === "opacity"
          ? 1e-4
          : 0.25;
      return Math.abs(value - old) > eps;
    }
    return value !== old;
  });
  if (!changed) return;
  node.sources.placed = placed;
  markStyle(node);
}

/** What a call of `animate` asks of some properties. */
export interface Sent {
  readonly keys: ReadonlySet<string>;
  readonly starts: Style;
  readonly motion: TrackMotion;
  readonly velocity: { readonly [key: string]: number | undefined };
  readonly run: Run;
}

/** Reads what its style says about its size and place. */
export function relayout(node: UiNode): void {
  const layout = toLayoutStyle(node.resolved, node.theme.current());
  const { push } = node;
  const { margin } = layout;
  const add = (m: number | "auto", by: number) => (by === 0 ? m : (m === "auto" ? 0 : m) + by);
  node.layout = push
    ? {
        ...layout,
        margin: {
          ...margin,
          top: add(margin.top, push.down),
          right: add(margin.right, push.left),
        },
      }
    : layout;
  markLayout(node);
}

/** Sets or merges a non-destructive live debug style override on `node` without mutating authored styles. */
export function setDebugStyleOverride(node: UiNode, patch: Style): void {
  if (node.disposed) return;
  const prev = node.sources.debug;
  const next: Record<string, unknown> = prev ? { ...prev } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete next[key];
    else next[key] = value;
  }
  node.sources.debug = Object.keys(next).length > 0 ? (next as Style) : undefined;
  markStyle(node);
}

/** Clears all live debug style overrides on `node`, restoring authored styles cleanly. */
export function clearDebugStyleOverride(node: UiNode): void {
  if (node.sources.debug === undefined) return;
  node.sources.debug = undefined;
  markStyle(node);
}

/** Merges the sources of a node's style and passes the differences on to layout and transitions. */
/** The styles that win over a node's own props right now, weakest first. */
function overrides(node: UiNode): (Style | undefined)[] {
  const { sources, ui } = node;
  return [
    node.hovered && !node.disabled ? sources.hover : undefined,
    node.focused && ui.isFocusVisibleFor(node) ? sources.focus : undefined,
    node.pressed && !node.disabled ? sources.press : undefined,
    node.disabled ? sources.disabled : undefined,
    sources.animated,
    sources.placed,
    sources.debug,
  ];
}

/** Props that only change what is drawn, and the painted property each one sets. */
const PAINT_ONLY: Partial<Record<keyof Style, PaintKey>> = {
  x: "x",
  y: "y",
  scale: "scale",
  scaleX: "scaleX",
  scaleY: "scaleY",
  rotate: "rotate",
  opacity: "opacity",
  wash: "flash",
  background: "background",
  borderColor: "borderColor",
  outlineColor: "outlineColor",
};

const COLOR_KEYS: ReadonlySet<keyof Style> = new Set([
  "wash",
  "background",
  "borderColor",
  "outlineColor",
]);

export const isPaintOnlyKey = (key: string): boolean => Object.hasOwn(PAINT_ONLY, key);

/**
 * Queues a changed bound value of a paint-only prop, already in `sources.own`, to be drawn at the next update
 * without a full restyle. False when it needs the full pass: before the first one, while one is pending, when the
 * value goes back to the style (and its default may depend on other props), or when a gradient is involved.
 */
export function queuePaint(node: UiNode, key: keyof Style, value: unknown): boolean {
  if (!node.styled || node.styleDirty || value === undefined) return false;
  if (key === "background" && (typeof value === "object" || node.gradient !== undefined)) {
    return false;
  }
  (node.pendingPaint ??= new Set()).add(key);
  node.ui.dirtyPaints.add(node);
  return true;
}

/**
 * Draws the queued props of a node in the tree the way `restyle` would, at the same point of the update. A state
 * style that sets the same prop wins; its own end restyles the node and brings the bound value back.
 */
export function restylePaint(node: UiNode): void {
  const keys = node.pendingPaint;
  if (!keys) return;
  const above = overrides(node);
  const resolved = node.resolved as Record<string, unknown>;
  for (const key of keys) {
    keys.delete(key);
    if (above.some((style) => style?.[key] !== undefined)) continue;
    const value = node.sources.own[key];
    const to = COLOR_KEYS.has(key)
      ? resolveColor(value as Color, node.theme.current())
      : (value as number);
    resolved[key] = value;
    setTarget(node, PAINT_ONLY[key]!, to, node.motion);
  }
}

export function restyle(node: UiNode, sent?: Sent): void {
  const { sources } = node;
  const theme = node.theme.current();
  const stateful = sources.hover ?? sources.focus ?? sources.press ?? sources.disabled;
  const s = mergeStyles(sources.style, sources.own, ...overrides(node));
  const before = node.resolved;
  node.resolved = s;
  node.motion = resolveTransition(s.transition ?? (stateful ? "fast" : "none"), theme);

  const first = !node.styled;
  const themed = node.appliedTheme !== theme;
  node.appliedTheme = theme;
  if (first || themed || layoutKeys.some((key) => s[key] !== before[key])) {
    relayout(node);
  }

  const inherited = inherit(
    node.parent?.inherited,
    s,
    theme,
    sent?.keys.has("color") ? sent.motion : node.motion,
  );
  const previous = node.inherited;
  if (!previous || !sameInherited(previous, inherited)) {
    node.inherited = inherited;
    if (previous) for (const child of node.children) markStyle(child);
    if (node.text) {
      if (!previous || !sameText(previous.text, inherited.text)) markLayout(node);
      node.text.layout = undefined;
      markPaint(node);
    }
  }

  const { primary: shadow, resolved: shadows } = resolveShadows(s.shadow, theme);
  const gradient =
    s.background !== undefined && typeof s.background === "object"
      ? resolveGradient(s.background, theme)
      : undefined;
  const backdropBlur = Math.max(0, s.backdropBlur ?? 0);
  const backdropFallback =
    s.backdropFallback !== undefined ? resolveColor(s.backdropFallback, theme) : undefined;
  const opacityMode = s.opacityMode ?? "group";
  const material = s.material;
  const clip = s.overflow === "hidden";
  const revealFrom = s.revealFrom ?? "left";
  if (
    shadow !== node.shadow ||
    !sameShadows(shadows, node.shadows) ||
    !sameGradient(gradient, node.gradient) ||
    backdropBlur !== node.backdropBlur ||
    (backdropFallback !== node.backdropFallback &&
      (!backdropFallback ||
        !node.backdropFallback ||
        !sameRgba(backdropFallback, node.backdropFallback))) ||
    opacityMode !== node.opacityMode ||
    material !== node.material ||
    clip !== node.clip ||
    revealFrom !== node.revealFrom
  ) {
    node.revealFrom = revealFrom;
    node.shadow = shadow;
    node.shadows = shadows;
    node.gradient = gradient;
    node.backdropBlur = backdropBlur;
    node.backdropFallback = backdropFallback;
    node.opacityMode = opacityMode;
    node.material = material;
    node.clip = clip;
    markPaint(node);
  }
  const zIndex = s.zIndex ?? 0;
  if (zIndex !== node.zIndex) {
    node.zIndex = zIndex;
    if (node.parent) updatePainted(node.parent, node.parent.painted);
  }

  const targets = paintTargets(node, s, theme, gradient);
  if (first) {
    node.styled = true;
    Object.assign(node.paint, targets);
    Object.assign(node.targets, targets);
    const from = enterStyle(node);
    if (from) {
      const motion = presenceMotion(node, from);
      const wait = node.enterIndex * (node.parent?.stagger ?? 0);
      startFrom(node, paintTargets(node, mergeStyles(s, from), theme), {
        ...motion,
        delay: motion.delay + wait,
      });
    }
    markPaint(node);
    for (const start of node.queued.splice(0)) start();
    return;
  }
  const starts = sent && paintTargets(node, mergeStyles(s, sent.starts), theme);
  for (const key of Object.keys(targets) as (keyof Paint)[]) {
    const to = targets[key] as Paint[typeof key];
    const sentSide =
      sent &&
      ((sent.keys.has("radius") &&
        RADIUS_SIDE_KEYS.has(key) &&
        s[key as keyof Style] === undefined) ||
        (sent.keys.has("borderWidth") &&
          BORDER_SIDE_KEYS.has(key) &&
          s[key as keyof Style] === undefined));
    if (sent?.keys.has(key) || sentSide) {
      const startKey =
        key in sent!.starts
          ? key
          : RADIUS_SIDE_KEYS.has(key) && "radius" in sent!.starts
            ? key
            : BORDER_SIDE_KEYS.has(key) && "borderWidth" in sent!.starts
              ? key
              : undefined;
      send(node, key, to, sent!.motion, {
        from: startKey ? starts?.[startKey] : undefined,
        velocity:
          sent!.velocity[key] ??
          (sentSide
            ? sent!.velocity[RADIUS_SIDE_KEYS.has(key) ? "radius" : "borderWidth"]
            : undefined),
        run: sent!.run,
      });
      continue;
    }
    const inheritsColor = key === "color" && s.color === undefined;
    setTarget(node, key, to, inheritsColor ? inherited.colorMotion : node.motion);
  }
}

/** Back from the way out. */
export function endExit(node: UiNode): void {
  const targets = paintTargets(node, node.resolved, node.theme.current());
  const motion = presenceMotion(node, enterStyle(node));
  for (const key of Object.keys(targets) as (keyof Paint)[]) {
    if (key !== "color") setTarget(node, key, targets[key] as Paint[typeof key], motion);
  }
}

/** Starts the way out. Returns whether there is anything to wait for. */
export function startExit(node: UiNode, top: boolean): boolean {
  const style = exitStyle(node, top);
  if (!style || !node.styled) return false;
  const theme = node.theme.current();
  const targets = paintTargets(node, mergeStyles(node.resolved, style), theme);
  const motion = presenceMotion(node, style);
  if (motion.duration + motion.delay <= 0) return false;
  for (const key of Object.keys(targets) as (keyof Paint)[]) {
    if (key !== "color") setTarget(node, key, targets[key] as Paint[typeof key], motion);
  }
  return isMoving(node);
}
