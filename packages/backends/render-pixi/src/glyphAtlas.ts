import type { PlatformApi as Platform } from "@takten/platform";
import {
  cssFont,
  isColorEmoji,
  type BitmapFace,
  type BitmapFont,
  type GlyphFace,
  type OutlineFace,
} from "@takten/text";
import {
  CanvasSource,
  ExtensionType,
  Texture,
  extensions,
  glUploadImageResource,
  gpuUploadImageResource,
  type CanvasSourceOptions,
  type GlTexture,
  type GPU as PixiGpu,
  type Renderer,
  type TextureSource,
} from "pixi.js";

import {
  bitmapInk,
  decodeDistanceField,
  outlineReach,
  paintBitmapOutline,
  type InkBox,
  type PageImage,
} from "./bitmapGlyphs";

const PAGE_SIZE = 512;
/** Beyond this the least recently used page is cleared instead of adding one. 1 MB of GPU memory each. */
const PAGE_BUDGET = 12;
/** Larger text is drawn at this size and scaled up; a character would fill a page of its own otherwise. */
const MAX_PIXELS = 256;
/** Keeps linear filtering from reaching the neighbours. */
const GAP = 1;
/** New characters drawn per frame at most; the others follow in the next frames, so a page of new text does not stall one. */
const NEW_PER_FRAME = 24;
const PAGE_UPLOAD = "glyphPage";

/** A page that uploads the shelves characters were added to, not the whole picture. */
class PageSource extends CanvasSource {
  /** Columns drawn since the last upload, by shelf. */
  readonly changed = new Map<Shelf, { from: number; to: number }>();
  /** Everything changed: the page was cleared. */
  whole = true;

  constructor(
    options: CanvasSourceOptions,
    readonly context: CanvasRenderingContext2D,
  ) {
    super(options);
    this.uploadMethodId = PAGE_UPLOAD;
  }

  added(shelf: Shelf, from: number, to: number): void {
    const columns = this.changed.get(shelf);
    if (columns) {
      columns.from = Math.min(columns.from, from);
      columns.to = Math.max(columns.to, to);
    } else this.changed.set(shelf, { from, to });
  }
}

/** Runs where Pixi updates a page texture, with it bound and the premultiplication set for it. */
export const pageUploader = {
  id: PAGE_UPLOAD,
  upload(source: TextureSource, glTexture: GlTexture, gl: WebGL2RenderingContext, version: number) {
    const page = source as PageSource;
    const fresh = glTexture.width !== source.pixelWidth || glTexture.height !== source.pixelHeight;
    if (fresh || page.whole) glUploadImageResource.upload(source, glTexture, gl, version);
    else {
      // Copied as bytes, which every WebGL host takes; the copy is premultiplied here, as Pixi does with whole canvases.
      const premultiply = gl.getParameter(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL) as boolean;
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      for (const [{ y, height }, { from: x, to }] of page.changed) {
        const width = to - x;
        const { data } = page.context.getImageData(x, y, width, height);
        if (premultiply) premultiplyPixels(data);
        gl.texSubImage2D(
          glTexture.target,
          0,
          x,
          y,
          width,
          height,
          glTexture.format,
          glTexture.type,
          data,
        );
      }
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, premultiply);
    }
    page.whole = false;
    page.changed.clear();
  },
};
extensions.add({ type: ExtensionType.TextureUploaderWebGL, name: PAGE_UPLOAD, ref: pageUploader });

/** GPU textures that hold a page already; after a lost device a page gets a new, empty one. */
const filled = new WeakSet<GPUTexture>();

/** The same for WebGPU. */
export const gpuPageUploader = {
  type: PAGE_UPLOAD,
  upload(source: TextureSource, gpuTexture: GPUTexture, gpu: PixiGpu) {
    const page = source as PageSource;
    if (page.whole || !filled.has(gpuTexture)) {
      gpuUploadImageResource.upload(page, gpuTexture, gpu);
      filled.add(gpuTexture);
    } else {
      for (const [{ y, height }, { from: x, to }] of page.changed) {
        const width = to - x;
        const { data } = page.context.getImageData(x, y, width, height);
        if (source.alphaMode === "premultiply-alpha-on-upload") premultiplyPixels(data);
        gpu.device.queue.writeTexture(
          { texture: gpuTexture, origin: { x, y } },
          data,
          { bytesPerRow: width * 4 },
          { width, height },
        );
      }
    }
    page.whole = false;
    page.changed.clear();
  },
};
extensions.add({
  type: ExtensionType.TextureUploaderWebGPU,
  name: PAGE_UPLOAD,
  ref: gpuPageUploader,
});

function premultiplyPixels(data: Uint8ClampedArray): void {
  for (let i = 0; i < data.length; i += 4) {
    const alpha = data[i + 3] as number;
    if (alpha === 255) continue;
    data[i] = ((data[i] as number) * alpha) / 255;
    data[i + 1] = ((data[i + 1] as number) * alpha) / 255;
    data[i + 2] = ((data[i + 2] as number) * alpha) / 255;
  }
}

interface Shelf {
  readonly y: number;
  readonly height: number;
  x: number;
}

export interface AtlasPage {
  readonly texture: Texture;
  /** Goes up when the page is cleared: everything that was cut from it before has to ask again. */
  generation: number;
  /** Frame of the last use. */
  usedAt: number;
}

interface Page extends AtlasPage {
  readonly context: CanvasRenderingContext2D;
  readonly source: PageSource;
  shelves: Shelf[];
  readonly keys: string[];
  dirty: boolean;
  /** Never cleared. */
  pinned: boolean;
}

/** A character drawn in white (emoji in their colours), ready to be tinted. */
export interface AtlasGlyph {
  readonly page: AtlasPage;
  /** Part of the page, 0..1. */
  readonly u0: number;
  readonly v0: number;
  readonly u1: number;
  readonly v1: number;
  /** From the pen position on the baseline to the top-left corner, and the size; as parts of the font size. */
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
  readonly colored: boolean;
}

interface Surface {
  readonly canvas: HTMLCanvasElement;
  readonly context: CanvasRenderingContext2D;
}

/** What will be drawn of a character, and how, with the pen at a point of a page. */
interface Ink {
  readonly box: InkBox;
  paint(context: CanvasRenderingContext2D, penX: number, penY: number): void;
}

/**
 * Characters of scalable and distance-field fonts and the outlines of bitmap fonts, drawn on first use into a few shared pages,
 * so any amount of Chinese text batches together.
 * A page in use in this frame or the last one is never cleared; with more text on screen than the budget holds, pages are added.
 */
export class GlyphAtlas {
  private readonly pages: Page[] = [];
  private readonly glyphs = new Map<string, AtlasGlyph>();
  private readonly faceIds = new WeakMap<GlyphFace, number>();
  private nextFaceId = 1;
  private frame = 2;
  private drawnThisFrame = 0;
  private refused = false;
  private scratch: Surface | undefined;

  /** `pageImage` gives the picture behind the texture of a font page, or undefined while it loads. */
  constructor(
    private readonly platform: Pick<Platform, "createCanvas">,
    private readonly pageImage: (texture: number) => PageImage | undefined,
  ) {}

  beginFrame(): void {
    this.frame++;
    this.drawnThisFrame = 0;
    this.refused = false;
  }

  /** Whether characters asked for in this frame have to wait for the next, because it has drawn its share. */
  get behind(): boolean {
    return this.refused;
  }

  touch(page: AtlasPage): void {
    page.usedAt = this.frame;
  }

  /**
   * `pixels` is the font size to draw at, `outline` how many pixels the outline reaches out.
   * Undefined while the page of a bitmap font loads, and for new characters once this frame has drawn its share.
   */
  get(face: GlyphFace, char: string, pixels: number, outline: number): AtlasGlyph | undefined {
    if (pixels > MAX_PIXELS)
      return this.get(face, char, MAX_PIXELS, (outline / pixels) * MAX_PIXELS);
    let faceId = this.faceIds.get(face);
    if (faceId === undefined) {
      faceId = this.nextFaceId++;
      this.faceIds.set(face, faceId);
    }
    const key = `${faceId}|${pixels}|${outline}|${char}`;
    let glyph = this.glyphs.get(key);
    if (!glyph) {
      if (this.drawnThisFrame >= NEW_PER_FRAME) {
        this.refused = true;
        return undefined;
      }
      glyph = this.draw(key, face, char, pixels, outline);
      if (!glyph) return undefined;
      this.drawnThisFrame++;
      this.glyphs.set(key, glyph);
    }
    this.touch(glyph.page);
    return glyph;
  }

  /**
   * Draws characters now, whatever this frame has drawn already, onto a page of their own that is never cleared, so
   * that everything drawn from them batches together. For texts that change often, such as damage numbers.
   * Undefined while the page of a bitmap font loads; no page of the atlas is taken then.
   */
  pin(
    faces: ReadonlyMap<string, GlyphFace>,
    pixels: number,
    outlines: readonly number[],
  ): Map<number, Map<string, AtlasGlyph>> | undefined {
    for (const [char, face] of faces) if (this.isLoading(face, char)) return undefined;
    const page = this.reclaim() ?? this.addPage();
    const pinned = new Map<number, Map<string, AtlasGlyph>>();
    for (const outline of new Set(outlines)) {
      const glyphs = new Map<string, AtlasGlyph>();
      for (const [char, face] of faces) {
        const key = `pin|${page.source.uid}|${outline}|${char}`;
        const glyph = this.draw(key, face, char, pixels, outline, page);
        if (!glyph) {
          throw new Error(`[render-pixi] cannot pin "${char}": its bitmap font does not have it`);
        }
        glyphs.set(char, glyph);
      }
      pinned.set(outline, glyphs);
    }
    page.pinned = true;
    return pinned;
  }

  /** Lets the page of pinned glyphs be cleared again once nothing shows it, like any other. */
  unpin(page: AtlasPage): void {
    (page as Page).pinned = false;
  }

  /** After everything asked for its characters and before drawing; pages nothing shows yet are sent too. */
  upload({ texture }: Pick<Renderer, "texture">): void {
    for (const page of this.pages) {
      if (!page.dirty) continue;
      page.source.update();
      // Pixi only listens to sources it has drawn. This sends the others, so that warmed up characters are on the GPU.
      texture.initSource(page.source);
      page.dirty = false;
    }
  }

  dispose(): void {
    for (const { texture } of this.pages) texture.destroy(true);
    this.pages.length = 0;
    this.glyphs.clear();
  }

  private isLoading(face: GlyphFace, char: string): boolean {
    if (face.kind !== "bitmap") return false;
    const { font } = face;
    const g = font.glyphs.get(char);
    return g !== undefined && !this.pageImage(font.pages[g.page] as number);
  }

  private draw(
    key: string,
    face: GlyphFace,
    char: string,
    pixels: number,
    outline: number,
    onto?: Page,
  ): AtlasGlyph | undefined {
    let size = pixels;
    let ink = this.inkOf(face, char, size, outline);
    if (!ink) return undefined;
    // Long joined words are drawn smaller and scaled up.
    const fit = (PAGE_SIZE - 2 * GAP) / Math.max(ink.box.width, ink.box.height);
    if (fit < 1) {
      size = Math.floor(pixels * fit * 0.98);
      ink = this.inkOf(face, char, size, (outline * size) / pixels) as Ink;
    }
    const { box } = ink;
    const { page, shelf, x, y } = this.place(box.width, box.height, onto);
    ink.paint(page.context, x - box.left, y - box.top);
    page.source.added(shelf, x, x + box.width);
    page.dirty = true;
    page.keys.push(key);
    return {
      page,
      u0: x / PAGE_SIZE,
      v0: y / PAGE_SIZE,
      u1: (x + box.width) / PAGE_SIZE,
      v1: (y + box.height) / PAGE_SIZE,
      left: box.left / size,
      top: box.top / size,
      width: box.width / size,
      height: box.height / size,
      colored: face.kind === "outline" && isColorEmoji(char),
    };
  }

  private inkOf(face: GlyphFace, char: string, pixels: number, outline: number): Ink | undefined {
    if (face.kind === "bitmap") return this.bitmapInkOf(face, char, pixels, outline);
    // Any page can measure; the first glyph needs one anyway.
    const { context: measuring } = this.pages[0] ?? this.addPage();
    return {
      box: measureInk(measuring, face, char, pixels, outline),
      paint(context, penX, penY) {
        context.font = cssFont(face, pixels);
        if (outline > 0) {
          context.lineWidth = outline * 2;
          context.strokeText(char, penX, penY);
        }
        context.fillText(char, penX, penY);
      },
    };
  }

  private bitmapInkOf(
    { font }: BitmapFace,
    char: string,
    pixels: number,
    wanted: number,
  ): Ink | undefined {
    const g = font.glyphs.get(char);
    const page = g && this.pageImage(font.pages[g.page] as number);
    if (!page) return undefined;
    const outline = outlineReach(font, pixels, wanted);
    const box = bitmapInk(font, g, pixels, outline);
    const { field } = font;
    return {
      box,
      paint: (context, penX, penY) => {
        const x = penX + box.left;
        const y = penY + box.top;
        if (!field) {
          const scratch = this.scratchOf(box.width, box.height);
          paintBitmapOutline(scratch.context, page, font, g, pixels, outline, box);
          context.drawImage(
            scratch.canvas,
            0,
            0,
            box.width,
            box.height,
            x,
            y,
            box.width,
            box.height,
          );
          return;
        }
        const { width, height } = g;
        const scratch = this.scratchOf(width, height);
        scratch.context.drawImage(
          page.image,
          page.x + g.x,
          page.y + g.y,
          width,
          height,
          0,
          0,
          width,
          height,
        );
        const cell = scratch.context.getImageData(0, 0, width, height).data;
        const fieldFont: BitmapFont & { readonly field: typeof field } = { ...font, field };
        const picture = context.createImageData(box.width, box.height);
        picture.data.set(decodeDistanceField(cell, g, fieldFont, pixels, outline, box));
        context.putImageData(picture, x, y);
      },
    };
  }

  /** An empty canvas of at least this size. */
  private scratchOf(width: number, height: number): Surface {
    this.scratch ??= this.createSurface();
    const { canvas, context } = this.scratch;
    if (canvas.width < width || canvas.height < height) {
      canvas.width = Math.max(canvas.width, width);
      canvas.height = Math.max(canvas.height, height);
    }
    context.clearRect(0, 0, canvas.width, canvas.height);
    return this.scratch;
  }

  private createSurface(): Surface {
    const canvas = this.platform.createCanvas(PAGE_SIZE, PAGE_SIZE);
    const context = canvas.getContext("2d");
    if (!context) throw new Error("[render-pixi] this platform has no 2D canvas to draw text with");
    return { canvas, context };
  }

  private place(
    width: number,
    height: number,
    onto?: Page,
  ): { page: Page; shelf: Shelf; x: number; y: number } {
    for (const page of onto ? [onto] : this.pages) {
      const spot = fitOnPage(page, width, height);
      if (spot) return { page, ...spot };
    }
    if (onto)
      throw new Error(`[render-pixi] pinned glyphs of ${width}x${height} do not fit on one page`);
    const page = this.reclaim() ?? this.addPage();
    const spot = fitOnPage(page, width, height);
    if (!spot) throw new Error(`[render-pixi] a ${width}x${height} glyph does not fit on a page`);
    return { page, ...spot };
  }

  private reclaim(): Page | undefined {
    if (this.pages.length < PAGE_BUDGET) return undefined;
    let oldest: Page | undefined;
    for (const page of this.pages) {
      if (page.pinned) continue;
      if (page.usedAt < this.frame - 1 && page.usedAt < (oldest?.usedAt ?? Infinity)) oldest = page;
    }
    if (!oldest) return undefined;
    for (const key of oldest.keys) this.glyphs.delete(key);
    oldest.keys.length = 0;
    oldest.shelves = [];
    oldest.generation++;
    oldest.context.clearRect(0, 0, PAGE_SIZE, PAGE_SIZE);
    oldest.source.whole = true;
    oldest.source.changed.clear();
    return oldest;
  }

  private addPage(): Page {
    const { canvas, context } = this.createSurface();
    context.fillStyle = "#fff";
    context.strokeStyle = "#fff";
    context.lineJoin = "round";
    context.textBaseline = "alphabetic";
    const source = new PageSource(
      { resource: canvas, resolution: 1, scaleMode: "linear" },
      context,
    );
    const page: Page = {
      texture: new Texture({ source }),
      source,
      context,
      generation: 0,
      usedAt: this.frame,
      shelves: [],
      keys: [],
      dirty: false,
      pinned: false,
    };
    this.pages.push(page);
    return page;
  }
}

/** With a transparent border. */
function measureInk(
  context: CanvasRenderingContext2D,
  face: OutlineFace,
  char: string,
  pixels: number,
  outline: number,
): InkBox {
  context.font = cssFont(face, pixels);
  const m: Partial<TextMetrics> & { readonly width: number } = context.measureText(char);
  // Some mini-game clients only report the width; then a generous box has to do.
  const border = Math.ceil(outline) + 1;
  const left = Math.floor(-(m.actualBoundingBoxLeft ?? pixels * 0.2)) - border;
  const top = Math.floor(-(m.actualBoundingBoxAscent ?? pixels * 1.1)) - border;
  const right = Math.ceil(m.actualBoundingBoxRight ?? m.width + pixels * 0.2) + border;
  const bottom = Math.ceil(m.actualBoundingBoxDescent ?? pixels * 0.35) + border;
  return { left, top, width: Math.max(1, right - left), height: Math.max(1, bottom - top) };
}

function fitOnPage(
  page: Page,
  width: number,
  height: number,
): { shelf: Shelf; x: number; y: number } | undefined {
  let best: Shelf | undefined;
  for (const shelf of page.shelves) {
    // A much taller shelf would waste its room.
    const suits = shelf.height >= height && shelf.height <= height * 1.5 + 4;
    if (suits && shelf.x + width + GAP <= PAGE_SIZE && shelf.height < (best?.height ?? Infinity)) {
      best = shelf;
    }
  }
  if (!best) {
    const last = page.shelves.at(-1);
    const y = last ? last.y + last.height + GAP : GAP;
    if (y + height + GAP > PAGE_SIZE) return undefined;
    // A little headroom lets characters of slightly different heights share a shelf.
    const roomy = Math.min(Math.ceil(height / 4) * 4, PAGE_SIZE - GAP - y);
    best = { y, height: roomy, x: GAP };
    page.shelves.push(best);
  }
  const x = best.x;
  best.x += width + GAP;
  return { shelf: best, x, y: best.y };
}
