const workloads = [
  ["packages/ecs/bench/ecs.bench.ts"],
  ["packages/backends/physics2d-box2d/bench/step.ts"],
  ["packages/backends/render-pixi/src/uiPerf.bench.ts"],
  ["packages/features/ui/src/motion/motion.bench.ts"],
  ["packages/features/tween/bench/tween.bench.ts"],
  ["packages/net/bench/rollback.bench.ts"],
  ["packages/assets/bench/load.bench.ts"],
  ["packages/tools/editor/bench/debugRecording.bench.ts"],
  ["packages/backends/render-pixi/pixels/run.ts", "perf-batching", "--perf"],
  ["packages/backends/render-pixi/pixels/run.ts", "perf-batching", "--perf", "--webgpu"],
];

const abort = new AbortController();
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.once(signal, () => abort.abort(signal));
}

for (const args of workloads) {
  console.log(`\n$ bun ${args.join(" ")}`);
  const child = Bun.spawn([process.execPath, ...args], {
    stdio: ["ignore", "inherit", "inherit"],
    signal: abort.signal,
    killSignal: "SIGTERM",
  });
  const code = await child.exited;
  if (code !== 0) throw new Error(`${args.join(" ")} exited with ${code}`);
}
