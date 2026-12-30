import { Camera2D } from "@takten/camera";
import { type PathDef, Paths, pathPlugin, PathTerrain2D, pathTerrainPlugin } from "@takten/path";
import {
  BodyType,
  CharacterController2D,
  CharacterMotor2D,
  Collider2D,
  RigidBody2D,
  Velocity2D,
  circle,
  driveMotor2D,
  physics2dPlugin,
} from "@takten/physics2d";
import { box2dPhysics2d } from "@takten/physics2d-box2d";
import { shapesPlugin } from "@takten/shapes";
import hill from "../../../features/path/fixtures/hill.path.json";
import bank from "../../../features/path/fixtures/bank.path.json";
import road from "../../../features/path/fixtures/road.path.json";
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
  EMPTY,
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
import { addTransform, Transform2D } from "@takten/transform";
import { Effect } from "effect";

import { pixiShapes, pixiTilemap } from "../src/index";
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

async function finiteEdits() {
  const s = await makeApp(64, 32, { plugins: [tilemapPlugin(), pixiTilemap()] });
  try {
    const maps = s.app.get(Tilemaps);
    const tileset = maps.defineTileSet(TILES);
    const map = maps.define({
      layers: [{ name: "floor", tileset, chunks: { "0,0": ["2*2:0,0"] } }],
    });
    await Effect.runPromise(s.assets.whenLoaded());
    const layer = spawnTilemap(s.app, { map }).layers[0]!;
    const sample = async () => {
      s.frame();
      const picture = await s.pixels();
      return [8, 24, 40, 56].map((x) => picture.at(x, 8).slice(0, 3).join()).join(" ");
    };
    const yellow = packCell({ source: 2, column: 0, row: 0 });
    const initial = await sample();
    const before = s.world.snapshot();
    maps.setCell(layer, 2, 0, yellow);
    const expanded = await sample();
    maps.setCell(layer, 0, 0, EMPTY);
    const shifted = await sample();
    s.world.restore(before);
    const restored = await sample();
    check(
      "finite tiles follow expansion, erasure and restore",
      initial === "255,255,0 255,255,0 0,0,0 0,0,0" &&
        expanded === "255,255,0 255,255,0 255,255,0 0,0,0" &&
        shifted === "0,0,0 255,255,0 255,255,0 0,0,0" &&
        restored === initial,
      { initial, expanded, shifted, restored },
    );
  } finally {
    s.dispose();
  }
}

async function crossBank() {
  const s = await makeApp(320, 160, {
    plugins: [
      pathPlugin(),
      shapesPlugin(),
      pixiShapes(),
      physics2dPlugin({ backend: box2dPhysics2d(), motors: true, settings: { gravityY: 720 } }),
      pathTerrainPlugin,
    ],
  });
  const { world, app } = s;
  try {
    const paths = app.get(Paths);
    const ground = [hill, bank, road].map((def, i) => {
      const id = world.spawn();
      addTransform(world, id);
      world.add(id, PathTerrain2D, {
        path: paths.replacePath(["hill", "bank", "road"][i] + ".path.json", def as PathDef),
        fillTint: i === 2 ? 0x284764 : 0x175647,
        edgeTint: 0x81dc98,
        edgeTexture: s.assets.texture("halves"),
      });
      return id;
    });
    const actor = s.sprite("white", 16, 102.5, 10, 10, 1, { tint: 0xffc560 });
    world.add(actor, RigidBody2D, { type: BodyType.Kinematic });
    world.add(actor, Collider2D, circle(5));
    world.add(actor, Velocity2D, {});
    world.add(actor, CharacterController2D, {});
    world.add(actor, CharacterMotor2D, { jumpSpeed: 210 });
    const generation = world.getField(actor, CharacterMotor2D, "generation");
    await Effect.runPromise(s.assets.whenLoaded());
    const walk = (jump = false) => {
      driveMotor2D(world, actor, generation, { x: 144, y: 0, jump });
      app.step();
    };
    let lostGround = 0;
    let stalls = 0;
    for (let i = 0; i < 59; i++) {
      const x = world.getField(actor, Transform2D, "x");
      walk();
      if (world.getField(actor, Transform2D, "x") <= x) stalls++;
      if (i > 1 && world.getField(actor, CharacterController2D, "ground") !== ground[0])
        lostGround++;
    }
    const start = world.getField(actor, Transform2D, "x");
    const before = world.snapshot();
    async function jump(zoom: number, quality: "low" | "high") {
      s.render.setQuality(quality);
      world.setField(s.camera, Camera2D, "zoom", zoom);
      let landing = 0;
      let air = 0;
      let actorPixels = 0;
      for (let i = 1; i <= 45; i++) {
        walk(i === 1);
        if (!world.getField(actor, CharacterController2D, "grounded")) air++;
        if (!landing && world.getField(actor, CharacterController2D, "ground") === ground[1])
          landing = i;
        if (i === 18 || i === 45) {
          app.frame(0);
          const pixels = await s.pixels();
          shots["bank-" + quality + "-" + i] = pixels.png;
          const x = Math.round(160 + (world.getField(actor, Transform2D, "x") - 160) * zoom);
          const y = Math.round(80 + (world.getField(actor, Transform2D, "y") - 80) * zoom);
          if (pixels.at(x, y).slice(0, 3).join() === "255,197,96") actorPixels++;
        }
      }
      world.setField(s.camera, Camera2D, "zoom", 1);
      app.step();
      return {
        landing,
        air,
        actorPixels,
        hash: world.stateHash(),
        x: world.getField(actor, Transform2D, "x"),
        y: world.getField(actor, Transform2D, "y"),
      };
    }
    const first = await jump(1, "low");
    world.restore(before);
    const second = await jump(1.2, "high");
    const corner = world.spawn();
    addTransform(world, corner, { y: 24 });
    world.add(corner, PathTerrain2D, {
      path: paths.define({
        points: [
          { x: 0, y: 0 },
          { x: 100, y: 0 },
          { x: 100, y: 100 },
        ],
        terrain: { kind: "road", width: 16, repeat: 32 },
      }),
      fillTexture: s.assets.texture("halves"),
      zIndex: 5,
    });
    s.frame();
    const picture = await s.pixels();
    shots["bank-miter"] = picture.png;
    const samples = [
      [88, 24],
      [95, 28],
      [96, 29],
      [100, 44],
    ].map(([x, y]) => picture.at(x!, y!).slice(0, 3).join());
    check(
      "the two sides of the miter share the red half of the repeat",
      samples.join(" ") === "0,255,0 255,0,0 255,0,0 0,255,0",
      samples,
    );
    check(
      "character crosses the hill and lands on the same bank after zoom, quality change and rollback",
      !stalls &&
        !lostGround &&
        first.actorPixels === 2 &&
        second.actorPixels === 2 &&
        first.air > 10 &&
        first.landing > 0 &&
        first.landing === second.landing &&
        first.hash === second.hash,
      { start, stalls, lostGround, first, second },
    );
  } finally {
    s.dispose();
  }
}

export const PROCGEN_SUITES: Record<string, () => Promise<unknown>> = {
  "procgen-finite-edits": finiteEdits,
  "procgen-curve-bank": crossBank,
  "procgen-dungeon": dungeon,
  "procgen-noise": noiseWorld,
};
