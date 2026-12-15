/**
 * Size of a snapshot, and the time to go back 8 steps and simulate them again with a snapshot after each one.
 *
 *     bun packages/backends/physics2d-box2d/bench/rollback.ts
 */
import type { Engine, Simulation } from "./engine";
import { ENGINES } from "./engines";
import { addCave, makeCave, median, milliseconds, pile, random } from "./scenes";

const small = makeCave(256);
const large = makeCave(1000);
const SCENES: Record<string, (engine: Engine) => Simulation> = {
  "200 bodies": (engine) => pile(engine, 200, { maxEntities: 512 }),
  "256x256 cave as boxes": (engine) => addCave(engine, small),
  "1000x1000 cave as boxes": (engine) => addCave(engine, large),
};

function rollBack(simulation: Simulation, snapshot: Uint8Array): void {
  simulation.restore(snapshot);
  for (let step = 0; step < 8; step++) {
    const next = random(step);
    for (let k = 0; k < 10; k++) {
      const body = Math.floor(next() * 200);
      simulation.setVelocity(body, next() * 200 - 100, next() * 200 - 100);
    }
    simulation.step();
    simulation.read();
    simulation.snapshot();
  }
}

for (const [scene, build] of Object.entries(SCENES)) {
  console.log(scene);
  for (const [name, engine] of Object.entries(ENGINES)) {
    let bytes = 0;
    const times = Array.from({ length: 5 }, () => {
      const simulation = build(engine);
      for (let i = 0; i < 120; i++) simulation.step();
      const snapshot = simulation.snapshot();
      bytes = snapshot.length;
      const runs = Array.from({ length: 8 }, () =>
        milliseconds(() => rollBack(simulation, snapshot)),
      );
      return median(runs);
    });
    const size = `${(bytes / 1e6).toFixed(2)} MB`;
    console.log(`  ${name.padEnd(10)} ${median(times).toFixed(1)} ms, snapshot ${size}`);
  }
}
