import type { ComponentSchema, ReadonlyCursor, ReadonlyFixedArrayView } from "@takten/ecs";
import type { MeshData, TextureSize } from "@takten/render";
import { curveStops, sampleCurve, sampleGradient } from "@takten/tween";

import { LineTexture, MAX_INLINE_POINTS, type Line2D, type Polygon2D } from "./components";
import { lineMesh } from "./lineMesh";
import type { ShapesApi } from "./plugin";
import { polygonMesh, type Outline } from "./polygonMesh";

type PolygonCursor = ReadonlyCursor<(typeof Polygon2D)["schema"]>;
type LineCursor = ReadonlyCursor<(typeof Line2D)["schema"]>;

const NO_TEXTURE: TextureSize = { width: 1, height: 1 };

const take = (view: ReadonlyFixedArrayView<number>, count: number): number[] =>
  Array.from({ length: count }, (_, i) => view.get(i));

function outlineOf(shapes: ShapesApi, c: PolygonCursor | LineCursor): Outline | undefined {
  if (c.outline !== 0) return shapes.outlines.get(c.outline);
  if (c.pointCount > MAX_INLINE_POINTS) {
    throw new Error(
      `pointCount is ${c.pointCount}; at most ${MAX_INLINE_POINTS} fit, use an outline`,
    );
  }
  return { points: take(c.points, 2 * c.pointCount) };
}

/** The triangles of a `Polygon2D`, or undefined while its outline is loading or has no area yet. */
export function buildPolygon(
  shapes: ShapesApi,
  c: PolygonCursor,
  texture: TextureSize = NO_TEXTURE,
): MeshData | undefined {
  let outline = outlineOf(shapes, c);
  if (!outline || outline.points.length < 6) return undefined;
  if (c.vertexColors && c.outline === 0) {
    outline = { ...outline, colors: take(c.colors, c.pointCount) };
  }
  return polygonMesh(outline, texture, c, c.invertBorder);
}

/** The triangles of a `Line2D`, or undefined while something it needs is loading. */
export function buildLine(
  shapes: ShapesApi,
  c: LineCursor,
  texture: TextureSize = NO_TEXTURE,
): MeshData | undefined {
  const outline = outlineOf(shapes, c);
  const curve = c.widthCurve === 0 ? null : shapes.curves.get(c.widthCurve);
  const gradient = c.gradient === 0 ? null : shapes.gradients.get(c.gradient);
  if (!outline || curve === undefined || gradient === undefined) return undefined;
  const tiled = c.texture !== 0 && c.textureMode === LineTexture.Tile && c.width > 0;
  return lineMesh({
    points: outline.points,
    closed: c.closed,
    width: c.width,
    joint: c.joint,
    beginCap: c.beginCap,
    endCap: c.endCap,
    miterLimit: c.miterLimit,
    roundPieces: Math.max(2, c.roundPieces),
    stops: [...(curve ? curveStops(curve) : []), ...(gradient?.t ?? [])],
    ...(curve && { widthAt: (t: number) => sampleCurve(curve, t) }),
    ...(gradient && { colorAt: (t: number) => sampleGradient(gradient, t) }),
    ...(tiled && { tileLength: (c.width * texture.width) / texture.height }),
  });
}

/** Fields that change how a mesh is drawn but not the mesh. */
const DRAW_ONLY = new Set([
  "texture",
  "tint",
  "alpha",
  "layer",
  "zIndex",
  "visible",
  "wrap",
  "smooth",
]);

/**
 * Lists the numbers a component's mesh is made from, so that a renderer rebuilds it only when one of them
 * changed. Add what comes from outside the component, such as the texture's size, yourself.
 */
export function meshInputs(
  schema: ComponentSchema,
): (cursor: Readonly<Record<string, unknown>>, out: number[]) => void {
  const fields = Object.entries(schema).filter(([name]) => !DRAW_ONLY.has(name));
  return (cursor, out) => {
    const points = cursor["pointCount"];
    for (const [name, def] of fields) {
      if (!def.isFixedArray) {
        out.push(Number(cursor[name]));
        continue;
      }
      const view = cursor[name] as ReadonlyFixedArrayView<number>;
      const used =
        typeof points === "number" ? (def.length / MAX_INLINE_POINTS) * points : def.length;
      for (let i = 0, n = Math.min(def.length, used); i < n; i++) out.push(view.get(i));
    }
  };
}
