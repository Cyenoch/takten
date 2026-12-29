# `@takten/procgen`

Building blocks for generated worlds: noise, point sets, dungeons, caves, mazes, room graphs with locks, rooms made by hand, wave function collapse, repair, and endless chunks. Plain functions: the same options and seed give the same result on every engine, bit for bit.

```ts
const plan = orThrow(planRooms({ seed, rooms: 16, mainPath: 7, loops: 0.15 }));
const { grid, rooms, doors } = digPlan(plan, { seed });
const { roomsOf } = orThrow(
  assignRooms({
    seed,
    graph: plan,
    start: plan.start,
    rules: {
      boss: { count: 1, allow: (room) => room === plan.goal },
      shop: { count: 1, distance: [2, 4] },
      treasure: { count: [1, 3], deadEnd: true },
    },
  }),
);
roomsOf.shop; // "shpo" does not compile
```

| Entry                       | What it needs                                                |
| --------------------------- | ------------------------------------------------------------ |
| `@takten/procgen`           | `@takten/math` only, so servers and tools can use it as well |
| `@takten/procgen/noise`     | `fastnoise-lite`, 16 KB compressed                           |
| `@takten/procgen/tilemap`   | `@takten/tilemap`                                            |
| `@takten/procgen/scene`     | `@takten/scene/runtime`                                      |
| `@takten/procgen/authoring` | `@takten/commands`; for tools, with `wfcKind`                |
| `@takten/procgen/documents` | Nothing; for builds, with `wfcTypes`                         |

- **Failures are results:** `{ ok: false, reason, message }`, and the message names the rule and the seed. `orThrow` turns them into errors. Wrong options always throw.
- **Everything ends.** Attempts, backtracking, points and sizes have limits.
- **Seeds:** `subSeed(seed, "trees", cx, cy)` gives each part of a world its own, so that one part does not change when another takes more random numbers.
- Generators do not touch the World. Noise, tables and bags are fine in systems; run the others while loading.

## Generators

| Generator              |                                                                            | Fails with                     |
| ---------------------- | -------------------------------------------------------------------------- | ------------------------------ |
| `createNoise`          | Simplex, Perlin, value, cellular; 2D and 3D; layers, ridges, bands, warp   |                                |
| `poissonDisk`          | Evenly spread points in a known area                                       | `too-many-points`              |
| `scatterPoints`        | Points of an endless plane (jittered grid), with a least distance          |                                |
| `scatterSurface`       | Poses aligned to a heightfield or sampled surface, with a density mask     |                                |
| `weightedTable`        | `pick`, and `sample` without repeats                                       |                                |
| `shuffleBag`           | Each item exactly as often as the bag holds it; the caller keeps the count |                                |
| `roomsAndCorridors`    | Rooms at random places, joined to their neighbours, with a few loops       | `too-few-rooms`                |
| `bspDungeon`           | One room in each part of a map that is split again and again               | `too-small`                    |
| `planRooms`, `digPlan` | A main path from start to goal with branches and loops, and a map of it    | `no-space`                     |
| `joinTemplates`        | Rooms made by hand, joined at their doors                                  | `no-fit`                       |
| `caves`                | Cellular automata, small areas filled, the others joined                   | `too-little-floor`             |
| `randomWalk`           | Passages dug by walkers                                                    | `too-many-steps`               |
| `maze`                 | Perfect, or with loops; long ways or short branches                        |                                |
| `waveFunctionCollapse` | Tiles that follow rules about their neighbours                             | `impossible`, `limit`          |
| `assignRooms`          | Kinds of rooms by count, distance, dead ends and how far apart             | `impossible`, `limit`          |
| `placeLocks`           | Locks on the way to the goal, and their keys before them                   | `too-few-links`, `no-key-room` |
| `fillGrid`             | A grid from a function, such as a threshold on noise                       |                                |

In a generated dungeon, cave, walk or maze every open cell can be reached and the outermost cells are walls.

**Grids** are `{ width, height, cells }`, row by row, with `WALL`, `FLOOR`, `CORRIDOR` and `DOOR`, or your own numbers. For any grid: `findRegions`, `isConnected`, `distances`, `farthest`, `canReach`, and repair with `connectRegions`, `removeUnreachable` and `removeSmallRegions`. Corridors are one cell wide; `scaleGrid(grid, 2)` makes everything twice as wide.

**Room graphs** are `{ rooms, links }`. Dungeons, plans and template maps are such graphs, so `roomDistances`, `roomPath`, `deadEnds`, `farthestRoom`, `assignRooms` and `placeLocks` work on all of them.

## Locks

A lock must also hold in the map, not only in the graph. Lock the links of:

- a plan dug by `digPlan`, or a map of `joinTemplates`: no two links touch. `doors[link]` are the cells to close;
- `areaGraph(dungeon)` for `roomsAndCorridors` and `bspDungeon`. Their corridors may meet, so a lock on `dungeon.links` could be walked around. In the area graph every piece of corridor is an area of its own and every link is one door.

Only a link without a way around it can be locked, so many loops leave few places: handle `too-few-links`, or use fewer loops. For keys in an area graph, exclude corridors with `keyRoom`.

## Rooms made by hand

```ts
const map = joinTemplates({
  seed,
  width: 80,
  height: 60,
  start: "hall",
  rooms: 12,
  legend: { c: CHEST },
  templates: {
    hall: { rows: ["###+###", "#.....#", "+.....+", "#.....#", "###+###"] },
    passage: { rows: ["#####", "+...+", "#####"], turn: true, passage: true },
    treasure: {
      rows: ["####", "#.c#", "#..#", "#+##"],
      min: 1,
      distance: 2,
      turn: true,
      mirror: true,
    },
  },
});
```

A `passage` disappears where nothing follows. Doors that lead nowhere become walls. Doors are one cell wide. Everything else on the outside of a room must be wall, so that a closed door cannot be walked around.

## Wave function collapse

Rules come from a list (`["sand", "beside", "grass"]`), from an example (`learnTiles`), or from the sides of each tile with quarter turns (`tilesFromSides`). What no rule allows is forbidden.

`learnPatterns` learns whole squares instead of pairs (the overlapping model): every 3x3 square of the result is one of the example, so walls stay straight and doors stay one cell wide.

```ts
const rooms = learnPatterns(rows, { "#": "wall", ".": "floor" }, { turn: true, mirror: true });
const map = orThrow(waveFunctionCollapse({ ...rooms, seed, width: 64, height: 64 }));
// Other rooms in one part; everything around it stays, and the new part fits it.
const region = { x: 20, y: 10, width: 24, height: 24 };
const changed = regenerateRegion({ ...rooms, seed: seed + 1, grid: map.grid, region });
```

- `size` is 2 to 5, default 3. `periodic` of `learnPatterns` says that the example repeats; `periodic` of `waveFunctionCollapse` makes a result that repeats.
- `regenerateRegion` works with every kind of rules and does not change the grid it is given, also when it fails. With `ignore`, cells around the region that the rules don't know count as empty: the new cells need not fit them.

- `impossible` is proven: no seed would help. The message names the cell and the tiles that met there. `limit` means that none was found within `attempts` and `maxBacktracks`.
- `edges` says which tiles may stand at the edge of the map: one list for all four, or `{ above: ["sky"], below: ["rock"] }`. A corner gets what both of its edges allow. `onlyAtEdges` lists tiles that may be nowhere else, such as gates; `edges` still decides which of them an edge can have.
- `allow` fixes cells; `accept` looks at the finished grid, for what neither rules nor `constraints` can say. It costs a whole attempt each time, so use a constraint where there is one.
- Weights alone mix tiles finely and do not make areas. Give `weightAt` some noise so the map gets its areas from the noise and the transitions from the rules, or set `cohesion` (`{ rock: 40 }`) to multiply a tile's weight once per decided orthogonal neighbour of the same tile for local patches and clusters.
- `order` is which cell is decided next. Keep `entropy`, the default: `scanline` takes about half to all of its time, but shows its direction. With the 43 road tiles a cell had the same tile as the one below it in 40 % of the cases and as the one to its right in 17 % (`entropy`: 26 % both), and with the rooms above 40 % of the cells were walls instead of 25 %. `growing` made no measured difference with `maxBacktracks` above 0.
- Keep `maxBacktracks` above 0. With it all 100 runs of each kind below succeeded in their first attempt, in every order. Without it, of 100 attempts on 64x64 with every 64th cell fixed to what another finished map has there:

|               | `entropy` | `scanline` | `growing` |
| ------------- | --------- | ---------- | --------- |
| 4 or 43 tiles | 100       | 100        | 100       |
| Rooms, 3x3    | 92        | 54         | 96        |
| Maze, 3x3     | 85        | 94         | 84        |
| Islands, 3x3  | 94        | 94         | 93        |

- At most 256 tiles. Many patterns need much memory: cells x patterns x 4 may be at most 33 million (128x128 with 512 patterns), and more throws. An example with few kinds of squares gives few patterns; `turn` and `mirror` give up to 8 times as many.

### Constraints

What must hold for the whole map. The solver keeps to it while it decides cells:

```ts
const constraints = [
  // A way through tiles of road between two cells; their open sides must meet.
  { path: { road: ["left", "right"], "road/1": ["above", "below"] }, through: [start, goal] },
  // Without `through`: all floor is one piece.
  { name: "no closed rooms", path: ["floor"] },
  { count: ["chest"], min: 2, max: 5 },
] as const;
waveFunctionCollapse({ ...rules, seed, width: 48, height: 48, constraints });
```

A failure has the name of the constraint and the cells in its message, and as `constraint` and `cells`. `regenerateRegion` takes constraints too; they then count the whole grid, not only the region.

Successes of 20 seeds on 48x48, with the median time of a run, failed ones included:

|                                        | No backtracking, 1 attempt | No backtracking, 10 attempts | Backtracking, 1 attempt | Default: backtracking, 10 attempts | p95 of the default |
| -------------------------------------- | -------------------------- | ---------------------------- | ----------------------- | ---------------------------------- | ------------------ |
| A road from corner to corner, 43 tiles | 12 (45 ms)                 | 20 (46 ms)                   | 20 (46 ms)              | 20 (45 ms)                         | 50 ms              |
| All road in one piece, 43 tiles        | 5 (9 ms)                   | 19 (72 ms)                   | 20 (73 ms)              | 20 (76 ms)                         | 94 ms              |
| 5 to 8 dead ends, 43 tiles             | 19 (6 ms)                  | 20 (6 ms)                    | 20 (6 ms)               | 20 (6 ms)                          | 7 ms               |
| Maze 3x3, a way from corner to corner  | 0 (9 ms)                   | 11 (50 ms)                   | 20 (39 ms)              | 20 (43 ms)                         | 185 ms             |
| Maze 3x3, all floor in one piece       | 0 (11 ms)                  | 0 (74 ms)                    | 4 (249 ms)              | 20 (613 ms)                        | 2428 ms            |
| Rooms 3x3, all floor in one piece      | 2 (30 ms)                  | 20 (89 ms)                   | 18 (48 ms)              | 20 (52 ms)                         | 231 ms             |

Without constraints the same maps take 4 ms (43 tiles), 8 to 10 ms (maze) and 17 ms (rooms).

- Constraints get expensive on large maps: all rooms in one piece on 128x128 took 2.0 s (median) and 7.1 s (p95), with pieces of 10 and 70 ms.
- A `min` far above what the rules give by themselves is rarely found, and failing takes long: islands had 140 cells of land of 1536, and `min: 200` gave up after 11 s. Raise the weights instead.
- A path and a low `max` for the same tiles work against each other: a road from corner to corner with at most 120 cells of road was never found in 12 seeds. Make the tiles rare with `weightAt`: at 2 % of their weight 8 of 8 seeds worked, at 10 % 2 of 8.

### What patterns cannot say

Patterns know squares of 3x3 cells. How large a room was, or how often something was there, is lost. Two recipes:

**Rooms of a given size.** A room generator places the rooms, and the rules make walls, doors, corridors and details:

```ts
const size = { seed, width: 48, height: 32 };
const { rooms } = orThrow(
  roomsAndCorridors({ ...size, rooms: 9, minRooms: 5, minRoom: 3, maxRoom: 9 }),
);
const isIn = (x: number, y: number, by: number) =>
  rooms.some(
    (r) => x >= r.x - by && y >= r.y - by && x < r.x + r.width + by && y < r.y + r.height + by,
  );
const inside = [...crypt.tiles("floor"), ...crypt.tiles("pillar"), ...crypt.tiles("water")];
const around = [...crypt.tiles("wall"), ...crypt.tiles("door")];
const allow = (x: number, y: number) =>
  isIn(x, y, 0) ? inside : isIn(x, y, 1) ? around : undefined;
waveFunctionCollapse({ ...crypt.options, ...size, allow });
```

With crypt WFC rules that also join all rooms, 49 of 50 seeds worked: 0.4 s (median), 3.8 s at most. Other rooms appear in the space between; allow only walls, doors and floor there if that is too much.

**Only a few of something.** Weights hardly help: an islet in the sample came back 17 to 20 times on 48x32 cells, also at a tenth of its weight. What is not in the sample never appears. To have a few, give the thing a tile that stands once in it and nowhere else in the sample, such as a rock in the middle of the islet, and count that tile: with `{ name: "few islets", count: ["rock"], max: 3 }` each of 10 maps had 3 pieces of land below 10 cells, in 64 ms instead of 49. The constraint counts tiles, not islets.

### Why a tile is not there

`explainWfc(options, cell)` solves the same again and takes down what removed every tile of a cell: a neighbour, a fixed cell, the map around a region, a choice, or a constraint. Without `cell` it explains the first contradiction of a run that failed. `explanationText` makes sentences of it, in Chinese or English:

```ts
const why = explainWfc({ ...rules, seed, width, height, allow });
explanationText(why, { locale: "en" }); // ["No tile fits at (4, 2)", …]
```

It takes longer than solving and much more memory, so it is for tools. `isTogether` in `removed` is true for a tile that could be next to the cell of the reason, and only fails together with others. `together` has the places of those others. In a finished map, `fitting` has the tiles that would also fit there.

## Large maps: in slices

`cavesSteps`, `fillGridSteps`, `waveFunctionCollapseSteps` and so on are the same generators with pauses. Join them with `yield*`:

```ts
function* level(seed: number) {
  const cave = orThrow(yield* cavesSteps({ seed, width: 400, height: 400 }));
  return yield* terrainLayerSteps({
    ...ground,
    terrainAt: gridTerrains(cave.grid, { [WALL]: "rock", [FLOOR]: "sand" }),
  });
}
const job = createJob(level(seed), () => platform.now());
// In each frame, until it returns true:
job.advance(4);
```

The result is the same as in one go. The number of frames is not: wait for the job before the simulation starts, or make its end an input.

## Endless worlds: in chunks

Tiles come from a generator that `@takten/tilemap` asks for one chunk at a time. It keeps the chunks around the players, drops the others, and puts changed cells back when a chunk is made again:

```ts
const meadow: TilemapGenerator<null> = {
  version: 1, // raise it when other tiles come out
  options: () => null,
  create({ seed, tileset }) {
    const land = createNoise({ seed, frequency: 0.02, octaves: 4 });
    const terrainAt = (x: number, y: number) => (land(x, y) > 0 ? "grass" : "dirt");
    return (layer, cx, cy) => {
      const area = {
        x: cx * CHUNK_SIZE,
        y: cy * CHUNK_SIZE,
        width: CHUNK_SIZE,
        height: CHUNK_SIZE,
      };
      return terrainTiles(tileset(layer), area, terrainAt, { set: "ground", seed });
    };
  },
};
app.use(tilemapPlugin({ generators: { meadow } }));
const layers = [{ name: "ground", tileset: path }];
const map = tilemaps.define({ generator: "meadow", seed, options: {}, layers });
```

`createChunks` is for what is not tiles, such as places for enemies and items:

```ts
const land = createNoise({ seed, frequency: 0.02, octaves: 4 });
const places = scatterPoints({ seed: subSeed(seed, "camps"), spacing: 12, minDistance: 8 });
const camps = createChunks({
  seed,
  size: 32,
  generate: ({ area, random }) =>
    places(area)
      .filter(({ x, y }) => land(x, y) > 0.2)
      .map(({ x, y }) => ({ x, y, enemies: 2 + Math.floor(random() * 4) })),
});
camps.prepare(aroundCamera, 2, now); // every frame
camps.get(cx, cy); // when a player comes near
```

Inside `create` it also keeps what several layers are made from, such as the trees of a chunk and the bare ground under them. Do not keep tiles in it: tilemap does that. What the player changed, such as a camp that is cleared, belongs in the World: a chunk can be dropped and made again at any time.

`wfcChunks` is wave function collapse without an end. Its chunks fit each other everywhere, also with patterns, and have 32x32 cells, as those of a tile map:

```ts
const land = wfcChunks({ ...rooms, seed });
land.prepare(aroundCamera, 2, now); // every frame
land.get(cx, cy); // a grid; its cells are indices into land.tiles
```

It starts as a small map that repeats and solves it again in blocks of 24x24 cells, in four layers shifted by half a block. A block for which nothing is found keeps what was there, which fits too, so a chunk never fails; `land.blocks` counts them. It was none of about 2300 for each of the five sets of rules we tried.

- The rules must allow a map of `block` x `block` cells that repeats. If not, `wfcChunks` throws, for every seed.
- Rules and `weightAt` are all it takes. `constraints`, `allow` and `accept` throw when it is created: a count or a path is about a whole map, and an endless one has no whole. Use `weightAt` with noise for areas, and change cells afterwards for parts made by hand.
- Once there are neighbours, a chunk takes 3 ms (4 tiles), 10 ms (57 tiles) or 42 ms (95 patterns of 3x3) on average; the first one, which needs more blocks around it, 22, 80 and 298 ms (one run on an M5 Pro with other work on it). So call `prepare`, which pauses inside blocks. Not measured on phones.

A chunk must depend only on the seed and its place. Then it is the same in whatever order the player visits. Things across borders come from noise, from `scatterPoints`, or from a second `createChunks` whose `generate` reads its neighbours in the first. A layer must not read its own neighbours.

### Scatter on a surface

`scatterSurface({ seed, spacing, surface, density, scale: [0.8, 1.2] })(area)` returns `Pose3D` instances aligned to the ground with a seeded yaw and uniform scale. Use world X and Z for `area.x` and `area.y`. Supply a centered `Heightfield3D` or a function `surface(x, z, normal)` that writes the upward unit normal and returns the height, or `undefined` at a hole. The optional `density(x, y, z, inclination)` returns a probability from 0 to 1. Inclination is `1 - normal.y`. With the same seed and spacing, changing density or splitting the area into chunks preserves each surviving pose.

## Output

```ts
// Terrains: the tile set picks the tiles that connect. Blocks made apart from each other fit.
const layer = terrainLayer({
  name: "ground",
  path,
  tileset,
  set: "ground",
  seed,
  area,
  terrainAt: gridTerrains(grid, { [WALL]: "rock", [FLOOR]: "sand" }),
});
const map = tilemaps.define(writeTilemap({ layers: [layer] }));
// Single tiles, also turned ones.
stampPattern(layer, tileset.grid, wfcPattern(result, { road, bend, grass }), x, y);
// Prefabs.
spawnPrefabsAt(app, orThrow(poissonDisk({ seed, width, height, radius: 40 })).points, prefabs.tree);
```

Wave function collapse can take its rules from a tile set or from a painted map. Tiles are then called as maps write them (`"1:4,2"`, turned `"1:4,2tx"`, empty `"."`), also in `allow`, `weightAt` and messages:

```ts
// From terrains: the same tiles that painting the terrains would choose.
const coast = terrainRules(tileset, { set: "coast", turn: true });
// From a part of a map that somebody painted: every 3x3 square of the result is there.
const symmetric = { "1:0,0": "all", "1:1,0": "both" } as const;
const town = learnLayerPatterns(layer, area, { turn: true, mirror: true, symmetric });
const made = wfcCells(orThrow(waveFunctionCollapse({ ...town, seed, width: 64, height: 64 })));
stampPattern(layer, tileset.grid, made, x, y);
// A part of a painted map again.
const grid = layerGrid(layer, whole, town, { symmetric });
regenerateRegion({ ...town, seed, grid, region });
```

- `learnLayerTiles` learns pairs of neighbours instead of squares.
- With `turn` or `mirror`, name in `symmetric` the tiles that look the same when turned. Otherwise the ground of a turned example is another tile, and turned parts never meet.
- In `terrainRules`, a terrain without tiles towards another one leaves the transition to that one; if neither has any, they never touch. For sets whose tiles end in nothing, set `empty`.
- `stampPattern` leaves cells that are empty in the result as they are.
- In an endless map, `wfcCells({ grid: land.get(cx, cy), tiles: land.tiles }).cells` is what a `TilemapGenerator` returns. Square grids only.

### Rules in a file

A `*.wfc.json` file has all of that, so people can change it without code:

```json
{
  "tileset": "maps/country.tileset.json",
  "model": "neighbours",
  "turn": true,
  "mirror": true,
  "samples": [
    {
      "rows": [
        "5*1:0,0",
        "1:0,0 1:2,0 1:1,0t 1:2,0x 1:0,0",
        "1:0,0 1:1,0 1:0,0 1:1,0 1:0,0",
        "1:0,0 1:2,0y 1:1,0t 1:2,0xy 1:0,0",
        "5*1:0,0"
      ]
    }
  ],
  "names": { "grass": "1:0,0", "road": "1:1,0", "bend": "1:2,0" },
  "symmetric": { "grass": "all", "road": "both", "bend": "falling" },
  "weights": { "road": 2 },
  "constraints": [{ "path": { "road": ["above", "below"], "bend": ["right", "below"] } }],
  "edges": ["grass"]
}
```

```ts
app.use(wfcPlugin({ files: platform })); // after tilemapPlugin
const rules = app.get(WfcFiles).rules("maps/country.wfc.json"); // undefined while it loads
if (rules) {
  const bends = rules.tiles("bend"); // in all turned forms; "bnd" does not compile
  const allow = (x: number, y: number) => (x === 0 && y === 0 ? bends : undefined);
  waveFunctionCollapse({ ...rules.options, seed, width: 64, height: 64, allow });
}
```

- `model` is `patterns` (squares of the samples), `neighbours` (pairs of them), or `terrains`, which needs `terrains`, the name of a set, instead of samples. `patterns` needs larger samples: the one above has no 3x3 of plain ground, so with `patterns` a 64x64 map is `impossible`. 16x14 cells with a few roads, houses and trees were enough.
- A name is for a tile in all turned forms. Open sides in `path` are those of the tile as it is drawn; they turn with it.
- `weights` are factors: 2 is twice as often as the samples or the tile set say.
- `rules` gives another object after `replaceRules` or a new tile set, so compare it to know when to make a map again.
- Add `wfcKind` to the `dataKinds` of the project (`src/authoring.ts`). Only then can the file be edited and checked; mistakes are reported with their place. The build writes the names for the compiler to `.takten/wfc.d.ts`.

Parts of a layer, also of a running game. All places are cells of the layer:

```ts
const layer = tilemaps.layer(entity);
const made = fillLayer({ rules, cells: layer, area, region, seed, keep: [{ x: 4, y: 2 }] });
if (made.ok) tilemaps.apply(entity, made.changes);
```

`area` is the map that `edges`, `onlyAtEdges` and constraints are about, `region` the part of it to make, and `keep` the cells of it that stay. The cells around the region stay. The new ones fit them where the rules allow it: cells with tiles that the rules don't know are ignored, and so are cells that the rules cannot continue together with the others: first those that do not follow the rules themselves, then the farthest. `regenerateRegion` does the same with `loose`.

`made.seams` are the places where a new tile and the one outside of the region are in a pair or a square that the rules don't have, e.g. where a road ends. There are none when nothing is painted outside, and seldom any on a map that the rules made. On one that was painted by hand, the cure is to add what is around the region to the samples; another seed seldom helps.

`blockOfSteps(fill)` finds out what is in the way of a fill that failed: it solves again without each kept cell, then without each constraint and without several of them, and then without `edges` and `onlyAtEdges`.

`neighboursIn(rules, tile)` lists the tiles that the rules put on each side of one, e.g. to check what a sample taught.

### For tools and agents

Listing `wfcKind` in `dataKinds` of `src/authoring.ts` registers the commands that write rules (`wfc.createRules`, `wfc.addSamples`) and the editor's tile generator. `wfc.generate` also reads maps and tile sets, so the project lists `generateTiles` in its `commands` together with `tilemapKind` and `tilesetKind` in `dataKinds`; the tools refuse the project otherwise. It fills a region of a map file as one undo step:

```json
{
  "name": "wfc.generate",
  "input": {
    "file": "assets/crypt.tilemap.json",
    "layer": "ground",
    "rules": "assets/crypt.wfc.json",
    "region": { "x": 0, "y": 0, "width": 36, "height": 24 },
    "seed": 1
  }
}
```

- When it fails it changes nothing, and the error is the explanation and what to change, e.g. which cell not to keep.
- It stops at 64x64 cells per call, and after a fixed amount of work, and then suggests a smaller region. The amount is counted and not timed, so the same input gives the same result on every machine.
- The tool `explain_tiles` of `takten mcp` says for one cell which tiles were possible and what removed the others, and changes nothing. Without a cell it lists the seams of the region.

`terrainTiles` gives the tiles of one block. Generation works on square neighbours: on hexagonal grids noise, points and terrains are fine, but "connected" means four neighbours.

## Measured

Bun on an Apple M5 Pro, 1000 seeds each (200 for wave function collapse, 100 for its largest, 3 to 5 for 1000x1000). None of these runs failed. "Piece" is the longest time between two pauses in a run; a slice can run over its time by about that much. The numbers are the range of three runs of the benchmark. The machine was not quiet (load average 10 to 15 on 18 cores, the benchmark included), which shows most in p99.

|                                                     | p50           | p99           | Piece p50     | Piece p99     |
| --------------------------------------------------- | ------------- | ------------- | ------------- | ------------- |
| Cave, 100x100                                       | 1.0 to 1.1 ms | 1.8 to 3.4 ms | 0.1 ms        | 0.6 to 1.8 ms |
| Cave, 1000x1000                                     | 105 to 120 ms | 108 to 147 ms | 0.9 to 1.0 ms | 1 to 11 ms    |
| 30 rooms with corridors, 100x100                    | 0.3 to 0.4 ms | 0.8 to 1.4 ms | 0.03 ms       | 0.4 to 0.9 ms |
| 30 rooms made by hand, 120x120                      | 0.1 to 0.2 ms | 0.6 to 1.2 ms | 0.1 to 0.2 ms | 0.6 to 1.2 ms |
| Noise terrain, 1000x1000, 1 octave                  | 20 to 24 ms   | 21 to 24 ms   | 0.4 to 0.5 ms | 0.8 to 1.6 ms |
| Noise terrain, 1000x1000, 4 octaves                 | 69 to 77 ms   | 72 to 131 ms  | 0.6 ms        | 0.7 to 16 ms  |
| `poissonDisk`, 100x100, radius 2                    | 4.0 to 4.3 ms | 5.0 to 5.3 ms | 0.1 ms        | 0.6 to 1.0 ms |
| `waveFunctionCollapse`, 100x100, 4 tiles            | 6.3 to 6.4 ms | 9 to 18 ms    | 0.1 to 0.2 ms | 2 to 12 ms    |
| `waveFunctionCollapse`, 100x100, 43 tiles           | 15 ms         | 20 to 24 ms   | 0.2 to 0.3 ms | 2 to 8 ms     |
| `waveFunctionCollapse`, 128x128, 57 tiles           | 26 to 29 ms   | 32 to 37 ms   | 0.3 to 0.7 ms | 2 to 4 ms     |
| The same with `order: "scanline"`                   | 17 to 19 ms   | 24 to 34 ms   | 0.3 to 0.6 ms | 4 to 7 ms     |
| `waveFunctionCollapse`, 128x128, 95 patterns of 3x3 | 119 to 135 ms | 158 to 240 ms | 1.6 to 1.9 ms | 12 to 44 ms   |
| `regenerateRegion`, 24x24, 95 patterns of 3x3       | 4.5 to 5.8 ms | 6 to 8 ms     | 0.4 to 0.6 ms | 1 to 2 ms     |
| `terrainLayer`, 1000x1000 cells                     | 241 to 306 ms | 243 to 326 ms | 0.9 to 3.7 ms | 1 to 20 ms    |

A block of 32x32 cells takes `terrainTiles` 0.26 ms (median) with 4 octaves of noise: more than half is `paintTerrain` of `@takten/tilemap`, about a third the noise. Not measured on phones.

`bun packages/features/procgen/bench/procgen.bench.ts` measures. `bench/hash.ts` prints a hash per generator; Bun (JavaScriptCore), Node (V8) and `node --jitless` give the same ones. Not compared on mini game devices.

## Packages or own code

| Part                   | Compared with                 | Choice                                                                                                                                                                                                                                                                                                           |
| ---------------------- | ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Noise                  | `fastnoise-lite` 1.1.1        | **Used.** It supports the required noise types and uses no function that differs between engines. Cellular noise took 242 ms per million places against 447 ms for our former code. Its domain warp cannot be called from outside (it wants a class that is not exported), so `warp` shifts places by two noises |
|                        | `simplex-noise` 4.0.3         | Simplex only; no layers, no cellular                                                                                                                                                                                                                                                                             |
| Poisson disk           | `poisson-disk-sampling` 2.3.1 | Own, 60 lines: the package uses `Math.sin` and `Math.cos`, which differ between engines                                                                                                                                                                                                                          |
| Neighbours of rooms    | `delaunator` 5.1.0            | Own, 8 lines: a Gabriel graph is enough for at most 1000 rooms, and leaves out long links that pass other rooms                                                                                                                                                                                                  |
| Wave function collapse | `wavefunctioncollapse` 2.1.0  | Own: the package uses `Math.log` and has not changed since 2022. Ours also takes choices back, proves what is impossible, and pauses                                                                                                                                                                             |
| Dungeons, mazes, caves | `rot-js` 2.2.1                | Own: the package is built around one global generator. Ours has doors, graphs, locks and pauses                                                                                                                                                                                                                  |
