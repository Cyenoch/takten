/** bun packages/features/navigation/bench/corridors.bench.ts [agents on each side] [seeds] */
import { PASSAGES, swapRooms } from "./corridors";

const [count = 30, seeds = 10] = process.argv.slice(2).map(Number);

console.log(`two rooms swap ${count} agents each, ${seeds} seeds, at most 120 s`);
for (const backend of ["grid", "mesh"] as const) {
  for (const passage of Object.keys(PASSAGES) as (keyof typeof PASSAGES)[]) {
    const runs = Array.from({ length: seeds }, (_, seed) =>
      swapRooms({ backend, passage, count, seed: seed + 1 }),
    );
    const all = runs.filter((r) => r.arrived === 2 * count);
    const times = runs.map((r) => r.seconds).sort((a, b) => a - b);
    const closest = Math.min(...runs.map((r) => r.closest));
    console.log(
      `${backend} ${passage.padEnd(20)} all arrived in ${all.length}/${seeds}, median ${times[seeds >> 1]?.toFixed(1)} s, closest pair at ${(100 * closest).toFixed(0)}% of their radii`,
    );
  }
}
