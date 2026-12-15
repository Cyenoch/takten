import type { PlatformApi as Platform } from "@takten/platform";
import type { BitmapFont } from "@takten/text";
import { CanvasSource, Texture } from "pixi.js";

import type { PageImage } from "./bitmapGlyphs";
import { ensureNonPremultipliedTexture } from "./msdf";

/** The pages of bitmap fonts: textures like any other, but scaled the way the font asks for. */
export class FontPages {
  /** Pages whose image is set up for the other filter. The image itself may be shared with sprites. */
  private readonly copies = new Map<Texture, Texture>();
  /** Non-premultiplied pages for GPU distance-field (MSDF/MTSDF/SDF) rendering. */
  private readonly distanceFieldCopies = {
    linear: new Map<Texture, Texture>(),
    nearest: new Map<Texture, Texture>(),
  };

  constructor(
    private readonly platform: Pick<Platform, "createCanvas">,
    private readonly textureOf: (handle: number) => Texture | undefined,
  ) {}

  image = (handle: number): PageImage | undefined => {
    const texture = this.textureOf(handle);
    if (!texture) return undefined;
    const { x, y } = texture.frame;
    return { image: texture.source.resource as CanvasImageSource, x, y };
  };

  texture(handle: number, filter: BitmapFont["filter"]): Texture | undefined {
    const original = this.textureOf(handle);
    if (!original || !filter || original.source.scaleMode === filter) return original;
    let copy = this.copies.get(original);
    if (!copy) {
      const { x, y, width, height } = original.frame;
      const canvas = this.platform.createCanvas(width, height);
      const context = canvas.getContext("2d");
      if (!context) throw new Error("[render-pixi] this platform has no 2D canvas for font pages");
      const image = original.source.resource as CanvasImageSource;
      context.drawImage(image, x, y, width, height, 0, 0, width, height);
      copy = new Texture({
        source: new CanvasSource({ resource: canvas, resolution: 1, scaleMode: filter }),
      });
      this.copies.set(original, copy);
      original.once("destroy", () => this.freeCopy(this.copies, original));
    }
    return copy;
  }

  /**
   * Page texture for GPU MSDF/MTSDF/SDF rendering: guarantees `alphaMode: "no-premultiply-alpha"`
   * without copying through a premultiplying 2D canvas or mutating shared sprite atlases.
   */
  distanceFieldTexture(handle: number, filter: BitmapFont["filter"]): Texture | undefined {
    const original = this.textureOf(handle);
    if (!original) return undefined;
    const scaleMode = filter ?? "linear";
    if (
      original.source.alphaMode === "no-premultiply-alpha" &&
      original.source.scaleMode === scaleMode
    ) {
      return original;
    }
    const copies = this.distanceFieldCopies[scaleMode];
    let copy = copies.get(original);
    if (!copy) {
      copy = ensureNonPremultipliedTexture(original, scaleMode);
      if (copy === original) return original;
      copies.set(original, copy);
      original.once("destroy", () => this.freeCopy(copies, original));
    }
    return copy;
  }

  dispose(): void {
    for (const copies of [
      this.copies,
      this.distanceFieldCopies.linear,
      this.distanceFieldCopies.nearest,
    ]) {
      for (const original of copies.keys()) this.freeCopy(copies, original);
    }
  }

  private freeCopy(map: Map<Texture, Texture>, original: Texture): void {
    const copy = map.get(original);
    if (!copy) return;
    map.delete(original);
    const { source } = copy;
    copy.destroy();
    // Not `source.destroy`: texts outside the view still point to it, and Pixi warns about each.
    if (source !== original.source) {
      source.unload();
      source.resource = null;
    }
  }
}
