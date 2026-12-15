import { AsepriteFile, bytesPerPixel, type Cel, type Layer } from "aseprite-io";

import { drawOnto, emptyPicture, type Picture } from "./blend";
import { assertSizes } from "./sizes";

export type BlendMode = Layer["blendMode"];

/** Bits of the header. Files of old versions leave them out, and then have values that do not count. */
const LAYER_OPACITY = 1;
const GROUP_BLEND = 2;

const EMPTY_TILE_IS_ZERO = 4;

/** The pixels of one cel as RGBA. */
type ToPicture = (data: Uint8Array, width: number, height: number, background: boolean) => Picture;

function colors(file: AsepriteFile): ToPicture {
  const { colorMode, palette, transparentIndex } = file;
  return (data, width, height, background) => {
    if (data.length !== width * height * bytesPerPixel(colorMode)) {
      throw new Error(`a cel or tile set of ${width} x ${height} pixels has too few of them`);
    }
    if (colorMode === "rgba") return { width, height, data };
    const picture = emptyPicture(width, height);
    for (let i = 0; i < width * height; i++) {
      if (colorMode === "grayscale") {
        picture.data.fill(data[i * 2] as number, i * 4, i * 4 + 3);
        picture.data[i * 4 + 3] = data[i * 2 + 1] as number;
        continue;
      }
      const index = data[i] as number;
      if (index === transparentIndex && !background) continue;
      const color = palette[index];
      if (!color)
        throw new Error(`a pixel has the colour ${index}, which the palette does not have`);
      picture.data.set([color.r, color.g, color.b, color.a], i * 4);
    }
    return picture;
  };
}

type TilemapCel = Extract<Cel["kind"], { type: "tilemap" }>;

function tilemapPicture(
  file: AsepriteFile,
  layer: Layer,
  cel: TilemapCel,
  toPicture: ToPicture,
): Picture {
  const index = layer.kind.type === "tilemap" ? layer.kind.tilesetIndex : -1;
  const tileset = file.tilesets[index];
  if (tileset?.data.type !== "embedded") {
    throw new Error(`the tiles of layer "${layer.name}" are not in the file`);
  }
  const { tileWidth: w, tileHeight: h, tileCount, flags } = tileset;
  if (cel.tiles.length !== cel.width * cel.height) {
    throw new Error(`a cel of layer "${layer.name}" has too few tiles`);
  }
  const tiles = toPicture(tileset.data.pixels, w, h * tileCount, layer.background);
  const picture = emptyPicture(cel.width * w, cel.height * h);
  const pixels = new Uint32Array(picture.data.buffer);
  const from = new Uint32Array(new Uint8Array(tiles.data).buffer);
  cel.tiles.forEach((tile, i) => {
    const id = (tile & cel.tileIdBitmask) >>> 0;
    if (id === 0 && (flags & EMPTY_TILE_IS_ZERO) !== 0) return;
    if (id >= tileCount) throw new Error(`layer "${layer.name}" uses tile ${id} of ${tileCount}`);
    const [flipX, flipY, turn] = [cel.xFlipBitmask, cel.yFlipBitmask, cel.dFlipBitmask].map(
      (mask) => (tile & mask) !== 0,
    );
    if (turn && w !== h) throw new Error(`layer "${layer.name}" turns tiles that are not square`);
    const left = (i % cel.width) * w;
    const top = Math.floor(i / cel.width) * h;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const u = flipX ? w - 1 - x : x;
        const v = flipY ? h - 1 - y : y;
        const at = turn ? u * w + v : v * w + u;
        pixels[(top + y) * picture.width + left + x] = from[id * w * h + at] as number;
      }
    }
  });
  return picture;
}

/** What to draw: everything, or one layer or group at the top of the list. */
export type LayerChoice = "all" | number;

/** Layers at the top of the list that are drawn, bottom to top. */
export const topLayers = (file: AsepriteFile): { index: number; name: string }[] =>
  file.layers.flatMap(({ parent, visible, referenceLayer, name }, index) =>
    parent === undefined && visible && !referenceLayer ? [{ index, name }] : [],
  );

/** The picture of one frame as Aseprite exports it: without hidden layers and reference layers. */
export function drawFrame(file: AsepriteFile, frame: number, choice: LayerChoice = "all"): Picture {
  const { layers, width, height, flags } = file;
  const toPicture = colors(file);

  const draw = (
    target: Picture,
    layer: Layer,
    source: Picture,
    x: number,
    y: number,
    by: number,
  ) => {
    const valid = layer.kind.type === "group" || (flags & LAYER_OPACITY) !== 0;
    const opacity = (by / 255) * (valid ? layer.opacity / 255 : 1);
    if (!drawOnto(target, source, { x, y, opacity, mode: layer.blendMode })) {
      throw new Error(
        `layer "${layer.name}" has the blend mode "${layer.blendMode}", which the import does not have; merge it down or use another one`,
      );
    }
  };

  const drawChildren = (target: Picture, parent: number | undefined, only: LayerChoice): void => {
    const children = layers.flatMap((layer, index) => {
      if (layer.parent !== parent || !layer.visible || layer.referenceLayer) return [];
      if (only !== "all" && index !== only) return [];
      const own = file.cel(index, frame);
      // A linked cel has only its order for itself.
      const cel = own && file.resolveCel(index, frame);
      if (own && !cel) throw new Error(`a linked cel of layer "${layer.name}" leads nowhere`);
      return [{ layer, index, cel, z: own?.zIndex ?? 0 }];
    });
    children.sort((a, b) => a.index + a.z - (b.index + b.z) || a.z - b.z);
    for (const { layer, index, cel } of children) {
      if (layer.kind.type === "group") {
        if ((flags & GROUP_BLEND) === 0) {
          drawChildren(target, index, "all");
          continue;
        }
        const group = emptyPicture(width, height);
        drawChildren(group, index, "all");
        draw(target, layer, group, 0, 0, 255);
      } else if (cel) {
        const { kind } = cel;
        if (kind.type === "linked") continue;
        const picture =
          kind.type === "tilemap"
            ? tilemapPicture(file, layer, kind, toPicture)
            : toPicture(kind.pixels.data, kind.pixels.width, kind.pixels.height, layer.background);
        draw(target, layer, picture, kind.x, kind.y, cel.opacity);
      }
    }
  };

  const picture = emptyPicture(width, height);
  drawChildren(picture, undefined, choice);
  return picture;
}

export function readAseprite(bytes: Uint8Array): AsepriteFile {
  assertSizes(bytes);
  const file = AsepriteFile.read(bytes);
  if (file.pixelRatio.width !== file.pixelRatio.height) {
    throw new Error("its pixels are not square, which the import does not have");
  }
  return file;
}
