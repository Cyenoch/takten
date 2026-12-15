import { triangulate, WHITE } from "@takten/math";
import { MeshWriter, type MeshData, type TextureSize } from "@takten/render";

import { PrimitiveKind } from "./components";

/** An outline with everything that can belong to it, the content of a "shape" asset. */
export interface Outline {
  /** x0, y0, x1, y1, ... */
  readonly points: ArrayLike<number>;
  readonly holes?: readonly ArrayLike<number>[];
  /** 0xRRGGBBAA for each point, then for those of the holes. */
  readonly colors?: ArrayLike<number>;
  /** UVs (0..1 over the texture) in the same order; left out, the texture transform decides. */
  readonly uvs?: ArrayLike<number>;
}

export interface TexturePlacement {
  readonly textureX: number;
  readonly textureY: number;
  readonly textureRotation: number;
  readonly textureScaleX: number;
  readonly textureScaleY: number;
}

const NATURAL: TexturePlacement = {
  textureX: 0,
  textureY: 0,
  textureRotation: 0,
  textureScaleX: 1,
  textureScaleY: 1,
};

/** Maps local units to UVs, the inverse of placing the texture on the shape. */
function uvMapper(
  t: TexturePlacement,
  size: TextureSize,
): (x: number, y: number) => [number, number] {
  const cos = Math.cos(t.textureRotation);
  const sin = Math.sin(t.textureRotation);
  const w = size.width * t.textureScaleX;
  const h = size.height * t.textureScaleY;
  if (w === 0 || h === 0) throw new Error("the texture scale must not be 0");
  return (px, py) => {
    const x = px - t.textureX;
    const y = py - t.textureY;
    return [(x * cos + y * sin) / w, (y * cos - x * sin) / h];
  };
}

function around(points: ArrayLike<number>, border: number): number[] {
  let [minX, minY, maxX, maxY] = [Infinity, Infinity, -Infinity, -Infinity];
  for (let i = 0; i < points.length; i += 2) {
    minX = Math.min(minX, points[i] as number);
    maxX = Math.max(maxX, points[i] as number);
    minY = Math.min(minY, points[i + 1] as number);
    maxY = Math.max(maxY, points[i + 1] as number);
  }
  const [x0, y0, x1, y1] = [minX - border, minY - border, maxX + border, maxY + border];
  return [x0, y0, x1, y0, x1, y1, x0, y1];
}

export function polygonMesh(
  shape: Outline,
  texture: TextureSize = { width: 1, height: 1 },
  placement: TexturePlacement = NATURAL,
  invertBorder = 0,
): MeshData {
  const { holes = [], colors, uvs } = shape;
  const inverted = invertBorder > 0;
  if (inverted && holes.length > 0) throw new Error("an outline with holes cannot be inverted");
  const outer = inverted ? around(shape.points, invertBorder) : shape.points;
  const inner = inverted ? [shape.points] : holes;
  // The added frame has no colours or UVs of its own.
  const skip = inverted ? 4 : 0;
  const uvAt = uvMapper(placement, texture);
  const mesh = new MeshWriter();
  let i = -skip;
  for (const ring of [outer, ...inner]) {
    for (let k = 0; k < ring.length; k += 2, i++) {
      const x = ring[k] as number;
      const y = ring[k + 1] as number;
      const [u, v] = uvAt(x, y);
      mesh.vertex(
        x,
        y,
        i < 0 ? u : (uvs?.[2 * i] ?? u),
        i < 0 ? v : (uvs?.[2 * i + 1] ?? v),
        i < 0 ? WHITE : (colors?.[i] ?? WHITE),
      );
    }
  }
  const indices = triangulate(outer, inner);
  for (let k = 0; k < indices.length; k += 3) {
    mesh.triangle(indices[k] as number, indices[k + 1] as number, indices[k + 2] as number);
  }
  return mesh.build();
}

/** The outline of an ellipse, clockwise on screen. */
export function ellipsePoints(width: number, height: number, pieces: number): number[] {
  return Array.from({ length: pieces }, (_, i) => {
    const angle = (i / pieces) * 2 * Math.PI;
    return [(Math.cos(angle) * width) / 2, (Math.sin(angle) * height) / 2];
  }).flat();
}

/** Every corner has the same number of points, also when some of them coincide. */
function cornerPoints(width: number, height: number, r: number, perCorner: number): number[] {
  const [x, y] = [width / 2 - r, height / 2 - r];
  const centres = [x, y, -x, y, -x, -y, x, -y];
  return [0, 1, 2, 3].flatMap((corner) =>
    Array.from({ length: perCorner + 1 }, (_, i) => {
      const angle = ((corner + (perCorner === 0 ? 0.5 : i / perCorner)) * Math.PI) / 2;
      const cx = centres[2 * corner] as number;
      const cy = centres[2 * corner + 1] as number;
      return [cx + Math.cos(angle) * r, cy + Math.sin(angle) * r];
    }).flat(),
  );
}

const piecesPerCorner = (pieces: number) => Math.max(1, Math.round(pieces / 4));

/** The outline of a rectangle around (0, 0), clockwise on screen; `pieces` are those of a full circle. */
export function roundedRectPoints(
  width: number,
  height: number,
  radius: number,
  pieces: number,
): number[] {
  const r = Math.min(radius, width / 2, height / 2);
  const points = cornerPoints(width, height, r, r > 0 ? piecesPerCorner(pieces) : 0);
  // Two corners of a capsule share a point.
  return points.filter((_, i) => {
    const at = i - (i % 2);
    const last = (at - 2 + points.length) % points.length;
    const dx = (points[at] as number) - (points[last] as number);
    const dy = (points[at + 1] as number) - (points[last + 1] as number);
    return Math.hypot(dx, dy) >= 1e-9;
  });
}

export interface PrimitiveShape {
  readonly kind: number;
  readonly width: number;
  readonly height: number;
  readonly radius: number;
  readonly fill: number;
  readonly stroke: number;
  readonly strokeWidth: number;
  readonly pieces: number;
}

/** A fill covering the whole shape and a stroke inside its edge. A texture covers the bounds once. */
export function primitiveMesh(s: PrimitiveShape): MeshData {
  const { width, height, fill, stroke, strokeWidth } = s;
  if (!(width > 0 && height > 0)) throw new Error(`size must be > 0, got ${width} x ${height}`);
  const pieces = Math.max(8, s.pieces);
  const thick = Math.min(strokeWidth, width / 2, height / 2);
  const radius = Math.min(s.radius, width / 2, height / 2);
  const mesh = new MeshWriter();
  /** Adds the outline moved inwards; it has the same number of points for every inset. */
  const ring = (inset: number, color: number): number[] => {
    const [w, h] = [width - 2 * inset, height - 2 * inset];
    const points =
      s.kind === PrimitiveKind.Ellipse
        ? ellipsePoints(w, h, pieces)
        : cornerPoints(w, h, Math.max(0, radius - inset), radius > 0 ? piecesPerCorner(pieces) : 0);
    return Array.from({ length: points.length / 2 }, (_, i) => {
      const [x, y] = [points[2 * i] as number, points[2 * i + 1] as number];
      return mesh.vertex(x, y, x / width + 0.5, y / height + 0.5, color);
    });
  };

  if ((fill & 0xff) !== 0) {
    // The fill ends at the middle of the stroke: below it nothing shines through, outside it nothing sticks out.
    const center = mesh.vertex(0, 0, 0.5, 0.5, fill);
    const edge = ring(thick / 2, fill);
    edge.forEach((a, i) => mesh.triangle(center, a, edge[(i + 1) % edge.length] as number));
  }
  if (thick > 0 && (stroke & 0xff) !== 0) {
    const outer = ring(0, stroke);
    const inner = ring(thick, stroke);
    outer.forEach((a, i) => {
      const next = (i + 1) % outer.length;
      mesh.quad(a, outer[next] as number, inner[next] as number, inner[i] as number);
    });
  }
  return mesh.build();
}
