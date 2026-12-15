/** bun packages/features/procgen/bench/procgen.bench.ts; also bundled for Node. */
import {
  bspDungeonSteps,
  cavesSteps,
  digPlan,
  fillGridSteps,
  joinTemplatesSteps,
  mazeSteps,
  orThrow,
  planRooms,
  poissonDiskSteps,
  regenerateRegionSteps,
  roomsAndCorridorsSteps,
  scatterPoints,
  waveFunctionCollapse,
  waveFunctionCollapseSteps,
  type Steps,
} from "../src";
import { createNoise } from "../src/noise";
import { terrainLayerSteps } from "../src/tilemap";
import { ISLAND, MORE_ROADS, ROADS, ROOM_PATTERNS, TEMPLATES } from "./outputs";
import { MARCHING } from "./tiles";

/** Time for a whole run, and the longest piece: the least a slice can take. */
function measure(
  name: string,
  run: (seed: number) => Steps<unknown> | unknown,
  rounds = 1000,
): void {
  const times: number[] = [];
  const pieces: number[] = [];
  let failed = 0;
  for (let i = -3; i < rounds; i++) {
    const start = performance.now();
    const result = run(Math.abs(i));
    let value = result;
    let longest = 0;
    if (typeof result === "object" && result !== null && "next" in result) {
      const steps = result as Steps<unknown>;
      for (let at = performance.now(); ; at = performance.now()) {
        const next = steps.next();
        longest = Math.max(longest, performance.now() - at);
        if (!next.done) continue;
        value = next.value;
        break;
      }
    }
    if (i < 0) continue;
    times.push(performance.now() - start);
    pieces.push(longest);
    if ((value as { readonly ok?: boolean }).ok === false) failed++;
  }
  const at = (list: number[], share: number) =>
    (list.sort((a, c) => a - c)[Math.ceil(rounds * share) - 1] as number).toFixed(2);
  console.log(
    `${name}: p50 ${at(times, 0.5)} ms, p99 ${at(times, 0.99)} ms, longest piece p50 ${at(pieces, 0.5)} ms, p99 ${at(pieces, 0.99)} ms, failed ${failed}/${rounds}`,
  );
}

const at100 = { width: 100, height: 100 };
measure("cave 100x100", (seed) => cavesSteps({ ...at100, seed }));
measure("cave 1000x1000", (seed) => cavesSteps({ width: 1000, height: 1000, seed }), 5);
measure("30 rooms, 100x100", (seed) => roomsAndCorridorsSteps({ ...at100, seed, rooms: 30 }));
measure("BSP 100x100, depth 5", (seed) => bspDungeonSteps({ ...at100, seed, depth: 5 }));
measure("plan of 30 rooms, dug", (seed) =>
  digPlan(orThrow(planRooms({ seed, rooms: 30, mainPath: 10, loops: 0.2 })), { seed }),
);
measure("30 template rooms, 120x120", (seed) =>
  joinTemplatesSteps({
    width: 120,
    height: 120,
    seed,
    templates: TEMPLATES,
    start: "hall",
    rooms: 30,
    legend: { c: 9 },
  }),
);
measure("maze 101x101", (seed) => mazeSteps({ width: 101, height: 101, seed }));
for (const octaves of [1, 4]) {
  measure(
    `noise terrain 1000x1000, simplex, ${octaves} octaves`,
    (seed) => {
      const noise = createNoise({ seed, octaves });
      return fillGridSteps(1000, 1000, (x, y) => (noise(x, y) > 0 ? 1 : 0));
    },
    5,
  );
}
measure("poissonDisk 100x100, radius 2", (seed) => poissonDiskSteps({ ...at100, seed, radius: 2 }));
measure("scatterPoints 100x100, spacing 2", (seed) =>
  scatterPoints({ seed, spacing: 2, minDistance: 2 })({ x: 0, y: 0, ...at100 }),
);
for (const side of [32, 100]) {
  const size = { width: side, height: side };
  measure(
    `WFC ${side}x${side}, 4 tiles`,
    (seed) => waveFunctionCollapseSteps({ ...size, seed, ...ISLAND }),
    200,
  );
  measure(
    `WFC ${side}x${side}, 43 tiles`,
    (seed) => waveFunctionCollapseSteps({ ...size, seed, ...ROADS }),
    200,
  );
}
const at128 = { width: 128, height: 128 };
const tileCount = Object.keys(MORE_ROADS.tiles).length;
for (const order of ["entropy", "scanline"] as const) {
  measure(
    `WFC 128x128, ${tileCount} tiles, ${order}`,
    (seed) => waveFunctionCollapseSteps({ ...at128, seed, ...MORE_ROADS, order }),
    200,
  );
}
const patternCount = ROOM_PATTERNS.patterns.weights.length;
measure(
  `WFC 128x128, ${patternCount} patterns of 3x3`,
  (seed) => waveFunctionCollapseSteps({ ...at128, seed, ...ROOM_PATTERNS }),
  100,
);
const { grid } = orThrow(waveFunctionCollapse({ ...at128, seed: 1, ...ROOM_PATTERNS }));
measure(
  `WFC region 24x24, ${patternCount} patterns of 3x3`,
  (seed) =>
    regenerateRegionSteps({
      seed,
      ...ROOM_PATTERNS,
      grid,
      region: { x: 40, y: 40, width: 24, height: 24 },
    }),
  200,
);
measure(
  "terrain tiles 1000x1000, 64 tiles",
  (seed) => {
    const noise = createNoise({ seed });
    return terrainLayerSteps({
      name: "ground",
      path: "x.tileset.json",
      tileset: MARCHING,
      area: { x: 0, y: 0, width: 1000, height: 1000 },
      terrainAt: (x, y) => (noise(x, y) > 0 ? "grass" : "dirt"),
      set: "ground",
      seed,
    });
  },
  3,
);
