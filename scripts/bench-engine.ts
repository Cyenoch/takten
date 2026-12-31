import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Effect, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const workloads: readonly (readonly [string, ...string[]])[] = [
  ["packages/ecs/bench/ecs.bench.ts"],
  ["packages/backends/physics2d-box2d/bench/step.ts"],
  ["packages/backends/render-pixi/src/uiPerf.bench.ts"],
  ["packages/features/ui/src/motion/motion.bench.ts"],
  ["packages/features/tween/bench/tween.bench.ts"],
  ["packages/net/bench/rollback.bench.ts"],
  ["packages/assets/bench/load.bench.ts"],
  ["packages/features/camera/bench/visibility.bench.ts"],
  ["packages/features/debug/bench/spatial.bench.ts"],
  ["packages/tools/editor/bench/debugRecording.bench.ts"],
  ["packages/backends/render-pixi/pixels/run.ts", "perf-batching", "--perf"],
  ["packages/backends/render-pixi/pixels/run.ts", "perf-batching", "--perf", "--webgpu"],
];

class BenchmarkFailedError extends Schema.TaggedError<BenchmarkFailedError>()(
  "BenchmarkFailedError",
  {
    command: Schema.String,
    exitCode: Schema.Number,
  },
) {
  override get message(): string {
    return `${this.command} exited with ${this.exitCode}`;
  }
}

// Benchmarks run sequentially so CPU/GPU workloads never contend with one another.
const runBenchmarks = Effect.fn("scripts.benchEngine")(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  for (const args of workloads) {
    console.log(`\n$ bun ${args.join(" ")}`);
    const exitCode = yield* Effect.scoped(
      spawner.exitCode(
        ChildProcess.make(process.execPath, [...args], {
          stdin: "ignore",
          stdout: "inherit",
          stderr: "inherit",
        }),
      ),
    );
    if (Number(exitCode) !== 0) {
      return yield* new BenchmarkFailedError({
        command: args.join(" "),
        exitCode: Number(exitCode),
      });
    }
  }
});

runBenchmarks().pipe(Effect.provide(BunServices.layer), BunRuntime.runMain);
