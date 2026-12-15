import type { GlyphFace } from "./faces";
import { Text } from "./layer";

/** How a run of text looks. `font` is an `@takten/assets` handle of kind "font"; 0 = the default font. */
export interface TextStyle {
  readonly font: number;
  /** Logical pixels. */
  readonly size: number;
  /** Multiple of `size`; default 1.25. */
  readonly lineHeight?: number;
  /** Logical pixels added between characters. */
  readonly letterSpacing?: number;
  readonly weight?: "normal" | "bold";
  readonly italic?: boolean;
  /** Every digit is as wide as the widest one, so a counting number does not jitter. Works with any font. */
  readonly tabularNumbers?: boolean;
}

/** `start` and `end` follow the direction of each paragraph. `justify` leaves the last line at the start. */
export type TextAlign = "start" | "end" | "left" | "center" | "right" | "justify";

export interface TextOptions {
  /** Within `maxWidth`, or within the widest line when there is no `maxWidth`. Default `start`. */
  readonly align?: TextAlign;
  /** `auto` (default) takes the direction of the first letter of each paragraph. */
  readonly direction?: "auto" | "ltr" | "rtl";
  /**
   * `word` (default) follows the line-breaking rules and splits a word only when it is wider than a line. It does not
   * leave a single ideograph on the last line. `stable` does, so that text does not jump back and forth while it is typed.
   * `char` breaks anywhere. `none` breaks at "\n" only.
   */
  readonly wrap?: "word" | "stable" | "char" | "none";
  /** Further lines are dropped. A table counts as one line. Default 0: no limit. */
  readonly maxLines?: number;
  /**
   * What happens to text that `maxLines` or `wrap: "none"` leaves no room for.
   * `clip` drops the characters that do not fit, `ellipsis` also ends with "…", `ellipsis-word` does so
   * after a whole word where one fits. Default `visible`: lines may be too wide.
   */
  readonly overflow?: "visible" | "clip" | "ellipsis" | "ellipsis-word";
  /** Logical pixels added after each "\n". */
  readonly paragraphSpacing?: number;
  /** Reads `text` as markup such as `[b]bold[/b]`; offsets then count in `TextLayout.text`. */
  readonly markup?: boolean;
  /** Dynamic prompt resolver for `[key=action]` markup tags. */
  readonly resolveKey?: (action: string) =>
    | string
    | {
        readonly label?: string;
        readonly icon?: string;
        readonly width?: number;
        readonly height?: number;
      };
}

export type TypewriterRevealEffect = "none" | "fade" | "pop" | "drop";

export interface TextGradient {
  readonly from: number;
  readonly to: number;
  readonly direction: "vertical" | "horizontal";
}

/** Where an animated effect moves one character this frame. Reset before the effects of each frame. */
export interface GlyphPose {
  /** Logical pixels. */
  x: number;
  y: number;
  /** Radians, around the middle of the character. */
  rotation: number;
  scale: number;
  /** 0xRRGGBB. */
  color: number;
  alpha: number;
}

export interface GlyphContext {
  /** Position of the character in the whole text. */
  readonly index: number;
  /** Font size of the character. */
  readonly size: number;
  /** Seconds. */
  readonly time: number;
}

/** Presentation only: called for every character on every frame. `args` holds the tag's numbers, `[wave amp=0.2]`. */
export type TextEffect = (
  pose: GlyphPose,
  glyph: GlyphContext,
  args: Readonly<Record<string, number>>,
) => void;

/** A stretch of text with one look. Undefined colours come from whoever draws the text. */
export interface TextRun {
  readonly size: number;
  readonly color?: number;
  readonly alpha?: number;
  readonly background?: number;
  readonly underline?: boolean;
  readonly strike?: boolean;
  readonly link?: string;
  readonly hint?: string;
  readonly outline?: { readonly color: number; readonly width: number };
  /** The run is one inline image: a texture handle and its size. */
  readonly image?: { readonly texture: number; readonly width: number; readonly height: number };
  /** The run is one inline icon token parsed from `[icon=name]`. */
  readonly icon?: { readonly name: string; readonly size?: number; readonly color?: number };
  /** The run is a key prompt parsed from `[key=action]`. */
  readonly keyHint?: {
    readonly action: string;
    readonly fallback?: string;
    readonly label?: string;
    readonly icon?: string;
    readonly width?: number;
    readonly height?: number;
  };
  /** Color gradient across the run parsed from `[gradient=#from,#to]`. */
  readonly gradient?: TextGradient;
  readonly effects: readonly {
    readonly apply: TextEffect;
    readonly args: Readonly<Record<string, number>>;
  }[];
}

/** One character as the reader sees it (it may be several code points), a joined word, or an inline image. */
export interface TextGlyph {
  /** As drawn: "(" in text that runs right to left is ")". */
  readonly text: string;
  /** UTF-16 offset into `TextLayout.text`, and how many units it stands for. */
  readonly start: number;
  readonly length: number;
  /** Left edge and baseline (bottom edge of an image), from the top-left corner of the layout. */
  readonly x: number;
  readonly y: number;
  readonly advance: number;
  /** Drawn this far to the right of `x`: digits in the middle of their column. */
  readonly shift: number;
  readonly rtl: boolean;
  /** False for spaces and control characters, which take up room but draw nothing. */
  readonly inked: boolean;
  readonly run: TextRun;
  readonly face: GlyphFace;
  /** Places for the text cursor inside a joined word: `offset` after `start`, `x` from the edge the word begins at. */
  readonly stops?: readonly { readonly offset: number; readonly x: number }[];
  /** The "…" of shortened text or the marker of a list: drawn, but not part of the text. */
  readonly mark?: true;
}

/** Glyphs of a line are in reading order, which is not left to right when directions mix. */
export interface TextLine {
  /** UTF-16 offsets into the laid-out string, end exclusive; without the space or "\n" the line broke at. */
  readonly start: number;
  readonly end: number;
  readonly width: number;
  readonly x: number;
  /** Top edge. */
  readonly y: number;
  readonly height: number;
  /** The paragraph runs right to left. */
  readonly rtl: boolean;
  /** What the line was aligned in: the whole layout, or a table cell. */
  readonly boxX: number;
  readonly boxWidth: number;
  /** Range in `TextLayout.glyphs`, end exclusive. */
  readonly firstGlyph: number;
  readonly endGlyph: number;
}

/** A table cell, drawn behind the text. */
export interface TextBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** 0 for the cells of a table, 1 for those of a table inside a cell, and so on. */
  readonly depth: number;
  /** 0xRRGGBB. */
  readonly background?: number;
  readonly border?: number;
}

export interface TextLayout {
  /** The widest line. */
  readonly width: number;
  /** The widest piece that a line break cannot split: the narrowest `maxWidth` that keeps words whole. */
  readonly minWidth: number;
  readonly height: number;
  readonly lines: readonly TextLine[];
  /** The string the offsets count in: the input, or the input without its markup. */
  readonly text: string;
  /** The width lines were aligned in: `maxWidth`, or `width` without one. */
  readonly boxWidth: number;
  readonly glyphs: readonly TextGlyph[];
  readonly boxes: readonly TextBox[];
  /** Some text did not fit and was dropped. */
  readonly truncated: boolean;
}

/**
 * Text measurement and layout. UI layout calls `layout` to size labels; renderers draw what `layout` returns,
 * so measured and drawn text always agree. Line breaking follows CJK rules (break between ideographs,
 * no line-start punctuation) as well as spaces.
 */
export interface TextApi {
  layout(text: string, style: TextStyle, maxWidth?: number, options?: TextOptions): TextLayout;
  /** The text of a message key in the player's language. Throws without `textPlugin({ messages })`. */
  message(key: string, params?: Readonly<Record<string, string | number>>): string;
  /** Pins a string in the World's `TextStrings` table and returns its handle (for `string` scene assets). */
  pin?(text: string): number;
  /**
   * Goes up when a font finished loading or the language changed. Layouts made before are out of date: anything that
   * keeps a layout compares this number and lays out again.
   */
  readonly version: number;
}

/** What text needs of a message catalog, such as `@takten/i18n`. Presentation only. */
export interface MessageSource {
  message(key: string, params?: Readonly<Record<string, string | number>>): string;
  /** Goes up when the language changes. */
  readonly version: number;
}

export { Text };
