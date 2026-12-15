import { expect, test } from "bun:test";

import {
  cellsIn,
  createGrid,
  createLayer,
  createTileSet,
  EMPTY,
  paintCells,
  parseCell,
  parseTileSet,
  serializeTileSet,
  stampPattern,
  withChanges,
  type CellPosition,
  type GridDef,
  type TileSetDef,
} from "../index";
import {
  copyCells,
  moveCells,
  nextSourceOf,
  terrainZones,
  withAlternative,
  withoutAlternative,
  withPartRenamed,
  withSources,
  withSourceSize,
  withTerrainRenamed,
  withTerrainZone,
  withTiles,
} from "./index";

const grids: GridDef[] = [
  { shape: "square", width: 16, height: 16 },
  { shape: "square", width: 16, height: 16, offset: "oddColumns" },
  { shape: "isometric", width: 32, height: 16 },
  { shape: "isometric", width: 32, height: 16, offset: "oddRows" },
  { shape: "hexagonal", width: 16, height: 18, offset: "evenRows" },
  { shape: "hexagonal", width: 18, height: 16, offset: "oddColumns" },
];
const cellNumber = (i: number) => parseCell(`1:${i % 16},${Math.floor(i / 16)}`);

test.each(grids)("copied cells keep their shape wherever they are pasted: %o", (def) => {
  const grid = createGrid(def);
  // An L, which starts on an odd and on an even line.
  for (const first of [3, 4]) {
    const cells = [...cellsIn({ x: first, y: first, width: 3, height: 3 })].filter(
      ({ x, y }) => x === first || y === first + 2,
    );
    const empty = createLayer("a", "a.tileset.json");
    let i = 0;
    const layer = withChanges(
      empty,
      paintCells(empty, cells, () => cellNumber(i++)),
    );
    const pattern = copyCells(layer, grid, cells)!;
    const placesOf = (read: typeof layer, from: CellPosition) =>
      [...cellsIn({ x: from.x - 8, y: from.y - 8, width: 20, height: 20 })].flatMap(({ x, y }) => {
        const p = grid.cellToLocal({ x: 0, y: 0 }, x, y);
        return read.get(x, y) === EMPTY ? [] : [{ cell: read.get(x, y), ...p }];
      });
    const shape = (places: ReturnType<typeof placesOf>) => {
      const sorted = places.sort((a, b) => a.cell - b.cell);
      return sorted.map((p) => [p.cell, p.x - sorted[0]!.x, p.y - sorted[0]!.y]);
    };
    const original = shape(placesOf(layer, { x: first, y: first }));
    for (const at of [
      { x: 20, y: 20 },
      { x: 21, y: 21 },
    ]) {
      const pasted = withChanges(empty, stampPattern(empty, grid, pattern, at.x, at.y));
      expect(shape(placesOf(pasted, at))).toEqual(original);
      const moved = moveCells(layer, grid, cells, cells[0]!, at);
      expect(shape(placesOf(withChanges(layer, moved.changes), at))).toEqual(original);
    }
  }
});

test("cells moved onto themselves are not lost, and empty ones leave what is there", () => {
  const grid = createGrid(grids[0]!);
  const empty = createLayer("a", "a.tileset.json");
  const row = [0, 1, 2, 4].map((x) => ({ x, y: 0 }));
  const layer = withChanges(
    empty,
    paintCells(empty, row, (x) => cellNumber(x)),
  );
  const selected = [0, 1, 3].map((x) => ({ x, y: 0 }));
  const { changes, cells } = moveCells(layer, grid, selected, { x: 0, y: 0 }, { x: 1, y: 0 });
  const after = withChanges(layer, changes);
  expect([0, 1, 2, 3, 4].map((x) => after.get(x, 0))).toEqual([
    EMPTY,
    cellNumber(0),
    cellNumber(1),
    EMPTY,
    cellNumber(4),
  ]);
  expect(cells.map((c) => c.x)).toEqual([1, 2, 4]);
});

const cave: TileSetDef = {
  grid: grids[0]!,
  collision: { walls: {}, lava: { sensor: true } },
  areas: { mud: { area: 2 } },
  data: { damage: 0 },
  terrains: { ground: { match: "cornersAndSides", terrains: { grass: {}, sand: {} } } },
  sources: { 1: { columns: 4, rows: 4 } },
};
const checked = (def: TileSetDef) => parseTileSet(JSON.stringify(def), "cave.tileset.json");
const ROCK = { source: 1, column: 3, row: 1 };

test("renaming and removing a layer reaches every tile and alternative that uses it", () => {
  let def = withTiles(cave, [ROCK], () => ({
    collision: { walls: true, lava: true },
    area: "mud",
  }));
  def = withAlternative(def, ROCK)!.def;
  def = withTiles(def, [{ ...ROCK, alternative: 1 }], () => ({ data: { damage: 3 } }));
  def = withPartRenamed(def, "collision", "walls", "rock");
  def = withPartRenamed(def, "data", "damage", "hurts");
  def = checked(
    withPartRenamed(
      withPartRenamed(def, "collision", "lava", undefined),
      "areas",
      "mud",
      undefined,
    ),
  );
  expect(Object.keys(def.collision!)).toEqual(["rock"]);
  expect(def.sources[1]?.tiles).toEqual({
    "3,1": { collision: { rock: true }, alternatives: { 1: { data: { hurts: 3 } } } },
  });
  // What nobody uses any more leaves nothing behind.
  def = withTiles(withoutAlternative(def, { ...ROCK, alternative: 1 }), [ROCK], () => ({
    collision: undefined as never,
  }));
  expect(
    serializeTileSet(
      checked(
        withPartRenamed(
          withPartRenamed(def, "collision", "rock", "walls"),
          "data",
          "hurts",
          "damage",
        ),
      ),
    ),
  ).toBe(serializeTileSet(checked({ ...cave, collision: { walls: {} }, areas: {} })));
});

test("terrain zones cover the cell, and clicking them makes the tile that terrains choose", () => {
  const grid = createGrid(cave.grid);
  for (const match of ["sides", "corners", "cornersAndSides"] as const) {
    const area = terrainZones(grid, match).reduce((sum, { polygon }) => {
      let doubled = 0;
      for (let i = 0; i < polygon.length; i += 2) {
        const j = (i + 2) % polygon.length;
        doubled += polygon[i]! * polygon[j + 1]! - polygon[j]! * polygon[i + 1]!;
      }
      return sum + Math.abs(doubled) / 2;
    }, 0);
    expect(area).toBeCloseTo(16 * 16, 6);
  }
  let def = withTerrainZone(cave, ROCK, { side: "left" }, "ground", "grass");
  def = withTerrainZone(def, ROCK, { corner: "topLeft" }, "ground", "sand");
  const tile = () => createTileSet(checked(def)).tile(parseCell("1:3,1"));
  expect(tile().terrain).toEqual({
    set: "ground",
    terrain: "grass",
    sides: { left: "grass" },
    corners: { topLeft: "sand" },
  });
  def = withTerrainRenamed(def, "ground", "sand", undefined);
  expect(tile().terrain).toEqual({ set: "ground", terrain: "grass", sides: { left: "grass" } });
  def = withTerrainZone(def, ROCK, "middle", "ground", null);
  expect(tile().terrain).toBeUndefined();
});

test("a smaller atlas drops the properties of tiles that are gone", () => {
  const def = withTiles(cave, [ROCK, { ...ROCK, column: 0 }], () => ({ weight: 2 }));
  const small = checked(withSourceSize(def, 1, 2, 4));
  expect(small.sources[1]?.tiles).toEqual({ "0,1": { weight: 2 } });
});

test("a new atlas never gets the number of one that is gone", () => {
  const atlas = { columns: 1, rows: 1 };
  const two = checked(withSources(cave, { ...cave.sources, [nextSourceOf(cave)]: atlas }));
  expect(Object.keys(two.sources)).toEqual(["1", "2"]);
  const one = checked(withSources(two, cave.sources));
  const again = checked(withSources(one, { ...one.sources, [nextSourceOf(one)]: atlas }));
  expect(Object.keys(again.sources)).toEqual(["1", "3"]);
  expect(again.nextSource).toBeUndefined();
});
