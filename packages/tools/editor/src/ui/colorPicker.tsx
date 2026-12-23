import * as stylex from "@stylexjs/stylex";
import {
  createContext,
  use,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FocusEvent,
  type KeyboardEvent,
  type PointerEvent,
} from "react";

import { IconButton } from "./button";
import { isComposing } from "./formValidation";
import { hexOf, hsvOf, type Hsv } from "./hsv";
import { DraftRevision, TextInput } from "./input";
import type { Drag } from "./numberField";
import { usePopoverOpen } from "./popover";
import { shared } from "./shared";
import { color, font, radius, size, space } from "./tokens.stylex";

/** Gives the colours that are in use elsewhere, the most common first. Asked when a picker opens. */
export const UsedColors = createContext<() => readonly string[]>(() => []);

const MAX_RECENT_COLORS = 10;
const EYEDROPPER_PATH = "M10.5 3.5l2 2-6 6-2.5.5.5-2.5 6-6zM9 5l2 2M3.5 12.5l-1 1";

let recentColors: readonly string[] = [];
const recentListeners = new Set<() => void>();

function emitRecentColors() {
  for (const listener of recentListeners) listener();
}

function subscribeRecentColors(listener: () => void) {
  recentListeners.add(listener);
  return () => {
    recentListeners.delete(listener);
  };
}

/** Canonicalizes `#rrggbb` or `#rrggbbaa` to lowercase, stripping opaque `ff` alpha for deduplication. */
function canonicalRecentColor(raw: string): string | null {
  const normalized = normalizeHex(raw);
  if (!normalized) return null;
  if (normalized.length === 9 && normalized.endsWith("ff")) return normalized.slice(0, 7);
  return normalized;
}

export function getRecentColors(): readonly string[] {
  return recentColors;
}

export function recordRecentColor(raw: string): void {
  const canonical = canonicalRecentColor(raw);
  if (!canonical) return;
  const next = [canonical, ...recentColors.filter((entry) => entry !== canonical)].slice(
    0,
    MAX_RECENT_COLORS,
  );
  if (next.length === recentColors.length && next.every((entry, i) => entry === recentColors[i])) {
    return;
  }
  recentColors = next;
  emitRecentColors();
}

export function clearRecentColors(): void {
  if (recentColors.length === 0) return;
  recentColors = [];
  emitRecentColors();
}

function normalizeHex(raw: string): string | null {
  const match = /^#?([0-9a-f]{6}|[0-9a-f]{8})$/i.exec(raw.trim());
  return match ? `#${match[1]!.toLowerCase()}` : null;
}

function normalizePickerValue(raw: string, hasAlpha: boolean): string {
  const normalized = normalizeHex(raw) ?? "#ffffff";
  const rgb = normalized.slice(0, 7);
  if (!hasAlpha) return rgb;
  const alpha = normalized.length === 9 ? normalized.slice(7, 9) : "ff";
  return `${rgb}${alpha}`;
}

function parseHexInput(text: string, hasAlpha: boolean, currentAlpha: string): string | null {
  const trimmed = text.trim();
  const six = /^#?([0-9a-f]{6})$/i.exec(trimmed);
  if (six) {
    const rgb = `#${six[1]!.toLowerCase()}`;
    return hasAlpha ? `${rgb}${currentAlpha}` : rgb;
  }
  if (hasAlpha) {
    const eight = /^#?([0-9a-f]{8})$/i.exec(trimmed);
    if (eight) return `#${eight[1]!.toLowerCase()}`;
  }
  return null;
}

function channelsOf(hex: string): {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
} {
  return {
    r: Number.parseInt(hex.slice(1, 3), 16),
    g: Number.parseInt(hex.slice(3, 5), 16),
    b: Number.parseInt(hex.slice(5, 7), 16),
    a: hex.length === 9 ? Number.parseInt(hex.slice(7, 9), 16) : 255,
  };
}

function hexFromChannels(r: number, g: number, b: number, a: number, hasAlpha: boolean): string {
  const byte = (n: number) =>
    Math.min(255, Math.max(0, Math.round(n)))
      .toString(16)
      .padStart(2, "0");
  const rgb = `#${byte(r)}${byte(g)}${byte(b)}`;
  return hasAlpha ? `${rgb}${byte(a)}` : rgb;
}

function parseByteChannel(text: string): number | null {
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isInteger(n) && n >= 0 && n <= 255 ? n : null;
}

function parseAlphaPercent(text: string): number | null {
  const cleaned = text.trim().replace(/%$/, "").trim();
  if (cleaned === "") return null;
  const n = Number(cleaned);
  return Number.isFinite(n) && n >= 0 && n <= 100 ? n : null;
}

interface EyeDropperLike {
  open(options?: { readonly signal?: AbortSignal }): Promise<{ readonly sRGBHex: string }>;
}
type EyeDropperCtor = new () => EyeDropperLike;

function eyeDropperOf(): EyeDropperCtor | undefined {
  if (typeof window === "undefined") return undefined;
  const ctor = (window as unknown as { readonly EyeDropper?: unknown }).EyeDropper;
  return typeof ctor === "function" ? (ctor as EyeDropperCtor) : undefined;
}

function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error as { readonly name: unknown }).name === "AbortError"
  );
}

const styles = stylex.create({
  picker: { display: "grid", gap: space.l, width: 224, padding: space.l, userSelect: "none" },
  header: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.s,
  },
  compare: {
    display: "grid",
    gridTemplateColumns: "1fr 1fr",
    width: 48,
    height: 22,
    borderRadius: radius.sm,
    overflow: "hidden",
    boxShadow: `inset 0 0 0 1px ${color.outline}`,
    flexShrink: 0,
  },
  compareHalf: {
    width: "100%",
    height: "100%",
    padding: 0,
    borderRadius: 0,
    cursor: "default",
  },
  compareFill: (hex: string) => ({ backgroundColor: hex }),
  actions: { display: "flex", alignItems: "center", gap: space.s },
  modeGroup: {
    display: "inline-flex",
    padding: 2,
    borderRadius: radius.control,
    backgroundColor: color.field,
    boxShadow: `inset 0 0 0 1px ${color.line}`,
  },
  modeBtn: {
    height: 18,
    paddingInline: space.m,
    borderRadius: radius.sm,
    fontSize: size.small,
    color: color.muted,
    cursor: "default",
    userSelect: "none",
  },
  modeActive: {
    backgroundColor: color.raised,
    color: color.ink,
    fontWeight: font.strong,
    boxShadow: `inset 0 0 0 1px ${color.lineStrong}`,
  },
  field: { position: "relative", touchAction: "none", cursor: "crosshair", borderRadius: 5 },
  square: (hue: string) => ({
    height: 140,
    backgroundColor: hue,
    backgroundImage:
      "linear-gradient(to top, #000, transparent), linear-gradient(to right, #fff, transparent)",
  }),
  bar: { height: 14 },
  hue: {
    backgroundImage: "linear-gradient(to right, #f00, #ff0, #0f0, #0ff, #00f, #f0f, #f00)",
  },
  alpha: (hex: string) => ({
    backgroundColor: "#c4c4c4",
    backgroundImage: `linear-gradient(to right, transparent, ${hex}), repeating-conic-gradient(#8a8a8a 0 25%, #c4c4c4 0 50%)`,
    backgroundSize: "auto, 10px 10px",
  }),
  thumb: (x: string, y: string) => ({
    position: "absolute",
    left: x,
    top: y,
    width: 12,
    height: 12,
    margin: -6,
    borderRadius: 6,
    boxShadow: "0 0 0 2px #fff, 0 0 0 3px rgb(0 0 0 / 0.6)",
    pointerEvents: "none",
  }),
  rgbGrid: {
    display: "grid",
    gap: space.s,
  },
  rgbCols3: { gridTemplateColumns: "repeat(3, minmax(0, 1fr))" },
  rgbCols4: { gridTemplateColumns: "repeat(4, minmax(0, 1fr))" },
  channelWrap: { display: "grid", gap: 2, minWidth: 0 },
  channelLabel: {
    fontSize: "10px",
    lineHeight: 1,
    color: color.muted,
    textAlign: "center",
    userSelect: "none",
  },
  channelInput: {
    height: 24,
    paddingInline: space.xs,
    textAlign: "center",
    fontSize: size.small,
    userSelect: "text",
  },
  hexInput: {
    height: 24,
    fontSize: size.small,
    userSelect: "text",
  },
  error: {
    fontSize: size.small,
    color: color.error,
    lineHeight: 1.3,
  },
  paletteSection: { display: "grid", gap: space.xs },
  sectionLabel: { fontSize: size.small, color: color.muted, userSelect: "none" },
  used: { display: "grid", gridTemplateColumns: "repeat(9, 1fr)", gap: space.s },
  swatchBox: {
    aspectRatio: 1,
    borderRadius: 4,
    overflow: "hidden",
    boxShadow: `inset 0 0 0 1px ${color.outline}`,
    padding: 0,
    cursor: "default",
  },
  swatchFill: (hex: string) => ({
    display: "block",
    width: "100%",
    height: "100%",
    backgroundColor: hex,
  }),
});

const clamp = (value: number) => Math.min(1, Math.max(0, value));

/** A place in a box, each from 0 to 1. Arrow keys move it by a hundredth, with Shift by a tenth. */
function Area({
  label,
  text,
  x,
  y,
  style,
  onMove,
  onEnd,
}: {
  readonly label: string;
  /** Its value as people read it. */
  readonly text: string;
  readonly x: number;
  /** Null if it only goes sideways. */
  readonly y: number | null;
  readonly style: stylex.StyleXStyles;
  onMove(x: number, y: number): void;
  onEnd(how: "commit" | "bail"): void;
}) {
  const owner = useRef<number | string | null>(null);
  const revision = use(DraftRevision);
  const open = usePopoverOpen();
  const end = (how: "commit" | "bail") => {
    if (owner.current === null) return;
    owner.current = null;
    onEnd(how);
  };
  useLayoutEffect(() => () => end("bail"), [revision, open]);

  const drag = (event: PointerEvent<HTMLElement>) => {
    if (
      owner.current !== event.pointerId ||
      !event.currentTarget.hasPointerCapture(event.pointerId)
    )
      return;
    const box = event.currentTarget.getBoundingClientRect();
    onMove(clamp((event.clientX - box.x) / box.width), clamp((event.clientY - box.y) / box.height));
  };
  const key = (event: KeyboardEvent) => {
    if (event.key === "Escape" && owner.current !== null) {
      event.preventDefault();
      event.stopPropagation();
      end("bail");
      return;
    }
    if (owner.current !== null && owner.current !== event.key) return;
    const step = event.shiftKey ? 0.1 : 0.01;
    const way = (
      { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] } as Readonly<
        Record<string, readonly [number, number]>
      >
    )[event.key];
    if (!way) return;
    owner.current = event.key;
    event.preventDefault();
    const [dx, dy] = y === null ? [way[0] - way[1], 0] : way;
    onMove(clamp(x + dx * step), clamp((y ?? 0) + dy * step));
  };
  return (
    <div
      role="slider"
      tabIndex={0}
      aria-label={label}
      aria-valuenow={Math.round(x * 100)}
      aria-valuetext={text}
      onPointerDown={(event) => {
        if (event.button !== 0 || owner.current !== null) return;
        event.currentTarget.focus({ preventScroll: true });
        event.currentTarget.setPointerCapture(event.pointerId);
        owner.current = event.pointerId;
        drag(event);
      }}
      onPointerMove={drag}
      onPointerUp={(event) => {
        if (owner.current === event.pointerId) end("commit");
      }}
      onPointerCancel={(event) => {
        if (owner.current === event.pointerId) end("bail");
      }}
      onLostPointerCapture={(event) => {
        if (owner.current === event.pointerId) end("bail");
      }}
      onKeyDown={key}
      onKeyUp={(event) => {
        if (owner.current === event.key) end("commit");
      }}
      onBlur={() => end(typeof owner.current === "string" ? "commit" : "bail")}
      {...stylex.props(styles.field, shared.focus, style)}
    >
      <span {...stylex.props(styles.thumb(`${x * 100}%`, y === null ? "50%" : `${y * 100}%`))} />
    </div>
  );
}

interface RgbDraft {
  readonly r?: string;
  readonly g?: string;
  readonly b?: string;
  readonly a?: string;
}

/** `value` is `#rrggbb` or `#rrggbbaa`, and stays in that form. */
export function ColorPicker({
  label,
  alphaLabel,
  value,
  onChange,
  onDrag,
}: {
  readonly label: string;
  /** Given if the color has an alpha. */
  readonly alphaLabel: string | undefined;
  readonly value: string;
  onChange(value: string): void;
  onDrag(): Drag<string>;
}) {
  const hasAlpha = alphaLabel !== undefined;
  const normalizedValue = normalizePickerValue(value, hasAlpha);
  const rgb = normalizedValue.slice(0, 7);
  const end = hasAlpha ? normalizedValue.slice(7, 9) : "";

  const [initialValue] = useState(() => normalizedValue);
  const [format, setFormat] = useState<"hex" | "rgb">("hex");
  const [hexDraft, setHexDraft] = useState<string | null>(null);
  const [rgbDraft, setRgbDraft] = useState<RgbDraft | null>(null);
  const [inputError, setInputError] = useState<string | null>(null);
  const [sampling, setSampling] = useState(false);
  const [sampleError, setSampleError] = useState<string | null>(null);

  const used = use(UsedColors);
  const colors = useMemo(() => used().slice(0, 27), [used]);
  const recent = useSyncExternalStore(subscribeRecentColors, getRecentColors, getRecentColors);

  // Grey and black have no hue of their own, so the one that was chosen has to be remembered.
  const [chosen, choose] = useState<Hsv>(() => hsvOf(rgb));
  const hsv = hexOf(chosen) === rgb ? chosen : hsvOf(rgb);
  const [hue, saturation, brightness] = hsv;

  const isPopoverOpen = usePopoverOpen();
  const popoverOpenRef = useRef(isPopoverOpen);
  popoverOpenRef.current = isPopoverOpen;

  const live = useRef<Drag<string>>(null);
  const latestDragged = useRef<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  // Tracks synchronous draft intent across rapid input -> Escape before React commits a re-render.
  const hasPendingDraftRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (!isPopoverOpen) {
      abortRef.current?.abort();
    }
  }, [isPopoverOpen]);

  const clearDrafts = () => {
    hasPendingDraftRef.current = false;
    setHexDraft(null);
    setRgbDraft(null);
    setInputError(null);
    setSampleError(null);
  };

  const revision = use(DraftRevision);
  useLayoutEffect(() => {
    clearDrafts();
    abortRef.current?.abort();
  }, [revision]);

  const commitColor = (next: string) => {
    const normalized = normalizePickerValue(next, hasAlpha);
    clearDrafts();
    choose(hsvOf(normalized.slice(0, 7)));
    recordRecentColor(normalized);
    onChange(normalized);
  };

  const update = (next: string) => {
    clearDrafts();
    latestDragged.current = next;
    live.current ??= onDrag();
    live.current.update(next);
  };

  const finish = (how: "commit" | "bail") => {
    const drag = live.current;
    live.current = null;
    const dragged = latestDragged.current;
    latestDragged.current = null;
    drag?.[how]();
    if (how === "commit" && dragged !== null) {
      recordRecentColor(dragged);
    }
  };

  const pick = (next: Hsv) => {
    choose(next);
    update(hexOf(next) + end);
  };

  const EyeDropperClass = eyeDropperOf();

  const sampleScreen = async () => {
    if (!EyeDropperClass || sampling || !mountedRef.current || !popoverOpenRef.current) return;
    setSampleError(null);
    const controller = new AbortController();
    abortRef.current = controller;
    setSampling(true);
    try {
      const dropper = new EyeDropperClass();
      const result = await dropper.open({ signal: controller.signal });
      if (!mountedRef.current || !popoverOpenRef.current || controller.signal.aborted) return;
      const parsed = normalizeHex(result?.sRGBHex ?? "");
      if (!parsed) {
        throw new Error(`Invalid sampled color "${String(result?.sRGBHex ?? "")}"`);
      }
      const sampledRgb = parsed.slice(0, 7);
      const next = hasAlpha ? (parsed.length === 9 ? parsed : `${sampledRgb}${end}`) : sampledRgb;
      commitColor(next);
    } catch (error) {
      if (!mountedRef.current || !popoverOpenRef.current || controller.signal.aborted) return;
      if (isAbortError(error)) return;
      setSampleError(
        error instanceof Error && error.message ? error.message : "Color sampling failed",
      );
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      if (mountedRef.current) setSampling(false);
    }
  };

  const switchFormat = (next: "hex" | "rgb") => {
    if (next === format) return;
    hasPendingDraftRef.current = false;
    setHexDraft(null);
    setRgbDraft(null);
    setInputError(null);
    setFormat(next);
  };

  const channels = channelsOf(normalizedValue);
  const alphaPercent = Math.round(channels.a / 2.55);

  const hexValue = hexDraft ?? normalizedValue;
  const isHexInvalid = hexDraft !== null && parseHexInput(hexDraft, hasAlpha, end) === null;

  const commitHex = () => {
    if (hexDraft === null) return;
    const parsed = parseHexInput(hexDraft, hasAlpha, end);
    if (parsed === null) {
      setInputError(hasAlpha ? "Enter #rrggbb or #rrggbbaa" : "Enter #rrggbb");
      return;
    }
    hasPendingDraftRef.current = false;
    setHexDraft(null);
    setInputError(null);
    if (parsed !== normalizedValue) commitColor(parsed);
    else recordRecentColor(parsed);
  };

  const rText = rgbDraft?.r ?? String(channels.r);
  const gText = rgbDraft?.g ?? String(channels.g);
  const bText = rgbDraft?.b ?? String(channels.b);
  const aText = rgbDraft?.a ?? String(alphaPercent);

  const rInvalid = rgbDraft?.r !== undefined && parseByteChannel(rgbDraft.r) === null;
  const gInvalid = rgbDraft?.g !== undefined && parseByteChannel(rgbDraft.g) === null;
  const bInvalid = rgbDraft?.b !== undefined && parseByteChannel(rgbDraft.b) === null;
  const aInvalid = hasAlpha && rgbDraft?.a !== undefined && parseAlphaPercent(rgbDraft.a) === null;

  const commitRgb = (): boolean => {
    const r = parseByteChannel(rText);
    const g = parseByteChannel(gText);
    const b = parseByteChannel(bText);
    let a = channels.a;
    if (hasAlpha && rgbDraft?.a !== undefined) {
      const parsedAlpha = parseAlphaPercent(aText);
      if (parsedAlpha === null) {
        setInputError("Alpha must be 0-100");
        return false;
      }
      a = Math.round(parsedAlpha * 2.55);
    }
    if (r === null || g === null || b === null) {
      setInputError("RGB channels must be 0-255");
      return false;
    }
    const next = hexFromChannels(r, g, b, a, hasAlpha);
    hasPendingDraftRef.current = false;
    setRgbDraft(null);
    setInputError(null);
    if (next !== normalizedValue) commitColor(next);
    else recordRecentColor(next);
    return true;
  };

  const onRgbKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (isComposing(event)) return;
    if (event.key === "Enter") {
      event.preventDefault();
      commitRgb();
    } else if (
      event.key === "Escape" &&
      (rgbDraft !== null || inputError !== null || hasPendingDraftRef.current)
    ) {
      event.preventDefault();
      event.stopPropagation();
      hasPendingDraftRef.current = false;
      setRgbDraft(null);
      setInputError(null);
    }
  };

  const onRgbBlur = (event: FocusEvent<HTMLDivElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    if (rgbDraft === null) {
      hasPendingDraftRef.current = false;
      setInputError(null);
      return;
    }
    if (!commitRgb()) {
      hasPendingDraftRef.current = false;
      setRgbDraft(null);
      setInputError(null);
    }
  };

  const applySwatch = (swatchHex: string) => {
    if (!hasAlpha) {
      commitColor(swatchHex.slice(0, 7));
      return;
    }
    commitColor(swatchHex.length === 9 ? swatchHex : `${swatchHex}${end || "ff"}`);
  };

  return (
    <div {...stylex.props(styles.picker)}>
      <div {...stylex.props(styles.header)}>
        <div {...stylex.props(styles.compare, shared.checker)}>
          <button
            type="button"
            aria-label={`Restore previous color ${initialValue}`}
            title={`Previous: ${initialValue}`}
            onClick={() => commitColor(initialValue)}
            {...stylex.props(styles.compareHalf, styles.compareFill(initialValue), shared.focus)}
          />
          <div
            role="img"
            aria-label={`Current color ${normalizedValue}`}
            title={`Current: ${normalizedValue}`}
            {...stylex.props(styles.compareHalf, styles.compareFill(normalizedValue))}
          />
        </div>
        <div {...stylex.props(styles.actions)}>
          {EyeDropperClass && (
            <IconButton
              small
              icon={{ path: EYEDROPPER_PATH }}
              label="Pick color from screen"
              disabled={sampling}
              onClick={() => void sampleScreen()}
            />
          )}
          <div role="group" aria-label={`${label} format`} {...stylex.props(styles.modeGroup)}>
            <button
              type="button"
              aria-pressed={format === "hex"}
              onClick={() => switchFormat("hex")}
              {...stylex.props(styles.modeBtn, format === "hex" && styles.modeActive, shared.focus)}
            >
              Hex
            </button>
            <button
              type="button"
              aria-pressed={format === "rgb"}
              onClick={() => switchFormat("rgb")}
              {...stylex.props(styles.modeBtn, format === "rgb" && styles.modeActive, shared.focus)}
            >
              RGB
            </button>
          </div>
        </div>
      </div>
      <Area
        label={label}
        text={rgb}
        x={saturation}
        y={1 - brightness}
        style={styles.square(hexOf([hue, 1, 1]))}
        onMove={(x, y) => pick([hue, x, 1 - y])}
        onEnd={finish}
      />
      <Area
        label={`${label} H`}
        text={`${Math.round(hue * 360)}°`}
        x={hue}
        y={null}
        style={[styles.bar, styles.hue]}
        // A whole turn is the same red as none.
        onMove={(x) => pick([Math.min(x, 0.999), saturation, brightness])}
        onEnd={finish}
      />
      {alphaLabel !== undefined && (
        <Area
          label={alphaLabel}
          text={`${Math.round(Number.parseInt(end, 16) / 2.55)}%`}
          x={Number.parseInt(end, 16) / 255}
          y={null}
          style={[styles.bar, styles.alpha(rgb)]}
          onMove={(x) =>
            update(
              rgb +
                Math.round(x * 255)
                  .toString(16)
                  .padStart(2, "0"),
            )
          }
          onEnd={finish}
        />
      )}
      {format === "hex" ? (
        <TextInput
          label={`${label} hex value`}
          value={hexValue}
          invalid={isHexInvalid || inputError !== null}
          style={[styles.hexInput, shared.number]}
          onFocus={(event) => event.currentTarget.select()}
          onChange={(next) => {
            hasPendingDraftRef.current = true;
            setHexDraft(next);
            if (inputError !== null && parseHexInput(next, hasAlpha, end) !== null) {
              setInputError(null);
            }
          }}
          onBlur={() => {
            if (hexDraft !== null) {
              const parsed = parseHexInput(hexDraft, hasAlpha, end);
              if (parsed !== null && parsed !== normalizedValue) commitColor(parsed);
            }
            hasPendingDraftRef.current = false;
            setHexDraft(null);
            setInputError(null);
          }}
          onKeyDown={(event) => {
            if (isComposing(event)) return;
            if (event.key === "Enter") {
              event.preventDefault();
              commitHex();
            } else if (
              event.key === "Escape" &&
              (hexDraft !== null || inputError !== null || hasPendingDraftRef.current)
            ) {
              event.preventDefault();
              event.stopPropagation();
              hasPendingDraftRef.current = false;
              setHexDraft(null);
              setInputError(null);
            }
          }}
        />
      ) : (
        <div
          onBlur={onRgbBlur}
          {...stylex.props(styles.rgbGrid, hasAlpha ? styles.rgbCols4 : styles.rgbCols3)}
        >
          <div {...stylex.props(styles.channelWrap)}>
            <TextInput
              label={`${label} R`}
              inputMode="numeric"
              value={rText}
              invalid={rInvalid}
              style={[styles.channelInput, shared.number]}
              onFocus={(event) => event.currentTarget.select()}
              onChange={(next) => {
                hasPendingDraftRef.current = true;
                setRgbDraft((prev) => ({ ...prev, r: next }));
                setInputError(null);
              }}
              onKeyDown={onRgbKeyDown}
            />
            <span {...stylex.props(styles.channelLabel)}>R</span>
          </div>
          <div {...stylex.props(styles.channelWrap)}>
            <TextInput
              label={`${label} G`}
              inputMode="numeric"
              value={gText}
              invalid={gInvalid}
              style={[styles.channelInput, shared.number]}
              onFocus={(event) => event.currentTarget.select()}
              onChange={(next) => {
                hasPendingDraftRef.current = true;
                setRgbDraft((prev) => ({ ...prev, g: next }));
                setInputError(null);
              }}
              onKeyDown={onRgbKeyDown}
            />
            <span {...stylex.props(styles.channelLabel)}>G</span>
          </div>
          <div {...stylex.props(styles.channelWrap)}>
            <TextInput
              label={`${label} B`}
              inputMode="numeric"
              value={bText}
              invalid={bInvalid}
              style={[styles.channelInput, shared.number]}
              onFocus={(event) => event.currentTarget.select()}
              onChange={(next) => {
                hasPendingDraftRef.current = true;
                setRgbDraft((prev) => ({ ...prev, b: next }));
                setInputError(null);
              }}
              onKeyDown={onRgbKeyDown}
            />
            <span {...stylex.props(styles.channelLabel)}>B</span>
          </div>
          {hasAlpha && (
            <div {...stylex.props(styles.channelWrap)}>
              <TextInput
                label={`${label} A`}
                inputMode="decimal"
                value={aText}
                invalid={aInvalid}
                style={[styles.channelInput, shared.number]}
                onFocus={(event) => event.currentTarget.select()}
                onChange={(next) => {
                  hasPendingDraftRef.current = true;
                  setRgbDraft((prev) => ({ ...prev, a: next }));
                  setInputError(null);
                }}
                onKeyDown={onRgbKeyDown}
              />
              <span {...stylex.props(styles.channelLabel)}>A%</span>
            </div>
          )}
        </div>
      )}
      {(inputError !== null || sampleError !== null) && (
        <div role="alert" {...stylex.props(styles.error)}>
          {sampleError ?? inputError}
        </div>
      )}
      {recent.length > 0 && (
        <div {...stylex.props(styles.paletteSection)}>
          <span {...stylex.props(styles.sectionLabel)}>Recent</span>
          <div role="group" aria-label="Recent colors" {...stylex.props(styles.used)}>
            {recent.map((hex) => (
              <button
                key={hex}
                type="button"
                title={hex}
                aria-label={`Recent color ${hex}`}
                onClick={() =>
                  applySwatch(hasAlpha ? (hex.length === 9 ? hex : `${hex}ff`) : hex.slice(0, 7))
                }
                {...stylex.props(styles.swatchBox, shared.checker, shared.focus)}
              >
                <span {...stylex.props(styles.swatchFill(hex))} />
              </button>
            ))}
          </div>
        </div>
      )}
      {colors.length > 0 && (
        <div {...stylex.props(styles.paletteSection)}>
          <div {...stylex.props(styles.used)}>
            {colors.map((hex) => (
              <button
                key={hex}
                type="button"
                title={hex}
                aria-label={hex}
                onClick={() => applySwatch(hex)}
                {...stylex.props(styles.swatchBox, shared.checker, shared.focus)}
              >
                <span {...stylex.props(styles.swatchFill(hex))} />
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
