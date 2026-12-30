# `@takten/path`

Bezier paths, and entities that follow them at constant speed.

```ts
const app =
  yield *
  buildApp(
    createApp()
      .use(assetsPlugin)
      .use(transformPlugin)
      .use(pathPlugin({ files: platform })), // `files` is only needed for JSON files
  );

const paths = app.get(Paths);
const patrol = paths.define({
  closed: true,
  points: [
    { x: 0, y: 0, out: { x: 60, y: 0 } },
    { x: 200, y: 100, in: { x: 0, y: -60 } },
    { x: 0, y: 100 },
  ],
});

const guard = app.world.spawn();
addTransform(app.world, guard);
followPath(app, guard, patrol, { speed: 80, loop: PATH_LOOP, offset: 10 });
app.onceEvent(
  PathEndReached,
  (ev) => ev.entity,
  (ev) => console.log(ev.entity, ev.atStart),
);
```

- Handles (`in`, `out`) are relative to their point. Without them a point is a corner. A JSON file has the same content as `define()`.
- **Files must be loaded before they are used in the simulation:** `const rail = paths.file("rail.path.json")`, then `yield* app.get(Assets).whenLoaded()`. A follower whose path is not loaded throws, because waiting for it would make the simulation depend on loading times. For a scene, `yield* prepareScene(app, file)` loads its paths, too; without them the switch is refused.
- Positions are the same on every machine, but only with the same version of the engine: when the curve math changes, so do the last digits, and with them the state hashes. Replays and snapshots with followers recorded before that do not match any more.
- A path never changes in normal play. For another shape in gameplay, define another path and set `PathFollow.path`. After restoring a saved World, `define()` the same paths again before the first step.
- **Hot-swapping in editors:** `paths.replacePath(path, def)` swaps a path file between two steps (even while followers use it, or before any file exists on disk) and keeps its handle. An invalid definition throws without changing the previous path. If a follower's `distance` is now beyond the new curve length:
  - On the next moving step (`speed !== 0`, `waiting === 0`), `PATH_ONCE` clamps `distance` to the new length (and emits `PathEndReached` if heading forward), `PATH_LOOP` wraps `distance` modulo the new length, and `PATH_PING_PONG` folds `distance` modulo twice the new length (flipping `backwards` if it lands on the return half).
  - Wrapping an open loop during this adjustment sets `crossedGap`. A platform bound with `pathDrive2D` moves directly to the new sample with zero velocity for that step. Closed loops and ping-pong turns remain continuous.
  - While `speed === 0` or `waiting > 0`, `distance` is kept as-is and `sampleCurve2d` clamps open paths to the end (or wraps closed paths) until movement resumes. If an open loop shrinks past a stopped follower, the change from the previous `sampleLength` sets `crossedGap` once. The platform is placed at the new end with zero velocity, holds through the remaining wait, then wraps the original distance on departure.
  - Replacing a path mid-run invalidates snapshots and replays recorded against the old shape; with the same path definition, rollback and replay remain bit-identical.
- `PathFollow` writes the local `Transform2D` in `update`. To move, turn or scale the whole path, make the follower a child (`ChildOf`) of an entity placed there.
- **Animated followers:** a clip that writes `PathFollow.distance` or `offset` runs after `update`, so the follower is placed again after `postUpdate` and is where the clip says in the same step.
- `PathFollow.distance` and `speed` may be changed at any time. A negative speed goes towards the start without turning round; the way back of a ping-pong does turn round.
- For other uses take the curve itself: `sampleCurve2d(paths.curve(patrol), distance, out)` and `closestDistanceOnCurve2d(curve, x, y)` from `@takten/math`. `curve.polyline` is enough to draw it.

## Stops

```ts
const lift = paths.define({
  points: [
    { x: 0, y: 0 },
    { x: 0, y: -200 },
    { x: 300, y: -200 },
  ],
  markers: [{ at: 1, name: "first floor", wait: 90 }],
});
followPath(app, platform, lift, { speed: 120, loop: PATH_PING_PONG, easeDistance: 20 });
app.onStepEvent(PathMarkerReached, (ev) => console.log(ev.entity, ev.name));
```

- `at` is the index of a point, so a marker stays on its point when the shape changes. `wait` is in steps. If a point has several markers, all are reported and the longest wait counts.
- A step that passes several markers reports all of them in order. The point a follower starts from is not reported. At a speed of two or more whole rounds per step, the extra rounds are left out: every marker is still reported, but not once per round.
- `easeDistance` speeds up and slows down with constant acceleration at every stop: markers with a wait, and both ends unless it loops. For 20 steps at 120 per second it is `120 * (20 / 60) / 2 = 20`. Where two stops are closer together than twice that, the follower does not reach its full speed. It always lands exactly on the stop.
- With easing, a ping-pong uses up the step in which it arrives at an end and sets off with the next one.
- In a loop on an open path, the follower is at the end for at least one step before it goes on at the start.
- `PathFollow.waiting` counts the steps that are left. Set it to 0 to go on at once.
- `paths.places(handle)` lists the points with markers and their distances, e.g. to start at one.
- `samplePoints(paths.curve(lift), 10)` gives evenly spaced points for a drawn rail: `shapes.outlines.inline({ points })`.

## Curve terrain

Add `pathTerrainPlugin` after `pathPlugin()`, `shapesPlugin()` and `physics2dPlugin(...)`. Include `pixiShapes()` for Pixi rendering. A mesh navigation backend also consumes the surface. Register path authoring with a named render layer. In the editor create **Path Terrain**, choose a profile and drag the points or tangents. The preview shows texture repeats, the fill, collision and navigation inputs. Duplicate a shared path before editing just one instance.

| File                            | Shape                | Placement                                                                                    |
| ------------------------------- | -------------------- | -------------------------------------------------------------------------------------------- |
| [Hill](fixtures/hill.path.json) | Open, left to right  | The upper edge supports characters. The fill closes below the curve at `baseY`.              |
| [Road](fixtures/road.path.json) | Open with round caps | The strip expands from 12 to 28 units along its length. Its outline is walkable ground.      |
| [Bank](fixtures/bank.path.json) | Closed               | The ring bounds a solid island and cuts a hole in the navigation mesh. Either winding works. |

Set `PathTerrain2D.path` to a loaded path handle on an entity with `Transform2D`. Translate or rotate the entity at unit scale. Set `fillTexture` and `edgeTexture` independently. The fill is anchored at local (0, 0). The strip starts at the first point and repeats every `repeat` world units, 32 by default. On an open path, moving a later point keeps the preceding strip in phase. A closed path fits the nearest whole number of repeats, at least one, so the ends meet without a seam. Road width changes along the strip. The optional `area` sets navigation cost identity and `solid` sets collision independently.

The bake reserves 0.20 units for chord error and 0.05 for vertex rounding. Crossings and degeneracies fail at the affected segment. A failed edit keeps the previous revision. Use the same path definitions when restoring a snapshot. From the repository root, run `bun packages/backends/render-pixi/pixels/run.ts procgen-curve-bank` to follow a character across the hill and replay the jump after a camera and quality change.

## Editing files

`pathKind` from `@takten/path/authoring` describes `.path.json` files to `@takten/commands`. An edit the game could not load is refused, with the place in the file.

```ts
const file = "rail.path.json";
const data = new Map([[file, parseData(pathKind, text, file)]]);
const session = new EditSession({ registry, documents, kinds: [pathKind], data });
session.run("data.set", { file, path: ["points", "1", "y"], value: 40 }, "user:ann");
pathKind.serialize(session.data.get(file)); // the new content
```

`@takten/path/edit` has the operations of a path tool. Each returns a new definition and keeps markers on their points. Write the result with `document.write`, and it is one undo step:

```ts
const path = session.data.get(file) as unknown as PathDef;
const { path: split, index } = splitPath(path, closestDistanceOnCurve2d(curve, mouse.x, mouse.y));
session.run("document.write", { file, document: split }, "user:ann");
```

| Function                                          | What it does                                                  |
| ------------------------------------------------- | ------------------------------------------------------------- |
| `splitPath(path, distance)`                       | Adds a point on the path without changing its shape           |
| `insertPoint(path, index, point)`                 | Adds a point anywhere, e.g. at the end while drawing          |
| `removePoint(path, index)`                        | Removes a point and its markers                               |
| `setHandle(path, index, side, handle, symmetric)` | Sets or removes a handle, and the opposite one if `symmetric` |
