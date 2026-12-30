# Reefguard

From the Takten repository root, run `bun run takten dev examples/reefguard`. Open [the scene](scenes/main.scene) with `bun run takten editor examples/reefguard`.

Clear two squid formations and defeat the reef king. Move with WASD, the arrows or a left-side drag. Hold Space or Fire to shoot at the nearest target. Tap E or Swap to switch between a four-damage pearl and a fast jet. A gamepad uses the left stick and buttons 0 and 1.

A second player can join on the same keyboard with I/J/K/L, Enter to fire and O to swap. Both divers share the pearl haul. Each has six hit points. Columns block fire in both directions. Step out from cover to shoot, then sweep across the central lane when the king swells before a volley. Release and press Fire after defeat or victory, or press R to reset.

## Speed up the jet

In [game.ts](src/game.ts), change `RAPID_INTERVAL` from 7 to 4. Start with E and hold Space. The jet now shoots every four steps, leaving a tighter trail. Compare the first pair of shots or the [scripted run](tests/route.ts) at step 102. Restore 7.

The original run moves both divers north, down the central lane and then apart. Check both portraits at 102, the pillar lane at 309 and the nine-shot fan at 500. At step 720, both landscape and portrait show the victory message and 34 pearls in `pearls.png`. Press E and stand still for 1,100 steps to reproduce a defeat with zero pearls. [Retry checks](tests/arena.test.ts) count surviving actors and shots after each reset.

## Exercise two peers

[The network test](tests/peers.test.ts) opens two instances through the same [entry](src/main.ts). It runs `hostGame` and `joinGame` over a memory transport with 50 ms latency and zero input delay. Each peer reads its own keys. The test requires an actual correction, breaks and reconnects the client, then compares health, loadout, blocked shots and pearls. A second connection loss during the next round ends in a shared defeat. The interactive entry provides local co-op.

## Reproduce the run

```sh
bun run takten check examples/reefguard
bun test examples/reefguard/tests
bun run takten screenshot examples/reefguard --script examples/reefguard/tests/visual.ts --seed 42 --size 960x540 --out-dir .scratch/reefguard
bun run takten screenshot examples/reefguard --script examples/reefguard/tests/visual.ts --seed 42 --size 390x844 --out-dir .scratch/reefguard/portrait
```

The [route](tests/route.ts) drives the [visual checkpoints](tests/visual.ts). Run `bun examples/verify-2d.ts` for original and changed project checks, recordings and rollback. See the [workload budgets](../README.md#workload-v1).

All images in [assets](assets), level data and source in this project are original and licensed under [Apache 2.0](../../LICENSE).
