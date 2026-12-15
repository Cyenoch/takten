import { hashString, xxHash32Words } from "@takten/math";
import { serializeTilemap } from "@takten/tilemap";

import {
  areaGraph,
  assignRooms,
  bspDungeonSteps,
  cavesSteps,
  connectRegionsSteps,
  CORRIDOR,
  digPlan,
  distancesSteps,
  DOOR,
  fillGridSteps,
  finish,
  FLOOR,
  joinTemplatesSteps,
  learnPatterns,
  mazeSteps,
  orThrow,
  placeLocks,
  planRooms,
  poissonDiskSteps,
  randomWalkSteps,
  regenerateRegionSteps,
  roomsAndCorridorsSteps,
  scatterPoints,
  shuffleBag,
  tilesFromSides,
  WALL,
  waveFunctionCollapseSteps,
  wfcChunks,
  type Grid,
  type Steps,
} from "../src";
import { createNoise, type NoiseOptions } from "../src/noise";
import { gridTerrains, terrainLayer } from "../src/tilemap";
import { MARCHING } from "./tiles";

export const ISLAND = {
  tiles: { deep: 2, water: 1, sand: 1, grass: 3.3 },
  rules: [
    ["deep", "beside", "deep"],
    ["deep", "beside", "water"],
    ["water", "beside", "water"],
    ["water", "beside", "sand"],
    ["sand", "beside", "sand"],
    ["sand", "beside", "grass"],
    ["grass", "beside", "grass"],
  ],
} as const;

/** 1 tile of grass, and 14 for each kind of way. */
const roads = (ways: readonly string[]) =>
  tilesFromSides({
    grass: { sides: ["g", "g", "g", "g"], weight: 4 },
    ...Object.fromEntries(
      ways.flatMap((way) => [
        [`line-${way}`, { sides: [way, "g", way, "g"], turn: true, weight: 2 }],
        [`bend-${way}`, { sides: [way, way, "g", "g"], turn: true }],
        [`tee-${way}`, { sides: [way, way, way, "g"], turn: true }],
        [`end-${way}`, { sides: [way, "g", "g", "g"], turn: true, weight: 0.2 }],
      ]),
    ),
  } as Record<string, { sides: readonly [string, string, string, string]; weight: number }>);

/** 43 tiles, more than fit into one integer. */
export const ROADS = roads(["r", "s", "t"]);
export const MORE_ROADS = roads(["r", "s", "t", "u"]);

/** 95 patterns of 3x3. */
export const ROOM_PATTERNS = learnPatterns(
  [
    "############",
    "#....#.....#",
    "#....#.....#",
    "#..........#",
    "#....#.....#",
    "###.####.###",
    "#......#...#",
    "#......#...#",
    "#..........#",
    "############",
  ],
  { "#": "wall", ".": "floor" },
  { turn: true, mirror: true },
);

export const TEMPLATES = {
  hall: { rows: ["###+###", "#.....#", "+.....+", "#.....#", "###+###"] },
  passage: { rows: ["#####", "+...+", "#####"], turn: true, passage: true },
  treasure: {
    rows: ["####", "#.c#", "#..#", "#+##"],
    weight: 0.3,
    min: 1,
    turn: true,
    mirror: true,
  },
  boss: {
    rows: ["#######", "#.....#", "#.....#", "###+###"],
    weight: 0,
    min: 1,
    max: 1,
    distance: 4,
    turn: true,
  },
} as const;

const size = { width: 60, height: 40 };

/** Every generator that can be sliced. */
export const sliced: Readonly<Record<string, (seed: number) => Steps<unknown>>> = {
  poisson: (seed) => poissonDiskSteps({ ...size, seed, radius: 2 }),
  rooms: (seed) => roomsAndCorridorsSteps({ ...size, seed, rooms: 8, minRooms: 4 }),
  bsp: (seed) => bspDungeonSteps({ ...size, seed }),
  caves: (seed) => cavesSteps({ ...size, seed }),
  walk: (seed) => randomWalkSteps({ ...size, seed }),
  maze: (seed) => mazeSteps({ width: 61, height: 41, seed, loops: 0.3, straight: 0.3 }),
  templates: (seed) =>
    joinTemplatesSteps({
      ...size,
      seed,
      templates: TEMPLATES,
      start: "hall",
      rooms: 9,
      legend: { c: 9 },
      loops: 0.5,
    }),
  wfc: (seed) => waveFunctionCollapseSteps({ ...size, seed, ...ISLAND }),
  roads: (seed) => waveFunctionCollapseSteps({ width: 24, height: 16, seed, ...ROADS }),
  patterns: (seed) =>
    waveFunctionCollapseSteps({ width: 32, height: 24, seed, ...ROOM_PATTERNS, periodic: true }),
  scanline: (seed) =>
    waveFunctionCollapseSteps({ width: 32, height: 24, seed, ...ROADS, order: "scanline" }),
  growing: (seed) =>
    waveFunctionCollapseSteps({ width: 32, height: 24, seed, ...ROOM_PATTERNS, order: "growing" }),
  endless: (seed) => wfcChunks({ seed, ...ROOM_PATTERNS }).getSteps(-1, 2),
  constraints: (seed) =>
    waveFunctionCollapseSteps({
      width: 32,
      height: 24,
      seed,
      ...ROOM_PATTERNS,
      constraints: [{ path: ["floor"] }, { count: ["wall"], min: 100, max: 220 }],
    }),
  *region(seed) {
    const options = { seed, ...ROOM_PATTERNS };
    const { grid } = orThrow(
      yield* waveFunctionCollapseSteps({ ...options, width: 32, height: 24 }),
    );
    const region = { x: 8, y: 6, width: 14, height: 10 };
    return yield* regenerateRegionSteps({ ...options, seed: seed + 1, grid, region });
  },
  *terrain(seed) {
    const noise = createNoise({ seed, octaves: 4, warp: { amplitude: 12, octaves: 2 } });
    const grid = yield* fillGridSteps(120, 90, (x, y) => (noise(x, y) > 0.25 ? 1 : 0));
    const tunnels = yield* connectRegionsSteps(grid, { seed });
    const start = grid.cells.indexOf(1);
    const from = { x: start % 120, y: Math.floor(start / 120) };
    return { grid, tunnels, distance: yield* distancesSteps(grid, [from]) };
  },
};

/** A hash of what each generator makes of a seed, bit for bit. */
export function outputHashes(seed: number): Record<string, number> {
  const out: Record<string, number> = {};
  const hashNoise = (options: Omit<NoiseOptions, "seed">, z?: number) => {
    const noise = createNoise({ seed, ...options });
    const values = Float64Array.from({ length: 4096 }, (_, i) =>
      noise((i % 64) * 1.37 - 40, Math.floor(i / 64) * 0.91 - 1000.5, z),
    );
    return xxHash32Words(new Uint32Array(values.buffer));
  };
  for (const type of [
    "simplex",
    "simplexSmooth",
    "perlin",
    "value",
    "valueCubic",
    "cellular",
  ] as const) {
    out[type] = hashNoise({ type });
    out[`${type} 3D`] = hashNoise({ type }, 7.3);
  }
  for (const value of ["cell", "distance2", "subtract", "divide"] as const) {
    out[`cellular ${value}`] = hashNoise({ type: "cellular", cellular: { value } });
  }
  for (const fractal of ["fbm", "ridged", "pingPong"] as const) {
    const layers = { octaves: 5, gain: 0.47, lacunarity: 2.1, weightedStrength: 0.4, fractal };
    out[fractal] = hashNoise({ ...layers, warp: { amplitude: 12, octaves: 2, rounds: 2 } });
  }
  const bag = shuffleBag(
    [
      ["a", 3],
      ["b", 2],
      ["c", 1],
    ],
    seed,
  );
  const plan = orThrow(planRooms({ seed, rooms: 16, mainPath: 7, loops: 0.2 }));
  const { start, goal } = plan;
  const rules = {
    shop: { count: [1, 2], distance: [2, 4] },
    vault: { count: 1, deadEnd: true },
  } as const;
  const made: Record<string, unknown> = {
    bag: Array.from({ length: 30 }, (_, i) => bag.draw(i)),
    scatter: scatterPoints({ seed, spacing: 3, minDistance: 2 })({
      x: -50,
      y: -20,
      width: 90,
      height: 70,
    }),
    plan,
    planned: digPlan(plan, { seed }),
    areas: areaGraph(digPlan(plan, { seed })),
    kinds: assignRooms({ seed, graph: plan, start, rules }),
    locks: placeLocks({ seed, graph: plan, start, goal, locks: ["red"] }),
  };
  const mapOf = (grid: Grid) =>
    serializeTilemap({
      layers: [
        terrainLayer({
          name: "ground",
          path: "ground.tileset.json",
          tileset: MARCHING,
          area: { x: -20, y: -20, width: grid.width, height: grid.height },
          terrainAt: gridTerrains(
            grid,
            { [WALL]: "dirt", [FLOOR]: "grass", [CORRIDOR]: "grass", [DOOR]: "grass" },
            -20,
            -20,
          ),
          set: "ground",
          seed,
        }),
      ],
    });
  made["tilemap"] = mapOf(orThrow(finish(cavesSteps({ ...size, seed }))).grid);
  made["tilemapOfRooms"] = mapOf(
    orThrow(finish(roomsAndCorridorsSteps({ ...size, seed, rooms: 8, minRooms: 4 }))).grid,
  );
  for (const [name, value] of Object.entries(made)) out[name] = hashValue(value);
  for (const [name, steps] of Object.entries(sliced)) out[name] = hashValue(finish(steps(seed)));
  return out;
}

export const hashValue = (value: unknown): number => hashString(JSON.stringify(value));
