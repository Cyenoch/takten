import { cachePerCells } from "./chunkEntities";
import { EMPTY } from "./cell";
import type { LiveLayer, TileChunk } from "./layer";
import { CHUNK_SIZE } from "./map";
import { mergeOutlines } from "./shapes";
import type { OcclusionLayerDef } from "./tilesetDef";

/** A line that blocks light, in the space of the layer's entity (its transform still applies). */
export interface TileOccluder {
  /** Name in `TileSetDef.occlusion`, its mask and which of its edges cast shadows. */
  readonly layer: string;
  readonly mask: number;
  readonly cull: NonNullable<OcclusionLayerDef["cull"]>;
  /** Closed: x0, y0, x1, y1, ... The dark side is on the right; holes wind the other way. Any number of points. */
  readonly points: readonly number[];
}

/**
 * Shadow outlines of a chunk's tiles, merged where tiles share a side. `tilemapLight2dPlugin` makes occluders from
 * them. The result is cached for as long as the chunk's `version` stays the same, so it can be asked for every frame.
 */
export const chunkOccluders: (layer: LiveLayer, chunk: TileChunk) => readonly TileOccluder[] =
  cachePerCells(({ tileset, source }, chunk) => {
    if (tileset.occlusion.length === 0) return [];
    const { offsetX, offsetY } = source;
    const polygons = tileset.occlusion.map((): (readonly number[])[] => []);
    const p = { x: 0, y: 0 };
    chunk.cells.forEach((cell, i) => {
      if (cell === EMPTY) return;
      for (const occluder of tileset.occludersOf(cell)) {
        const x = chunk.cx * CHUNK_SIZE + (i & 31);
        tileset.grid.cellToLocal(p, x, chunk.cy * CHUNK_SIZE + (i >> 5));
        polygons[occluder.layer]?.push(
          occluder.polygon.map((v, k) => v + (k % 2 === 0 ? p.x + offsetX : p.y + offsetY)),
        );
      }
    });
    return tileset.occlusion.flatMap(({ name, mask = 0xffffffff, cull = "front" }, i) =>
      mergeOutlines(polygons[i] ?? []).map((points) => ({ layer: name, mask, cull, points })),
    );
  });
