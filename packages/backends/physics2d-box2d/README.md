# @takten/physics2d-box2d

Backend of `@takten/physics2d`: Box2D 3.2 as WebAssembly. It has everything of the contract and passes its tests. It is the default backend of the engine and its samples.

```ts
physics2dPlugin({ backend: box2dPhysics2d() });
```

Each App needs a backend of its own.

**`imageBytes` is the room for the state of physics in the Arena. A snapshot contains only what of it is in use.** The default is 256 KiB and 2.5 KiB per `maxEntities` of the App, without an upper limit, so that a scene that fits in `maxEntities` runs without options. The most an entity took was 2.3 KB: a body in a pile or on static ground. A static collider takes about 0.7 KB, a body or a joint in a row of joints 0.9 KB. A pile that is many rows deep takes more, up to 3.5 KB per body for 4,000 bodies in one; set `imageBytes` there. A state that does not fit throws an error that names `imageBytes`, and changes no component.

The room costs memory once, in the Arena. An App with only transforms and physics, with a floor and 100 boxes of 16 px that fell on it in five rows:

| `maxEntities`     | Arena, builtin | Arena, Box2D | Snapshot, builtin | Snapshot, Box2D | 40 steps, builtin | 40 steps, Box2D |
| ----------------- | -------------- | ------------ | ----------------- | --------------- | ----------------- | --------------- |
| 128               | 0.53 MB        | 0.89 MB      | 0.36 MB           | 0.32 MB         | 16.4 MB           | 14.4 MB         |
| 256               | 0.58 MB        | 1.27 MB      | 0.42 MB           | 0.37 MB         | 18.7 MB           | 16.7 MB         |
| 512               | 0.69 MB        | 2.02 MB      | 0.36 MB           | 0.31 MB         | 16.3 MB           | 14.1 MB         |
| 1024              | 0.90 MB        | 3.53 MB      | 0.37 MB           | 0.32 MB         | 16.8 MB           | 14.2 MB         |
| 4096, the default | 2.15 MB        | 12.60 MB     | 0.44 MB           | 0.33 MB         | 19.8 MB           | 15.0 MB         |

The 40 steps are the memory of a filled `SnapshotRing`, with the eighth that each copy has to grow. With 256 entities the 101 in use are more than three eighths, so the snapshot has the rows of all. A game that is short of memory makes the Arena smaller with a `maxEntities` that fits it, or with an `imageBytes` of its own: run its fullest scene with a small one, and the error says how many bytes it needed.

Queries, forces, the character controller, casts, areas and the table of static ground are the shared code of `@takten/physics2d`. Only the step is Box2D's.

## What it does differently

- **Bouncing loses a little.** Between two bounces a body loses its gravity times one substep of speed. A ball with restitution 1, dropped from 192 px, reaches 71 % of that after 30 s with 4 substeps, 85 % with 8 and 92 % with 16. With restitution 1.005 and 4 substeps it is 92 %, with 1.01 it is 116 %. A game that needs an exact height has to set the speed itself.
- **A box that bounces high wanders sideways.** It lands on two corners, and Box2D solves them one after the other, which leaves a small push to one side. Dropped flat from 190 px with restitution 0.8, a box of 32 px ends up to 20 px beside where it fell; with restitution 0.2 it is 2 px, with 0 it is 0.2 px. 8 substeps make it 8 px instead of 20. Circles do not do it. Plain Box2D gives the same 20.4 px with the 8 restitution iterations that we set, and 145 px with its own 2.
- **A box keeps about 5 % of its speed at restitution 0,** from the same two corners. A game seen from above, without gravity, shows it as a slow drift away from the wall. A box of 16 px that hits a wall flat at 200 px/s leaves it at up to 11.3 px/s with 100 units per metre and at up to 6.6 px/s with 32. Circles stay at the wall. Plain Box2D does the same. Damping (`linearDamping`) or a velocity that the game sets each step hides it.
- **A heavy body can crush a light one through a thin wall.** Rooms with walls of 16 px, and in each 36 bodies about 12 px wide, 20 % of them 50 times as dense, 8 of them kicked every 6 steps: at up to 12,500 px/s 9 of 1,080 bodies got out, at up to 2,500 px/s none. But there 12 had their centre more than 1 px inside a wall for a moment. With the same density for all, none got out or in at up to 12,500 px/s. Walls that are colliders of entities are no better (15 of 1,080). Make walls thicker where such speeds and masses meet.
- **A fast box that lands tilted can sink in for a moment.** At 500 px/s 5 of 120 landings on separate tiles went more than 1 px deep, the deepest 1.6 px, for at most 2 steps. The rule for the seams below lets them.
- **Edges shorter than 1.01 times 5 mm are refused,** of chains and segments, in static ground and on entities: 0.505 px with 100 units per metre, 0.16 px with 32. The error names the entity, or the chunk and the shape.
- **Two fast bodies can miss each other** if their ways cross within one step: Box2D sweeps a body only against where others end the step. `bullet` covers a fast body against a slow one.
- **A row of joints can spin away on its own.** The step then throws an error with the entity, and changes no component. Plain Box2D 3.2 does the same: the scene in the test "a row of joints that Box2D lets spin away" spins a body at 2e7 rad/s in step 13 there as well. In random rows of 4 to 11 bodies about 14 px wide, joined by all kinds of joints with and without springs, without motors, gravity 600 px/s²: with limits on 40 % of the joints 4 of 60 rows ended so, 2 of them with anchors at most 20 px from the middle between the bodies, and 2 more spun beyond 1e5 radians without an error. Without limits it was 12 of 400, all with anchors up to 50 px away and none up to 20 px. The builtin ran all of them for 600 steps. Keep anchors on or near the bodies, and give springs damping.
- **The spring of a revolute joint** pulls to the nearest full turn. Limits beyond half a turn work.
- `Physics2DSettings.unitsPerMeter` cannot change while there are bodies. It can in the step that removes the last one.
- Numbers are 32-bit inside Box2D.

Two things are corrected that plain Box2D gets wrong with tiles:

- **What slides over separate tiles does not run into the side of the next one.** `native/surfaces.h` ignores a static polygon or edge of a chain that lies entirely below a face on which the body really rests. Without it a box at 400 px/s drops to 132 px/s where two closed chains meet.
- **A fast body that a step left just before a surface lands on it.** Box2D reuses "no contact" for small moves, and its sweep ignores gaps that small, so at 500 px/s 20 of 120 boxes sank in by up to 7.5 px. `native/wrapper.c` has such pairs looked at again.

## The WebAssembly file

`box2d.wasm` is checked in, so nobody needs a compiler to run a game. It uses no SIMD and no instruction newer than the first version of WebAssembly. After a change of `native/`, build it with zig 0.17.1:

```bash
bun packages/backends/physics2d-box2d/native/build.ts          # writes box2d.wasm
bun packages/backends/physics2d-box2d/native/build.ts --check  # fails if box2d.wasm is not what it builds
```

The script downloads a fixed commit of Box2D and checks its SHA-256. No upstream source is in the repository and none is changed; `native/watched_joints.c` includes `joint.c` with the solver calls sent through our code, to see the strongest force of a step and not only that of the last substep. The licenses are in `THIRD_PARTY_NOTICES.md`.

## State

After every step the whole simulated world is written into the raw resource `Box2DImage`, which has the length of the state. When the Arena was replaced, the next step first loads the image into the instance. So the netcode, save games and the state hash need to know nothing about Box2D.

- **Static ground is not in the image.** The shapes of all loaded chunks are in a tree outside the simulated world, which gets copies of those near dynamic bodies. The image grows with the bodies, not with the map. Which chunks are loaded is in the Arena, in a table that belongs to `@takten/physics2d`.
- **An image has to have the same bytes on every machine that computed the same steps.** It had in the scenes and runtimes listed below. Box2D writes heap data by value and the pointers for user data as NULL, so there are no addresses in it. Three things depended on what a machine did before and are made equal: a usage statistic, the room in the trees, and memory that Box2D leaves uninitialized (`native/zeroed.h`).
- **A body cannot miss a tile of a loaded chunk because it was not copied.** (It can still be crushed through one, see above.) The copies cover the box of the body, swept by its velocity, plus a margin, all computed from the state alone. A hit or a joint can still make a body faster within a step. So after each step every awake body is compared with its area. If one is outside, the step is thrown away and repeated from the same state and the same components with twice the reach. After 10 attempts it throws an error with the entity, its speed and how far it got. Chunks that the game has not loaded do not exist for physics.
- **Repeated steps are rare in play.** 1554 steps of a game with moving, firing and digging repeated none. A stress run with as many steps, teleports and kicks needed 345 extra attempts. No body was outside its area after a step.
- **A step that fails changes no component**, and the next one starts from the last state that was saved. Positions and velocities that are not finite are refused with the entity, before the step and after it.

`src/snapshot.test.ts` restores into a new App with a new instance that has another history, plays with two players over a bad network, and wakes a sleeping pile in an instance whose memory has to grow for it. `src/tunnelling.test.ts` has the stress run, bodies that are hit or pulled towards a wall, and the comparison of streamed chunks with all of them loaded.

The test game takes a backend: `src/testing/snapshotTests.ts` has the tests that any backend with its state in the Arena can run, and `src/testing/box2dCave.ts` connects this one.

### Cost of a rollback window

Measured with `bench/window.ts` on an M5 Pro that was busy with other work (load 11): 200 bodies and 2 players, 60 corrections of 8 steps through the timeline of `@takten/net`, each scene in a process of its own. `maxEntities` is 512. Of a snapshot 0.21 MB (0.23 MB with room for 1024 chunks) are not the image, nearly all of it components of `@takten/physics2d`.

The columns for 40 steps and for `maxPrediction` 30 are calculated: the number of copies times the memory of one at the end of the run, with its eighth of room. The memory of the WASM instance comes on top. The times are the range of the medians of three runs, and the slowest of all their corrections.

| Scene                                      | Image   | Snapshot | 40 steps | `maxPrediction` 30, with checkpoints | Copied per step | 8 steps, medians (slowest) | WASM memory |
| ------------------------------------------ | ------- | -------- | -------- | ------------------------------------ | --------------- | -------------------------- | ----------- |
| One pile, all awake                        | 0.42 MB | 0.61 MB  | 27.6 MB  | 27.0 MB                              | 1.4 MB          | 2.5–2.7 ms (4.1)           | 5.44 MB     |
| 256x256 cave, all loaded                   | 0.48 MB | 0.69 MB  | 30.8 MB  | 30.1 MB                              | 1.6 MB          | 1.6–1.8 ms (8.2)           | 7.21 MB     |
| Same, weightless, never asleep             | 0.39 MB | 0.59 MB  | 26.8 MB  | 26.1 MB                              | 1.4 MB          | 1.8–2.0 ms (5.9)           | 6.82 MB     |
| 1000x1000 cave, all loaded                 | 0.53 MB | 0.75 MB  | 33.9 MB  | 33.0 MB                              | 1.8 MB          | 3.4–3.8 ms (51.8)          | 34.34 MB    |
| Same, weightless, never asleep             | 0.40 MB | 0.63 MB  | 28.2 MB  | 27.5 MB                              | 1.4 MB          | 3.5–4.2 ms (49.4)          | 34.01 MB    |
| 1000x1000 cave, 517 chunks near the bodies | 0.53 MB | 0.75 MB  | 33.8 MB  | 33.0 MB                              | 1.8 MB          | 3.8–4.1 ms (29.8)          | 23.59 MB    |

"Copied per step" is calculated: the image twice and the snapshot once. In the last three scenes the test game asks for each of the 1024 chunks in every step whether it is loaded, which is about 1.6 ms of a correction.

### The first steps

**A level that is loaded in one step costs time in that step**: about 1 µs per shape, 55 ms for the 1024 chunks with 54,753 boxes. A correction that goes back to before that step loads all of it again; those are the slowest ones of the large caves in the table. Load a large level before the match starts, or a few chunks per step.

Compiling costs little. The first step of a process takes 7 to 13 ms longer than with warm code in Node, and 8 to 15 ms in Bun. Steps on a small scene while the game loads take that away, but cost 12 to 30 ms themselves. Corrections were no faster after up to 480 such steps, so there is no warm-up.

## Comparison

### As games use them

`bench/speed.ts` and `bench/quality.ts`, both backends through the ECS with the same components, events and transforms. M5 Pro at a load of 15 to 28, median of 3 rounds (range):

| Milliseconds                                         | Builtin          | Box2D            |
| ---------------------------------------------------- | ---------------- | ---------------- |
| Pile of 200 awake, step                              | 0.44 (0.35–0.58) | 0.35 (0.29–0.42) |
| Pile of 1000 awake, step                             | 2.46 (2.15–3.23) | 1.47 (1.28–1.81) |
| 200 bodies and 54,753 static boxes as entities, step | 18.1 (16.1–20.4) | 24.5 (21.0–28.4) |
| 1000 raycasts in it, in one batch                    | 4.9 (4.0–5.5)    | 4.9 (4.0–5.2)    |
| Replace one chunk of it and step                     | 19.3 (16.2–21.4) | 24.7 (21.6–28.2) |

Tiles as entities cost both backends time in every step. Static ground costs Box2D none: see `StaticGround2D`.

### Earlier, without the ECS

This is a record: the adapters for Rapier 0.21.0 (deterministic build) and Planck 1.5.1 are gone, and so is the one for Box2D without the ECS. The Box2D columns are from before the repeated steps and the smaller margin. Busy machine, so compare within a row only.

Speed is the median of 7 rounds (range), at a load of 22 at the start and 51 at the end.

**The builtin ran inside the ECS here, the others did not.** So its rows are no measure of how much faster a game gets. All tiles were in the simulated world, without the copies described above.

| Milliseconds                                   | Builtin          | Rapier           | Box2D            | Planck           |
| ---------------------------------------------- | ---------------- | ---------------- | ---------------- | ---------------- |
| Pile of 200 awake, step                        | 0.52 (0.38–0.54) | 0.34 (0.32–0.54) | 0.17 (0.15–0.18) | 1.94 (1.56–2.95) |
| Pile of 1000 awake, step                       | 2.84 (2.69–3.32) | 2.15 (2.02–2.95) | 0.86 (0.80–0.93) | 39.2 (19.8–50.1) |
| 1000x1000 cave as boxes, 200 bodies, step      | 22.3 (20.4–24.6) | 5.99 (5.19–8.23) | 0.10 (0.10–0.12) | 0.35 (0.21–0.55) |
| Same cave as chains, step                      | does not fit     | 0.89 (0.70–1.66) | 0.12 (0.11–0.13) | 0.51 (0.41–0.63) |
| 1000 raycasts in the cave (builtin: one batch) | 6.51 (5.74–8.87) | 1.04 (0.95–1.25) | 0.60 (0.54–0.92) | 3.50 (2.86–3.75) |
| Replace one chunk and step                     | 27.3 (21.7–30.3) | 6.80 (5.93–9.72) | 0.26 (0.20–0.56) | 11.5 (8.5–14.1)  |
| Pile of 200, JIT off, step (3 rounds)          | 14.5 (13.5–47.9) | 11.1 (9.5–13.2)  | 5.55 (5.40–6.49) | 54.1 (51.4–54.6) |

Going back 8 steps and saving each again, with the size of one snapshot. Two runs at different loads, because the times varied a lot:

| Scene                   | Builtin                | Rapier                | Box2D                |
| ----------------------- | ---------------------- | --------------------- | -------------------- |
| 200 bodies              | 9.4 / 7.4 ms, 1.1 MB   | 8.5 / 15.2 ms, 0.4 MB | 3.5 / 2.2 ms, 0.4 MB |
| 256x256 cave as boxes   | 23.1 / 37.7 ms, 3.1 MB | 8.8 / 37.8 ms, 0.9 MB | 3.7 / 7.5 ms, 1.7 MB |
| 1000x1000 cave as boxes | 333 / 568 ms, 31.6 MB  | 203 / 301 ms, 12.4 MB | 51 / 93 ms, 23.5 MB  |

| Quality, 32 px per metre, 4 sub-steps      | Builtin | Rapier                  | Box2D                                    | Planck    |
| ------------------------------------------ | ------- | ----------------------- | ---------------------------------------- | --------- |
| Box at 200 px/s over separate tile boxes   | no loss | stops                   | stops; loses 0.3 px/s with our seam rule | stops     |
| Same over joined chunks                    | –       | no loss (joined voxels) | no loss (chains with ghost points)       | –         |
| Stack of 20, lean after 20 s               | 0.00 px | 0.00 px                 | 0.68 px                                  | falls     |
| Chain of 30 with a heavy ball, worst gap   | 2.7 px  | 7.7 px                  | 3.2 px                                   | breaks    |
| Box on one that is 100x lighter, sinks     | 0.5 px  | 4.3 px                  | 4.3 px                                   | falls off |
| Ball with restitution 1, height after 30 s | 102 %   | 102 %                   | 71 %                                     | 104 %     |
| Added to a game, brotli                    | 24 KB   | 693 KB                  | 94 KB plus the JavaScript around it      | 37 KB     |

### Same results in other runtimes

`bench/hashes.ts` prints a hash over all poses and velocities. Both backends gave the same hashes in Bun 1.4.5 and Node 26.14.0 on one Mac with an ARM processor.

`src/testing/deviceScene.ts` runs 100 bodies in a cave with joints, digging and chunk loading. Its state hashes cover the Box2D image and the World layout. Moving the slide record to the entity's internal `CharacterSlide2D` component changed the reference hashes on 2026-12-23. Bun 1.5.0 produced the same four values with and without JIT. The 2026-12-03 checks on Node 26.14.0, Chromium 158 and macOS 27.2.1 WebKit used the earlier layout.

Not tested: the Safari app itself, x86 processors, phones, WeChat and Douyin.

## Benchmarks

```bash
cd packages/backends/physics2d-box2d
bun bench/speed.ts      # milliseconds per step and query, builtin and Box2D
bun bench/rollback.ts   # going back 8 steps, builtin and Box2D
bun bench/quality.ts    # seams, stacks, joints, bouncing
bun bench/hashes.ts     # the same results in other runtimes; its header says how to run it in Node
bun bench/window.ts     # cost of a rollback window, this backend only
bun bench/topDown.ts    # 800 / 2048 top-down movers + 4096 spatial circle queries
```
