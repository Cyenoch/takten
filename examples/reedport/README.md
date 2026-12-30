# Reedport

From the Takten repository root, run `bun run takten dev examples/reedport`. Open [the scene](scenes/main.scene) with `bun run takten editor examples/reedport`.

Deliver 240 crates before the fleet leaves. The first accepted construction order starts a 30-second season. Use the buttons or Q to change the selected crossing, B to build or dismantle it, P to open the port and R to restart. On a gamepad use buttons 2, 0, 3 and 9 respectively.

1. Build the south bridge for 20 wood. Select North and dismantle the original bridge for 14 wood. The yellow markers show the selected span. With both crossings gone, workers wait until you restore a route.
2. Spend 32 wood to open the port. A delivery to the east bank earns wood before expansion. After expansion, workers carry crates to the new warehouse. You also earn one wood per second.
3. Press Save while the workers cross the river. Restart, then press Load. The crossing, selected bank, clock and workers return. Switch between English and Simplified Chinese using the language button. Missing the sailing ends the season.

## Change the price

Raise `BRIDGE_COST` in [game.ts](src/game.ts) from 20 to 24. The button shows the new price. After construction and demolition, the original 38 wood leaves 28. An immediate port order now fails. Wait for trade or four income ticks and order again. Return the cost to 20 before reproducing the original victory.

[The map](assets/delta.tilemap.json) ends at column 31. A port adds 35 cells in columns 32–38. `TileNavigation` updates the finite grid from 29 to 36 columns. In the tutorial all 120 workers are still outbound when the port opens. Later expansions redirect only outbound shipments. Returning workers finish the trip home before taking another load. Bridge changes leave their destinations intact. The [save and routing test](tests/port.test.ts) reopens the stored data in a fresh game, compares 120 successive hashes and checks the final delivery. The [save controls](src/hud.ts) use a versioned World snapshot for the same build. [Translations](locales) load through the generated message catalog.

## Check a rejected order

At step 470 the sample has 7 wood and 116 crates. Press B for one step and release for 29, five times. A bridge costs 20 wood, so all five requests fail. At step 620 the fleet is still waiting with 120 crates. The reference run supplies 240 crates by step 1,250. For a loss, build only the south bridge and let the 1,800-step timer expire.

## Reproduce the run

```sh
bun run takten check examples/reedport
bun test examples/reedport/tests
bun run takten screenshot examples/reedport --script examples/reedport/tests/visual.ts --seed 42 --size 960x540 --out-dir .scratch/reedport
bun run takten screenshot examples/reedport --script examples/reedport/tests/visual.ts --seed 42 --size 390x844 --out-dir .scratch/reedport/portrait
```

The [route](tests/route.ts) drives the [visual checkpoints](tests/visual.ts). Run `bun examples/verify-2d.ts` for original and changed project checks, recordings and rollback. See the [workload budgets](../README.md#workload-v1).

All images in [assets](assets), level data and source in this project are original and licensed under [Apache 2.0](../../LICENSE).
