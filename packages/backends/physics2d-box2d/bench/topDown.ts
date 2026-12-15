/**
 * High-density top-down movement (800 / 2,048 movers) + 4,096 spatial circle/segment queries per step on Box2D:
 * compares lightweight footprint `slide` + `CircleIndex2D` against full Box2D dynamic `RigidBody2D` crowds.
 *
 *     bun packages/backends/physics2d-box2d/bench/topDown.ts
 *     BUN_JSC_useJIT=0 bun packages/backends/physics2d-box2d/bench/topDown.ts
 */
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { IMPORTS } from "../src/native";
import { createTopDownScene } from "../src/testing/topDownScene";
import { median } from "./scenes";

const wasm = new WebAssembly.Module(
  new Uint8Array(
    await readFile(process.env.BOX2D_WASM ?? resolve(import.meta.dirname, "../box2d.wasm")),
  ),
);
const withoutJit = process.env.BUN_JSC_useJIT === "0";
const runtimeName =
  typeof Bun !== "undefined"
    ? `Bun ${Bun.version} (JIT=${withoutJit ? "off" : "on"})`
    : `Node ${process.versions.node}`;

interface BenchRow {
  readonly label: string;
  readonly totalMedian: number;
  readonly totalMin: number;
  readonly totalMax: number;
  readonly moveMedian: number;
  readonly queryMedian: number;
  readonly imageKB: number;
  readonly snapshotKB: number;
  readonly step12Hash: number;
  readonly hits: number;
}

function measureCase(
  mode: "footprint" | "rigidbody",
  movers: number,
  queries: number,
  warmup: number,
  steps: number,
): BenchRow {
  const scene = createTopDownScene({
    instance: new WebAssembly.Instance(wasm, IMPORTS),
    movers,
    queries,
    mode,
  });
  let step12Hash = 0;
  for (let i = 0; i < warmup; i++) {
    scene.step();
    if (scene.app.stepIndex === 12) step12Hash = scene.hash();
  }
  const totals: number[] = [];
  const moves: number[] = [];
  const queryTimes: number[] = [];
  for (let i = 0; i < steps; i++) {
    const r = scene.step();
    if (scene.app.stepIndex === 12) step12Hash = scene.hash();
    totals.push(r.totalMs);
    moves.push(r.moveMs);
    queryTimes.push(r.queryMs);
  }
  const snap = scene.snapshot();
  return {
    label: `${mode.padEnd(9)} | ${String(movers).padStart(4)} movers + ${queries} queries`,
    totalMedian: median([...totals]),
    totalMin: Math.min(...totals),
    totalMax: Math.max(...totals),
    moveMedian: median([...moves]),
    queryMedian: median([...queryTimes]),
    imageKB: scene.imageBytes() / 1024,
    snapshotKB: snap.byteLength / 1024,
    step12Hash,
    hits: scene.digest().hits,
  };
}

const warmup = withoutJit ? 3 : 10;
const steps = withoutJit ? 10 : 40;

const cases: BenchRow[] = [
  measureCase("footprint", 800, 4096, warmup, steps),
  measureCase("footprint", 2048, 4096, warmup, steps),
  measureCase("rigidbody", 800, 4096, warmup, steps),
  measureCase("rigidbody", 2048, 4096, warmup, withoutJit ? 10 : 20),
];

console.log(`Runtime: ${runtimeName}`);
for (const row of cases) {
  const range = `${row.totalMin.toFixed(2)}–${row.totalMax.toFixed(2)}`;
  console.log(
    `${row.label} | step ${row.totalMedian.toFixed(2)} ms (${range}) [move ${row.moveMedian.toFixed(2)} ms, queries ${row.queryMedian.toFixed(2)} ms] | Box2DImage ${row.imageKB.toFixed(1)} KiB | snapshot ${row.snapshotKB.toFixed(1)} KiB | step12Hash 0x${row.step12Hash.toString(16).padStart(8, "0")}`,
  );
}
