/**
 * Milliseconds per step and query: the median of some rounds, with their range. Every engine runs in its own process,
 * in another order each round.
 *
 *     bun packages/backends/physics2d-box2d/bench/speed.ts [rounds]
 *
 * With `BUN_JSC_useJIT=0` in the environment it shows roughly what iOS does without a JIT; take one round.
 */
import type { CaveSimulation } from "./scenes";
import type { Engine, Simulation } from "./engine";
import { ENGINES } from "./engines";
import { addCave, makeCave, median, milliseconds, pile, random } from "./scenes";

const COMPARED = Object.keys(ENGINES);
const withoutJit = process.env.BUN_JSC_useJIT === "0";

function perStep(simulation: Simulation, warmup: number): number {
  for (let i = 0; i < warmup; i++) simulation.step();
  const times = Array.from({ length: 200 }, () =>
    milliseconds(() => {
      simulation.step();
      simulation.read();
    }),
  );
  return median(times);
}

function thousandRays(simulation: Simulation): number {
  const next = random(5);
  const rays = new Float32Array(4000);
  for (let i = 0; i < 4000; i += 4) {
    const angle = next() * 6.283;
    const [x, y] = [8000 + (next() - 0.5) * 600, 8000 + (next() - 0.5) * 600];
    rays.set([x, y, x + Math.cos(angle) * 600, y + Math.sin(angle) * 600], i);
  }
  return median(
    Array.from({ length: 40 }, () => {
      const copy = rays.slice();
      return milliseconds(() => simulation.castRays(copy));
    }),
  );
}

function replaceChunk(simulation: CaveSimulation, boxes: number[][][]): number {
  const times = Array.from({ length: 20 }, (_, i) => {
    const chunk = 500 + i;
    return milliseconds(() => {
      for (const id of simulation.chunks[chunk]!) simulation.removeBox(id);
      for (const [x, y, width, height] of boxes[chunk]!) simulation.addBox(x!, y!, width!, height!);
      simulation.step();
    });
  });
  return median(times);
}

function measure(engine: Engine): Record<string, number> {
  const results: Record<string, number> = {
    "pile of 200 awake, step": perStep(pile(engine, 200), 240),
  };
  if (withoutJit) return results;
  results["pile of 1000 awake, step"] = perStep(pile(engine, 1000), 400);

  const cave = makeCave(1000);
  const boxes = addCave(engine, cave);
  results["cave 1000x1000 as boxes, 200 bodies, step"] = perStep(boxes, 60);
  results["1000 raycasts in it"] = thousandRays(boxes);
  results["replace one chunk and step"] = replaceChunk(boxes, cave.boxes);
  return results;
}

const [argument] = process.argv.slice(2);
if (argument !== undefined && argument in ENGINES) {
  console.log(JSON.stringify(measure(ENGINES[argument]!)));
} else {
  const rounds = Number(argument ?? (withoutJit ? 1 : 7));
  const results: Record<string, Record<string, number[]>> = {};
  for (let round = 0; round < rounds; round++) {
    for (let i = 0; i < COMPARED.length; i++) {
      const name = COMPARED[(i + round) % COMPARED.length]!;
      const child = Bun.spawn(["bun", import.meta.path, name], { stderr: "inherit" });
      const measured: Record<string, number> = JSON.parse(await new Response(child.stdout).text());
      for (const [scene, time] of Object.entries(measured)) {
        ((results[scene] ??= {})[name] ??= []).push(time);
      }
    }
  }
  for (const [scene, byEngine] of Object.entries(results)) {
    console.log(scene);
    for (const [name, times] of Object.entries(byEngine)) {
      const [low, high] = [Math.min(...times), Math.max(...times)];
      const range = `${low.toFixed(2)}-${high.toFixed(2)}`;
      console.log(`  ${name.padEnd(10)} ${median(times).toFixed(2)} ms (${range})`);
    }
  }
}
