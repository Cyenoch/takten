import { expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { transformPlugin } from "@takten/transform";

import {
  applyRules,
  cellsIn,
  createLayer,
  createTileSet,
  EMPTY,
  parseCell,
  spawnTilemap,
  Tilemaps,
  tilemapPlugin,
  withChanges,
  writeTilemap,
  type CellChange,
  type RulePaint,
  type TileSetDef,
} from "./index";

const EARTH = parseCell("1:1,0");
const LAVA = parseCell("1:2,0");
const set = {
  grid: { shape: "square", width: 16, height: 16 },
  data: { kind: 0 },
  rules: {
    look: {
      value: "kind",
      rules: [
        // Two tiles of grass on top of some of the earth that has nothing above it.
        {
          pattern: [". !* .", ". 1 .", ". . ."],
          tiles: [{ rows: ["2:0,1", "2:0,2"], at: [0, -1] }, "2:1,1"],
          chance: 0.6,
          breakOnMatch: false,
        },
        { pattern: [". . .", "!1 1 .", ". . ."], tiles: ["2:2,0"], flipX: true, outside: 1 },
        { pattern: ["2"], tiles: ["2:3,0", "2:3,1"], modulo: [2, 1], checker: "horizontal" },
        { pattern: ["1"], tiles: ["2:0,0", "2:1,0"] },
      ],
    },
  },
  sources: {
    1: {
      columns: 4,
      rows: 1,
      tiles: { "1,0": { data: { kind: 1 } }, "2,0": { data: { kind: 2 } } },
    },
    2: { columns: 4, rows: 4 },
  },
} satisfies TileSetDef;
const tileset = createTileSet(set);

test("rules see neighbours, mirror their tiles, and put stamps beside the cell that fits", () => {
  const strip = [1, 2, 3].map((x): CellChange => ({ x, y: 5, before: EMPTY, after: EARTH }));
  const painted = withChanges(createLayer("painted", "s"), strip);
  const sure: TileSetDef = {
    ...set,
    rules: {
      look: {
        value: "kind",
        rules: [
          { ...set.rules.look.rules[0]!, tiles: [{ rows: ["2:0,1"], at: [0, -1] }], chance: 1 },
          ...set.rules.look.rules.slice(1, 2),
          { pattern: ["1"], tiles: ["2:0,0"] },
        ],
      },
    },
  };
  const from = { get: painted.get, tileset };
  const empty = createLayer("look", "s");
  const paint = { tileset: createTileSet(sure), rules: "look", from, seed: 1 };
  const look = withChanges(empty, applyRules(empty, strip, paint));
  const row = (y: number) => [0, 1, 2, 3, 4].map((x) => look.get(x, y));
  const grass = parseCell("2:0,1");
  expect(row(4)).toEqual([EMPTY, grass, grass, grass, EMPTY]);
  expect(row(5)).toEqual([
    EMPTY,
    parseCell("2:2,0"),
    parseCell("2:0,0"),
    parseCell("2:2,0x"),
    EMPTY,
  ]);
});

test("rules give the same layer for all cells at once as for one changed cell after the other", () => {
  const area = { x: -9, y: 25, width: 24, height: 14 };
  let painted = createLayer("painted", "s");
  const layers = [0, 1, 2].map(() => createLayer("look", "s"));
  const paintAt = (level: number, bounds?: typeof area) => ({
    tileset,
    rules: "look",
    from: { get: painted.get, tileset },
    seed: 7,
    level,
    ...(bounds && { bounds }),
  });
  for (let i = 0; i < 500; i++) {
    const x = area.x + ((i * 7919) % area.width);
    const y = area.y + ((i * 104_729) % area.height);
    const after = [EARTH, EARTH, LAVA, EMPTY][(i * 31 + (i >> 3)) % 4] as number;
    painted = withChanges(painted, [{ x, y, before: painted.get(x, y), after }]);
    layers.forEach((layer, level) => {
      layers[level] = withChanges(layer, applyRules(layer, [{ x, y }], paintAt(level, area)));
    });
  }
  layers.forEach((layer, level) => {
    const empty = createLayer("look", "s");
    const whole = withChanges(empty, applyRules(empty, cellsIn(area), paintAt(level, area)));
    expect(whole.chunks).toEqual(layer.chunks);
    expect(level === 2 || whole.chunks.size > 0).toBe(true);
  });
});

test("a cell that is dug out changes its surroundings in the same step, and a rollback brings them back", () => {
  const ground = [...cellsIn({ x: 0, y: 0, width: 40, height: 6 })];
  const earth = ground.map((c): CellChange => ({ ...c, before: EMPTY, after: EARTH }));
  const painted = withChanges(createLayer("painted", "set"), earth);
  const paintFrom = (from: RulePaint["from"]) => ({ tileset, rules: "look", from, seed: 3 });
  const empty = createLayer("look", "set");
  const look = withChanges(
    empty,
    applyRules(empty, ground, paintFrom({ get: painted.get, tileset })),
  );

  const app = buildTestApp(
    createApp({ rollback: true }).use(transformPlugin).use(assetsPlugin).use(tilemapPlugin()),
  );
  const maps = app.get(Tilemaps);
  const own = maps.defineTileSet(set);
  const map = writeTilemap({ layers: [painted, look].map((l) => ({ ...l, tileset: own })) });
  const layers = spawnTilemap(app, { map: maps.define(map) }).layers;
  const [below, above] = [layers[0]!, layers[1]!];
  app.step();
  const picture = () => ground.map(({ x, y }) => maps.layer(above).get(x, y));
  const before = picture();
  const saved = app.world.snapshot();
  const dig = () => {
    maps.setCell(below, 31, 3, EMPTY);
    maps.apply(
      above,
      applyRules(maps.layer(above), [{ x: 31, y: 3 }], paintFrom(maps.layer(below))),
    );
    app.step();
    return picture();
  };
  const dug = dig();
  expect(dug[3 * 40 + 31]).toBe(EMPTY);
  expect([dug[3 * 40 + 30], dug[3 * 40 + 32]]).toEqual([parseCell("2:2,0x"), parseCell("2:2,0")]);
  app.world.restore(saved);
  expect(picture()).toEqual(before);
  expect(dig()).toEqual(dug);
});
