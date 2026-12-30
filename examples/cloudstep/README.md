# Cloudstep

From the Takten repository root, run `bun run takten dev examples/cloudstep`. Open [the scene](scenes/main.scene) with `bun run takten editor examples/cloudstep`.

Reach the gate above the clouds. Move with A/D, the arrow keys or a left-side drag. Hold Space or Jump for a high leap. Release early for a short hop. Press J or Slash while facing the hornet. On a controller use the left stick, button 0 to jump and button 2 to strike.

1. Run up the slope. Jump just after leaving the crest. The [courier](scenes/main.scene) has six steps of grace. Land on the narrow wooden deck, which allows travel from below.
2. Press jump again just before touching down. The motor remembers the press for seven steps. Hold it across the landing to reach the flag.
3. Slash as you approach the hornet. Its sting and falls return you to the flag. Jump onto the lift, ride it up, then jump right to the gate. Jump again to replay or press R for a full restart.

## Lower the lift

In [game.ts](src/game.ts), change `LIFT_TOP` from 54 to 70. Positive Y points down. The motor target moves 16 world pixels lower at each point in its cycle. The deck follows through `KinematicDrive2D`. Wait for the high point before leaving it. Compare `lift.png` at step 240 against the original and restore 54.

The original [crossing test](tests/crossing.test.ts) jumps at steps 90, 130, 202 and 261. It restores step 121, repeats the buffered landing at 129 and checks the hash. The lift carries the idle courier at 238. A second test misses the strike and retries from the flag across three runs. The recordings check for an open gate and zero falls at step 342, or one fall before the checkpoint after 160 steps without jumping.

Check the slope, landing and lift in portrait. The camera snaps to whole pixels and keeps at least 132 world units visible across the route. At 390 × 844 the courier runs one quarter of the way across the screen until the camera reaches a level boundary. A mirrored sky and a foreground cloud bank fill the extra height.

## Reproduce the run

```sh
bun run takten check examples/cloudstep
bun test examples/cloudstep/tests
bun run takten screenshot examples/cloudstep --script examples/cloudstep/tests/visual.ts --seed 42 --size 960x540 --out-dir .scratch/cloudstep
bun run takten screenshot examples/cloudstep --script examples/cloudstep/tests/visual.ts --seed 42 --size 390x844 --out-dir .scratch/cloudstep/portrait
```

The [route](tests/route.ts) drives the [visual checkpoints](tests/visual.ts). Run `bun examples/verify-2d.ts` for original and changed project checks, recordings and rollback. See the [workload budgets](../README.md#workload-v1).

All images in [assets](assets), level data and source in this project are original and licensed under [Apache 2.0](../../LICENSE).
