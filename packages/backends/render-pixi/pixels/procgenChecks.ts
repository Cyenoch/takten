import { CORRIDOR, DOOR, FLOOR, orThrow, roomsAndCorridors, WALL } from "@takten/procgen";
import { createNoise } from "@takten/procgen/noise";
import {
  gridPattern,
  gridTerrains,
  terrainLayer,
  terrainTiles,
  type TerrainAt,
} from "@takten/procgen/tilemap";
import {
  CHUNK_SIZE,
  createLayer,
  createTileSet,
  packCell,
  spawnTilemap,
  stampPattern,
  tilemapPlugin,
  Tilemaps,
  withChanges,
  writeTilemap,
  type GeneratedMapDef,
  type TileDef,
  type TilemapDef,
  type TilemapGenerator,
  type TileSetDef,
} from "@takten/tilemap";
import { Transform2D } from "@takten/transform";
import { Effect } from "effect";

import { pixiTilemap } from "../src/index";
import { TERRAIN_COLORS, TERRAIN_EDGE, TERRAIN_SIDES } from "./images";
import { check, shots } from "./report";
import { makeApp } from "./scene";

const SIZE = 16;
const [COLUMNS, ROWS] = [50, 36];
const [WIDTH, HEIGHT] = [COLUMNS * SIZE, ROWS * SIZE];

const TERRAINS = Object.keys(TERRAIN_COLORS);
const tiles: Record<string, TileDef> = {};
TERRAINS.forEach((terrain, row) => {
  for (let mask = 0; mask < 16; mask++) {
    const own = TERRAIN_SIDES.filter((_, i) => mask & (1 << i)).map((side) => [side, terrain]);
    tiles[`${mask},${row}`] = {
      terrain: { set: "ground", terrain, sides: Object.fromEntries(own) },
    };
  }
});
const TILES: TileSetDef = {
  grid: { shape: "square", width: SIZE, height: SIZE },
  terrains: {
    ground: { match: "sides", terrains: Object.fromEntries(TERRAINS.map((t) => [t, {}])) },
  },
  sources: {
    1: { texture: "terrains", columns: 16, rows: TERRAINS.length, tiles },
    2: { texture: "yellow", columns: 1, rows: 1 },
  },
};
const YELLOW = [255, 255, 0];

function noiseTerrain(seed: number): TerrainAt {
  const land = createNoise({ seed, frequency: 0.05, octaves: 3 });
  return (x, y) => {
    const height = land(x, y);
    return height < -0.1 ? "water" : height < 0.1 ? "sand" : "grass";
  };
}

/** A world without an end. */
const noise: TilemapGenerator<null> = {
  version: 1,
  options: () => null,
  create({ seed, tileset }) {
    const terrainAt = noiseTerrain(seed);
    const size = { width: CHUNK_SIZE, height: CHUNK_SIZE };
    return (layer, cx, cy) => {
      const area = { x: cx * CHUNK_SIZE, y: cy * CHUNK_SIZE, ...size };
      return terrainTiles(tileset(layer), area, terrainAt, { set: "ground", seed });
    };
  },
};

/** Draws a map and compares every cell on the screen, its middle and its four edges, with the terrain it stands for. */
async function compare(
  name: string,
  corner: { readonly x: number; readonly y: number },
  makeMap: (path: string) => TilemapDef | GeneratedMapDef,
  terrainAt: TerrainAt,
  isDoor: (x: number, y: number) => boolean = () => false,
) {
  const s = await makeApp(WIDTH, HEIGHT, {
    plugins: [tilemapPlugin({ generators: { noise } }), pixiTilemap()],
  });
  const tilemaps = s.app.get(Tilemaps);
  const map = tilemaps.define(makeMap(tilemaps.defineTileSet(TILES)));
  await Effect.runPromise(s.assets.whenLoaded());
  spawnTilemap(s.app, { map });
  s.world.setField(s.camera, Transform2D, "x", corner.x * SIZE + WIDTH / 2);
  s.world.setField(s.camera, Transform2D, "y", corner.y * SIZE + HEIGHT / 2);
  s.frame();
  s.frame();
  const picture = await s.pixels();
  shots[name] = picture.png;
  const data = picture.all();
  const wrong: object[] = [];
  const seen = new Set<string>();
  const expectColor = (x: number, y: number, what: string, want: readonly number[]) => {
    const i = (y * WIDTH + x) * 4;
    const got = [...data.subarray(i, i + 3)];
    if (got.some((v, k) => Math.abs(v - (want[k] as number)) > 2)) {
      wrong.push({ x, y, what, got, want });
    }
  };
  const colorOf = (terrain: string | undefined) =>
    TERRAIN_COLORS[terrain as keyof typeof TERRAIN_COLORS];
  for (let row = 0; row < ROWS; row++) {
    for (let column = 0; column < COLUMNS; column++) {
      const [cx, cy] = [corner.x + column, corner.y + row];
      const [x, y] = [column * SIZE, row * SIZE];
      if (isDoor(cx, cy)) {
        expectColor(x + 8, y + 8, "door", YELLOW);
        seen.add("door");
        continue;
      }
      const own = terrainAt(cx, cy);
      seen.add(String(own));
      expectColor(x + 8, y + 8, `${own}`, colorOf(own));
      for (const [dx, dy] of [
        [1, 0],
        [0, 1],
        [-1, 0],
        [0, -1],
      ] as const) {
        const other = terrainAt(cx + dx, cy + dy);
        const want = own === other ? colorOf(own) : TERRAIN_EDGE;
        expectColor(x + 8 + dx * 7, y + 8 + dy * 7, `${own} next to ${other}`, want);
      }
    }
  }
  check(
    `${name}: every cell shows its terrain and the edges to its neighbours`,
    wrong.length === 0,
    {
      wrong: wrong.length,
      first: wrong.slice(0, 3),
    },
  );
  check(`${name}: the picture has something to show`, seen.size >= 3, [...seen]);
  s.dispose();
}

async function dungeon() {
  const { grid } = orThrow(
    roomsAndCorridors({ seed: 7, width: COLUMNS, height: ROWS, rooms: 9, minRooms: 6 }),
  );
  const ground = { [WALL]: "rock", [FLOOR]: "floor", [CORRIDOR]: "floor", [DOOR]: "floor" };
  // Nothing is outside the grid, so its border is an edge as well.
  const terrainAt = gridTerrains(grid, ground);
  const doorTile = packCell({ source: 2, column: 0, row: 0 });
  await compare(
    "procgen-dungeon",
    { x: 0, y: 0 },
    (path) => {
      const tileset = createTileSet(TILES);
      const area = { x: 0, y: 0, width: COLUMNS, height: ROWS };
      const doors = createLayer("doors", path);
      const pattern = gridPattern(grid, { [DOOR]: doorTile });
      const layers = [
        terrainLayer({ name: "ground", path, tileset, area, terrainAt, set: "ground", seed: 7 }),
        withChanges(doors, stampPattern(doors, tileset.grid, pattern, 0, 0)),
      ];
      return writeTilemap({ layers });
    },
    terrainAt,
    (x, y) => grid.cells[y * COLUMNS + x] === DOOR,
  );
}

async function noiseWorld() {
  // Far from the origin, across chunks and on the negative side.
  const corner = { x: -9010, y: 5000 };
  const layers = (tileset: string) => [{ name: "ground", tileset }];
  await compare(
    "procgen-noise",
    corner,
    (path) => ({ generator: "noise", seed: 4, options: {}, layers: layers(path) }),
    noiseTerrain(4),
  );
}

export const PROCGEN_SUITES: Record<string, () => Promise<unknown>> = {
  "procgen-dungeon": dungeon,
  "procgen-noise": noiseWorld,
};
