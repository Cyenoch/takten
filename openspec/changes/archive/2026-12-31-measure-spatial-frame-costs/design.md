# Design

## Context

H3 and A4 establish the evidence for [the proposal](proposal.md). The 600-entry `FrameHistory` in `packages/features/debug/src/frames.ts` already records steps and CPU timing. `packages/core/src/loop.ts` drives an App through a frame clock. A platform orientation refresh can request a separate callback. Counting callbacks alone misattributes work.

## Goals / Non-Goals

Use one timeline for PERF-001 through PERF-010 and one attribution path for BUG-001, BUG-010 and PAIN-004. Measure the active drivers before deciding whether a scheduling change is warranted. Keep counter collection optional and outside gameplay.

## Decisions

### Extend the current debug and render contracts

`@takten/core` owns the budget vocabulary and App boundaries. `@takten/platform` identifies the clock request and callback source. `@takten/ecs` measures the actual snapshot layout. `@takten/render` owns pass data and device resource counts. `@takten/render-pixi` supplies physical events. `@takten/debug` extends its existing history, Timings and `app.get(Debug)`. The following are additions to the respective owners.

```ts
interface BudgetUse {
  owner: string;
  resource: string;
  used: number;
  peak: number;
  capacity: number;
  rejected: number;
  unit: "count" | "bytes" | "work";
}
interface CapacityInspection {
  forEachBudget(visit: (usage: Readonly<BudgetUse>) => void): void;
}
interface SnapshotReport {
  fixedBytes: number;
  totalBytes: number;
  tables: readonly {
    owner: string;
    rows: number;
    rowBytes: number;
    bytes: number;
    capacity: number;
  }[];
}
declare function inspectSnapshot(world: World): SnapshotReport;

interface LifetimeSample {
  kind: "create" | "retire" | "release" | "loss";
  id: number;
  owner: string;
  deviceGeneration: number;
  frame: number;
  bytes: number;
  pass?: string;
  stackId?: number;
}
interface FrameRecord3D {
  frame: number;
  step: number;
  stepCount: number;
  epoch: number;
  cpuMs: number;
  intervalMs: number;
  gpuMs?: number;
  gpuUnavailable?: string;
  owner: string;
  frameRequests: number;
  appFrames: number;
  presents: number;
  resources: RenderResources;
  capacities: readonly BudgetUse[];
  heapBytes?: number;
}
interface DebugApi extends CapacityInspection {
  frame3D(frame?: number): Readonly<FrameRecord3D> | undefined;
  traceResources(listener: (entry: LifetimeSample) => void): () => void;
  snapshotCost(): SnapshotReport;
}
interface PerformanceWindow {
  samples: number;
  mean: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
}
```

Use the existing `RenderFrameDiagnostic`, `RenderPassRecord` and `UiFrameDiagnostic` in `packages/render/src/diagnostics.ts`. Define `RenderResources` there with the generation, per-class counts and view costs specified in [change 04](../2026-12-30-retain-spatial-view-resources/design.md). This change owns the reporting contract and current measurements. Change 04 supplies lease-aware implementations. Deliver the consumed diagnostic once through the existing frame collector. Keep physics, navigation, animation, UI and effect evidence optional, filled by the selected owners as their measurements become available. Preserve instance, submission, triangle, pose, palette, neighbor, frontier, admission and rejection counts separately. An unmeasured feature has absent evidence. Avoid dependencies from core or debug to device plugins.

### Match records at the boundary

Index the preallocated columns by App and monotonically increasing frame ID. Attach epoch, committed step range, host timestamp and caller to each request, callback, frame invocation and screen presentation. Group by observed display interval. Keep manual steps, catch-up, orientation refreshes, tools, offscreen writes and loop frames distinguishable. Record duplicate drivers under their actual owners for change 26. Seek and pause retain the existing stale-sample rules. Return the latest retained frame by default and `undefined` for an expired ID. Assemble detached reports only on request.

Collect GPU results asynchronously by App, frame and generation. Attach a value or an unavailable reason, including pending, unsupported, disjoint, loss and expiry. Discard late results for overwritten slots. Deduplicate attachment bytes by generation and physical allocation ID across all aliases. Count retirements as live until terminal release or loss. Tie the pass to view, shader, material, model and UI group. Capture allocation sites only for active trace subscribers. The returned unsubscribe and App scope both detach the listener.

Use [captured batch counters](../../../../packages/render/src/diagnostics.ts) and [the submission report](../../../../packages/backends/render-pixi/src/three/instances.ts) for the selected view. On inspection, rank submitted groups independently by draws and uploaded bytes, breaking ties by group key. Resolve a model path from the captured source when available. Keep the group key for shared or unattributed work. A pass timer measures the entire pass. Preserve that granularity and reuse the existing optional timing path.

ECS, navigation, AI, animation, physics and presentation pools publish their own usage at frame boundaries. Track warning latches independently per App, owner, resource and threshold, rearming at 75% and 90%. Keep rejection and capacity errors available with diagnostics off. Aggregate through `@takten/log`. Wall-clock reads belong to host instrumentation outside deterministic steps. Use Effect scopes for I/O, subscriptions and timer cleanup, plain synchronous operations in hot paths. No measurement feeds a decision, changes RNG or writes the Arena.

### Freeze comparable inputs

Use the same build, lockfile, host version, OS, device, thermal range, seed, scene, action digest and quality. Reproduce the macOS arm64 Bun 1.5.0 baseline and Chromium WebGL2 at 1280 × 720 and high DPR. Record actual canvas and view sizes. Separate cold starts. Run at least five independent warmed rounds of 900 steps with 32 units and seed 42, 200 headless presentation frames and 600 displayed frames per applicable round. For checkpoint comparisons add 1,000 cycles per round. Compute nearest rank as `ceil(p × samples)`, reporting per-run statistics, median and worst run. Measure corrections of 0, 1 and 10 steps directly. Keep whole network frames separate.

For the existing ten-minute mobile run, repeat a fixed recorded segment and compare the first and last complete warmed repetitions at the same quality and resolution. Use [evaluateMobileIntervals](../../../../packages/features/debug/src/benchmark.ts) on active display intervals. Split at explicit host suspension or device loss. Keep long foreground intervals, measure re-entry separately and disclose incomplete segments. Read temperature only from available host evidence. This comparison belongs to the benchmark runner. Device acceptance thresholds and adaptive quality policy belong to the project.

Measure JS heap on the same page after equivalent collection points over 50 cycles. Report JS, WASM, Arena, caches, peak upload and estimated GPU storage with shared backing identified. Hold input, event order, visibility, quality and collision counts constant. Compare matching layout hashes, or versioned gameplay traces across layout changes. Use the 1.35 ms mean and 2.0 ms p95 step targets as aggregate P0 tracking across optimizations.

## Risks / Trade-offs

Tracing stacks can dominate cost. Compare disabled and basic counters separately from explicit traces. Record Web, WeChat and Douyin WebGL2 independently, opt-in browser WebGPU separately and headless CPU results with unavailable device evidence. Mobile runs cover ten minutes of combat, rotation, inventory, backgrounding, loss and re-entry. Report low and medium p95 intervals against 33.34 and 16.67 ms and the share over two periods against 1%. Distinguish emulator checks from hardware timings. Preserve `precision highp float;` at the start of mobile fragment shaders after any version directive.

## Migration Plan

Move existing debug timelines, render audits and benchmark summaries onto these records. Remove duplicate sampling and estimates derived from callback counts or unrelated pages. Verify HMR, stop, restart and disposal. Revert producer and consumer additions together to the previous diagnostic schema and benchmark baseline if instrumentation disturbs replay or exceeds budget. No saved World changes.
