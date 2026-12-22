import { bool, defineComponent, f32, f64 } from "@takten/ecs";
import { mat2d, type Mat2d, type Rect } from "@takten/math";
import { MeshWriter, type MeshData, type TextureSize, type View2D } from "@takten/render";

/**
 * Next to a `Sprite`: repeats its texture over an area. An axis with size 0 is endless: it always covers
 * everything the cameras show, with one tile sitting where the plain sprite would be. With `Parallax` that makes a
 * scrolling backdrop.
 */
export const TilingSprite = defineComponent(
  "TilingSprite",
  {
    /** World units; 0 is endless. */
    width: f32(0),
    height: f32(0),
    /** Moves the pattern inside the area, in world units. */
    offsetX: f64(0),
    offsetY: f64(0),
    /** World units per texture pixel. */
    scaleX: f32(1),
    scaleY: f32(1),
    /** Every second tile is flipped, which hides the seams of a texture that does not repeat. */
    mirrorX: bool(false),
    mirrorY: bool(false),
  },
  { storage: "sparse", capacity: 256 },
);

export interface TilingShape {
  readonly width: number;
  readonly height: number;
  readonly offsetX: number;
  readonly offsetY: number;
  readonly scaleX: number;
  readonly scaleY: number;
}

interface Axis {
  readonly p0: number;
  readonly p1: number;
  readonly t0: number;
  readonly t1: number;
}

function axis(
  size: number,
  anchor: number,
  offset: number,
  tile: number,
  shown0: number,
  shown1: number,
): Axis {
  const endless = size === 0;
  const p0 = endless ? shown0 : -anchor * size;
  const p1 = endless ? shown1 : p0 + size;
  // A finite area starts with a whole tile; an endless one has a tile where the plain sprite would be.
  const origin = (endless ? -anchor * tile : p0) + offset;
  const t0 = (p0 - origin) / tile;
  // UVs far from 0 lose precision on the GPU. Two tiles is the period of a mirrored pattern.
  const shift = 2 * Math.floor(t0 / 2);
  return { p0, p1, t0: t0 - shift, t1: (p1 - origin) / tile - shift };
}

/** One rectangle with UVs counting tiles. `shown` is what the cameras see, in local units. */
export function tilingMesh(
  s: TilingShape,
  texture: TextureSize,
  anchorX: number,
  anchorY: number,
  shown: Rect,
): MeshData {
  const { width, height, scaleX, scaleY } = s;
  if (!(width >= 0 && height >= 0 && scaleX > 0 && scaleY > 0)) {
    throw new Error(
      `needs a size >= 0 and a scale > 0, got ${width} x ${height}, scale ${scaleX}, ${scaleY}`,
    );
  }
  const right = shown.x + shown.width;
  const bottom = shown.y + shown.height;
  const x = axis(width, anchorX, s.offsetX, texture.width * scaleX, shown.x, right);
  const y = axis(height, anchorY, s.offsetY, texture.height * scaleY, shown.y, bottom);
  const mesh = new MeshWriter();
  mesh.rect(x.p0, y.p0, x.p1, y.p1, x.t0, y.t0, x.t1, y.t1);
  return mesh.build();
}

/** Bounds of everything the views show, in the local units of something drawn with `matrix`. */
export function shownRect(
  views: readonly Pick<View2D, "matrix" | "viewport">[],
  matrix: Readonly<Mat2d>,
): Rect {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const m = mat2d.identity();
  const p = { x: 0, y: 0 };
  for (const view of views) {
    mat2d.invert(m, mat2d.multiply(m, view.matrix, matrix));
    const { x, y, width, height } = view.viewport;
    for (let corner = 0; corner < 4; corner++) {
      mat2d.transformPoint(p, m, x + (corner & 1) * width, y + (corner >> 1) * height);
      minX = Math.min(minX, p.x);
      minY = Math.min(minY, p.y);
      maxX = Math.max(maxX, p.x);
      maxY = Math.max(maxY, p.y);
    }
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}
