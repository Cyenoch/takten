import type { EntityId } from "@takten/ecs";
import { AREA_GROUND } from "@takten/navigation";
import { mat2d, type Mat2d } from "@takten/math";
import { Paths, PathTerrain2D, type BakedTerrain, type PathDef } from "@takten/path";
import { previewTerrain } from "@takten/path/edit";
import type { DebugDraw } from "@takten/render";
import { GlobalTransform2D } from "@takten/transform";

import {
  canvasColor,
  t,
  type EntityOutline,
  type ShownWorld,
  type ViewportHandles,
} from "../../client/api";
import { entityPath } from "./model";

function worldPoints(points: ArrayLike<number>, matrix: Readonly<Mat2d>) {
  const result: number[] = [];
  const point = { x: 0, y: 0 };
  for (let i = 0; i < points.length; i += 2) {
    mat2d.transformPoint(point, matrix, points[i]!, points[i + 1]!);
    result.push(point.x, point.y);
  }
  return result;
}

function loadedPath({ app }: ShownWorld, entity: EntityId) {
  const handle = app.world.getField(entity, PathTerrain2D, "path");
  const paths = app.tryGet(Paths);
  if (!paths) return undefined;
  const curve = paths.tryCurve(handle);
  return curve && { curve, terrain: paths.terrain(handle) };
}

export const terrainOutline: EntityOutline = {
  component: "PathTerrain2D",
  always: true,
  outlines(shown, entity) {
    const path = loadedPath(shown, entity);
    if (!path) return [];
    const { curve, terrain } = path;
    const matrix = shown.app.world.get(entity, GlobalTransform2D);
    if (!terrain) return [{ points: worldPoints(curve.polyline, matrix), closed: curve.closed }];
    return [
      {
        points: worldPoints(terrain.closed ? terrain.contour : terrain.fill.positions, matrix),
        closed: true,
      },
    ];
  },
};

export const terrainCollision: EntityOutline = {
  component: "PathTerrain2D",
  kind: "collision",
  outlines(shown, entity) {
    const terrain = loadedPath(shown, entity)?.terrain;
    if (!terrain?.colliders.length) return [];
    const matrix = shown.app.world.get(entity, GlobalTransform2D);
    return [{ points: worldPoints(terrain.contour, matrix), closed: terrain.closed }];
  },
};

const previews = new WeakMap<PathDef, BakedTerrain>();

export const terrainPreview: ViewportHandles = {
  component: "PathTerrain2D",
  create(viewport) {
    return {
      draw(draw) {
        for (const id of viewport.selection) {
          const path = entityPath(viewport.editor, id, "PathTerrain2D")?.path;
          const matrix = viewport.matrix(id);
          if (!path?.terrain || !matrix) continue;
          let terrain = previews.get(path);
          if (!terrain) {
            terrain = previewTerrain(path);
            if (!terrain) continue;
            previews.set(path, terrain);
          }
          drawTerrain(draw, terrain, matrix, viewport.pixel);
        }
      },
    };
  },
};

/** Show the actual navigation input and the texture strip, including joins and caps.
 * Integer U crossings on each triangle mark the start of the next texture repeat. */
export function drawTerrain(
  draw: DebugDraw,
  terrain: BakedTerrain,
  matrix: Readonly<Mat2d>,
  pixel: number,
) {
  const { positions, indices, uvs } = terrain.edge ?? terrain.fill;
  const vertices = worldPoints(positions, matrix);
  const ground = terrain.navigation.polygons[0];
  const region = ground?.points.flat() ?? terrain.navigation.holes?.[0];
  if (region) {
    const boundary = worldPoints(region, matrix);
    const color = ground ? canvasColor.mark : canvasColor.fork;
    draw.path(boundary, true, { color, fill: true, alpha: 0.14 });
    // Keep the dashed collision overlay visible where both contours coincide.
    if (!terrain.colliders.length) draw.path(boundary, true, { color, width: 1.5 });
    else if (!terrain.closed)
      draw.path(
        [...boundary.slice(terrain.contour.length - 2), boundary[0]!, boundary[1]!],
        false,
        { color, width: 1.5 },
      );
    let bottom = 0;
    for (let i = 2; i < boundary.length; i += 2) {
      if (
        boundary[i + 1]! > boundary[bottom + 1]! ||
        (boundary[i + 1] === boundary[bottom + 1] && boundary[i]! < boundary[bottom]!)
      )
        bottom = i;
    }
    let labelY = boundary[bottom + 1]!;
    for (let i = 1; i < vertices.length; i += 2) labelY = Math.max(labelY, vertices[i]!);
    draw.text(
      boundary[bottom]!,
      labelY + 12 * pixel,
      ground ? t.paths.walkable(ground.area ?? AREA_GROUND) : t.paths.blocked,
      { color, size: 11 },
    );
  }
  for (let i = 0; i < indices.length; i += 3) {
    const a = 2 * indices[i]!,
      b = 2 * indices[i + 1]!,
      c = 2 * indices[i + 2]!;
    draw.path(
      [
        vertices[a]!,
        vertices[a + 1]!,
        vertices[b]!,
        vertices[b + 1]!,
        vertices[c]!,
        vertices[c + 1]!,
      ],
      true,
      { color: canvasColor.accent, fill: true, alpha: 0.32 },
    );
    if (!uvs) continue;
    const low = Math.min(uvs[a]!, uvs[b]!, uvs[c]!);
    const high = Math.max(uvs[a]!, uvs[b]!, uvs[c]!);
    const span = Math.max(
      Math.abs(vertices[a]! - vertices[b]!),
      Math.abs(vertices[a + 1]! - vertices[b + 1]!),
      Math.abs(vertices[a]! - vertices[c]!),
      Math.abs(vertices[a + 1]! - vertices[c + 1]!),
    );
    // Skip subpixel repeats and keep extreme zoom from producing unbounded draw calls.
    const first = Math.ceil(low);
    const count = Math.ceil(high) - first;
    if (span < (high - low) * pixel * 5 || count > 512) continue;
    for (let index = 0; index < count; index++) {
      const tile = first + index;
      const cuts: number[] = [];
      for (const [from, to] of [
        [a, b],
        [b, c],
        [c, a],
      ] as const) {
        if (Math.min(uvs[from]!, uvs[to]!) > tile || Math.max(uvs[from]!, uvs[to]!) <= tile)
          continue;
        const amount = (tile - uvs[from]!) / (uvs[to]! - uvs[from]!);
        cuts.push(
          vertices[from]! + (vertices[to]! - vertices[from]!) * amount,
          vertices[from + 1]! + (vertices[to + 1]! - vertices[from + 1]!) * amount,
        );
      }
      draw.path(cuts, false, { color: canvasColor.mark, alpha: 0.8 });
    }
  }
}
