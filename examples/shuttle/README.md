# Shuttle

The upper teal deck follows a path. The lower violet deck follows a clip's extracted root motion. Both start at x = −120, travel 60 units per second and turn back at x = 120. Press Space or tap to jump with both riders. Each orange crate rides by friction alone.

Run from the repository root.

```sh
bun packages/tools/cli/src/main.ts dev examples/shuttle
bun packages/tools/cli/src/main.ts check examples/shuttle --json
bun packages/tools/cli/src/main.ts run examples/shuttle --steps 500 --seed 42 --synctest 12 --json
bun test examples/shuttle
```

In [the scene](scenes/transfer.scene), each deck names a separate driver. The path waits one step while the clip establishes its reference pose. After 121 steps, inspect `KinematicDrive2D` on both decks. Each requested and solved X should be near zero at sample 120. The [game tests](src/shuttle.test.ts) compare the two trajectories through reversal, replay the recording and restore during a stop and across an open wrap.

For the unbound controls, run the shared solver tests.

```sh
bun test packages/backends/physics2d-box2d/src/box2d.test.ts packages/backends/physics2d-rapier/src/rapier.test.ts -t "kinematic deck"
```

After 120 settling steps the level deck travels 60 units. Direct position writes move the rider and leave the crate near its starting X. With prescribed velocity or a continuous target the rider travels 60 units and the high-friction crate travels over 58. Each backend compares the target run against its own velocity control.
