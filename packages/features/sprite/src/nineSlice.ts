import { bool, defineComponent, f32, u8 } from "@takten/ecs";
import { MeshWriter, type MeshData, type TextureSize } from "@takten/render";

/** How the edges and the middle of a `NineSlice` fill their length. */
export const SliceFill = {
  Stretch: 0,
  /** Repeats at its own size; the last piece is cut off. */
  Tile: 1,
  /** Repeats a whole number of times, stretched a little to fit. */
  TileFit: 2,
} as const;

/**
 * Next to a `Sprite`: draws its texture at any size while the corners keep theirs. When the size is smaller than
 * the borders, the borders shrink together.
 */
export const NineSlice = defineComponent(
  "NineSlice",
  {
    /** World units. `Sprite.anchorX`, `anchorY` apply to this size. */
    width: f32(64),
    height: f32(64),
    /** Borders in texture pixels. */
    left: f32(0),
    top: f32(0),
    right: f32(0),
    bottom: f32(0),
    /** World units per texture pixel of the borders and tiles, e.g. 0.5 for a texture made at twice the size. */
    scale: f32(1),
    /** A `SliceFill` for each axis. */
    fillX: u8(SliceFill.Stretch),
    fillY: u8(SliceFill.Stretch),
    drawCenter: bool(true),
  },
  { storage: "sparse", capacity: 1024 },
);

export interface NineSliceShape {
  readonly width: number;
  readonly height: number;
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly scale: number;
  readonly fillX: number;
  readonly fillY: number;
  readonly drawCenter: boolean;
}

/** A stretch of one axis: from p0 to p1 in local units, showing the texture from t0 to t1. */
interface Span {
  readonly p0: number;
  readonly p1: number;
  readonly t0: number;
  readonly t1: number;
  readonly middle: boolean;
}

/** A tiny tile on a huge panel would otherwise build millions of quads. */
const MAX_TILES = 256;

function spans(
  size: number,
  textureSize: number,
  start: number,
  end: number,
  scale: number,
  borderScale: number,
  fill: number,
): Span[] {
  const inner0 = start * borderScale;
  const inner1 = size - end * borderScale;
  const t0 = start / textureSize;
  const t1 = 1 - end / textureSize;
  const out: Span[] = [];
  if (start > 0) out.push({ p0: 0, p1: inner0, t0: 0, t1: t0, middle: false });
  const length = inner1 - inner0;
  if (length > 1e-6 && t1 > t0) {
    const tile = (textureSize - start - end) * scale;
    let count = 1;
    let step = length;
    if (fill === SliceFill.Tile) {
      // The small allowance keeps rounding from adding a sliver behind the last whole tile.
      count = Math.ceil(length / tile - 1e-4);
      step = tile;
    } else if (fill === SliceFill.TileFit) {
      count = Math.max(1, Math.round(length / tile));
      step = length / count;
    }
    if (count > MAX_TILES) throw new Error(`${count} tiles on one axis, at most ${MAX_TILES}`);
    // Where two tiles touch, the half texel at the edge is drawn in one colour, or the border next to it in the
    // texture would show through.
    const half = 0.5 / textureSize;
    const perTexture = step / (t1 - t0);
    for (let i = 0; i < count; i++) {
      const p0 = inner0 + i * step;
      const p1 = i === count - 1 ? inner1 : p0 + step;
      const end = t0 + (p1 - p0) / perTexture;
      const from = i > 0 ? Math.min(t0 + half, end) : t0;
      const to = i < count - 1 ? Math.max(end - half, from) : end;
      const at = (t: number) => p0 + (t - t0) * perTexture;
      if (from > t0) out.push({ p0, p1: at(from), t0: from, t1: from, middle: true });
      if (to > from) out.push({ p0: at(from), p1: at(to), t0: from, t1: to, middle: true });
      if (to < end) out.push({ p0: at(to), p1, t0: to, t1: to, middle: true });
    }
  }
  if (end > 0) out.push({ p0: inner1, p1: size, t0: t1, t1: 1, middle: false });
  return out;
}

/** The quads of a nine-slice; its anchor point is at (0, 0). */
export function nineSliceMesh(
  s: NineSliceShape,
  texture: TextureSize,
  anchorX: number,
  anchorY: number,
): MeshData {
  const { width, height, left, top, right, bottom, scale } = s;
  if (!(width >= 0 && height >= 0 && scale > 0)) {
    throw new Error(`needs a size >= 0 and a scale > 0, got ${width} x ${height}, scale ${scale}`);
  }
  if (Math.min(left, top, right, bottom) < 0) throw new Error("has a negative border");
  if (left + right > texture.width || top + bottom > texture.height) {
    throw new Error(`has borders larger than its ${texture.width}x${texture.height} texture`);
  }
  // One factor for both axes, so corners keep their proportions.
  const borderScale = Math.min(
    scale,
    left + right > 0 ? width / (left + right) : scale,
    top + bottom > 0 ? height / (top + bottom) : scale,
  );
  const mesh = new MeshWriter();
  const columns = spans(width, texture.width, left, right, scale, borderScale, s.fillX);
  const x = -anchorX * width;
  const y = -anchorY * height;
  for (const row of spans(height, texture.height, top, bottom, scale, borderScale, s.fillY)) {
    for (const col of columns) {
      if (row.middle && col.middle && !s.drawCenter) continue;
      mesh.rect(x + col.p0, y + row.p0, x + col.p1, y + row.p1, col.t0, row.t0, col.t1, row.t1);
    }
  }
  return mesh.build();
}
