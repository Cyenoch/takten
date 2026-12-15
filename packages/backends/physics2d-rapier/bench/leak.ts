/**
 * Memory of the WASM instance over 20,000 restores, each followed by a load of the world. Rapier's own `World` loses
 * 1.7 KB per restore (dimforge/rapier#990). Exits with 1 if the memory still grows after the first 1000.
 *
 *     bun packages/backends/physics2d-rapier/bench/leak.ts
 */
import { makeCave } from "../../physics2d-box2d/bench/scenes";
import { caveGame, play } from "../../physics2d-box2d/src/testing/caveGame";
import { newInstance } from "../src/testing/instances";
import { rapierCave } from "../src/testing/rapierCave";

const RESTORES = 20_000;
const SETTLED = 1000;

const cave = makeCave(256);
const { app, ...game } = caveGame({
  backend: rapierCave({ rapier: newInstance(), imageBytes: 1_500_000 }),
  chunks: cave.boxes,
  bodies: cave.bodies.slice(0, 100),
  gravity: 400,
});
play({ app, ...game }, 120);
const snapshot = app.world.snapshot();
const hash = app.world.stateHash();

let settled = 0;
for (let i = 0; i <= RESTORES; i++) {
  app.world.restore(snapshot);
  game.physics.reload();
  if (i % 500 === 0 && app.world.stateHash() !== hash) throw new Error(`other hash at ${i}`);
  if (i % 10 === 0) play({ app, ...game }, 1);
  const bytes = game.physics.memoryBytes();
  if (i === SETTLED) settled = bytes;
  if ([0, SETTLED, RESTORES / 2, RESTORES].includes(i))
    console.log(`${i} restores: ${bytes / 1e6} MB`);
}
if (game.physics.memoryBytes() > settled) process.exit(1);
