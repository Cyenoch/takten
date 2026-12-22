import { Read, type EntityId } from "@takten/ecs";
import type { App } from "@takten/core";
import { mat2d, type Rect } from "@takten/math";
import {
  Render,
  screenToWorld,
  type DebugDraw,
  type DebugLayer,
  type View2D,
} from "@takten/render";

import { TileLayer } from "./components";
import { terrainZones } from "./editing/tiles";
import type { LiveLayer, TileChunk } from "./layer";
import { CHUNK_SIZE } from "./map";
import { Tilemaps } from "./tilemaps";

const CHUNK = 0x4de8ff;
const CHANGED = 0xffd166;
const BLOCKED = 0xff5c5c;
const COLORS = [0x35c4c4, 0x9be15d, 0xffa94d, 0xb48cff, 0xff7ad9, 0x7aa2ff] as const;
const colorOf = (i: number): number => COLORS[i % COLORS.length] as number;

/** With more cells in view nobody could tell them apart. */
const MAX_CELLS = 8192;

/** The cells that a view shows of a layer, and a few around them. */
function cellsInView(view: View2D, layer: LiveLayer): Rect {
  const { x, y, width, height } = view.viewport;
  const corners = [
    [x, y],
    [x + width, y],
    [x, y + height],
    [x + width, y + height],
  ].map(([sx, sy]) => {
    const at = screenToWorld(view, sx as number, sy as number);
    return layer.worldToCell(at.x, at.y);
  });
  const left = Math.min(...corners.map((c) => c.x)) - 1;
  const top = Math.min(...corners.map((c) => c.y)) - 1;
  return {
    x: left,
    y: top,
    width: Math.max(...corners.map((c) => c.x)) + 2 - left,
    height: Math.max(...corners.map((c) => c.y)) + 2 - top,
  };
}

/** `points` are relative to the layer, and to `x`, `y` in it. */
function toWorld(layer: LiveLayer, points: readonly number[], x: number, y: number): number[] {
  const m = layer.matrixNow();
  const { offsetX, offsetY } = layer.source;
  const p = { x: 0, y: 0 };
  const out: number[] = [];
  for (let i = 0; i < points.length; i += 2) {
    const px = (points[i] as number) + x + offsetX;
    mat2d.transformPoint(p, m, px, (points[i + 1] as number) + y + offsetY);
    out.push(p.x, p.y);
  }
  return out;
}

function tilesLayer(
  name: string,
  create: (app: App) => (out: DebugDraw, layer: LiveLayer, cells: Rect, entity: EntityId) => void,
): DebugLayer {
  return {
    name,
    create(app) {
      const tilemaps = app.tryGet(Tilemaps);
      const render = app.tryGet(Render);
      if (!tilemaps || !render) return undefined;
      const layers = app.world.query(Read(TileLayer));
      const [shown] = layers.cursors;
      const drawLayer = create(app);
      return {
        draw(out) {
          const view = render.views.find((v) => v.kind === "2d");
          if (!view) return;
          for (let i = 0, n = layers.count(); i < n; i++) {
            const entity = layers.seek(i);
            const layer = shown.visible ? tilemaps.tryLayer(entity) : undefined;
            if (layer) drawLayer(out, layer, cellsInView(view, layer), entity);
          }
        },
      };
    },
  };
}

/** Borders of chunks. Those whose cells changed light up for a moment. */
const chunks = tilesLayer("tile chunks", () => {
  const versions = new WeakMap<TileChunk, number>();
  return (out, layer, cells) => {
    if (cells.width * cells.height > MAX_CELLS * CHUNK_SIZE) return;
    const last = (first: number, size: number) => Math.floor((first + size - 1) / CHUNK_SIZE);
    for (let cy = Math.floor(cells.y / CHUNK_SIZE); cy <= last(cells.y, cells.height); cy++) {
      for (let cx = Math.floor(cells.x / CHUNK_SIZE); cx <= last(cells.x, cells.width); cx++) {
        const chunk = layer.chunk(cx, cy);
        if (!chunk) continue;
        const { x, y, width, height } = chunk.bounds;
        const box = toWorld(layer, [0, 0, width, 0, width, height, 0, height], x, y);
        out.path(box, true, { color: CHUNK, width: 2 });
        const before = versions.get(chunk);
        versions.set(chunk, chunk.version);
        if (before === undefined || before === chunk.version) continue;
        out.path(box, true, { color: CHANGED, alpha: 0.4, fill: true, seconds: 0.3 });
      }
    }
  };
});

/** What tiles say about navigation: a colour for each area, red where it is blocked. */
const areas = tilesLayer("tile areas", () => (out, layer, cells) => {
  if (cells.width * cells.height > MAX_CELLS) return;
  const { grid, tileset } = layer;
  const at = { x: 0, y: 0 };
  layer.forEachCell((x, y, { area }, cell) => {
    grid.cellToLocal(at, x, y);
    const fill = (points: readonly number[], color: number) =>
      out.path(toWorld(layer, points, at.x, at.y), true, { color, alpha: 0.5, fill: true });
    if (area !== undefined) fill(grid.outline, area === 0 ? BLOCKED : colorOf(area));
    for (const { polygon } of tileset.solidsOf(cell)) fill(polygon, BLOCKED);
  }, cells);
});

/** The sides and corners of tiles where their terrain goes on, in the colour of the terrain. */
const terrains = tilesLayer("tile terrains", () => (out, layer, cells) => {
  if (cells.width * cells.height > MAX_CELLS) return;
  const { grid, tileset } = layer;
  const at = { x: 0, y: 0 };
  layer.forEachCell((x, y, { terrain, cell: plain }, cell) => {
    const set = terrain && tileset.def.terrains?.[terrain.set];
    // Flipped tiles do not take part.
    if (!set || cell !== plain) return;
    const names = Object.keys(set.terrains);
    grid.cellToLocal(at, x, y);
    for (const { zone, polygon } of terrainZones(grid, set.match)) {
      const name =
        zone === "middle"
          ? terrain.terrain
          : "side" in zone
            ? terrain.sides?.[zone.side]
            : terrain.corners?.[zone.corner];
      if (name === undefined) continue;
      const own = set.terrains[name]?.color;
      const color = own ? Number.parseInt(own.slice(1, 7), 16) : colorOf(names.indexOf(name));
      out.path(toWorld(layer, polygon, at.x, at.y), true, { color, alpha: 0.7, fill: true });
    }
  }, cells);
});

/** For `debugPlugin({ layers: [...tilemapDebug] })`. The colliders of tiles are in `physicsDebug`. */
export const tilemapDebug: readonly DebugLayer[] = [chunks, areas, terrains];
