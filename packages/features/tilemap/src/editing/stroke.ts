import type { Rect } from "@takten/math";

import {
  floodCells,
  lineCells,
  paintCells,
  patternBrush,
  stampPattern,
  type Brush,
  type CellChange,
  type CellPosition,
  type Pattern,
} from "../edit";
import type { Grid } from "../grid";
import { boxOf, unionBox, type TilemapLayer } from "../map";
import { paintTerrain, paintTerrainPath, type TerrainPaint } from "../paintTerrain";
import { mergeOutlines } from "../shapes";
import type { TileSet } from "../tileset";
import { rectangleCells } from "./selection";

/**
 * Which cells a stroke covers: those the pointer passed, the line or rectangle from the first to the last, or those
 * connected to the first with the same content.
 */
export type StrokeShape = "pencil" | "line" | "rectangle" | "fill";

export type StrokePaint =
  /** A tile, `scatterBrush`, or `EMPTY` to erase. */
  | { readonly kind: "tiles"; readonly brush: Brush }
  /** Stamped at each cell by the pencil, repeated from the first cell by the other shapes. */
  | { readonly kind: "pattern"; readonly pattern: Pattern }
  /** Connects to every neighbour with the terrain. */
  | ({ readonly kind: "terrain" } & TerrainPaint)
  /** Connects along the way only, for roads and fences. For the pencil and the line. */
  | ({ readonly kind: "terrainPath"; readonly terrain: string } & TerrainPaint);

export interface StrokeOptions {
  /** The layer as it was before the stroke. */
  readonly layer: TilemapLayer;
  readonly tileset: TileSet;
  readonly shape: StrokeShape;
  readonly paint: StrokePaint;
  /** How far a fill may go, in cells. Default: the box around all tiles of the layer. */
  readonly bounds?: Rect;
}

/** What one drag with a painting tool changes. A stroke of one cell is the preview under the pointer. */
export interface Stroke {
  /** The pointer is over this cell now. */
  to(cell: CellPosition): void;
  /** Everything the stroke changes so far, against the layer before it. */
  readonly changes: readonly CellChange[];
}

export function createStroke(options: StrokeOptions, start: CellPosition): Stroke {
  const { grid } = options.tileset;
  const path: CellPosition[] = [{ x: start.x, y: start.y }];
  let last = start;
  let changes: readonly CellChange[] | undefined;
  return {
    to(cell) {
      if (cell.x === last.x && cell.y === last.y) return;
      // A fast pointer skips cells.
      if (options.shape === "pencil") path.push(...lineCells(grid, last, cell).slice(1));
      last = { x: cell.x, y: cell.y };
      changes = undefined;
    },
    get changes() {
      return (changes ??= paintStroke(options, path, last));
    },
  };
}

function paintStroke(
  { layer, tileset, shape, paint, bounds }: StrokeOptions,
  path: readonly CellPosition[],
  last: CellPosition,
): CellChange[] {
  const { grid } = tileset;
  const start = path[0] as CellPosition;
  const cells = (): readonly CellPosition[] => {
    switch (shape) {
      case "pencil":
        return path;
      case "line":
        return lineCells(grid, start, last);
      case "rectangle":
        return rectangleCells(start, last);
      case "fill": {
        const one = { x: start.x, y: start.y, width: 1, height: 1 };
        const area = bounds ?? (unionBox(boxOf(layer.chunks), one) as Rect);
        return floodCells(layer, grid, start, area);
      }
    }
  };
  switch (paint.kind) {
    case "tiles":
      return paintCells(layer, cells(), paint.brush);
    case "pattern":
      return shape === "pencil"
        ? stampAlong(layer, grid, paint.pattern, path)
        : paintCells(layer, cells(), patternBrush(paint.pattern, start.x, start.y));
    case "terrain":
      return paintTerrain(layer, tileset, cells(), paint);
    case "terrainPath":
      if (shape !== "pencil" && shape !== "line") {
        throw new Error(
          `[tilemap] a terrain path is drawn with the pencil or the line, not the ${shape}`,
        );
      }
      return paintTerrainPath(layer, tileset, withoutDiagonals(grid, cells()), paint);
  }
}

function stampAlong(
  layer: TilemapLayer,
  grid: Grid,
  pattern: Pattern,
  path: readonly CellPosition[],
): CellChange[] {
  const stamped = new Map<string, CellChange>();
  // Each stamp goes on top of the ones before it, and may put back what was there first.
  const now = { get: (x: number, y: number) => stamped.get(`${x},${y}`)?.after ?? layer.get(x, y) };
  for (const at of path) {
    for (const { x, y, after } of stampPattern(now, grid, pattern, at.x, at.y)) {
      stamped.set(`${x},${y}`, { x, y, before: layer.get(x, y), after });
    }
  }
  return [...stamped.values()].filter((c) => c.before !== c.after);
}

/** The path with a cell added wherever two that follow each other only meet at a corner. */
function withoutDiagonals(grid: Grid, path: readonly CellPosition[]): CellPosition[] {
  const sidesOf = ({ x, y }: CellPosition) =>
    grid.sideNames.map((_, side) => grid.neighbor({ x: 0, y: 0 }, x, y, side));
  const same = (a: CellPosition, b: CellPosition) => a.x === b.x && a.y === b.y;
  const out: CellPosition[] = [];
  for (const cell of path) {
    const before = out.at(-1);
    if (before && !same(before, cell)) {
      const around = sidesOf(cell);
      if (!around.some((p) => same(p, before))) {
        const between = sidesOf(before).find((p) => around.some((q) => same(p, q)));
        if (between) out.push(between);
      }
    }
    out.push(cell);
  }
  return out;
}

/** Lines around cells, relative to the layer: x0, y0, x1, y1, ... each, closed. For drawing a preview. */
export const outlinesOf = (
  grid: Grid,
  cells: Iterable<CellPosition>,
): readonly (readonly number[])[] => {
  const outlines = Array.from(cells, ({ x, y }) => {
    const p = grid.cellToLocal({ x: 0, y: 0 }, x, y);
    return grid.outline.map((v, i) => v + (i % 2 === 0 ? p.x : p.y));
  });
  return mergeOutlines(outlines);
};
