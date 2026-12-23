# @takten/physics2d-rapier

Backend of `@takten/physics2d`: Rapier 0.21 as WebAssembly, in its deterministic build. It passes the contract tests. The one thing of today's contract that it refuses is a moving surface on a dynamic body. The engine's default is `@takten/physics2d-box2d`; this one is there to switch to.

```ts
export const configure = (options: AppOptions) =>
  Effect.succeed(createApp(options).use(physics2dPlugin({ backend: rapierPhysics2d() })));
```

A game chooses it by this import and nothing else. The `.wasm` file is only in the builds of games that use it. A game that imports the package without using it still gets Rapier's JavaScript. One backend can serve several Apps. `imageBytes` is the room for the state of physics in the Arena: about 2 KB per body in a pile. A snapshot contains only what of it is in use. A state that does not fit throws, and changes no component.

**A rollback costs 1.5 to 2.5 times as much as with Box2D. Choose it for its solver quality: stacks and restitution.**

## Comparison with Box2D

More about Box2D, the builtin and Planck is in the [README of the Box2D backend](../physics2d-box2d/README.md).

### Cost of a rollback

`bench/window.ts`: 200 bodies and 2 players, 60 corrections of 8 steps through the timeline of `@takten/net`, with all ground as `StaticGround2D`. The two backends ran in turns, each scene in a process of its own, 3 rounds, on an M5 Pro that was busy with other work (load 10 to 16). Each time is the median of the three medians, with their range. The memory of 40 steps is calculated: 40 times that of one copy at the end of the run, with the eighth that it has to grow.

| Scene                                    | Rapier, 8 steps     | Box2D, 8 steps      | Ratio | Rapier, 40 steps | Box2D, 40 steps |
| ---------------------------------------- | ------------------- | ------------------- | ----- | ---------------- | --------------- |
| One pile, all awake                      | 4.69 ms (4.59–4.92) | 2.56 ms (2.52–2.65) | 1.8   | 31.2 MB          | 27.6 MB         |
| 256x256 cave, all loaded                 | 4.44 ms (4.17–4.49) | 1.80 ms (1.71–1.86) | 2.5   | 38.0 MB          | 30.8 MB         |
| 256x256 cave, weightless, never asleep   | 4.51 ms (4.48–5.17) | 2.07 ms (2.07–2.31) | 2.2   | 31.4 MB          | 26.8 MB         |
| 1000x1000 cave, all loaded               | 6.10 ms (5.91–7.30) | 4.00 ms (3.99–4.53) | 1.5   | 39.2 MB          | 33.9 MB         |
| 1000x1000 cave, weightless, never asleep | 6.35 ms (5.99–6.89) | 3.71 ms (3.57–3.75) | 1.7   | 33.7 MB          | 28.2 MB         |
| 1000x1000 cave, chunks near the bodies   | 8.18 ms (7.43–8.32) | 4.33 ms (4.22–4.34) | 1.9   | 39.2 MB          | 33.8 MB         |
| 256x256 cave, a shape per tile           | 5.42 ms (4.76–5.44) | 2.61 ms (2.42–2.64) | 2.1   | 40.9 MB          | 58.5 MB         |

The engine's goal is a median below 4 ms. Rapier is the second backend and does not have to meet it: **it misses it in every scene.** The slowest single corrections took 11 to 40 ms with Rapier and 5 to 56 ms with Box2D.

The goal for 40 steps is 64 MB. Both meet it. Box2D needs the most in the last scene, the worst case: a tile layer merges what it can. There its state has 1.09 MB instead of 0.48 MB, because each shape near a body is copied into it; Rapier makes outlines of them and needs 0.63 MB instead of 0.56 MB. The memory of the WASM instance comes on top: 4.1 to 4.9 MB with Rapier.

In the scenes with 1000x1000 cells and all chunks loaded, about 2.2 ms of a correction are the test game, which asks for each of 1024 chunks in every step whether it is loaded, and 0.3 ms the table of chunks. Both backends pay that.

### Quality

`bench/quality.ts`, the scenes of the Box2D package, 32 px per metre and 4 substeps:

|                                            | Rapier   | Box2D    |
| ------------------------------------------ | -------- | -------- |
| Stack of 20, lean after 20 s               | 0.00 px  | 0.68 px  |
| Ball with restitution 1, height after 30 s | 102 %    | 71 %     |
| Box at 200 px/s over separate tiles, loses | 0.0 px/s | 0.3 px/s |
| Box on one that is 100x lighter, sinks     | 4.3 px   | 4.3 px   |
| Chain of 30 with a heavy ball, worst gap   | 7.7 px   | 3.2 px   |
| WebAssembly file, brotli                   | 681 KB   | 100 KB   |

The file has 2.4 MB without compression, which is what a WeChat build contains. A Douyin build contains it compressed.

## Limits

- `SurfaceVelocity2D` on a dynamic body throws. On other bodies it drags only along sides within about 6 degrees of its direction, and is not exact for a turning polygon.
- **Two fast bodies can miss each other** if their ways cross within one step. `bullet` covers a fast body against a slow one. Every dynamic body is swept against static colliders.
- **A contact begins a little early**: when less than 0.02 m are between two colliders, which is 2 units with the default `unitsPerMeter`. Rapier needs that distance to stop fast bodies, and the event comes with it.
- `JointBreak2D` and `Joint2D.force` are the strongest of a step only while the world has a joint that can break. Otherwise they are those of the last substep. A world with one runs each substep as a step of its own.
- The end of a contact with a sensor that was destroyed has no point and no normal.
- A body that is farther from its ground than 512 times the usual reach in one step throws an error with the entity, the distance and the speed.
- Numbers are 32-bit inside Rapier.
- **A body that ends up wholly inside of solid ground falls out of it**, also inside of a static box or polygon: those are outlines here. Box2D holds a body over which ground is put. Ground that only reaches into a body pushes it out with both.
- **What slides from a one-way shape onto a solid one at the same height can catch on its side**, which is open to what comes from below the one-way shape. Box2D has no such seam.
- **A fast body can still get into sloped ground.** Of 4320 bodies that fell on random slopes and corners 4 did; with Box2D none.
- Static ground whose owner is moved up can lose what stands on it: from 0.01 m per step if it is one-way, from about 0.03 m if not. Platforms that carry bodies need colliders on entities.

## How it works

- **The whole state is in the Arena after every step**: the serialized world, a table of the ground in it, and what the backend remembers per slot. When the Arena was replaced, the next step loads it. So the netcode, save games and the state hash need to know nothing about Rapier.
- **A step that fails changes no component.** Components are written only after the last attempt.
- **A step can be repeated from the same state**: with a wider reach if a body left the ground that was placed for it, with other continuous collision if one passed through static ground, and with more bodies awake if something moving reached a sleeping one. In the stress run of 72,000 busy steps there were 7794 extra attempts, in 200,000 quiet ones 176.
- **Static ground (`StaticGround2D`) is not in the state, only what is near bodies.** `terrain.ts` turns the loaded chunks into outlines, in blocks of 64 units, when a body comes near. The state has a table of 40 bytes for each part that is in the simulated world, so a restore knows what is there and puts right what changed.
- **Sides where solids meet are left out**, so nothing catches on seams: between shapes, chunks, owners, and between static ground and static colliders with the same layer and mask. A line of a `chain` hides others only if it is closed around a solid; the walls of a room stay.
- **Each outline goes on a little around its corners** (`corners.ts`), also where the next side belongs to another block, tag, chunk or static collider. Lines in Rapier are solid from one side only, and a ball that comes to the free end of one falls through.
- **Sensors meet static ground in our own code** (`groundOverlaps.ts`, with what `@takten/physics2d` finds for both backends), because Rapier only has its outlines. The pairs of the last step are in the state.
- **Three things are ours and not Rapier's.** Restitution (`bounces.ts`), because Rapier's makes a box spin when it lands flat. Sleep (`resting.ts`), because Rapier sleeps and wakes only whole islands. Who is swept in a step (`sweeps.ts`), because Rapier skips pairs in which both are.
- **Rapier's own JavaScript classes are not used**, only the generated glue. `World.restoreSnapshot` loses memory ([#990](https://github.com/dimforge/rapier/issues/990)). The glue belongs to one instance, so a page has one.
- Import `@takten/platform/wasmTextDecoder` before the generated bindings for hosts such as WeChat that lack `TextDecoder`.
- The version is pinned. `jointRecords.ts` reads the loads of joints from serialized bytes; another version of Rapier throws there instead of reading something wrong.

## Tests

Besides the contract tests there are tests for rollback into another instance (`snapshot.test.ts`), tunnelling, real builds (`build.test.ts`), and a run that adds, changes and removes everything at random, static ground too, in two Apps with different pasts (`histories.test.ts`). `ground.test.ts` has what the shared tests of static ground leave open. Of the builds, the one for the web runs in a browser without a window, those for WeChat and Douyin in fake hosts without `TextDecoder` that take WASM only from a file. All end in the same state as a run in the test's own process.

Results of the benches, all on one Mac with an ARM processor:

- `stress.ts`: 6 busy runs of 12,000 steps and 10 quiet ones of 20,000, with kicks and a rollback every 101 steps. No crash, no different state after a rollback, and in the quiet runs no body in rock. The WASM memory ended at 1.2 to 4.5 MB, also with 1394 repeated attempts.
- `leak.ts`: 20,000 restores, the WASM memory stays at 3.3 MB.
- `runtimes.ts`: the same state hashes in Bun with and without JIT, Node 26 with and without its optimizing compiler, Chrome and WebKit, also after a restore into another instance.

**Not tested:** Safari itself, x86 processors, phones, real WeChat and Douyin.

## Benchmarks

```bash
cd packages/backends/physics2d-rapier
bun bench/window.ts 5             # cost of a rollback, Rapier and Box2D in turns
bun bench/quality.ts              # stacks, joints, seams, bouncing
bun bench/stress.ts busy 1 12000  # or quiet
bun bench/leak.ts
bun bench/runtimes.ts
```
