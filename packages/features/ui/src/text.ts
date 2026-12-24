import {
  DEFAULT_REVEAL_DURATION,
  linkAt,
  type TextApi,
  type TextLayout,
  type TextOptions,
  type TypewriterRevealEffect,
} from "@takten/text";

import { createNode } from "./create";
import { bindBox, type BoxProps } from "./box";
import { frameX } from "./layout/sizing";
import {
  markLayout,
  markPaint,
  recordBoundSignals,
  type IconResolver,
  type TextContent,
  type UiNode,
} from "./node";
import { read, watch, type Reactive } from "@takten/signals";
import { recordSignalBindingWrite } from "./signalWarn";
import type { KeyHintResolver } from "./ui";

function layoutText(api: TextApi, node: UiNode, width: number, wrap?: "none"): TextLayout {
  const { value, options } = node.text as TextContent;
  const inherited = node.inherited;
  if (!inherited) {
    throw new Error(
      `[ui] cannot lay out ${node.name} ${node.id} ("${value}") before its first restyle`,
    );
  }
  node.ui.recordTextMeasure();
  return api.layout(value, inherited.text, width, {
    align: inherited.textAlign,
    ...options,
    ...(wrap && { wrap, overflow: "visible" }),
  });
}

function firstBaselineOf(layout: TextLayout, node: UiNode): number {
  const line0 = layout.lines[0];
  if (line0 && line0.firstGlyph < line0.endGlyph) {
    return layout.glyphs[line0.firstGlyph]!.y;
  }
  const { size, lineHeight } = node.inherited!.text;
  return ((lineHeight ?? 1.3) + 0.6) * 0.5 * size;
}

function sameUniformGlyphFace(a: TextLayout, b: TextLayout): boolean {
  const ag = a.glyphs;
  const bg = b.glyphs;
  if (ag.length === 0 || bg.length === 0) return ag.length === bg.length;
  const face = ag[0]!.face;
  for (let i = 1; i < ag.length; i++) {
    if (ag[i]!.face !== face) return false;
  }
  for (let i = 0; i < bg.length; i++) {
    if (bg[i]!.face !== face) return false;
  }
  return true;
}

function canReuseTextLayout(
  node: UiNode,
  prev: TextLayout,
  next: TextLayout,
  contentWidth: number,
): boolean {
  if (typeof node.layout.width !== "number") return false;
  if (node.text!.options.markup) return false;
  if (prev.lines.length !== next.lines.length || next.lines.length > 1) return false;
  if (prev.height !== next.height) return false;
  if (prev.truncated !== next.truncated) return false;
  if (prev.width > contentWidth || next.width > contentWidth) return false;
  if (firstBaselineOf(prev, node) !== firstBaselineOf(next, node)) return false;
  const pLine = prev.lines[0];
  const nLine = next.lines[0];
  if (Boolean(pLine) !== Boolean(nLine)) return false;
  if (pLine && nLine && (pLine.y !== nLine.y || pLine.height !== nLine.height)) return false;
  if (!sameUniformGlyphFace(prev, next)) return false;
  return true;
}

function measureWith(node: UiNode): NonNullable<UiNode["measure"]> {
  const api = node.ui.text;
  const natural = () => layoutText(api, node, Number.POSITIVE_INFINITY, "none");
  return {
    maxWidth: () => natural().width,
    minWidth() {
      const { wrap, overflow } = (node.text as TextContent).options;
      // What is cut off does not need room.
      if (overflow !== undefined && overflow !== "visible") return 0;
      return wrap === "none" ? natural().width : natural().minWidth;
    },
    height(width) {
      const layout = layoutText(api, node, width);
      if (Number.isFinite(width)) {
        const text = node.text as TextContent;
        text.layout = layout;
        text.width = width;
        text.version = api.version;
      }
      return layout.height;
    },
    baseline(width) {
      const layout = layoutText(api, node, width);
      const line0 = layout.lines[0];
      if (line0 && line0.firstGlyph < line0.endGlyph) {
        return layout.glyphs[line0.firstGlyph]!.y;
      }
      const { size, lineHeight } = node.inherited!.text;
      return ((lineHeight ?? 1.3) + 0.6) * 0.5 * size;
    },
  };
}

export function setText(node: UiNode, value: string): void {
  const text = node.text as TextContent;
  if (text.value === value) return;
  const prevLayout = text.layout;
  const prevWidth = text.width;
  const prevVersion = text.version;
  text.value = value;

  if (
    node.styled &&
    node.inherited !== undefined &&
    node.cache !== undefined &&
    typeof node.layout.width === "number" &&
    !text.options.markup &&
    !value.includes("\n") &&
    prevLayout !== undefined &&
    prevVersion === node.ui.text.version
  ) {
    const contentWidth = Math.max(0, node.box.width - frameX(node.layout));
    if (prevWidth === contentWidth) {
      const nextLayout = layoutText(node.ui.text, node, contentWidth);
      if (canReuseTextLayout(node, prevLayout, nextLayout, contentWidth)) {
        text.layout = nextLayout;
        text.width = contentWidth;
        text.version = node.ui.text.version;
        markPaint(node);
        return;
      }
      // Metrics, fallback face, baseline, wrapping, or ellipsis changed: invalidate layout and keep fresh layout cached only after relayout.
      text.layout = undefined;
      markLayout(node);
      markPaint(node);
      return;
    }
  }

  text.layout = undefined;
  markLayout(node);
  markPaint(node);
}

export function setTextOptions(node: UiNode, options: TextOptions): void {
  const text = node.text as TextContent;
  text.options = options;
  text.layout = undefined;
  markLayout(node);
  markPaint(node);
}

export function setVisibleCharacters(node: UiNode, visible: number): void {
  const text = node.text as TextContent;
  const prev = text.visibleCharacters;
  if (prev === visible) return;
  text.visibleCharacters = visible;
  if (text.revealEffect !== "none") {
    const starts = (text.revealStarts ??= new Map());
    if (visible <= 0) {
      starts.clear();
    } else if (visible > prev) {
      const from = Math.max(0, prev);
      const now = node.ui.time;
      if (visible - from <= 64) {
        for (let o = from; o < visible; o++) {
          if (!starts.has(o)) starts.set(o, now);
        }
      } else if (node.styled) {
        const { glyphs } = textLayoutOf(node);
        for (let i = 0; i < glyphs.length; i++) {
          const start = glyphs[i]!.start;
          if (start >= from && start < visible && !starts.has(start)) starts.set(start, now);
        }
      }
    } else {
      for (const offset of starts.keys()) {
        if (offset >= visible) starts.delete(offset);
      }
    }
    text.revealVersion++;
  }
  markPaint(node);
}

/** The lines as drawn, for the width the node was given. */
export function textLayoutOf(node: UiNode): TextLayout {
  const text = node.text as TextContent;
  const width = Math.max(0, node.box.width - frameX(node.layout));
  const { version } = node.ui.text;
  if (!text.layout || text.width !== width || text.version !== version) {
    text.layout = layoutText(node.ui.text, node, width);
    text.width = width;
    text.version = version;
  }
  return text.layout;
}

export function textLeaf(value: string, name = "Text"): UiTextNode {
  const node = createNode(name);
  const text: TextContent = {
    value,
    options: {},
    layout: undefined,
    width: 0,
    version: 0,
    visibleCharacters: -1,
    revealEffect: "none",
    revealDuration: DEFAULT_REVEAL_DURATION,
    revealStarts: undefined,
    revealVersion: 0,
    resolveIcon: undefined,
  };
  node.measure = measureWith(node);
  return Object.assign(node, { text });
}

type TextPart = string | number | boolean | null | undefined;
export type TextValue = Reactive<TextPart> | readonly TextValue[];

export interface TextProps extends Omit<BoxProps, "children" | "ref"> {
  /** Reads the text as `@takten/text` markup: `[b]bold[/b]`, `[color=#f80]`, `[link=id]`, `[icon=name]`, `[key=action]`, `[gradient=#a,#b]`, inline images. */
  readonly markup?: boolean;
  readonly wrap?: never;
  /** Default "word". */
  readonly textWrap?: Reactive<NonNullable<TextOptions["wrap"]>>;
  readonly maxLines?: Reactive<number>;
  /** What happens to text that does not fit. Default "visible". */
  readonly textOverflow?: TextOptions["overflow"];
  readonly paragraphSpacing?: number;
  /** Shows only the characters before this offset, for text that types itself. */
  readonly visibleCharacters?: Reactive<number>;
  /** Per-glyph reveal effect when `visibleCharacters` or `typewriter()` reveals text. Default "none". */
  readonly revealEffect?: TypewriterRevealEffect;
  /** Duration in seconds of each glyph's reveal animation. Default `0.12`. */
  readonly revealDuration?: number;
  /** Resolves `[key=action]` tags in markup text; defaults to `ui.resolveKey` when provided on `UiOptions`. */
  readonly resolveKey?: KeyHintResolver;
  /** Resolves `[icon=name]` tags in markup text (and icon names from `resolveKey`), falling back to `ui.resolveIcon` and built-in `icons`. */
  readonly resolveIcon?: IconResolver;
  /** A `[link=id]` was pressed. */
  readonly onLink?: (id: string) => void;
  readonly children?: TextValue;
  readonly ref?: (node: UiTextNode) => void;
}

export type UiTextNode = UiNode & { readonly text: TextContent };

function flattenParts(value: TextValue, out: string[]): void {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      flattenParts(value[i] as TextValue, out);
    }
    return;
  }
  const part = read(value as Reactive<TextPart>);
  if (part !== null && part !== undefined && typeof part !== "boolean") {
    out.push(String(part));
  }
}

const join = (value: TextValue): string => {
  const out: string[] = [];
  flattenParts(value, out);
  return out.join("");
};

/** Wraps, and shrinks to its longest word, like text on the web. */
export function Text(props: TextProps): UiTextNode;
export function Text(value: TextValue, props?: TextProps): UiTextNode;
export function Text(valueOrProps: TextValue | TextProps, maybeProps?: TextProps): UiTextNode {
  const isPropsObject =
    maybeProps === undefined &&
    typeof valueOrProps === "object" &&
    valueOrProps !== null &&
    !Array.isArray(valueOrProps);
  const value: TextValue = isPropsObject
    ? ((valueOrProps as TextProps).children ?? "")
    : (valueOrProps as TextValue);
  const props: TextProps = isPropsObject ? (valueOrProps as TextProps) : (maybeProps ?? {});
  const {
    markup,
    textWrap,
    maxLines,
    textOverflow,
    paragraphSpacing,
    visibleCharacters,
    revealEffect = "none",
    revealDuration = DEFAULT_REVEAL_DURATION,
    resolveKey,
    resolveIcon,
    onLink,
    children: _children,
    ref,
    ...box
  } = props;
  if (!Number.isFinite(revealDuration) || revealDuration < 0) {
    throw new RangeError(`[ui] Text revealDuration must be finite and >= 0, got ${revealDuration}`);
  }
  const node = textLeaf("");
  node.text.revealEffect = revealEffect;
  node.text.revealDuration = revealDuration;
  node.text.resolveIcon = resolveIcon;
  const { ui } = node;
  const valueBindingKey = {};
  const optionsBindingKey = {};
  const visibleBindingKey = {};
  let valueInit = false;
  watch(() => {
    setText(node, join(value));
    recordBoundSignals(node, valueBindingKey);
    if (process.env.NODE_ENV !== "production") {
      if (valueInit) recordSignalBindingWrite(node, valueBindingKey, "text", value);
      else valueInit = true;
    }
  });
  watch(() => {
    const keyResolver = resolveKey ?? ui.resolveKey;
    let activeResolveKey: TextOptions["resolveKey"] | undefined;
    if (markup && keyResolver) {
      const channel = ui.focusChannelFor(node);
      const device = channel?.inputDevice().kind ?? ui.inputDevice();
      activeResolveKey = (action) => keyResolver(action, device, channel) ?? {};
    }
    setTextOptions(node, {
      wrap: read(textWrap) ?? "word",
      maxLines: read(maxLines) ?? 0,
      overflow: textOverflow ?? "visible",
      paragraphSpacing: paragraphSpacing ?? 0,
      markup: markup ?? false,
      ...(activeResolveKey && { resolveKey: activeResolveKey }),
    });
    recordBoundSignals(node, optionsBindingKey);
  });
  let visibleInit = false;
  watch(() => {
    setVisibleCharacters(node, read(visibleCharacters) ?? -1);
    recordBoundSignals(node, visibleBindingKey);
    if (process.env.NODE_ENV !== "production") {
      if (visibleInit)
        recordSignalBindingWrite(node, visibleBindingKey, "visibleCharacters", visibleCharacters);
      else visibleInit = true;
    }
  });
  bindBox(node, {
    ...box,
    ...(onLink && {
      onPointerUp(e) {
        const visible = node.text?.visibleCharacters ?? -1;
        if (visible !== 0) {
          const { padding, border } = node.layout;
          const at = e.local();
          const layoutInfo = textLayoutOf(node);
          const localX = at.x - padding.left - border.left;
          const localY = at.y - padding.top - border.top;
          const link = linkAt(layoutInfo, localX, localY);
          if (link !== undefined) {
            let hidden = false;
            if (visible > 0) {
              const line = layoutInfo.lines.find((l) => localY >= l.y && localY < l.y + l.height);
              hidden = true;
              if (line) {
                for (let i = line.firstGlyph; i < line.endGlyph; i++) {
                  const g = layoutInfo.glyphs[i]!;
                  if (localX >= g.x && localX < g.x + g.advance) {
                    hidden = g.start >= visible;
                    break;
                  }
                }
              }
            }
            if (!hidden) onLink(link);
          }
        }
        box.onPointerUp?.(e);
      },
    }),
  });
  ref?.(node);
  return node;
}
