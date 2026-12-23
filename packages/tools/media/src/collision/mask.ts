import { computeOpaqueBounds, type DecodedRgbaImage } from "@takten/atlas";
import type { CollisionRecipe } from "@takten/build/collision";
import { gridOutlines, polygonArea } from "@takten/math";
import { convexPieces, ShapeKind } from "@takten/physics2d";
import { Hulls, InvalidGeometry2D } from "@takten/physics2d/queries";
import sharp from "sharp";
import type { Check } from "./bake";

type Mask = Extract<CollisionRecipe, { kind: "mask" }>;

// convexPieces winds clockwise in screen coordinates. Anchor each ring at
// its leftmost, then topmost, pixel so an equivalent walk has one identity.
function canonicalRing(points: readonly number[]) {
  let start = 0;
  for (let i = 2; i < points.length; i += 2) {
    if (
      points[i]! < points[start]! ||
      (points[i] === points[start] && points[i + 1]! < points[start + 1]!)
    )
      start = i;
  }
  return [...points.slice(start), ...points.slice(0, start)];
}

// The sample is half a pixel inside a grid cell. Only vertical edges can cross its ray.
function encloses(loop: readonly number[], x: number, y: number) {
  let inside = false;
  for (let i = 0; i < loop.length; i += 2) {
    const next = (i + 2) % loop.length;
    if (loop[i]! > x && loop[i + 1]! > y !== loop[next + 1]! > y) inside = !inside;
  }
  return inside;
}

export function maskPieces(recipe: Mask, image: DecodedRgbaImage, check: Check) {
  const frame = recipe.frame ?? { x: 0, y: 0, width: image.width, height: image.height };
  const { x, y, width, height, trimX = 0, trimY = 0 } = frame;
  check("cells", image.width * image.height);
  const bounds = computeOpaqueBounds(image, {
    ...frame,
    region: frame,
    alphaThreshold: recipe.threshold,
    context: recipe.source,
  });
  if (bounds.empty)
    throw new Error(
      `frame (${x},${y},${width},${height}) has 0 pixels above threshold ${recipe.threshold}`,
    );
  const solid = (u: number, v: number) =>
    image.data[((y + v) * image.width + x + u) * 4 + 3]! > recipe.threshold;
  let perimeter = 0;
  for (let v = 0; v < height; v++)
    for (let u = 0; u < width; u++) {
      if (!solid(u, v)) continue;
      perimeter += 4 - (u && solid(u - 1, v) ? 2 : 0) - (v && solid(u, v - 1) ? 2 : 0);
    }
  check("perimeter", perimeter);
  const loops = gridOutlines(width, height, solid);
  check(
    "corners",
    loops.reduce((sum, loop) => sum + loop.length / 2, 0),
  );
  const outer = loops
    .filter((loop) => polygonArea(loop) > 0)
    .map((loop) => ({ loop, area: polygonArea(loop), holes: [] as number[][] }))
    .sort((a, b) => a.area - b.area);
  for (const hole of loops.filter((loop) => polygonArea(loop) < 0)) {
    const dx = Math.sign(hole[2]! - hole[0]!);
    const dy = Math.sign(hole[3]! - hole[1]!);
    const u = hole[0]! + (dx + dy) / 2;
    const v = hole[1]! + (dy - dx) / 2;
    const owner = outer.find(({ loop }) => encloses(loop, u, v));
    if (!owner) throw new Error(`uncontained hole at (${u},${v})`);
    owner.holes.push(hole);
  }
  const source = (loop: readonly number[]) => loop.map((v, i) => v + (i % 2 ? trimY : trimX));
  const local = (points: readonly number[]) =>
    points.map((v, i) => Math.fround((v - recipe.pivot[i % 2]!) * recipe.unitsPerPixel));
  const hull = new Hulls(1);
  const polygons = outer.flatMap(({ loop, holes }) =>
    convexPieces(loop, holes).map((piece) => {
      const sourcePoints = source(canonicalRing(piece.vertices!));
      const vertices = local(sourcePoints);
      try {
        hull.set(
          0,
          {
            shape: ShapeKind.Polygon,
            vertices,
            vertexCount: vertices.length / 2,
            base: 0,
            offsetX: 0,
            offsetY: 0,
            radius: 0,
            halfWidth: 0,
            halfHeight: 0,
          },
          0,
          0,
          0,
          null,
        );
      } catch (cause) {
        if (!(cause instanceof InvalidGeometry2D)) throw cause;
        throw new Error(
          `mask piece at (${sourcePoints[0]},${sourcePoints[1]}) fails collider precision: ${cause.message}`,
          { cause },
        );
      }
      return { vertices, sourcePoints, indices: [] };
    }),
  );
  const area = loops.reduce((sum, loop) => sum + polygonArea(loop), 0);
  const covered = polygons.reduce((sum, piece) => sum + polygonArea(piece.vertices), 0);
  if (
    !Number.isFinite(covered) ||
    Math.abs(covered / recipe.unitsPerPixel ** 2 - area) > 0.00001 * area
  )
    throw new Error(`mask area ${area} pixels cannot be represented at collider precision`);
  return {
    polygons,
    loops: loops.map((points) => local(source(points))),
    area,
    holes: loops.length - outer.length,
  };
}

export async function decodeMask(recipe: Mask, bytes: Uint8Array, check: Check) {
  const image = sharp(bytes);
  const { width, height } = await image.metadata();
  check("cells", width * height);
  const data = await image.toColourspace("srgb").ensureAlpha().raw().toBuffer();
  return maskPieces(recipe, { width, height, data }, check);
}
