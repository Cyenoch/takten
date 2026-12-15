import { expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import {
  gridNavigation,
  meshNavigation,
  NAV_ARRIVED,
  NavAgent,
  navigationPlugin,
  type NavigationBackend,
} from "@takten/navigation";
import { authoring as navigation } from "@takten/navigation/authoring";
import { light2dPlugin, LightOccluder2D } from "@takten/light2d";
import { Physics2D, physics2dPlugin } from "@takten/physics2d";
import { box2dForTests } from "@takten/physics2d-box2d/testing";
import {
  buildScene,
  compileScene,
  ComponentRegistry,
  parseDocument,
  spawnScene,
} from "@takten/scene";
import { authoring as scene } from "@takten/scene/authoring";
import { enterScene, provideScenes, requestScene, scenesPlugin } from "@takten/scene/runtime";
import { Transform2D, transformPlugin } from "@takten/transform";
import { authoring as transform } from "@takten/transform/authoring";

import { authoring } from "./authoring";
import {
  EMPTY,
  tilemapLight2dPlugin,
  tilemapNavigationPlugin,
  tilemapPhysics2dPlugin,
  tilemapPlugin,
  Tilemaps,
  type TileSetDef,
} from "./index";

const tiles: TileSetDef = {
  grid: { shape: "square", width: 16, height: 16 },
  areas: { mud: { area: 2, cost: 4 } },
  sources: {
    1: { columns: 2, rows: 1, tiles: { "0,0": { area: "blocked" }, "1,0": { area: "mud" } } },
  },
};

const backends: [string, NavigationBackend][] = [
  ["mesh", meshNavigation({ agentRadii: [4] })],
  ["grid", gridNavigation({ cols: 1, rows: 1, cellSize: 16, maxCells: 1024 })],
];

test.each(backends)(
  "a scene alone makes an agent walk around walls and expensive ground: %s",
  (_name, backend) => {
    const app = buildTestApp(
      createApp({ rollback: true })
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(navigationPlugin({ backend }))
        .use(tilemapPlugin())
        .use(tilemapNavigationPlugin),
    );
    const { world } = app;
    const tilemaps = app.get(Tilemaps);
    // A wall with a gap above, which is full of mud, and a clean one below. The frame makes the room.
    const rows = [
      "20*1:0,0",
      ...Array.from({ length: 12 }, () => "1:0,0 9*. . 8*. 1:0,0"),
      "20*1:0,0",
    ];
    for (let y = 3; y <= 9; y++) rows[y] = "1:0,0 9*. 1:0,0 8*. 1:0,0";
    for (const y of [1, 2]) rows[y] = "1:0,0 9*. 1:1,0 8*. 1:0,0";
    const map = tilemaps.define({
      layers: [{ name: "walls", tileset: tilemaps.defineTileSet(tiles), chunks: { "0,0": rows } }],
    });
    const registry = new ComponentRegistry({
      names: { navigation: ["walk"], layer: ["world"] },
    }).use(transform, navigation, authoring);
    const file = "room.scene";
    const entities = {
      walls: {
        Transform2D: {},
        TileLayer: { map: "room.tilemap.json" },
        TileNavigation: { empty: 1 },
      },
      walker: {
        Transform2D: { x: 88, y: 88 },
        NavAgent: { goalX: 248, goalY: 88, speed: 200, radius: 4, status: "moving" },
      },
    };
    const documents = new Map([
      [file, parseDocument(JSON.stringify({ entities }), file, registry)],
    ]);
    const scene = compileScene(file, { documents, registry, resolveAsset: () => map });
    expect(scene.diagnostics).toEqual([]);
    const walker = spawnScene(world, scene).entities.get("walker")!;
    let top = Infinity;
    for (let i = 0; i < 300 && world.getField(walker, NavAgent, "status") !== NAV_ARRIVED; i++) {
      app.step();
      top = Math.min(top, world.getField(walker, Transform2D, "y"));
    }
    expect(world.getField(walker, NavAgent, "status")).toBe(NAV_ARRIVED);
    expect(world.getField(walker, Transform2D, "x")).toBeCloseTo(248, 0);
    // The way through the mud is shorter.
    expect(top).toBeGreaterThan(80);
  },
);

test("a map that stays over a scene switch keeps its walls and shadows, others lose theirs", () => {
  const app = buildTestApp(
    createApp({ rollback: true })
      .use(scenesPlugin)
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(physics2dPlugin({ backend: box2dForTests() }))
      .use(light2dPlugin)
      .use(tilemapPlugin())
      .use(tilemapPhysics2dPlugin)
      .use(tilemapLight2dPlugin),
  );
  const { world } = app;
  const tilemaps = app.get(Tilemaps);
  const tileset = tilemaps.defineTileSet({
    grid: { shape: "square", width: 16, height: 16 },
    collision: { walls: {} },
    occlusion: { shadows: {} },
    sources: {
      1: {
        columns: 1,
        rows: 1,
        tiles: { "0,0": { collision: { walls: true }, occlusion: { shadows: true } } },
      },
    },
  });
  const map = tilemaps.define({
    layers: [{ name: "walls", tileset, chunks: { "0,0": ["1:0,0 . . 1:0,0"] } }],
  });
  const registry = new ComponentRegistry({ names: { layer: ["world"] } }).use(
    scene,
    transform,
    authoring,
  );
  const walls = (y: number) => ({ Transform2D: { y }, TileLayer: { map: "m.tilemap.json" } });
  const files = {
    "hall.scene": { kept: { ...walls(0), KeepOnSceneSwitch: {} }, left: walls(100) },
    "cave.scene": { other: walls(200) },
  };
  const documents = new Map(
    Object.entries(files).map(([file, entities]) => [
      file,
      parseDocument(JSON.stringify({ entities }), file, registry),
    ]),
  );
  const scenes = Object.keys(files).map((file) => buildScene(file, { documents, registry }));
  provideScenes(app, scenes, { names: registry.nameLists, resolveAsset: () => map });
  const kept = enterScene(world, "hall.scene").entities.get("kept")!;
  const occluders = world.query(LightOccluder2D);
  /** Where a wall at column 0 blocks, by the y of the map; and how many occluders there are. */
  const look = () => [
    ...[0, 100, 200].map((y) => app.get(Physics2D).raycast(8, y - 8, 8, y + 8) !== null),
    occluders.count(),
  ];
  app.step();
  expect(look()).toEqual([true, true, false, 4]);

  const before = world.snapshot();
  requestScene(world, "cave.scene");
  app.step();
  expect(look()).toEqual([true, false, true, 4]);
  const after = world.stateHash();
  tilemaps.setCell(kept, 0, 0, EMPTY);
  app.step();
  expect(look()).toEqual([false, false, true, 3]);

  world.restore(before);
  requestScene(world, "cave.scene");
  app.step();
  expect(world.stateHash()).toBe(after);
  world.destroyImmediate(kept);
  app.step();
  expect(look()).toEqual([false, false, true, 2]);
});
