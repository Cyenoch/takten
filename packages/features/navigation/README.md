# `@takten/navigation`

Paths, crowds and steering on a map of grid cells or polygons.

```ts
const app =
  yield *
  buildApp(
    createApp()
      .use(transformPlugin)
      .use(
        navigationPlugin({
          backend: gridNavigation({
            cols: 64,
            rows: 40,
            cellSize: 16,
            areaOf: (c, r) => areaAt(c, r),
          }),
          areas: { 2: { cost: 3 }, 3: { layers: 0b10 } }, // 2: mud; 3: water, only for agents with layer 2
        }),
      ),
  );

// Few agents, exact paths.
world.add(guard, NavAgent, { speed: 90, radius: 6, stopDistance: 24 });
setDestination(world, guard, player.x, player.y);

// Crowds with one target share a flow field, and keep out of each other's way.
world.add(slime, NavAgent, { speed: 40, radius: 6, mode: NAV_FLOW });
world.add(slime, NavAvoidance);

// Physics moves the body, see below.
world.add(robot, NavAgent, { speed: 60, moveTransform: false, stopDistance: 4 });

world.add(boulder, NavObstacle, { radius: 12, carve: true }); // paths lead around it
world.add(fire, NavObstacle, { radius: 30, carve: true, area: 4 }); // ground of area 4: give it a high cost
world.add(ladder, NavLink, { startX: 40, startY: 80, endX: 40, endY: 20, manual: true });

const nav = app.get(Navigation);
nav.findPath(x0, y0, x1, y1, { radius: 6, partial: true }); // { points, partial, cost } | null
nav.areas.set(2, { cost: 1 }); // the mud has dried: agents look for shorter ways within 10 steps
```

## Editable floors

A grid can have several floors at the same horizontal coordinates. Set `floors` on the grid and give each walkable cell an area with `areaOf(col, row, floor)`. Floor indices start at zero. The default map has one floor. Layer bits still control who can use an area or a link.

```ts
const backend = gridNavigation({
  cols: 32,
  rows: 24,
  cellSize: 1,
  floors: 2,
  areaOf: (col, row, floor) => floor === 0 || (col < 12 && row < 8),
});
// In an app using the backend above:
const { grid } = app.get(NavigationGrid);
world.add(stairs, NavLink, {
  startX: 2.5,
  startY: 4.5,
  startFloor: 0,
  endX: 6.5,
  endY: 4.5,
  endFloor: 1,
  snap: 0,
  manual: true,
});
setDestination(world, guard, 8.5, 2.5, 1);
const path = app.get(Navigation).findPath(1.5, 1.5, 8.5, 2.5, { floor: 0, goalFloor: 1 });
grid.setWalkable(6, 4, false, 1); // Remove the landing. The lower cell stays open.
```

- Use `grid.cellAt(x, y, floor)` to address a cell, and `floorOf(cell)`, `centerX(cell)` and `centerY(cell)` to locate it. Cell paths and flow fields use these same cell IDs. `maxCells` covers all floors combined. A reset replaces the entire shape. Use `nav.hasFloor(floor)` to check a saved floor index before querying the new map.
- Straight queries, snapping, carving and avoidance stay on one floor. Pass `{ floor }` in query options or use `nav.areaAt(x, y, radius, floor)`. Set `NavObstacle.floor` to place a shape. Planar collider and tile feeds affect the ground floor. The polygon mesh has one floor.
- A world path starts on `floor`, with `goalFloor` defaulting to that floor. Each point records the floor after its leg. Only a directed crossing changes floors. A vertical lift can have identical horizontal endpoints. Its `enterCost` sets the toll, and `travelCost` scales horizontal distance. Use `snap: 0` for a link that needs both exact landings.
- For a partial trip to another floor the search first finds a route onto that floor, then keeps the affordable prefix. A crossing is indivisible. A disconnected floor returns `null`. Sliced reachability accepts the same floor pair after the workspace argument.
- An agent keeps its current floor until it reaches the far landing. With `moveTransform: false`, navigation confirms arrival at each landing from the transform after movement. For a manual link, `NavLinkEntered` gives the exit coordinates and floor. Once the game finishes the traversal, call `completeLink(world, agent)` and place the transform at the exit if it returns true. Stopping the agent or losing either attached landing cancels the crossing. Routes resume from the transform on the next step.
- The grid and its links belong to the same ECS world, available as `grid.world`. Save the world to retain edits, crossing state and unfinished work. The navigation debug layer follows the selected agent's floor.

## Polygon meshes

Polygons use the same agents and queries:

```ts
meshNavigation({
  source: {
    polygons: [{ points: [0, 0, 800, 0, 800, 600, 0, 600] }],
    holes: [[300, 200, 420, 260, 340, 330]],
  },
  agentRadii: [6, 20], // walls are kept clear by the smallest one that fits the agent
});
app.get(NavigationMesh).bake(nextLevel);
```

Ground that follows the World comes from feeds, added once after `build()`:

```ts
import { colliderFeed } from "@takten/navigation/physics2d";

const mesh = app.get(NavigationMesh);
mesh.addFeed(colliderFeed(app, { mask: WALLS })); // static colliders become holes
mesh.addFeed({ watch, read }); // your own; for tiles, call `feedNavigation` of @takten/tilemap
while (mesh.prepare(32) > 0) await nextFrame(); // bake bit by bit behind a loading screen
```

The first step on a mesh that nobody has prepared bakes all it needs at once. Before a room switch, do it ahead:

```ts
// Authored rooms: the build bakes them. In the build config: { "@takten/build/navigation": { scenes: ["rooms/b.scene"] } }
mesh.loadBaked(await platform.fetchText(bakedSceneFile("rooms/b.scene")));

// Generated rooms: bake a few regions in each frame while the player walks to the door.
const bake = mesh.bakeAhead([groundOfNextRoom]); // `tilemapGround` of @takten/tilemap makes it from a tile map
bake(4); // returns how many regions are left
```

Both only save time: ground that turns out different is baked as usual, and no result depends on them.

Agents whose bodies belong to physics:

```ts
import { navigationPhysics2d } from "@takten/navigation/physics2d";

createApp().use(transformPlugin).use(physics2dPlugin({ ... })).use(navigationPlugin({ ... })).use(navigationPhysics2d);
```

- It moves every agent with `moveTransform: false` that has a `CharacterController2D` (with `moveAndSlide`; set `upX` and `upY` to 0) or a kinematic or dynamic `RigidBody2D` (with `Velocity2D`). Steering starts from the velocity that collisions left.
- A waypoint, landing or visible goal is reached when the remaining motion falls below the controller or physics solver's precision, even with `stopDistance: 0`.
- A blow to a walking body fades with the `acceleration` of its agent; without one it lasts a single step. `stopAgent` stops the body once and then leaves it to you, except while it gives way (see avoidance below).
- Without it, read `vx` / `vy` in a system after `navigation.steer`.

- **Grid or mesh?** A grid is fast to edit and cheap on dense maps. A mesh has walls at any angle and large open spaces at little cost, but more work after an edit. The benchmark has both.
- `app.get(NavigationGrid)` edits cells (`grid.setArea`, `grid.reset`) and answers in cells (`findCellPath`, `flowField`).
- Cells, polygons, areas and agents live in the Arena. Everything else is derived and follows edits and rollbacks by itself.
- A mesh is baked into convex four-sided cells (`NavigationMesh.cells()` draws them), not triangles. Ground that touches only in a point is not connected, like diagonal cells on a grid.
- `NavigationGrid.addFeed` takes feeds with holes only, such as `colliderFeed`. They block every cell they touch, so a gap next to a collider can close when it is less than two cells wide.
- A mesh is baked in squares of `regionSize` (default 128 units), when a query or step first needs them. After an edit only the squares around it are baked again. The result depends on the ground alone, not on the order of edits.
- A feed is read again only when its `watch` numbers change or the World was restored. `read` returns the ground in pieces, and a piece that has not changed must be the same object as before: only the squares around other pieces are baked. Small pieces, like 8x8 tiles, make edits fast. On a grid, all cells are loaded again.
- After a change of the map, agents whose way is closed search at once. Those that may have a shorter way now search within the next 10 steps, the others not at all.
- All path searches of agents together look at no more than `searchBudget` nodes in a step (default 2000; on a mesh a few more). A search that needs more goes on in the next step, and the other agents wait their turn. How far it has got is in the Arena, so a rollback goes on from there.
- That cap holds except in steps with a change of the map: an unfinished search is then repeated up to where it was, and goes on from there. On caves of 128x128 with 500 path agents, up to 7,968 nodes in a step with an edit every 60 steps and 10,457 with an edit every 10, where the longest step took 2.5 ms. It grows with the map: with an edit in every step up to 51,766 nodes and 12 ms on 256x256, and 206,390 nodes and 43 ms on 512x512, where a single search had got through most of the map. A* alone costs about the same there (13 and 37 ms). Counting only new nodes would keep the cap, but a map that changes in every step would never let anybody finish. A game that changes a large map all the time should gather its edits and apply them together every few steps.
- After a rollback, the same nodes are looked at again without counting, or the machines would serve different agents. `nav.stats.repeated` tells how many.
- Flow fields spread from their goals by `flowBudget` nodes in a step (default 4000, shared between them). An agent waits until its field gets to it, and uses a path of its own if that takes longer than half a second.
- `nav.stats` tells the nodes, flow nodes, searches, waiting agents, longest wait and new flow fields of the last step.
- `nav.beginReachability(x0, y0, x1, y1, maxCost, workspace)` gives a sliced search with its own storage. Omit `workspace` for an independent query or pass the same object for successive searches to reuse storage. Starting a new search in that workspace retires its previous one. Path hearing allocates up to two workspaces on demand, separate from agent and inspection queries.
- A grid workspace uses 32 bytes per configured cell, or 2 MiB at 256 × 256. The first route through a corridor of gates adds 4 bytes per cell and keeps them for reuse. Walks between links share that workspace. A query that can use links also allocates typed arrays of 32 bytes per distinct landing point (including the start and goal) and 12 bytes per directed entrance (including the goal). It keeps path segments and pending walks for arrivals that allow different onward routes.
- The budgets count searches, not the preparation of the map: on a mesh baking and the gates of its squares, on a large grid the gates of its blocks. On a mesh, call `prepare` before play. On a grid of 256x256 the first steps of 500 agents take up to 9 ms for it.
- `NavObstacle.radius` makes a circle. With `points` it counts for nothing, in carving and in avoidance.
- `nav.areaAt(x, y)` tells the area of the ground, with what obstacles make of it. Where several obstacles with an `area` overlap, the highest number counts, and nothing blocked opens. The area replaces that of the ground: on water that only some `layers` may enter, it lets in whoever may enter the new area.
- Paths on a mesh are not always the shortest. They were less than 3 % longer on all maps we measured, but a search over a long way may return up to 8 % more. With a `maxCost` they are exact.
- `colliderFeed` looks at every static collider before each query and step: about 5 µs for 100 colliders, 50 µs for 1000. When tiles feed the mesh themselves, leave them out here: `include: (e) => tileLayerOf(world, e) === undefined`.
- `colliderFeed` also makes holes of the static ground of physics (`StaticGround2D`): `mask` picks the layers of its shapes, and `include` is asked about its owner. It reads the shapes again only where `changesSince` says the ground changed, also after a restore, so only the squares around a change are baked. With 16,384 shapes, reading one changed chunk takes about 1 to 1.5 ms, after a step or a restore alike. Backends without static ground, like the builtin one, give it nothing.
- On grids of 256x256 cells or more, a path first looks for a route over gates between blocks of 16x16 cells, then for the best way inside the blocks along it. On caves, rooms and random walls that takes 12 to 20 % less time than A* alone, and 35 to 50 % less for the slowest 1 %. Paths were on average at most 0.3 % longer than the best. Of 610,000 trips one was more than 15 % longer, by 19.8 %. Whether a goal can be reached is always the same. With a `maxCost`, and on maps where areas that the agent may enter have different costs (mud), A* alone is used. An edit only computes the blocks that it touches again, when a search next gets there.
- Costs are at least 1. Make preferred ground normal and the rest expensive.
- Without a way to the goal, an agent walks to the closest point it can reach (`partial`) with the status `NAV_UNREACHABLE`, and goes on when a way opens.
- With `NavAvoidance`, agents that have arrived step aside for others, and walk back only from more than 1.25 times `stopDistance` away. An idle agent stands still until it is within the avoidance `distance` of one that is jammed, and both avoid each other's `layers`; then it gives way like one that has arrived, and stops again when nobody presses it. It keeps the status `NAV_IDLE`, and its body is moved only meanwhile. Give crowds with one goal a `stopDistance` with room for all of them.
- Agents change their velocity at once. `acceleration`, `turnRate` and `slowRadius` make that gradual; they apply before avoidance, which may still turn an agent faster. With a `turnRate`, an agent slows down in sharp turns.
- When two agents of one priority block each other, the one farther from its goal backs out, so groups get past each other in a gap as wide as one agent. In a long two-way tunnel they can still jam for a while. Avoidance stops them at walls instead of sliding past each other along them, so their centres stay at least 83 % of the sum of their radii apart (`corridors.bench.ts`, 15 and 30 on each side). On a mesh that takes time: 15 on each side swap rooms through a corridor for one in 32 s, and in 14 s on a grid, where bodies below half a cell may be anywhere in their cell, also partly in a wall.
- On a grid, bodies of any `radius` walk in the middle of cells: one of 1.5 cells fits through a gap of 3 cells, but a radius of 1 cell needs 3 as well. Above half a cell, each radius class and set of layers keeps a copy of the cells.
- After an edit of up to 256 cells, the grid repairs finished flow fields around it, or searches again when that is faster. The result is the same.
- Flow mode is for shared goals. With more goals at once than `maxFlowFields` (default 8, at most 64), those with the most walking agents (at least two) get the fields. The other agents use paths, and a warning is logged once.
- `capacity` sets the room for each component. The Arena and every snapshot hold all of it, used or not:

  | `navigationPlugin({ capacity })` | Component      | Default | Bytes each | Default total |
  | -------------------------------- | -------------- | ------- | ---------- | ------------- |
  | `agents`                         | `NavAgent`     | 1024    | 364        | 364 KB        |
  | `avoidance`                      | `NavAvoidance` | 1024    | 35         | 35 KB         |
  | `obstacles`                      | `NavObstacle`  | 256     | 164        | 41 KB         |
  | `links`                          | `NavLink`      | 256     | 69         | 17 KB         |

  On top come 32 KB for what agents know of the map, 2.8 KB for flow fields and the unfinished search, and 2 bytes per component for every entity of `maxEntities`. A grid reserves 2 bytes per cell of `maxCells`, one for the stored area and one for the effective area at the last steering step. `meshNavigation({ maxPoints })` takes 16 bytes per point and limits only `source` and `bake`, not feeds.

- An obstacle outline has up to 8 points; use several obstacles for more.
- `@takten/navigation/authoring` has the editor hints and presets. All layers and masks use the project's `navigation` list of names.
- Agents must not have a `ChildOf` parent. Colliders belong to physics; the map only knows its own cells, polygons and obstacles.
- `NavGraph` finds paths between free points, such as rooms or stations. Use `graph.findPath(from, to)` for a fixed destination. For a choice of stations, `graph.findPathToAny(from, stations, weightOf)` searches once and returns the cheapest route as point indices, including both ends.

  Each step costs its length times the weight of the point entered. Supply a weight of at least 1 (the default) or `Infinity` to close a point. Keep weights stable during a query. For example, `graph.findPathToAny(start, stations, p => occupied.has(p) ? Infinity : 1)` uses the current reservations.

  If `stations` includes the start, the result is `[start]`. Otherwise, the lowest point index wins a tie. A single distinct station gives the same route as `findPath`. An empty list or a list with no reachable station returns `null`.

Benchmarks: `bun packages/features/navigation/bench/navigation.bench.ts`, and `corridors.bench.ts` beside it for groups that swap rooms.

500 agents in flow mode with 4 goals, no avoidance, whole `app.step()` on an Apple M5 Pro in Bun, with other work running:

|                             | First step    | Median later  | p99            |
| --------------------------- | ------------- | ------------- | -------------- |
| Grid of 128x128, 25 % walls | 1.4 to 2.4 ms | 0.3 to 1.0 ms | 0.7 to 1.8 ms  |
| Mesh with 100 pillars       | 3.6 to 6.0 ms | 0.7 to 2.5 ms | 2.1 to 11.0 ms |

The lower medians are for goals that stand still, the higher ones for goals that move 2 units a step.

An agent keeps the direction from its field for a few steps. With four fixed goals, slightly fewer arrive within 20 s than if it looked every step: 328 instead of 332 on the mesh with pillars, 360 instead of 370 on a mesh of caves, 293 instead of 296 on the grid (1.0 to 2.7 %).

500 path agents on caves of 160x160 cells, body radius 6, after the code is warm:

|                                       | Grid          | Mesh, 8x8 tiles in a piece |
| ------------------------------------- | ------------- | -------------------------- |
| Step of an edit, median               | 0.25 ms       | 0.5 to 0.9 ms              |
| Step of an edit, p99                  | 2.4 to 2.7 ms | 3.9 to 6.2 ms              |
| Steps with 500 new goals at once, p99 | 0.7 to 1.0 ms | 1.7 to 3.2 ms              |

The very first steps of a process take longer, up to 14 ms on a mesh, until the engine has compiled the code.

## vs packages

We keep our own code for every part. Measured on an Apple M5 Pro in Bun, with other work running, on cave maps with tiles of 16 units and body radius 6. The numbers of the packages are from an earlier run than ours, so small differences mean nothing.

|                                             | Here                     | recast-navigation (WASM)            | navcat                   |
| ------------------------------------------- | ------------------------ | ----------------------------------- | ------------------------ |
| Bake the squares around one changed tile    | 0.14 ms (8x8 tiles)      | 1.39 ms (16x16 tiles)               | 2.41 ms (16x16 tiles)    |
| Path on 160x160 tiles                       | 0.08 to 0.10 ms          | 0.04 to 0.05 ms                     | 0.11 to 0.26 ms          |
| Path of 14,000 units on 992x992 tiles       | 1.4 to 1.5 ms            | 2.8 ms                              | not measured             |
| Longer than the best path                   | at most 2.6 %            | on average 1.1 to 2.5 %, up to 14 % | the same range           |
| Distance kept from walls                    | exactly the radius       | not measured                        | 4.0 to 4.35 instead of 6 |
| 200 agents with 4 goals: arrived after 30 s | 196 to 200               | 185                                 | 168                      |
| Overlapping pairs at a time                 | 0.06                     | 43                                  | 0                        |
| State                                       | in the Arena, rolls back | its own                             | its own                  |

- The crowd rows are the same kind of scene, but not the same starts and goals: ours are 24 runs on 12 maps, theirs one run each.
- `clipper2-ts` with `earcut` bakes a square of 16x16 tiles in 0.09 ms against our 0.27 ms, but replaces only part of the work, adds 42 KB and rounds corners with native trigonometry.
- `rvo2` is a native Node.js addon, and `rvo-js` is no longer maintained. Our avoidance is adapted from RVO2.
- A large mesh needs much memory: 1000x1000 tiles took 450 to 800 MB in all. Use smaller maps on phones.

## Multi-level maps

Use `@takten/navigation/spatial` for 3D. In the project's authoring module export one recipe per map.

```ts
import type { MapRecipe3D } from "@takten/navigation/spatial";

export const navigation3D: MapRecipe3D[] = [
  {
    name: "quay",
    scene: "scenes/harbor.scene",
    profile: { radius: 0.12, height: 0.4, climb: 0.11, slope: 38, cellSize: 0.1, cellHeight: 0.05 },
    areas: [{ name: "mud", min: [6, 3, -2], max: [7, 5, 2], cost: 3 }],
  },
];
```

World coordinates are metres, Y is up and slope is in degrees, strictly between 0 and 90. The tool expands prefabs, selects fixed solid collider occurrences by membership mask and bakes clearance for one profile. A map key defaults to its scene file. Use distinct names for different profiles. The generated digest binds the scene geometry, settings and resulting mesh to the snapshot.

For a collision field wider than the playable area, set `bounds: { min: [-1000, -1000], max: [1000, 1000] }` on the recipe. The pairs are world X and Z in metres. The grid starts at `min` and fits whole cells inside that rectangle. The baker samples adjacent collision for clearance and publishes only the interior. Without `bounds`, selected collision sets the extent. Keep perimeter walls in the selected layers to enforce the same limit in physics.

The compiler builds up to 128 × 128 cells per tile with overlapping margins. A 2,000 m square at `cellSize: 0.5` uses 32 × 32 tiles. All tiles share one profile, vertical origin and connected graph. For example, a 0.25 m radius and 1.64 m height with `cellHeight: 0.18` and `climb: 0.54` require ten cells of headroom and permit three vertical cells per step. Door clearance also depends on the opening's alignment with the grid. Check both directions with the baked profile.

Use `ledge: { layers: 4, climb: 0.36 }` for shelves that need a tighter step limit than stairs. A solid with membership 5 is selected by `layers: 1` and also matches this ledge mask. The ledge mask only applies to selected solids. Each edge is checked from both sides, including the first traversable neighbour at a tile seam. The drop and the height range of adjacent steps must fit the limit, rounded down to whole vertical cells. The limit can range from zero to the profile climb. When the grid resolves a stricter limit, the baker reserves one cell along the lower side of a marked wall taller than the profile step. This keeps a simplified corner clear of the wall. A floor with room to walk underneath keeps its own clearance. Broad tops can remain walkable even if they can only be reached by landing there. The build cache includes the rule and which selected solids match it.

The 32 MiB source budget counts transformed mesh coordinates and indices, the optional per-vertex ledge mask, heightfield samples, transforms and patch bounds. The baker expands overlapping terrain patches at full resolution and charges their triangles together with the other solids. Each padded tile admits at most 100,000 candidate triangles and 1,048,576 cells of summed triangle footprints. Across a map the limits are 4,096 tiles, 64 Mi cells of padded raster, 256 Mi cells of triangle footprints, 262,144 ground polygons and 16 MiB of encoded map data. The raster needs fewer than 8,191 vertical cells. A dense overlap can exhaust local work even on a small map.

Rebuild generated maps and recordings together when the map format changes. The runtime reconstructs tile lookup trees, adjacency and crossings from the stored construction data. `nav.mapPage(floor, offset, limit)` returns independent rows and a total. Pass `undefined` for all floors. A floor filter counts a crossing on both attached floors. Unfiltered pages jump straight to the requested row.

An area owns each finished polygon whose mean vertex position lies inside its box, including the minimum and excluding the maximum on each axis. Two areas claiming one polygon fail the bake. A cost of one is ordinary ground. Larger values multiply traversal distance. Shape a physical boundary with collision geometry.

A directed link has a unique name, an action, a start and an end. Each endpoint has a `point` triple, a horizontal radius, a vertical tolerance and an optional floor key. Projection selects the nearest compatible surface. Equal distances on distinct floors require an explicit key. Read keys from the current map since a rebake may change them. The endpoints must be distinct. A link charges distance plus its nonnegative `extraCost`. Author a second link for reverse travel.

```ts
import {
  Navigation3D,
  navigation3DPlugin,
  NavAgent3D,
  setDestination3D,
} from "@takten/navigation/spatial";

// During configuration
const map = start.navigation3D?.quay;
if (!map) throw new Error("Missing quay map");
builder.use(navigation3DPlugin(map, { capacity: 32, starts: 8, expansions: 32 }));

// In simulation, on a root entity with a capsule, controller and CharacterMotor3D
world.add(worker, NavAgent3D, { drive: true, footOffset: 0.21 });
setDestination3D(world, worker, [8, 4, 1]);
const nav = app.get(Navigation3D);
const state = nav.inspect(worker);
```

Use `nav.locate(endpoint)` or `nav.route({ from, to, partial: true })` for a bounded nearest-surface query. Check the result status. A partial corridor ends at reachable ground. When walking, the agent selects the closest compatible floor and keeps the requested XZ coordinates wherever the foot can stand on that floor. This lets it stop accurately on slopes. The agent reports arrival only on reaching its destination.

The scheduler defaults to eight starts and 256 expansions per step with one active frontier of 1,024 search states. A polygon can have up to four arrival states at tile boundaries. The room reserves at most `8 × (14 + 11 × frontier)` bytes for pending work, capped at four states per graph node. Snapshots include the used records and the current heap. Each step updates the previous heap and the states visited in that step. A capacity result names the exhausted resource.

A 126,989-polygon valley needed up to 76,150 states for a connected route in a set of 532 walks. With `{ frontier: 81920, expansions: 512, suffix: 18432 }` the longest search took 148 steps. The largest retained suffix had 529 entries per agent. Increasing `frontier` only raises the number of retained states. The limits on synchronous inspection work, per-step expansions and room-wide suffix slots remain 65,535 each. An oversized route reports the full `suffixRequired` even when that number exceeds the pool limit.

With `drive` off, read the requested XZ velocity. With it on, the motor applies steering and the next update observes the solved velocity. Freezing the motor pauses stall and yielding timers. `nav.inspect(worker).solved` reports the current motor’s relative XZ velocity or `null` without a matching claim. The inspected floor is `-1` when the foot cannot be located. An invalid destination alone leaves the foot's floor available.

For a walking agent, `remaining` records the distance to the current waypoint at the last accepted advance. A cumulative reduction of more than 0.1 mm resets `stalled`. Moving back and forth over the same ground consumes the stall budget. Within one body radius of a bend, an agent that stops making progress can turn directly toward the next waypoint when the current walk has a clear segment to it. The same radius limits recovery across thin walkable faces after a sideways step.

When `status` becomes `traversing`, the agent reserves the link and hands control to the named action. Keep the returned `generation` and use `state.motor` to drive the jump or ride. Call `nav.completeLink(worker, generation, true)` after the physical controller reports support at the exit. A missed landing or explicit failure (`false`) releases the link. The longest waiting agent goes first, with ties broken by entity ID. Failed crossings and stalls share the destination's `retries` allowance (default 2). Once exhausted, the next failure reports `blocked`. A cancelled or superseded ticket cannot finish the new action. Removing the agent releases its motor claim.

Call `stopAgent3D(world, worker)` to cancel and `nav.setLink(name, false)` to close a crossing. Each edit advances `nav.revision`. A pending route or hearing search restarts only for edits to links it has already checked, including rejected links. A closed crossing on the remaining route revokes steering or traversal even while frozen.

### Continue a long route

Reserve a room-wide number of suffix entries with `navigation3DPlugin(map, { suffix: 256 })`. Set `continuation: true` on each `NavAgent3D` that needs long routes. The budget defaults to zero. Other agents, `nav.route`, `route3D` and hearing queries keep their fixed corridor limits.

The scheduler first proves a route with the usual sliced search. Each ground polygon or directed link beyond the active window costs one slot. A crossing needs room for the entrance polygon, link and landing polygon together. For example, a route of 96 ground polygons with a link at entry 32 uses 31 active entries and 66 suffix slots. Sum the peak simultaneous needs of the room's longest routes. The Arena reserves six bytes per slot plus two 16-bit counters. The map digest binds stored node indices to the original mesh.

At eight remaining entries in a 32-entry window, the agent queues a refill against the same `starts` limit. It can walk up to the verified portal while waiting. The refill keeps the overlapping walk, reruns the funnel from the solved position and releases the transferred slots. Smaller windows reserve space for both parts of a crossing. Replacing or cancelling a destination, losing the motor claim, invalidating a route or removing the agent releases the remaining slots.

Read `nav.inspect(worker).outcome` for route progress. `pending` covers a search or queued refill, `continuing` means the proven route extends beyond the window, and `complete` or `partial` describes the final window. Use `status` for motion and arrival, including `traversing` and `arrived`. A disconnected goal reports `unreachable` unless partial paths are enabled. If the suffix cannot fit in full, the agent stops with `capacity` and resource `suffix`. Compare `suffixRequired` and `suffixAvailable` at reservation time with the current retained `suffixCount` and room-wide `nav.stats.suffixAvailable`.

For a large outdoor map, measure full-distance paths and the maximum concurrent suffix demand. On a 2 km square with 220 buildings and 10,000 tree trunks, one diagonal search retained 20,886 search states and used 341 suffix slots beyond a 32-entry window. Retaining 32 such routes used 10,912 slots with `{ frontier: 32768, expansions: 512, suffix: 16384 }`. The room shares one search frontier. Raising `expansions` spends more work per step. Raising `frontier` or `suffix` increases the reserved snapshot capacity.

The scheduler locates the solved foot on the current walking segment and checks the remaining corridor with navcat's `pathCorridor.corridorIsValid`. Takten owns work order, revisions, motor claims and stored suffixes so a restored room resumes the same pending work.
