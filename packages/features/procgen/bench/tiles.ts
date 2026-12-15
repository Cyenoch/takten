import { createTileSet, type TileDef, type TileSetDef } from "@takten/tilemap";

const SIDES = ["right", "bottom", "left", "top"] as const;
const TERRAINS = ["dirt", "grass"] as const;

/** Two terrains with a tile for every combination of their sides, twice each, so that the seed has something to decide. */
const tiles: Record<string, TileDef> = {};
TERRAINS.forEach((terrain, t) => {
  for (let mask = 0; mask < 16; mask++) {
    const sides = Object.fromEntries(
      SIDES.map((side, i) => [side, TERRAINS[mask & (1 << i) ? t : 1 - t] as string]),
    );
    for (const variant of [0, 1]) {
      tiles[`${mask},${2 * t + variant}`] = { terrain: { set: "ground", terrain, sides } };
    }
  }
});

export const MARCHING_DEF = {
  grid: { shape: "square", width: 16, height: 16 },
  terrains: { ground: { match: "sides", terrains: { dirt: {}, grass: {} } } },
  sources: { 1: { columns: 16, rows: 4, tiles } },
} as const satisfies TileSetDef;

export const MARCHING = createTileSet(MARCHING_DEF);
