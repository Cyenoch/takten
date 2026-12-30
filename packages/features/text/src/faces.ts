import type { BitmapFont } from "./bmfont";

/** A scalable font in one weight and slant. */
export interface OutlineFace {
  readonly fallback?: "font-unavailable" | "missing-glyph";
  readonly kind: "outline";
  /** CSS font-family list, fallbacks included. */
  readonly family: string;
  readonly bold: boolean;
  readonly italic: boolean;
}

export interface BitmapFace {
  readonly fallback?: "font-unavailable" | "missing-glyph";
  readonly kind: "bitmap";
  readonly font: BitmapFont;
}

/** Compared by identity: the same font in the same style is the same object until a font finishes loading. */
export type GlyphFace = OutlineFace | BitmapFace;

/** Parts of the font size. */
export interface FaceMetrics {
  readonly ascent: number;
  readonly descent: number;
}

/** Where the sizes of scalable fonts come from. Every number is a part of the font size. */
export interface GlyphSource {
  advance(char: string, face: OutlineFace): number;
  /** Added between two neighbours; usually negative or 0. */
  kerning(left: string, right: string, face: OutlineFace): number;
  metrics(face: OutlineFace): FaceMetrics;
}

/** The value for `CanvasRenderingContext2D.font`. */
export const cssFont = (face: OutlineFace, pixels: number): string =>
  `${face.italic ? "italic " : ""}${face.bold ? "bold " : ""}${pixels}px ${face.family}`;
