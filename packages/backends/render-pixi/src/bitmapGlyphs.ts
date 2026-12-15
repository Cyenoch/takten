import type { BitmapFont, BitmapGlyph, DistanceField } from "@takten/text";

/** Whole pixels from the pen position on the baseline to the edges of what is drawn. */
export interface InkBox {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

/** A font page, which the build may have packed into a bigger image. */
export interface PageImage {
  readonly image: CanvasImageSource;
  /** Where the page begins in the image. */
  readonly x: number;
  readonly y: number;
}

/** Top-left corner and size of a character in pixels, from the pen position on the baseline. */
export function placeBitmapGlyph(font: BitmapFont, g: BitmapGlyph, pixels: number) {
  const k = pixels / font.size;
  return {
    left: g.offsetX * k,
    top: (g.offsetY - font.base) * k,
    width: g.width * k,
    height: g.height * k,
  };
}

/** How far an outline can reach: a distance field knows nothing beyond its range. */
export const outlineReach = (font: BitmapFont, pixels: number, outline: number): number =>
  font.field
    ? Math.min(outline, Math.max(0, (font.field.range / 2) * (pixels / font.size) - 0.5))
    : outline;

export function bitmapInk(
  font: BitmapFont,
  g: BitmapGlyph,
  pixels: number,
  outline: number,
): InkBox {
  const at = placeBitmapGlyph(font, g, pixels);
  // The cells of a distance field already hold room for the outline.
  const border = font.field ? 0 : Math.ceil(outline) + 1;
  const left = Math.floor(at.left) - border;
  const top = Math.floor(at.top) - border;
  return {
    left,
    top,
    width: Math.ceil(at.left + at.width) + border - left,
    height: Math.ceil(at.top + at.height) + border - top,
  };
}

/** Draws the character widened by `outline`, in white, into a context as big as its box. */
export function paintBitmapOutline(
  context: CanvasRenderingContext2D,
  page: PageImage,
  font: BitmapFont,
  g: BitmapGlyph,
  pixels: number,
  outline: number,
  box: InkBox,
): void {
  const at = placeBitmapGlyph(font, g, pixels);
  const stamp = (dx: number, dy: number) =>
    context.drawImage(
      page.image,
      page.x + g.x,
      page.y + g.y,
      g.width,
      g.height,
      at.left - box.left + dx,
      at.top - box.top + dy,
      at.width,
      at.height,
    );
  context.imageSmoothingEnabled = font.filter !== "nearest";
  stamp(0, 0);
  // Rings a pixel apart, so that thin strokes leave no gaps inside a wide outline.
  for (let radius = outline; radius > 0; radius--) {
    const steps = Math.max(8, Math.ceil(radius * 2 * Math.PI));
    for (let i = 0; i < steps; i++) {
      const angle = (i / steps) * 2 * Math.PI;
      stamp(Math.cos(angle) * radius, Math.sin(angle) * radius);
    }
  }
  context.globalCompositeOperation = "source-in";
  context.fillStyle = "#fff";
  context.fillRect(0, 0, box.width, box.height);
  context.globalCompositeOperation = "source-over";
}

const median = (a: number, b: number, c: number): number =>
  Math.max(Math.min(a, b), Math.min(Math.max(a, b), c));

/**
 * Turns the cell of a distance field into a picture of the character in white, at any size and with an outline of any width
 * the field covers. `cell` is RGBA as from `getImageData`. Doing this once per size instead of in a shader
 * lets these fonts share a draw call with all other text.
 */
export function decodeDistanceField(
  cell: Uint8ClampedArray,
  g: BitmapGlyph,
  font: BitmapFont & { readonly field: DistanceField },
  pixels: number,
  outline: number,
  box: InkBox,
): Uint8ClampedArray<ArrayBuffer> {
  const { field, size } = font;
  const { width: w, height: h } = g;
  const k = pixels / size;
  const at = placeBitmapGlyph(font, g, pixels);
  const channel = (x: number, y: number, c: number): number =>
    cell[(Math.min(h - 1, Math.max(0, y)) * w + Math.min(w - 1, Math.max(0, x))) * 4 + c] ?? 0;
  const sample = (u: number, v: number, c: number): number => {
    const x = Math.floor(u);
    const y = Math.floor(v);
    const fx = u - x;
    const fy = v - y;
    const top = channel(x, y, c) * (1 - fx) + channel(x + 1, y, c) * fx;
    const bottom = channel(x, y + 1, c) * (1 - fx) + channel(x + 1, y + 1, c) * fx;
    return (top * (1 - fy) + bottom * fy) / 255;
  };
  const out = new Uint8ClampedArray(box.width * box.height * 4).fill(255);
  for (let y = 0; y < box.height; y++) {
    for (let x = 0; x < box.width; x++) {
      const u = (x + 0.5 + box.left - at.left) / k - 0.5;
      const v = (y + 0.5 + box.top - at.top) / k - 0.5;
      const value =
        field.type === "mtsdf" && outline > 0
          ? sample(u, v, 3)
          : field.type === "msdf" || field.type === "mtsdf"
            ? median(sample(u, v, 0), sample(u, v, 1), sample(u, v, 2))
            : // Written as grey or as white with alpha, depending on the tool.
              sample(u, v, 0) * sample(u, v, 3);
      const distance = (value - 0.5) * field.range * k;
      out[(y * box.width + x) * 4 + 3] = (distance + outline + 0.5) * 255;
    }
  }
  return out;
}
