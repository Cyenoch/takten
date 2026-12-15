import { expect, test } from "bun:test";

import type { EntityId } from "@takten/ecs";
import { assetsPlugin } from "@takten/assets";
import { createApp, type App } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { gridNavigation, meshNavigation, Navigation, navigationPlugin } from "@takten/navigation";
import {
  createLayer,
  createTileSet,
  feedNavigation,
  packCell,
  spawnTilemap,
  stampPattern,
  tilemapNavigationPlugin,
  Tilemaps,
  tilemapPlugin,
  withChanges,
  writeTilemap,
  type TilemapLayer,
  type TileSetDef,
} from "@takten/tilemap";
import { transformPlugin } from "@takten/transform";

import { MARCHING_DEF } from "../bench/tiles";
import {
  areaGraph,
  caves,
  CORRIDOR,
  DOOR,
  farthestRoom,
  FLOOR,
  orThrow,
  placeLocks,
  roomId,
  roomsAndCorridors,
  WALL,
  type CellAt,
  type Grid,
} from "./index";
import { gridPattern, gridTerrains, terrainLayer } from "./tilemap";

const SIZE = 16;
const SEEDS = [1, 2, 3, 4, 5];
/** Not at the origin, and across chunks. */
const ORIGIN = { x: -20, y: -9 };

const tile = (column: number) => packCell({ source: 1, column, row: 0 });
const [ROCK, GROUND, CLOSED_DOOR] = [tile(0), tile(1), tile(2)];
const DUNGEON_TILES: TileSetDef = {
  grid: { shape: "square", width: SIZE, height: SIZE },
  sources: {
    1: { columns: 3, rows: 1, tiles: { "0,0": { area: "blocked" }, "2,0": { area: "blocked" } } },
  },
};

/** The terrain set of the benchmark, with dirt as rock. */
const CAVE_TILES: TileSetDef = {
  ...MARCHING_DEF,
  sources: {
    1: {
      ...MARCHING_DEF.sources[1],
      tiles: Object.fromEntries(
        Object.entries(MARCHING_DEF.sources[1].tiles).map(([at, def]) => [
          at,
          def.terrain?.terrain === "dirt" ? { ...def, area: "blocked" } : def,
        ]),
      ),
    },
  },
};

function start(
  backend: "grid" | "mesh",
  tiles: TileSetDef,
  makeLayer: (path: string) => TilemapLayer,
) {
  const app = buildTestApp(
    createApp()
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(
        navigationPlugin({
          backend:
            backend === "grid"
              ? gridNavigation({ cols: 1, rows: 1, cellSize: SIZE, maxCells: 8192 })
              : meshNavigation(),
        }),
      )
      .use(tilemapPlugin())
      .use(tilemapNavigationPlugin),
  );
  const tilemaps = app.get(Tilemaps);
  const layer = makeLayer(tilemaps.defineTileSet(tiles));
  const map = tilemaps.define(writeTilemap({ layers: [layer] }));
  const entity = spawnTilemap(app, { map }).layers[0] as EntityId;
  feedNavigation(app, [entity], { empty: 1 });
  app.step();
  return { app, tilemaps, entity };
}

const toWorld = ({ x, y }: CellAt): [number, number] => [
  (ORIGIN.x + x + 0.5) * SIZE,
  (ORIGIN.y + y + 0.5) * SIZE,
];
const pathOf = (app: App, from: CellAt, to: CellAt) =>
  app.get(Navigation).findPath(...toWorld(from), ...toWorld(to));

const openCells = ({ width, cells }: Grid): CellAt[] =>
  Array.from(cells, (cell, i) => ({ cell, x: i % width, y: Math.floor(i / width) })).filter(
    ({ cell }) => cell !== WALL,
  );

/** Paths may run along the edge of a wall, but not deeper in it than `EDGE` pixels. */
const EDGE = 0.1;
const isInWall = ({ width, cells }: Grid, x: number, y: number): boolean =>
  [-EDGE, EDGE].every((dy) =>
    [-EDGE, EDGE].every((dx) => {
      const cx = Math.floor((x + dx) / SIZE) - ORIGIN.x;
      const cy = Math.floor((y + dy) / SIZE) - ORIGIN.y;
      return cells[cy * width + cx] === WALL;
    }),
  );

/** From one open cell there is a path to all others, so there is one between any two. It stays on open cells. */
function expectAllReachable(app: App, grid: Grid): void {
  const [first, ...others] = openCells(grid) as [CellAt, ...CellAt[]];
  for (const to of others) {
    const path = pathOf(app, first, to);
    if (!path) throw new Error(`no path from (${first.x}, ${first.y}) to (${to.x}, ${to.y})`);
    let [x, y] = toWorld(first);
    for (const p of path.points) {
      const steps = Math.ceil(Math.hypot(p.x - x, p.y - y) / 4);
      for (let i = 1; i < steps; i++) {
        const [sx, sy] = [x + ((p.x - x) * i) / steps, y + ((p.y - y) * i) / steps];
        if (isInWall(grid, sx, sy)) {
          throw new Error(`the path to (${to.x}, ${to.y}) goes through a wall at (${sx}, ${sy})`);
        }
      }
      [x, y] = [p.x, p.y];
    }
    expect([x, y]).toEqual(toWorld(to));
  }
}

const dungeonOf = (seed: number) =>
  orThrow(roomsAndCorridors({ seed, width: 60, height: 44, rooms: 9, minRooms: 5, loops: 0 }));

const dungeonLayer = (grid: Grid) => (path: string) => {
  const pattern = gridPattern(grid, {
    [WALL]: ROCK,
    [FLOOR]: GROUND,
    [CORRIDOR]: GROUND,
    [DOOR]: GROUND,
  });
  const empty = createLayer("ground", path);
  const { grid: cells } = createTileSet(DUNGEON_TILES);
  return withChanges(empty, stampPattern(empty, cells, pattern, ORIGIN.x, ORIGIN.y));
};

for (const backend of ["grid", "mesh"] as const) {
  test(`${backend}: a path leads from any floor cell of a cave to any other`, () => {
    for (const seed of SEEDS) {
      const { grid } = orThrow(caves({ seed, width: 60, height: 44 }));
      const { app } = start(backend, CAVE_TILES, (path) =>
        terrainLayer({
          name: "ground",
          path,
          tileset: createTileSet(CAVE_TILES),
          area: { ...ORIGIN, width: grid.width, height: grid.height },
          terrainAt: gridTerrains(grid, { [WALL]: "dirt", [FLOOR]: "grass" }, ORIGIN.x, ORIGIN.y),
          set: "ground",
          seed,
        }),
      );
      expectAllReachable(app, grid);
    }
  });

  test(`${backend}: a path leads through a dungeon, and past a locked door only once it is open`, () => {
    for (const seed of SEEDS) {
      const { grid, rooms } = dungeonOf(seed);
      const { app, tilemaps, entity } = start(backend, DUNGEON_TILES, dungeonLayer(grid));
      expectAllReachable(app, grid);

      const areas = areaGraph({ grid, rooms });
      const home = roomId(0);
      const goal = farthestRoom(areas, home);
      const { locks } = orThrow(
        placeLocks({ seed, graph: areas, start: home, goal, locks: ["red"] }),
      );
      const door = areas.doors[locks[0]?.link as number] as CellAt;
      const middle = (room: number): CellAt => {
        const { x, y, width, height } = rooms[room] as (typeof rooms)[number];
        return { x: x + (width >> 1), y: y + (height >> 1) };
      };
      const [from, to] = [middle(home), middle(goal)];
      const setDoor = (cell: number) => {
        tilemaps.setCell(entity, ORIGIN.x + door.x, ORIGIN.y + door.y, cell);
        app.step();
      };
      setDoor(CLOSED_DOOR);
      expect(pathOf(app, from, to)).toBeNull();
      setDoor(GROUND);
      expect(pathOf(app, from, to)).not.toBeNull();
    }
  });
}
