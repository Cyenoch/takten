import { ENGINES } from "./engines";
import { milliseconds, pile } from "./scenes";

// Use the same pile as speed.ts and time only the game step. Poses are not copied out by the benchmark.
const simulation = pile(ENGINES.box2d!, 1000);
for (let i = 0; i < 600; i++) simulation.step();
const times = Array.from({ length: 600 }, () => milliseconds(simulation.step));
times.sort((a, b) => a - b);
const hash = Bun.hash.xxHash32(simulation.snapshot()).toString(16).padStart(8, "0");
console.log(
  `Box2D pile of 1000 awake: median=${times[300]!.toFixed(3)} ms p99=${times[594]!.toFixed(3)} ms snapshot hash=0x${hash}`,
);
