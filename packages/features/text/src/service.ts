import type { AssetsApi } from "@takten/assets";
import { parseTexturePath } from "@takten/assets";

import type {
  MessageSource,
  TextApi,
  TextEffect,
  TextLayout,
  TextOptions,
  TextRun,
  TextStyle,
} from "./contract";
import type { Fonts } from "./fonts";
import { hostSegmenter } from "./characters";
import { layoutSpans, type LayoutSpan } from "./layout";
import { IMAGE_CHAR, parseMarkup, type TextSpan } from "./markup";

/** UI layout asks for the same few texts several times per pass. */
const CACHED_LAYOUTS = 1000;

export class TextService implements TextApi {
  private readonly cache = new Map<string, TextLayout>();
  private cacheVersion = 0;
  private readonly effectNames: ReadonlySet<string>;
  private readonly segmenter = hostSegmenter();

  constructor(
    private readonly assets: AssetsApi,
    private readonly fonts: Fonts,
    private readonly effects: Readonly<Record<string, TextEffect>>,
    /** Looked up on first use: the catalog's plugin may come after this one. */
    private readonly messages: (() => MessageSource) | undefined,
    private readonly pinString?: (text: string) => number,
  ) {
    this.effectNames = new Set(Object.keys(effects));
  }

  get version(): number {
    return this.fonts.version + (this.messages?.().version ?? 0);
  }

  pin(text: string): number {
    if (!this.pinString) {
      throw new Error("[text] pin() requires textPlugin() with a World StringTable");
    }
    return this.pinString(text);
  }

  message(key: string, params?: Readonly<Record<string, string | number>>): string {
    if (!this.messages) {
      throw new Error(`[text] "${key}" is a message key, but textPlugin has no messages option`);
    }
    return this.messages().message(key, params);
  }

  layout(
    text: string,
    style: TextStyle,
    maxWidth = Number.POSITIVE_INFINITY,
    options: TextOptions = {},
  ): TextLayout {
    if (!(style.size > 0)) throw new Error(`[text] font size must be > 0, got ${style.size}`);
    if (!(maxWidth >= 0)) throw new Error(`[text] maxWidth must be >= 0, got ${maxWidth}`);
    if (this.cacheVersion !== this.version) {
      this.cache.clear();
      this.cacheVersion = this.version;
    }
    const useCache = options.resolveKey === undefined;
    const key = useCache
      ? [
          style.font,
          style.size,
          style.lineHeight,
          style.letterSpacing,
          style.weight,
          style.italic,
          style.tabularNumbers,
          maxWidth,
          options.align,
          options.direction,
          options.wrap,
          options.maxLines,
          options.overflow,
          options.paragraphSpacing,
          options.markup,
          text,
        ].join("|")
      : "";
    let layout = useCache ? this.cache.get(key) : undefined;
    if (layout) this.cache.delete(key);
    else {
      const spans = options.markup ? parseMarkup(text, this.effectNames) : [{ text }];
      layout = layoutSpans(
        {
          base: this.resolve({ text: "" }, style),
          style,
          options,
          measure: this.fonts,
          segmenter: this.segmenter,
        },
        spans.map((span) => this.resolve(span, style, options.resolveKey)),
        maxWidth,
      );
      if (useCache) {
        const oldest = this.cache.keys().next();
        if (this.cache.size >= CACHED_LAYOUTS && !oldest.done) this.cache.delete(oldest.value);
      }
    }
    // Last in the map is the most recently used.
    if (useCache) this.cache.set(key, layout);
    return layout;
  }

  private resolve(
    span: TextSpan,
    style: TextStyle,
    resolveKey?: TextOptions["resolveKey"],
  ): LayoutSpan {
    const { assets, fonts } = this;
    const size = span.size ?? style.size;
    const font = span.font === undefined ? style.font : assets.byPath("font", span.font);
    const bold = span.bold ?? style.weight === "bold";
    const italic = span.italic ?? style.italic ?? false;
    const image = span.image ? this.resolveImage(span.image, size) : undefined;
    let text = span.text;
    let box: { readonly width: number; readonly height: number } | undefined = image;
    if (span.icon) {
      const iconSize = span.icon.size ?? size;
      box = { width: iconSize, height: iconSize };
    }
    let keyHint: TextRun["keyHint"];
    if (span.keyHint) {
      const { action, fallback } = span.keyHint;
      const resolved = resolveKey?.(action);
      if (typeof resolved === "string") {
        text = resolved;
        keyHint = { action, ...(fallback !== undefined && { fallback }), label: resolved };
      } else if (resolved !== undefined && resolved.icon !== undefined && resolved.icon !== "") {
        const width = resolved.width ?? size;
        const height = resolved.height ?? size;
        if (!(width > 0 && Number.isFinite(width))) {
          throw new Error(`[text] resolveKey("${action}") icon width must be > 0, got ${width}`);
        }
        if (!(height > 0 && Number.isFinite(height))) {
          throw new Error(`[text] resolveKey("${action}") icon height must be > 0, got ${height}`);
        }
        text = IMAGE_CHAR;
        box = { width, height };
        keyHint = {
          action,
          ...(fallback !== undefined && { fallback }),
          icon: resolved.icon,
          ...(resolved.label !== undefined && { label: resolved.label }),
          ...(resolved.width !== undefined && { width }),
          ...(resolved.height !== undefined && { height }),
        };
      } else {
        const label = resolved?.label ?? fallback ?? action;
        text = label;
        keyHint = { action, ...(fallback !== undefined && { fallback }), label };
      }
    }
    const run: TextRun = {
      size,
      effects: (span.effects ?? []).map(({ name, args }) => ({
        apply: this.effects[name] as TextEffect,
        args,
      })),
      ...(span.color !== undefined && { color: span.color }),
      ...(span.alpha !== undefined && { alpha: span.alpha }),
      ...(span.background !== undefined && { background: span.background }),
      ...(span.underline && { underline: true }),
      ...(span.strike && { strike: true }),
      ...(span.link !== undefined && { link: span.link }),
      ...(span.hint !== undefined && { hint: span.hint }),
      ...(span.outline && { outline: span.outline }),
      ...(span.gradient && { gradient: span.gradient }),
      ...(image && { image }),
      ...(span.icon && { icon: span.icon }),
      ...(keyHint && { keyHint }),
    };
    return {
      text,
      run,
      ...(box && { box }),
      ...(span.align && { align: span.align }),
      ...(span.lists && { lists: span.lists }),
      ...(span.cells && { cells: span.cells }),
      ...(span.separator && { separator: true }),
      faceOf: (char) => fonts.faceOf(font, bold, italic, char),
    };
  }

  /** The size comes from the markup alone, so a layout does not move when the picture arrives. */
  private resolveImage(
    image: NonNullable<TextSpan["image"]>,
    size: number,
  ): NonNullable<TextRun["image"]> {
    const { region } = parseTexturePath(image.path);
    const aspect = region ? region.width / region.height : 1;
    const height = image.height ?? (image.width === undefined ? size : image.width / aspect);
    const width = image.width ?? height * aspect;
    return { texture: this.assets.byPath("texture", image.path), width, height };
  }
}
