/**
 * 3000 steps of 200 mixed bodies, a chain of joints and changing velocities, with a rollback every 250 steps. Prints a
 * hash of all poses and velocities per engine, which has to be the same in other runtimes:
 *
 *     cd packages/backends/physics2d-box2d
 *     bun bench/hashes.ts
 *     bun build bench/hashes.ts --target=node --outfile=/tmp/hashes.mjs
 *     BOX2D_WASM=box2d.wasm node /tmp/hashes.mjs
 */
import type { Engine } from "./engine";
import { pile, random } from "./scenes";

const BODIES = 211;

export function runAndHash(engine: Engine): string {
  const simulation = pile(engine, 200, { sleep: true, maxEntities: 1024 }, 200);
  let last = simulation.addBody(
    -100,
    -150,
    { kind: "box", halfWidth: 4, halfHeight: 4 },
    { kinematic: true },
  );
  for (let i = 1; i <= 10; i++) {
    const x = -100 + i * 12;
    const link = simulation.addBody(x, -150, { kind: "box", halfWidth: 6, halfHeight: 2 });
    simulation.addRevolute(last, link, x - 6, -150);
    last = link;
  }

  let hash = 0x811c9dc5;
  for (let step = 0; step < 3000; step++) {
    if (step % 250 === 249) {
      const snapshot = simulation.snapshot();
      for (let i = 0; i < 8; i++) simulation.step();
      simulation.restore(snapshot);
    }
    if (step % 20 === 0) {
      const next = random(step);
      for (let i = 0; i < 5; i++) {
        const body = Math.floor(next() * 200);
        simulation.setVelocity(body, next() * 400 - 200, -next() * 600);
      }
    }
    simulation.step();
    simulation.read();
    if (step % 100 === 99) {
      const poses = Float64Array.from({ length: 6 * BODIES }, (_, i) => simulation.poses[i]!);
      for (const byte of new Uint8Array(poses.buffer)) {
        hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
      }
    }
  }
  return hash.toString(16).padStart(8, "0");
}

if (import.meta.main) {
  const { ENGINES } = await import("./engines");
  for (const [name, engine] of Object.entries(ENGINES)) {
    console.log(name.padEnd(8), runAndHash(engine));
  }
}
