import { Read } from "@takten/ecs";
import type { App } from "@takten/core";
import { mat2d, type Vec2 } from "@takten/math";
import type { ParticleHit, ParticleWalls } from "@takten/particles";

import { EMPTY } from "./cell";
import { TileLayer } from "./components";
import type { LiveLayer } from "./layer";
import type { CellCollider } from "./tileset";
import { Tilemaps } from "./tilemaps";

const distance = (x0: number, y0: number, x1: number, y1: number): number =>
  Math.sqrt((x1 - x0) ** 2 + (y1 - y0) ** 2);

/** Where a segment enters a convex polygon, as a share of the segment, with the outward normal of that side. */
interface Entry {
  t: number;
  nx: number;
  ny: number;
}

/**
 * The share of a→b at which it enters `polygon` (around `cx`, `cy`), or Infinity. A segment that starts inside does not
 * enter: a particle born in a wall can leave it.
 */
function enter(polygon: readonly number[], cx: number, cy: number, a: Vec2, b: Vec2, out: Entry) {
  const n = polygon.length / 2;
  let centreX = 0;
  let centreY = 0;
  for (let i = 0; i < n; i++) {
    centreX += (polygon[2 * i] as number) / n;
    centreY += (polygon[2 * i + 1] as number) / n;
  }
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  let first = -Infinity;
  let last = 1;
  for (let i = 0; i < n; i++) {
    const px = polygon[2 * i] as number;
    const py = polygon[2 * i + 1] as number;
    const qx = polygon[(2 * i + 2) % polygon.length] as number;
    const qy = polygon[(2 * i + 3) % polygon.length] as number;
    let nx = qy - py;
    let ny = px - qx;
    // Outward, whichever way round the corners go.
    if (nx * (centreX - px) + ny * (centreY - py) > 0) {
      nx = -nx;
      ny = -ny;
    }
    const outside = nx * (a.x - cx - px) + ny * (a.y - cy - py);
    const towards = nx * dx + ny * dy;
    if (towards === 0) {
      if (outside > 0) return Infinity;
      continue;
    }
    const t = -outside / towards;
    if (towards < 0 && t > first) {
      first = t;
      const length = Math.sqrt(nx * nx + ny * ny);
      out.nx = nx / length;
      out.ny = ny / length;
    } else if (towards > 0) last = Math.min(last, t);
  }
  return first >= 0 && first <= last ? first : Infinity;
}

/**
 * What presentation particles with `collision.walls` bounce off: the collision shapes of the tiles of every `TileLayer`
 * with `collision` on. `particlesPlugin({ walls: tileParticleWalls })`. It reads the tiles and needs no physics; a
 * one-way shape is solid only from the side that is up in the picture of the tile.
 */
export function tileParticleWalls(app: App): ParticleWalls {
  const { world } = app;
  const tilemaps = app.get(Tilemaps);
  const q = world.query(Read(TileLayer));
  const [tileLayer] = q.cursors;
  const inverse = mat2d.identity();
  const a = { x: 0, y: 0 };
  const b = { x: 0, y: 0 };
  const p = { x: 0, y: 0 };
  const cell = { x: 0, y: 0 };
  const centre = { x: 0, y: 0 };
  const entry: Entry = { t: 0, nx: 0, ny: 0 };
  const best: Entry = { t: Infinity, nx: 0, ny: 0 };
  const seen: number[] = [];

  const solid = (layer: LiveLayer, collider: CellCollider, layers: number | undefined) =>
    layers === undefined || ((layer.tileset.collision[collider.layer]?.layer ?? 1) & layers) !== 0;

  /** The first entry into a shape of `layer` on a→b, in the layer's units, into `best`. */
  const castLayer = (layer: LiveLayer, layers: number | undefined) => {
    const { grid, tileset } = layer;
    const step = Math.min(grid.def.width, grid.def.height) / 2;
    const count = Math.max(1, Math.ceil(distance(a.x, a.y, b.x, b.y) / step));
    seen.length = 0;
    // The cells the segment goes through, in order; a corner it barely touches can be missed.
    for (let k = 0; k <= count; k++) {
      grid.localToCell(cell, a.x + ((b.x - a.x) * k) / count, a.y + ((b.y - a.y) * k) / count);
      const key = cell.x * 65536 + cell.y;
      if (seen.includes(key)) continue;
      seen.push(key);
      const value = layer.get(cell.x, cell.y);
      if (value === EMPTY) continue;
      grid.cellToLocal(centre, cell.x, cell.y);
      for (const collider of tileset.collidersOf(value)) {
        if (!solid(layer, collider, layers)) continue;
        entry.t = enter(collider.polygon, centre.x, centre.y, a, b, entry);
        if (entry.t >= best.t) continue;
        const { oneWay, upX, upY } = collider;
        if (oneWay && entry.nx * upX + entry.ny * upY <= 0) continue;
        Object.assign(best, entry);
      }
    }
  };

  return {
    cast(x0, y0, x1, y1, layers, hit: ParticleHit) {
      let found = false;
      for (let i = 0, n = q.count(); i < n; i++) {
        const e = q.seek(i);
        if (!tileLayer.collision) continue;
        const layer = tilemaps.tryLayer(e);
        if (!layer || layer.tileset.collision.length === 0) continue;
        const m = layer.matrixNow();
        mat2d.invert(inverse, m);
        const { offsetX, offsetY } = layer.source;
        mat2d.transformPoint(a, inverse, x0, y0);
        mat2d.transformPoint(b, inverse, x1, y1);
        a.x -= offsetX;
        a.y -= offsetY;
        b.x -= offsetX;
        b.y -= offsetY;
        best.t = Infinity;
        castLayer(layer, layers);
        if (best.t === Infinity) continue;
        mat2d.transformPoint(
          p,
          m,
          a.x + (b.x - a.x) * best.t + offsetX,
          a.y + (b.y - a.y) * best.t + offsetY,
        );
        // Keep the nearest hit over all layers: compare along the world segment.
        const along = distance(p.x, p.y, x0, y0);
        if (found && along >= distance(hit.x, hit.y, x0, y0)) continue;
        // Normals turn with the inverse transpose.
        const side = m.a * m.d - m.b * m.c < 0 ? -1 : 1;
        const wx = (m.d * best.nx - m.b * best.ny) * side;
        const wy = (m.a * best.ny - m.c * best.nx) * side;
        const length = Math.sqrt(wx * wx + wy * wy);
        if (length === 0) continue;
        hit.x = p.x;
        hit.y = p.y;
        hit.nx = wx / length;
        hit.ny = wy / length;
        found = true;
      }
      return found;
    },
  };
}
