import { DataReader, regionPath, validateTextureRegion, type TextureRegion } from "@takten/assets";
import { isOn, type RawFlag } from "./dragonBonesFormat";

export interface DragonBonesAtlas {
  readonly scale: number;
  get(name: string): { path: string; region: TextureRegion };
}

export function readDragonBonesAtlas(text: string, folder: string): DragonBonesAtlas {
  const atlas = new DataReader(JSON.parse(text), "DragonBones atlas");
  const image = atlas.at("imagePath").string();
  if (!image || image.includes("#")) atlas.at("imagePath").fail("expected an atlas image file");
  const url = folder + "/" + image;
  const scale = atlas.optional("scale", (r) => r.number(Number.MIN_VALUE), 1);
  const images = new Map<string, { path: string; region: TextureRegion }>();
  for (const r of atlas.at("SubTexture").list()) {
    const name = r.at("name").string();
    if (images.has(name)) r.fail("duplicate region " + name);
    if (isOn(r.at("rotated").value as RawFlag, false))
      r.fail(name + ": export an unrotated texture atlas or separate images");
    const x = r.optional("x", (v) => v.integer(0), 0),
      y = r.optional("y", (v) => v.integer(0), 0),
      width = r.at("width").integer(1),
      height = r.at("height").integer(1);
    if (
      (atlas.has("width") && x + width > atlas.at("width").integer(1)) ||
      (atlas.has("height") && y + height > atlas.at("height").integer(1))
    )
      r.fail(name + ": region exceeds the atlas");
    const trim =
      r.has("frameWidth") || r.has("frameHeight") || r.has("frameX") || r.has("frameY")
        ? {
            origWidth: r.at("frameWidth").integer(1),
            origHeight: r.at("frameHeight").integer(1),
            trimX: -r.optional("frameX", (v) => v.integer(), 0),
            trimY: -r.optional("frameY", (v) => v.integer(), 0),
          }
        : undefined;
    const region = { x, y, width, height, ...trim };
    if (trim) validateTextureRegion(region, url + " / " + name);
    images.set(name, { path: regionPath(url, x, y, width, height, trim), region });
  }

  return {
    scale,
    get(name) {
      const entry = images.get(name);
      if (!entry) throw new Error("DragonBones atlas: missing region " + name);
      return entry;
    },
  };
}
