import { NO_ASSET, type AssetsApi } from "@takten/assets";
import type { PlatformApi } from "@takten/platform";

import { isInvisible, isSpace } from "./characters";
import type { GlyphFace, GlyphSource } from "./faces";
import { formatFontPath, parseFontPath, type FontFile } from "./fontPath";
import type { FaceMeasure } from "./layout";

/** Handles of the files a font has for its styles. */
export interface StyleFiles {
  readonly bold?: number;
  readonly italic?: number;
  readonly boldItalic?: number;
}

export type LoadedFont = { readonly styles: StyleFiles } & (
  { readonly family: string } | { readonly face: GlyphFace & { readonly kind: "bitmap" } }
);

/** The files for a style in order of preference; what a file lacks of the style is imitated. */
const STYLE_ORDER: Readonly<Record<string, readonly (keyof StyleFiles)[]>> = {
  "true|true": ["boldItalic", "bold", "italic"],
  "true|false": ["bold"],
  "false|true": ["italic"],
};

export type FontPlatform = Pick<PlatformApi, "loadFont" | "fetchText">;

export const SYSTEM = "system:";
/** Fonts that come with the device, with Chinese ones for every platform. */
const SYSTEM_FAMILIES =
  'system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", "Noto Sans SC", sans-serif';

/** Path of a font asset that uses fonts of the device, e.g. `systemFont("Georgia, serif")`. */
export const systemFont = (families: string): string => SYSTEM + families;

export const isBitmapFont = (file: string): boolean => /\.(?:fnt|json)(?:\?|$)/i.test(file);

export const settings = (values: Readonly<Record<string, number>> | undefined): string =>
  Object.entries(values ?? {})
    .map(([tag, value]) => `"${tag}" ${value}`)
    .join(", ");

/** A page is named relative to its descriptor. */
export const siblingPath = (path: string, file: string): string =>
  path.slice(0, path.lastIndexOf("/") + 1) + file;

/** The files are fonts of their own, told what they contain so the browser does not imitate it on top. */
export function loadStyles(assets: AssetsApi, { bold, italic, boldItalic }: FontFile): StyleFiles {
  const load = (path: string, style: Pick<FontFile, "weight" | "style">) =>
    assets.byPath("font", formatFontPath({ ...parseFontPath(path), ...style }));
  return {
    ...(bold !== undefined && { bold: load(bold, { weight: "bold" }) }),
    ...(italic !== undefined && { italic: load(italic, { style: "italic" }) }),
    ...(boldItalic !== undefined && {
      boldItalic: load(boldItalic, { weight: "bold", style: "italic" }),
    }),
  };
}

interface FaceSelection {
  readonly faces: readonly GlyphFace[];
  /** Includes fonts still loading, whose arrival can replace a fallback. */
  readonly paths: readonly string[];
}

/** Keeps loaded assets of kind "font" and picks the face that draws each character. */
export class Fonts implements FaceMeasure {
  /** Goes up when a font finished loading. */
  version = 0;
  private readonly loaded = new Map<string, LoadedFont>();
  /** One font cache per bold/italic combination. */
  private readonly faces = Array.from({ length: 4 }, () => new Map<number, FaceSelection>());
  private defaultFont: number = NO_ASSET;

  constructor(
    private readonly assets: AssetsApi,
    private readonly source: GlyphSource,
  ) {}

  initDefaultFont(defaultFont: string | undefined): void {
    this.defaultFont =
      defaultFont === undefined ? NO_ASSET : this.assets.byPath("font", defaultFont);
  }

  install(path: string, font: LoadedFont): void {
    this.loaded.set(path, font);
    this.invalidate(path);
  }

  uninstall(path: string): void {
    this.loaded.delete(path);
    this.invalidate(path);
  }

  private invalidate(path: string): void {
    // Measurements and the glyph atlas share a face by identity across layout revisions.
    for (const byFont of this.faces) {
      for (const [font, selection] of byFont) {
        if (selection.paths.includes(path)) byFont.delete(font);
      }
    }
    this.version++;
  }

  /** The font itself, or the default font while it is loading, after it failed, or for characters it does not have. */
  faceOf(font: number, bold: boolean, italic: boolean, char: string): GlyphFace {
    const byFont = this.faces[(bold ? 2 : 0) + (italic ? 1 : 0)]!;
    let selection = byFont.get(font);
    if (!selection) {
      selection = this.facesFor(font, bold, italic);
      byFont.set(font, selection);
    }
    for (const face of selection.faces) {
      if (face.kind === "outline") return face;
      if (face.font.glyphs.has(char) || isSpace(char) || isInvisible(char)) return face;
    }
    throw new Error("[text] no font draws everything");
  }

  advance(char: string, face: GlyphFace): number {
    if (face.kind === "outline") return this.source.advance(char, face);
    const { glyphs, size } = face.font;
    // Pixel fonts often leave out the space.
    return (glyphs.get(char)?.advance ?? size / 3) / size;
  }

  kerning(left: string, right: string, face: GlyphFace): number {
    if (face.kind === "outline") return this.source.kerning(left, right, face);
    return (face.font.kernings.get(left + right) ?? 0) / face.font.size;
  }

  metrics(face: GlyphFace) {
    if (face.kind === "outline") return this.source.metrics(face);
    const { base, lineHeight, size } = face.font;
    return { ascent: base / size, descent: (lineHeight - base) / size };
  }

  private facesFor(font: number, bold: boolean, italic: boolean): FaceSelection {
    const paths: string[] = [];
    const lookup = (handle: number | undefined): LoadedFont | undefined => {
      if (handle === undefined || handle === NO_ASSET) return undefined;
      const path = this.assets.nameOf(handle);
      paths.push(path);
      return this.loaded.get(path);
    };
    const order = STYLE_ORDER[`${bold}|${italic}`] ?? [];
    const primary = lookup(font || this.defaultFont);
    const familiesInOrder =
      font && font !== this.defaultFont ? [primary, lookup(this.defaultFont)] : [primary];
    const fonts = familiesInOrder.flatMap((regular) => [
      ...order.map((style) => lookup(regular?.styles[style])),
      regular,
    ]);
    const families = new Set<string>();
    const faces: GlyphFace[] = [];
    for (const loaded of fonts) {
      if (!loaded) continue;
      if ("family" in loaded) families.add(loaded.family);
      // After a scalable font the browser looks for characters itself.
      else if (families.size === 0) {
        const fallback = !primary ? "font-unavailable" : faces.length ? "missing-glyph" : undefined;
        faces.push(fallback ? { ...loaded.face, fallback } : loaded.face);
      }
    }
    const family = [...families, SYSTEM_FAMILIES].join(", ");
    const fallback =
      !primary && (font || this.defaultFont)
        ? "font-unavailable"
        : faces.length
          ? "missing-glyph"
          : undefined;
    faces.push({ kind: "outline", family, bold, italic, ...(fallback && { fallback }) });
    return { faces, paths };
  }
}
