# `@takten/tilemap`

Tile maps on square, isometric and hexagonal grids: tile sets, chunked layers, autotiling, editing operations, and what other systems need from tiles (colliders, navigation, occluders). `pixiTilemap()` from `@takten/render-pixi` draws them.

```ts
const names = { physics: ["wall", "player"] }; // the same lists as for scenes
const platform = yield * Platform;
const app =
  yield *
  buildApp(
    createApp({ rollback: true })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(physics2dPlugin({ backend: box2dPhysics2d() }))
      .use(tilemapPlugin({ files: platform, names }))
      .use(tilemapPhysics2dPlugin), // colliders from tiles
  ); // with pixiRender() and pixiTilemap() to see it

const tilemaps = app.get(Tilemaps);
const map = tilemaps.file("maps/cave.tilemap.json");
yield * app.get(Assets).whenLoaded(); // the map, its tile sets and their images
const { layers } = spawnTilemap(app, { map }); // one TileLayer entity per layer
const walls = layers[0]!;

// In a system: the wall breaks. Picture, colliders and navigation follow, and it rolls back with the World.
const cell = tilemaps.layer(walls).worldToCell(hit.x, hit.y);
tilemaps.setCell(walls, cell.x, cell.y, EMPTY);

// Typed custom data. `cave` is the tile set in code or `import type cave from "../assets/cave.tileset.json"`.
const dataOf = tileDataReader<typeof cave>();
const tile = tilemaps.layer(walls).tileAt(2, 0);
const damage = tile ? dataOf(tile, "damage") : 0; // "damgae" does not compile
```

Editing operations are pure: they read cells and return `CellChange[]` (`x`, `y`, `before`, `after`), so a tool can preview, undo (`revertChanges`) and merge them. `withChanges` applies them to a document layer, `tilemaps.apply` to a running game.

```ts
const tileset = createTileSet(cave, SET, names); // the file name is for error messages
let layer = createLayer("walls", "maps/cave.tileset.json");
const cells = cellsIn({ x: 0, y: 0, width: 8, height: 4 });
const grass = { set: "ground", terrain: "grass", seed: 1 };
layer = withChanges(layer, paintTerrain(layer, tileset, cells, grass));
const pattern = copyPattern(layer, tileset.grid, { x: 0, y: 0, width: 2, height: 2 });
layer = withChanges(layer, stampPattern(layer, tileset.grid, pattern, 12, 2));
```

Also: `paintCells`, `paintRect`, `paintLine`, `floodFill`, `replaceCells`, `scatterBrush`, `paintTerrainPath`, `transformPattern`. The same seed and cell always give the same variant. `paintTerrain` takes 160 to 200 ms for 1000x1000 cells (Bun, M5 Pro).

## Documents

Both are canonical JSON (`serializeTileSet`, `serializeTilemap`): equal content gives equal bytes, and a changed cell changes one line.

```jsonc
// cave.tileset.json
{
  "grid": { "shape": "square", "width": 16, "height": 16 },
  "collision": {
    "walls": { "friction": 0.8, "layer": "wall", "mask": "enemy player" }, // physics layers; see Names
    "belt": { "velocity": [60, 0] } // drags along what touches it
  },
  "occlusion": { "shadows": {} },
  "areas": { "mud": { "area": 2, "cost": 3 } }, // for @takten/navigation; "blocked" is built in
  "data": { "damage": 0 }, // custom data: the default is also the type
  "sources": {
    "1": {
      "texture": "cave.png", "columns": 8, "rows": 4, "margin": [1, 1], "spacing": [2, 2],
      "tiles": {
        "0,0": { "collision": { "walls": true }, "occlusion": { "shadows": true } },
        "1,0": { "collision": { "walls": [{ "polygon": [-8, -8, 8, -8, 8, -4, -8, -4], "oneWay": true, "oneWayMargin": 4 }] } },
        "2,0": { "data": { "damage": 3 }, "alternatives": { "1": { "flipX": true, "tint": "#ff8080" } } },
        "3,0": { "animation": { "frames": [{ "tile": [3, 0], "seconds": 0.2 }, { "tile": [4, 0], "seconds": 0.2 }] } }
      }
    }
  }
}
// cave.tilemap.json
{
  "layers": [
    { "name": "walls", "tileset": "cave.tileset.json", "chunks": { "0,0": ["32*1:0,0", "1:0,0 30*. 1:0,0"] } }
  ]
}
```

A chunk is 32x32 cells. Its rows list tiles as `source:column,row`, then `/alternative`, then `t` (transposed), `x`, `y` (flipped); `12*` repeats and `.` is empty. `src/tilesetDef.ts` documents every field.

### Names

Masks in a tile set are names from the project's lists, separated by spaces, not numbers: `physics` for `layer` and `mask` of `collision`, `light2d` for `mask` of `occlusion`, `navigation` for `layers` of `areas`. Give `tilemapPlugin({ names })` the same lists as the scenes get; a name they do not have is an error when the tile set loads.

## Where cells live

The map is an immutable asset. The World holds only the cells that differ from it, in a hash table, so a snapshot of a 1000x1000 map is as small as one of a 10x10 map.

- `maxEdits` (default 3072, 48 KB of every snapshot) limits how many cells may differ at once, over all layers. One more throws. Setting a cell back to what the map says frees its place.
- A world that is mostly made at runtime should be a map of its own: build it with `createLayer` and `withChunks` (whole chunks) or `withChanges` (single cells), then `tilemaps.define(writeTilemap(map))`. It must be defined on every machine, with the same content. A defined map is kept, with its text, until the app is disposed. For worlds without an end, see Generated maps.
- A snapshot only fits the content it was taken with; restoring it after the map or tile set changed throws.
- Cells go from -32768 to 32767, a set has up to 255 sources of 256x256 tiles, and a tile up to 31 alternatives.

`layer.findCells({ source: 1, column: 2 }, area)` finds cells by tile, and `forEachCell` visits all of them.

On a finite layer, `drawnBox` is the smallest rectangle containing the cells currently drawn, or `undefined` if none are drawn. It follows edits and snapshot restores. The editor uses it for selection bounds, and `limitToLayer` reads it each time it sets the camera limits. To clear a layer, set the cells in its `drawnBox` to `EMPTY` with `tilemaps.apply`.

For decorative maps with explicit cells, use `spawnPresentationTilemap(app, { map, x, y, layer, zIndex })` with a defined or loaded map handle. It returns `{ root, layers }` in `app.presentation`. Pixi applies each layer's authored offsets and draws the map without creating simulation tile edits, colliders, or occluders. Query its cells with `tilemaps.tryPresentationLayer(layerEntity)`. Despawn the root to remove all its layers. Asset reloads update existing children by layer index. Despawn and respawn the root to change the number of layers.

## Generated maps

A map can name a function that makes its cells, one chunk at a time, instead of listing them. Such a map has no end.

```ts
const hills: TilemapGenerator<{ readonly top: number }> = {
  version: 1, // raise it when other cells come out
  options: (r) => ({ top: r.only("top").at("top").integer() }),
  create:
    ({ seed, options }) =>
    (_layer, cx, cy) =>
      Uint32Array.from({ length: CHUNK_SIZE * CHUNK_SIZE }, (_, i) => {
        const x = cx * CHUNK_SIZE + (i % CHUNK_SIZE);
        const y = cy * CHUNK_SIZE + Math.floor(i / CHUNK_SIZE);
        return y >= options.top + 3 * cellRandom(seed, x, 0) ? rock : EMPTY;
      }),
};
builder.use(tilemapPlugin({ generators: { hills } }));
```

```ts
const endless = tilemaps.define({
  generator: "hills",
  seed: 7,
  options: { top: 4 },
  layers: [{ name: "ground", tileset: ground }],
});
```

`@takten/procgen/tilemap` has such functions. The description can also be a `*.tilemap.json` file. An unknown name, wrong options and tiles that the set does not have are errors.

- **The cells must depend only on the seed, the options, the tile sets and the place.** Chunks are dropped and made again in any order, and that never changes a result. Changed cells live in the World, like those of other maps, and come back with their chunk.
- Each layer keeps up to `maxChunks` (default 1024) chunks in memory and drops the ones not used for longest. Needing more at once is an error, for example when a view is zoomed far out. `layer.chunkCount` says how many there are.
- `layer.prepare(area, milliseconds, now)` makes chunks ahead of the camera within a time budget. It only saves time later.
- Colliders and ground exist only around a `TileFocus`, and without one there are none. Occluders exist where point lights with shadows reach; with a directional light, also around every `TileFocus`.
- `chunks()`, `drawnBox` and whatever else needs an end throw; `forEachCell` and `findCells` need an area.
- A save holds no maps. Keep the description in it, and call `define` with it before the restore: equal descriptions give equal handles. After a change of `version`, seed, options or tile set, the old snapshot is refused.

With a `TileFocus` of 2 chunks in caves whose cells look at nine random numbers each, a step takes 0.2 ms. One that crosses a chunk border, with making its cells (Bun, M5 Pro, with other programs running):

| With             | Median | Largest |
| ---------------- | ------ | ------- |
| Solid tiles      | 2.4 ms | 5.9 ms  |
| ... and the grid | 7.1 ms | 13 ms   |
| ... and the mesh | 12 ms  | 17 ms   |

## Rules

Terrains connect tiles of one layer. Rules make a whole layer from what is painted on another one, as in LDtk: paint "rock" and "water", and the rules add edges, shadows and grass.

```ts
const withRules: TileSetDef = {
  ...kinds, // its painted tiles have the number "kind" in their data
  rules: {
    look: {
      value: "kind",
      rules: [
        // Rock with nothing above it, sometimes with grass on top.
        { pattern: [". !1 .", ". 1 .", ". . ."], tiles: ["1:2,0", "1:3,0"], chance: 0.5 },
        { pattern: ["1"], tiles: ["1:1,0"] },
      ],
    },
  },
};
```

```ts
const look = { tileset: createTileSet(withRules), rules: "look", from: painted, seed: 1 };
tilemaps.apply(made, applyRules(tilemaps.layer(made), [{ x: 3, y: 2 }], look));
```

- The second argument lists the painted cells that changed, or all of them. The result is the same, so a game that digs out a cell updates its surroundings in the same step.
- `src/tilesetDef.ts` documents patterns, stamps, `chance`, mirroring, `modulo` and what rules see beyond the edge.
- Where several rules put a tile into one cell, each needs a layer of its own: `level` 0 is the one at the back.
- 128x128 cells with 30 rules take about 10 ms (p95 15 ms, up to 21 ms the first time), one changed cell 0.07 ms (Bun, M5 Pro, with other programs running).
- The command `tilemap.applyRules` does the same to files, as one undo step.

## Dual grid

A dual grid keeps filled and empty cells for gameplay and collision, and draws a second layer half a tile off, whose tiles each show the four logical cells at their corners. The 16 tiles of a terrain usually sit as one block on an atlas; `layout` says which corner mask (`TL 8 | TR 4 | BL 2 | BR 1`) each of them shows, row by row.

```ts
const grass = spawnDualGridTilemap(app, {
  tileset, // a "*.tileset.json" path or a handle from `tilemaps.defineTileSet`
  width: 64,
  height: 64,
  maskTiles: dualGridMaskTiles({
    source: 1,
    columns: 4,
    layout: [1, 2, 4, 8, 3, 12, 5, 10, 6, 9, 7, 11, 13, 14, 15, 0],
  }),
});
grass.set(10, 4, 1); // updates the four drawn tiles around it
```

- A layout that misses or repeats a mask fails with its position.
- `variants` picks among several tiles for one mask by a seed and the cell; `boundary` says what lies beyond the map.
- A world save keeps the layers and their link, but not the map and link settings code made for them. Before `restoreWorld` puts such a save into an App that has not spawned the grid, call `defineDualGridTilemap(app, options)` with the same options.

## Colliders

`tilemapPhysics2dPlugin` makes tiles solid as static ground of physics (`StaticGround2D`): merged shapes per chunk, and no entities. The backend has to support it. `@takten/physics2d-box2d` and `@takten/physics2d-rapier` do; with `@takten/physics2d-builtin` the app fails to build.

- Square and diamond grids: merged rectangles (parallelograms). Hexagonal and staggered grids: outlines as chains, which have no inside, so `overlapPoint` in rock finds nothing there; ask the cell instead.
- **Hits and events name the layer**, also in `tileLayerOf(world, entity)`, and its collision layer by a number: `tilemaps.layer(entity).tileset.collision[hit.part.tag].name`, or with `tagA`, `tagB` and the like of events.
- **All tiles of a collision layer are one collider.** A body that rolls from one tile to the next has one `ContactBegin2D`, and `raycastAll` hits each collision layer once.
- A changed cell counts for queries at once, and for bodies in the next step. It only makes its chunk again. In a layer that belongs to a body, it counts for both from the next step on.
- **One-way shapes are solid from the side that is up in the picture of the tile**: flips of the cell, and turning or mirroring the layer, turn it as well.
- A layer that is turned inside of a parent whose `scaleX` and `scaleY` differ is an error: physics cannot follow the skew. Scale the layer itself instead.
- **A layer in a body** (a `RigidBody2D` on it or above it) moves with it, for platforms and ships. Its merged shapes are colliders on entities then, so `maxEntities` has to have room for them, and those with a `velocity` have `SurfaceVelocity2D`, which has room for 512. `tileLayerOf` gives the layer of such a collider. Giving a layer a body, or taking it away, works at any time. Hanging a layer below an entity that already has one does not go well with queries in the same step: they throw until the `tilemap` phase has run.
- The entity of a layer cannot have a `Collider2D` of its own, unless it is in a body. Put it on a child.
- At most 4096 chunks over all layers can be solid at once, 20 bytes of Arena each; raise it with `maxGroundChunks` of `physics2dPlugin`. At the limit, empty a chunk before another one gets its first solid cell. A layer of 1000x1000 cells has 1024.
- With a `TileFocus` on the players and on whatever else has to collide, only chunks near one of them are solid and have occluders. **Far from all of them, things fall through the floor and rays pass.**

Caves, 27 to 29 % solid, with 200 moving bodies and Box2D. Before, each merged rectangle was an entity. Medians of three runs (Bun, M5 Pro, with other programs running):

|                                         | 256x256, before | 256x256  | 1000x1000, before | 1000x1000 |
| --------------------------------------- | --------------- | -------- | ----------------- | --------- |
| `maxEntities`                           | 8192            | 512      | 65,535            | 512       |
| Merged rectangles                       | 3,424           | the same | 50,184            | the same  |
| First step, makes all shapes            | 35 ms           | 27 ms    | 180 ms            | 98 ms     |
| Step                                    | 1.20 ms         | 0.31 ms  | 15.8 ms           | 0.35 ms   |
| Step, with a `TileFocus` of 2 chunks    |                 |          | 0.80 ms           | 0.18 ms   |
| More for a changed cell                 | 0.21 ms         | 0.09 ms  | too little to see | 0.19 ms   |
| Arena                                   | 23.8 MB         | 2.0 MB   | 186.9 MB          | 2.0 MB    |
| Each snapshot                           | 5.8 MB          | 1.2 MB   | 58 MB             | 1.3 MB    |
| Going back 8 steps                      | 11.8 ms         | 2.7 ms   | 118 ms            | 3.3 ms    |
| First restore in a new App, with a step | 5.2 ms          | 8 ms     | 46 ms             | 83 ms     |

The last row got slower: the shapes are not in the snapshot, so a new App makes them from the cells.

## Navigation and light

```ts
// Plugins: navigationPlugin({ backend: meshNavigation() }), then tilemapNavigationPlugin.
feedNavigation(app, [ground, walls]); // one can walk on tiles, except where they are solid
```

In a scene file, put `TileNavigation` on the layers instead; nothing has to be called.

In every cell the layers are read from the last one back, and the first tile that says something decides:

| In a cell                | Ground                                                                                                   |
| ------------------------ | -------------------------------------------------------------------------------------------------------- |
| With an `area`           | That area, in the whole cell and whatever its `collision` is: a bridge over rock, or "blocked" for water |
| Solid, without an `area` | Blocked where its shapes are; the rest of the cell is what the layers behind it say                      |
| Neither, in all layers   | Normal ground (area 1)                                                                                   |
| No tile in any layer     | Blocked; `empty` of the first layer sets another area, 1 for normal                                      |

Solid are all shapes of `collision` but one-way ones and those of `sensor` layers; `mask` does not matter, nor does `TileLayer.collision`, which is only about physics: a layer that should not block ground is not given to `feedNavigation`. On a mesh they are cut out exactly, also where they reach out of their cell. A grid only looks at the centre of its own cells: one is blocked if a shape of the tile there covers its centre or touches it, so a tile that is half solid is blocked with cells as large as the tiles, and a shape that reaches into the next cell does nothing there. Use smaller grid cells or give the tiles an `area` if that is not enough.

Changes to tiles are followed. It works with both backends of `@takten/navigation`:

- `gridNavigation` follows the combined bounds of the finite layers at the tilemap phase. Keep their transforms fixed. With walkable `empty`, the original authored bounds also reserve ground when outer tiles disappear. Without any remaining ground the grid has one blocked cell. Endless maps use the focus window.
- Set `maxCells` to cover the largest rectangle the game can build, including gaps between layers. An origin or dimension change resamples the grid and invalidates earlier searches. Query by world position or recompute cell indices after construction. Edits within the same bounds update only the changed chunks. Read `app.world.getResource(TileGridWork)` after a step for the counts of incremental chunks and full rebuilds. These diagnostics reset on restore.
- `meshNavigation`: the layers become ground until they are destroyed, next to those of earlier calls, and may move. Cells turn into one polygon per area in every block of 8x8 cells, cached per block. Where layers with different grids or transforms overlap, whatever one of them blocks is closed, and layers with the same grid and transform count as one layer at the place of the first. Do not rely on tiles to close ground that comes from `bake` or other feeds.
- A changed tile only bakes the mesh around it, and only if its area or what is solid is another one. From the change to the end of the next query: 0.3 ms with 256x256 cells of caves, 1.6 ms with 1000x1000 (medians, 16 px, `agentRadii` 0, Bun, M5 Pro). Baking those maps for the first time takes 0.1 s and 0.8 s; see `NavigationMesh.prepare`.
- A generated room can be baked before it is spawned: give `tilemapGround(app, { map, x, y })` to `NavigationMesh.bakeAhead`, and call what it returns once a frame. Rooms from scene files are baked by the build plugin `@takten/build/navigation`. Maps without an end are baked when a `TileFocus` comes near.
- Colliders that are not tiles make holes in the mesh with `colliderFeed` of `@takten/navigation/physics2d`; leave the tiles out with `include: (e) => tileLayerOf(app.world, e) === undefined`.
- `particlesPlugin({ walls: tileParticleWalls })` lets presentation particles with `collision.walls` bounce off the collision shapes of tiles. It only reads the cells and needs no physics; one-way shapes stop particles only from the side that is up in the picture.
- `tilemapLight2dPlugin` (after `light2dPlugin`) makes a `LightOccluder2D` from the `occlusion` shapes of tiles, merged per chunk. They follow changed cells and roll back. By default walls are lit and the shadow starts behind them; `cull` of the occlusion layer changes that, and `TileLayer.occlusion` turns a layer off. With 480 occluders a step takes 0.31 ms instead of 0.16 ms.

## Depth

Layers are drawn at their `zIndex`, tiles with one of their own above or below. For sprites that pass in front of and behind tiles, set `ySort` on the map's layer and show it in a renderer layer with `sort: "y"`: every row is then sorted like a sprite, by the y of its cells plus `ySortOffset` of the tile. See `@takten/render` for where sprites stand.

## Draw calls

One per visible chunk, atlas and tile `zIndex`, and no display object per tile. In a `ySort` layer it is one per row in each visible chunk instead. Animated tiles cost a uniform update, never a rebuild.

Headless Chrome on an M5 Pro, 1280x720, 1000x1000 cells of 16 px, three layers from one atlas (100%, 30% and 10% full):

| Zoom | Draw calls | With one `ySort` layer | CPU per frame | First frame there |
| ---- | ---------- | ---------------------- | ------------- | ----------------- |
| 2    | 9          | 78                     | 0.1 ms        | 10 ms (shaders)   |
| 1    | 27         | 156                    | 0.1 ms        | 1 ms              |
| 0.5  | 72         | 600                    | 0.1 to 0.2 ms | 2 to 4 ms         |

A changed cell uploads its chunk again: 24 bytes per tile, so 24 KB for a full one. Reading the 12 MB map file takes 0.1 s. **Not measured on phones.** Keep `ySort` to the layers that need it, and do not zoom far out on them.

## Editing files

The data side of a tile editor. A project lists `tilesetKind` and `tilemapKind` in `dataKinds` of its `src/authoring.ts` from `@takten/tilemap/authoring` to register the commands that need nothing but their own files (`tilemap.createTileset`, `tilemap.paint`, `tilemap.moveLayer`, `tilemap.deleteLayer`), and spreads `tilemapCommands` into `commands` for those that need more (`tilemap.createMap` and `tilemap.addLayer` need `authoring` in `registry` and `tilemapKind`; `tilemap.applyRules` needs `tilemapKind` and `tilesetKind`). The tools check that once when they load `src/authoring.ts`, and refuse the project with what is missing. Files then have the undo, saving and conflict handling of scenes, and agents can create, paint, apply rules, reorder layers and delete layers. `asset.rename` changes the tile sets that maps name and the images that tile sets name, but not file names in the `options` of a generator.

```ts
import { createStroke, outlinesOf, paintCommand, tilemapOf } from "@takten/tilemap/editing";

const before = tilemapOf(session.data.get(file)!);
const options = { layer: before.layers[0]!, tileset, shape: "pencil", paint } as const;

const stroke = createStroke(options, pressed); // the pointer goes down on a cell
stroke.to(moved); // and moves to another one
const command = paintCommand(file, "walls", stroke.changes); // the whole stroke, every time
if (command) session.run(command.name, command.input, "user:a");

tilemaps.replaceMap(file, tilemapOf(session.data.get(file)!)); // the view shows the unsaved map
const lines = outlinesOf(tileset.grid, stroke.changes); // for DebugDraw.path, relative to the layer
```

- `shape` is `pencil`, `line`, `rectangle` or `fill`; `paint` is `tiles` (a tile, `scatterBrush`, or `EMPTY` to erase), `pattern`, `terrain` or `terrainPath`.
- In a drag, take the previous command back and run the new one inside one transaction: one undo step.
- A preview before the press is a stroke of one cell: `replaceMap` with `withChanges(layer, stroke.changes)` in place of the layer.
- `replaceMap` only makes chunks again whose cells changed; `replaceTileSet` makes all of them again. In a game that is running, colliders and ground follow in the next step, and earlier snapshots no longer fit.
- Properties of layers, and tile sets as a whole, are edited with `data.set`. `TileLayer.index` is a position, so `tilemap.moveLayer` and `tilemap.deleteLayer` update the scenes and prefabs together with the map as one undo step. `tilemap.moveLayer` also redistributes `TileLayer.zIndex` per document within each group of entities showing the map that share a parent and renderer layer (skipping `ySort` layers, which share `zIndex` with sprites on purpose): it sorts their current effective `zIndex` (`layer.zIndex + TileLayer.zIndex`) values, assigns them in the new `TileLayer.index` order while keeping entities of the same layer in their existing order, raises later layers by the smallest amount needed when two different layers would tie, updates prefabs before instances so overrides are only written where needed, and leaves other maps and entities unchanged.
- 3 layers of 1000x1000 cells (19 MB): opening 0.2 s, 4 to 9 ms for each pointer move of a drag over up to 3,700 cells, saving 14 ms (Bun, M5 Pro).

`@takten/editor` has the tools for it: painting, selecting, terrains, patterns, adding/reordering/deleting layers, and the collision, occlusion, areas, terrains and data of tiles. Its view never runs the simulation, so it shows no colliders and no shadows of tiles. Generated maps can be looked at, but not painted on, reordered or have layers deleted.

## Debug layers

`tilemapDebug` from `@takten/tilemap/debug` is a list of layers for `debugPlugin` of `@takten/debug`: "tile chunks" (the box around each, so they overlap on isometric maps; chunks whose cells changed light up), "tile areas" (red is blocked) and "tile terrains". The colliders of tiles are in `physicsDebug`. Areas and terrains are hidden with more than 8192 cells in view.

## Import

`@takten/tilemap/import` turns Tiled JSON and LDtk projects into documents. Text in, text out, for tools:

```ts
import { importLdtk, importTiled } from "@takten/tilemap/import";

const { documents, maps, issues, lost } = await importTiled({
  files: { "maps/cave.tmj": cave, "tiles/rock.tsj": rock },
  tileset: "maps/cave.tileset.json",
  texture: (path) => path.replace(/\.png$/, ".webp"), // optional: what the game calls an image
  previous, // optional: the documents as they are on disk, by path
});
const world = importLdtk({
  project: "world.ldtk",
  files: { "world.ldtk": project },
  tileset: "world.tileset.json",
  solid: { Collisions: [1, 2] },
});
```

`maps[i].objects` has the objects and entities, with their place among the layers and their colour; place them with the linked room command below. `issues` lists everything that was left out or changed, down to unknown fields.

Files are treated as untrusted. One map may have `maxCells` cells in all its layers together, also empty ones (default 4,194,304: 2048x2048 in one layer), `maxLayers` layers (default 256), and an atlas 256x256 tiles. What claims more, or has more or less data than its size says, is an error with the file and the field, before layers are unpacked or made. The text itself is parsed first, so how large a file may be is up to the caller. Peak memory with the runtime (Bun, M5 Pro): 130 to 380 MB for Tiled maps of 2048x2048 cells, about 300 MB for an LDtk IntGrid of that size, and 500 MB for 490,000 single LDtk tiles.

Use `.tj` and `.tsj` exports next to the XML files when Tiled stores `.tx` and `.tsx` references in JSON. Each template resolves its tile IDs against its own tileset. A tile overridden on an instance uses the map's tileset IDs.

Tiled animation samples use whole milliseconds. For frames of 90 and 220 ms, the first frame is visible through 90 ms and the second through 310 ms. Playback returns to the first at 311 ms. Native animations use continuous time by default.

### Import coverage, revision 1

These cases use Tiled 1.12 JSON and LDtk 1.5 project fields. The media plugin supplies the pixel decoder through `@takten/tilemap/import`. A caller using the pure importer alone can supply a rasterizer in `bakeAtlas`. The `coverage` receipt names source files, conversions and differences. Exact means the importer recorded no changes to the supported semantics. Blocked entries require review before publication.

| Input                      | Native output                                                                                                                                                              | Review or blocking condition                                                                                                                      |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tiled tile layers          | Flips and quarter turns preserve the lower left corner of rectangular tiles and their collision geometry. Combined hex rotation flags give a half turn.                    | For a single 60° or 120° flag, supply rotated art and a matching collider. The report gives the first cell and count per angle and layer.         |
| Tiled shapes and templates | Isometric collision projects before object rotation. Tile objects retain scaled offsets, alignment, flips and hex turns. Templates keep their path and instance overrides. | Supply JSON templates and their tilesets. Flatten nested templates and convert unsupported collision shapes to closed polygons.                   |
| Tiled textures             | Color keys remove opaque RGB matches. Same-size image collection frames retain their crop, order and durations in a generated atlas.                                       | Export mixed-size frames on a common canvas. The pure importer needs `bakeAtlas` for pixel conversion.                                            |
| Tiled layers               | The object file records image placement, repeats, blend modes, effective parallax and its origin in `visuals`. Group and layer factors multiply.                           | Image layers, non-normal blends and effective parallax other than (1, 1) require scene composition. Precompose layers or export at unit parallax. |
| Tiled terrain              | Square, diamond and staggered Wang sets map to sides and corners, including image collections.                                                                             | Review inferred centers on mixed-color tiles. Hex grids retain painted cells and need native six-sided rules.                                     |
| LDtk tile layers           | Stored auto-layer output, IntGrid collision, hidden layers, offsets, opacity and stacking survive. Off-grid tiles become objects.                                          | Missing baked auto-layer output fails. Optional groups, Perlin selection and field-dependent rules require review before rule editing.            |
| LDtk art                   | External atlases, world positions, backgrounds with placement, entity pivots and tile rectangles are recorded. Single-frame Aseprite atlases become PNG.                   | Supply a texture for built-in atlases. Scene components display background and entity art. Multi-frame atlases need an explicit frame export.     |

The [57-case replacement corpus](../../tools/media/tests/mapCorpus.md) uses 22 official Tiled 1.12.2 maps and 35 LDtk 1.5.3 sample levels. Its per-case import reports show 9 exact, 11 converted and 37 blocked. The runner checks Tiled image regions, LDtk tile placements and converted atlas pixels. The original case list and reference pixels are missing. The historical comparison recorded 46 identical renders, four requiring color keys, one differing on a hex turn and six unavailable because of Aseprite atlases.

### Importing again

With `previous`, the new documents keep what belongs to the editor. Everything else comes from the import, also what was deleted there.

| Kept from the editor | Tiled and LDtk                                                     | Only Tiled             | Only LDtk                                                                                             |
| -------------------- | ------------------------------------------------------------------ | ---------------------- | ----------------------------------------------------------------------------------------------------- |
| Tile set             | properties of `collision` layers, `occlusion`, `areas`, `patterns` | `rules`                | `terrains`                                                                                            |
| Tile                 | `tint`, `zIndex`, `ySortOffset`, `occlusion`, `area`               | `size`, `alternatives` | `size`, `collision` (but `solid` of IntGrid values is the import's), `weight`, `animation`, `terrain` |
| Source               | `normal`                                                           |                        | `texture`, if its image is built into LDtk                                                            |
| Map layer            | `zIndex`, `ySort`                                                  |                        |                                                                                                       |

- Use local overrides for cells and a detached map for structural changes. Unexplained cell and source-owned atlas changes block regeneration. Imported sets fingerprint the fields owned by the source. Local normals, collision settings and other editor fields from the table above stay editable. LDtk opacity alternatives retain their IDs across palette changes.
- The map records the owning source, stable Tiled layer IDs or LDtk IIDs, a baseline fingerprint and local cell changes in `imported`. Tile sources are recognised by name. Sources keep their number, and new ones get one that no source of the tile set ever had, so a map of your own never shows another image. The editor numbers new atlases the same way. For that, the tile set has `nextSource` while its highest number belongs to a source that is gone. There are 255 numbers; once they are used up, delete `nextSource` if no map needs the old ones. Renaming one in Tiled or LDtk is the same as deleting it and adding another. Sources with the same name are told apart by their image; where that is not enough, `lost` asks for different names.
- Maps with the same grid share a tile set. It keeps its file while maps come and go; a new grid gets a file with its shape and size in the name, and only the very first one gets the path in `tileset`.
- Tiled layers with duplicate names get readable labels in drawing order. Overrides and sorting follow their IDs through renames and reordering. For old exports without IDs, keep names unique. Re-export ambiguous layers with IDs before overriding them.
- `lost` lists edits that have no place any more, because their tile, source or layer is gone. Stop there if it is not empty: once the documents are written, those edits are gone. A tile set with edits that no map uses any more is listed as well, e.g. after a map got another cell size; its file is left alone, so delete it if you do not need them.

### Editing an imported map

Select a TileLayer in the tile palette. **Local Overrides** enables the brush for that map. **Detach Copy** creates a native map next to it and switches the selected reference. The command also copies each tileset to a native file beside the new map. Both reference the original image assets. Undo finds the original layer by its source ID and removes the copies in one step. A deleted layer blocks undo.

For CLI and MCP, preview either command in an edit batch. Paths in commands start at the project root.

    {"name":"tilemap.override","input":{"file":"assets/maps/cave.tilemap.json","layer":"ground","rows":[{"x":0,"y":0,"tiles":"1:1,0 ."}]}}
    {"name":"tilemap.detach","input":{"file":"assets/maps/cave.tilemap.json","to":"assets/cave-local.tilemap.json","references":[{"file":"scenes/main.scene","entity":"floor"}]}}

A dot erases a cell. Overriding it with its original value returns ownership to the source. Reimport accepts identical edits and combines independent ones. A conflict reports the previous, incoming and local cell. Revert the override to accept upstream, or keep the local version by detaching first. To recover untracked work in a legacy file, move it to a fresh native path and update the chosen references before regenerating the original. Keep both the map and its object file in version control.

### Linked room objects

Register `mapObjectsKindWithBindings(plan)` from `@takten/tilemap/authoring` in project data kinds to share the complete placement input with the panel, CLI and MCP. For authors supplying the entire mapping with each command, register `mapObjectsKind`. Map each region key (the level IID for LDtk references) to a generated object file and each object type to a prefab or variant. This example places a spawn, a trigger and a gate in one scene.

    {"name":"tilemap.placeObjects","input":{"file":"rooms.scene","sources":{"hall":"assets/maps/hall.objects.json","vault":"assets/maps/vault.objects.json"},"rules":{"Spawn":{"prefab":"spawn"},"Trigger":{"prefab":"plate","fields":{"gate":"Switch.target","$width":"Zone.width","$height":"Zone.height"}},"Gate":{"prefab":"iron-door"}}}}

Use top-left world coordinates, positive Y down. Rectangle positions are centers. `unitsPerPixel` scales the level offset, object position, width and height together. Rotation is clockwise in radians. A property mapped to an entity field holds a local source ID or an LDtk reference with `levelIid` and `entityIid`. The linked regions must be present together. Other properties must match their registered field type. Missing links and system-owned fields reject the whole command. Unbound objects remain in the source export.

A placed instance is keyed by region and source ID. Each placed instance stores its previous source values. Reapplying updates untouched fields, including links, and keeps manual transforms. A conflicting field reports both values. Preview with `"acceptSource":["west-plate.Plate.target"]` to replace that field explicitly. Use selection to place a subset by ID. The Map Objects panel previews a selection and confirms it against the project revision. The [linked rooms example](../../../examples/linked-rooms/README.md) also shows typed links across regions. To switch selected instances to compatible variants, include their IDs in `replace`. Preview the batch first, then apply with the returned revision. Register `scatterObjects` from `@takten/procgen/authoring` to paint a seeded population. Use a unique group for each population. The same grid cell keeps its instance across regenerations, including manual positions. A conflicting hand-authored ID blocks the batch. To switch selected instances, include `"replace":{"loot-cell-1-0":"rare-chest"}` in the scatter command. Replacements must belong to the same base prefab family.

    {"name":"tilemap.scatterObjects","input":{"file":"rooms.scene","group":"loot","seed":42,"area":{"x":0,"y":0,"width":640,"height":480},"spacing":80,"variants":["chest","rare-chest"],"exclude":[{"x":0,"y":0,"width":96,"height":96}]}}

## Own code or a package

Compared in December 2026. Times are medians for one chunk with 572 solid cells, some of them slopes (Bun, M5 Pro); sizes are minified and gzipped.

| For                 | Here                                  | Looked at                                                                                                                                                            |
| ------------------- | ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Merging outlines    | Own code: 0.69 ms, 0.6 KB             | `clipper2-ts` 2.0.1-20 (BSL-1.0): 0.46 ms, 24 KB, same area and number of loops. `polyclip-ts` 0.16.8: 47 ms, 15 KB. `martinez-polygon-clipping` 0.9.1: 344 ms, 7 KB |
| Triangles           | `triangulate` of `@takten/math`       | `earcut` 3.2.4 (ISC): 4 times as fast for 60 points (0.01 against 0.04 ms), 3.1 KB against 1.2 KB                                                                    |
| Convex pieces       | `convexPieces` of `@takten/physics2d` | `poly-decomp-es` 0.4.2 (MIT, last release 2023): 29 pieces against 38 for a star of 60 points, the same 5 for 12 points                                              |
| zlib, gzip and zstd | `DecompressionStream`                 | `fflate` 0.8.3 (no zstd), `pako` 3.0.3 (no zstd), `fzstd` 0.1.1 (only zstd)                                                                                          |

- **Outlines:** cells share whole edges, so it is enough to drop edges that occur twice. The result is cached per chunk. `clipper2-ts` would also merge shapes that overlap or share part of an edge, which ours leaves as they are; that is the reason to switch if maps need it.
- **Triangles and convex pieces:** shapes of tiles have few points and are split once per tile. `triangulate` refuses outlines that cross themselves instead of returning something.
- **Compression:** only the Tiled import needs it, and that runs in tools, where the platform already has it.
