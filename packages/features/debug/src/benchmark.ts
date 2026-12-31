import type { SnapshotRingStats } from "@takten/ecs";

export const SPATIAL_RECIPE = {
  name: "spatial-frame-costs-v1",
  rounds: 5,
  steps: 900,
  headlessFrames: 200,
  displayedFrames: 600,
  checkpoints: 1000,
  units: 32,
  seed: 42,
} as const;

/** Summary statistics over a window of numeric samples using nearest-rank `ceil(p * samples)`. */
export interface PerformanceWindow {
  readonly samples: number;
  readonly mean: number;
  readonly p50: number;
  readonly p95: number;
  readonly p99: number;
  readonly max: number;
}

export interface BenchmarkResolution {
  readonly width: number;
  readonly height: number;
  readonly dpr: number;
}

export interface BenchmarkEnvironment {
  readonly host: string;
  readonly os: string;
  readonly arch: string;
  readonly runtime: string;
  readonly build: string;
  readonly revision: string;
  readonly lockfileHash?: string;
  readonly device?: string;
  readonly thermalRange?: string;
  readonly emulator?: boolean;
  readonly canvasWidth: number;
  readonly canvasHeight: number;
  readonly dpr: number;
  readonly viewWidth: number;
  readonly viewHeight: number;
}

export interface BenchmarkWorkload {
  readonly scene: string;
  readonly seed: number;
  readonly units: number;
  readonly steps: number;
  readonly quality: string;
  readonly actionDigest: string;
  readonly layoutHash: string;
  readonly stateHash: string;
  readonly eventCount: number;
  readonly eventDigest?: string;
  readonly collisionCount: number;
  readonly visibleCount: number;
  readonly resolution: BenchmarkResolution;
}

export interface BenchmarkMemoryBreakdown {
  readonly jsHeapBytes?: number;
  readonly wasmBytes?: number;
  readonly arenaBytes: number;
  readonly cacheBytes?: number;
  readonly peakUploadBytes?: number;
  readonly estimatedGpuBytes?: number;
  readonly sharedBackingBytes?: number;
  readonly unavailable?: readonly string[];
}

export interface BenchmarkRun {
  readonly round: number;
  readonly coldSamples: number;
  readonly warmedSamples: number;
  readonly step: PerformanceWindow;
  readonly frame: PerformanceWindow;
  readonly checkpoint?: PerformanceWindow;
  readonly history?: SnapshotRingStats;
  readonly capture?: PerformanceWindow;
  readonly hash?: PerformanceWindow;
  readonly restore?: PerformanceWindow;
  readonly interval?: PerformanceWindow;
  readonly gpu?: PerformanceWindow;
  readonly gpuUnavailable?: string;
  readonly workload: BenchmarkWorkload;
  readonly memory?: BenchmarkMemoryBreakdown;
  readonly missedPeriodsShare?: number;
  readonly unavailable: readonly string[];
}

export interface CorrectionTraceMeasurement {
  readonly correctionSteps: 0 | 1 | 10;
  readonly confirmedSounds?: number;
  readonly window: PerformanceWindow;
  readonly wholeNetworkFrame?: PerformanceWindow;
  readonly stateHash: string;
  readonly eventCount: number;
  readonly eventDigest?: string;
}

export interface BenchmarkReport {
  readonly schemaVersion: 1;
  readonly playback?: MobilePlaybackReport;
  readonly recipe: string;
  readonly environment: BenchmarkEnvironment;
  readonly coldRuns: readonly BenchmarkRun[];
  readonly warmedRuns: readonly BenchmarkRun[];
  readonly medianRun: BenchmarkRun;
  readonly worstRun: BenchmarkRun;
  readonly corrections?: readonly CorrectionTraceMeasurement[];
  readonly unavailable: readonly string[];
}

export interface BenchmarkComparisonOptions {
  /** Maximum allowed median frame CPU overhead in milliseconds (e.g. `0.10` ms). */
  readonly maxAddedMedianFrameMs?: number;
  /** Require identical Arena layout hash (set false only when comparing versioned traces across layout changes). */
  readonly requireMatchingLayoutHash?: boolean;
}

export interface BenchmarkComparison {
  readonly comparable: boolean;
  readonly passed: boolean;
  readonly mismatches: readonly string[];
  readonly addedMedianFrameMs: number;
  readonly addedMeanFrameMs: number;
  readonly addedMedianStepMs: number;
  readonly addedWorstFrameP95Ms: number;
  readonly unavailable: readonly string[];
}

export interface MobileIntervalCheck {
  readonly tier: "low" | "medium";
  readonly targetMs: number;
  readonly twoPeriodMs: number;
  readonly intervalsOverTwoPeriods: number;
  readonly p95Ms: number;
  readonly missedPeriodsShare: number;
  readonly p95Passed: boolean;
  readonly missedSharePassed: boolean;
  readonly passed: boolean;
}

/** Computes nearest-rank percentile using `ceil(p * samples)` (1-indexed). */
export function nearestRank(sorted: readonly number[], p: number): number {
  const n = sorted.length;
  if (n === 0) return 0;
  const rank = Math.ceil(p * n);
  const index = Math.min(n - 1, Math.max(0, rank - 1));
  return sorted[index]!;
}

/** Summarizes numeric samples into mean, nearest-rank p50/p95/p99 and maximum. */
export function summarizeWindow(values: readonly number[]): PerformanceWindow {
  const n = values.length;
  if (n === 0) {
    return { samples: 0, mean: 0, p50: 0, p95: 0, p99: 0, max: 0 };
  }
  const sorted = new Float64Array(n);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const v = values[i]!;
    sorted[i] = v;
    sum += v;
  }
  sorted.sort();
  return {
    samples: n,
    mean: sum / n,
    p50: nearestRank(sorted as unknown as readonly number[], 0.5),
    p95: nearestRank(sorted as unknown as readonly number[], 0.95),
    p99: nearestRank(sorted as unknown as readonly number[], 0.99),
    max: sorted[n - 1]!,
  };
}

/** Picks the median and worst runs from independent warmed runs ranked by frame p50 (then p95/max). */
export function selectMedianAndWorstRuns(warmedRuns: readonly BenchmarkRun[]): {
  readonly medianRun: BenchmarkRun;
  readonly worstRun: BenchmarkRun;
} {
  if (warmedRuns.length === 0) {
    throw new Error("[debug/benchmark] at least one warmed run is required");
  }
  const ranked = [...warmedRuns].sort(
    (a, b) =>
      a.frame.p50 - b.frame.p50 ||
      a.frame.p95 - b.frame.p95 ||
      a.frame.max - b.frame.max ||
      a.round - b.round,
  );
  const medianIdx = Math.min(ranked.length - 1, Math.max(0, Math.ceil(ranked.length * 0.5) - 1));
  return {
    medianRun: ranked[medianIdx]!,
    worstRun: ranked[ranked.length - 1]!,
  };
}

/** Assembles a complete reproducible `BenchmarkReport` with median and worst warmed runs. */
export function createBenchmarkReport(input: {
  readonly recipe: string;
  readonly environment: BenchmarkEnvironment;
  readonly coldRuns: readonly BenchmarkRun[];
  readonly warmedRuns: readonly BenchmarkRun[];
  readonly corrections?: readonly CorrectionTraceMeasurement[];
  readonly unavailable?: readonly string[];
  readonly mobileRepetitions?: readonly MobileRepetition[];
}): BenchmarkReport {
  const { medianRun, worstRun } = selectMedianAndWorstRuns(input.warmedRuns);
  const gaps = new Set<string>(input.unavailable ?? []);
  for (const run of input.warmedRuns) {
    for (const gap of run.unavailable) gaps.add(gap);
  }
  return {
    schemaVersion: 1,
    ...(input.mobileRepetitions && { playback: compareMobileRepetitions(input.mobileRepetitions) }),
    recipe: input.recipe,
    environment: input.environment,
    coldRuns: input.coldRuns,
    warmedRuns: input.warmedRuns,
    medianRun,
    worstRun,
    ...(input.corrections !== undefined ? { corrections: input.corrections } : {}),
    unavailable: [...gaps],
  };
}

/** Evaluates mobile display intervals against 33.34 ms (low) or 16.67 ms (medium) and 1% over two periods. */
export function evaluateMobileIntervals(
  intervalsMs: readonly number[],
  tier: "low" | "medium",
): MobileIntervalCheck {
  const targetMs = tier === "low" ? 33.34 : 16.67;
  const twoPeriodMs = targetMs * 2;
  if (intervalsMs.length === 0) {
    return {
      tier,
      targetMs,
      twoPeriodMs,
      intervalsOverTwoPeriods: 0,
      p95Ms: 0,
      missedPeriodsShare: 0,
      p95Passed: false,
      missedSharePassed: false,
      passed: false,
    };
  }
  const win = summarizeWindow(intervalsMs);
  let missed = 0;
  for (let i = 0; i < intervalsMs.length; i++) {
    if (intervalsMs[i]! > twoPeriodMs) missed++;
  }
  const missedPeriodsShare = missed / intervalsMs.length;
  const p95Passed = win.p95 <= targetMs;
  const missedSharePassed = missedPeriodsShare <= 0.01;
  return {
    tier,
    targetMs,
    twoPeriodMs,
    intervalsOverTwoPeriods: missed,
    p95Ms: win.p95,
    missedPeriodsShare,
    p95Passed,
    missedSharePassed,
    passed: p95Passed && missedSharePassed,
  };
}

/** Explicit host events replace the interval spanning an interruption. */
export interface PlaybackInterruption {
  readonly reason: "background" | "device-loss";
  readonly gapMs: number;
  readonly reentryMs: number;
}

export interface MobileRepetition {
  readonly workload: BenchmarkWorkload & { readonly quality: "low" | "medium" };
  readonly phase: "warmup" | "complete" | "incomplete";
  readonly intervals: readonly (number | PlaybackInterruption)[];
  readonly temperatureC?: number;
}

interface PlaybackWindow extends MobileIntervalCheck {
  readonly repetition: number;
  readonly workload: MobileRepetition["workload"];
  readonly samples: number;
  readonly maxMs: number;
  readonly temperatureC?: number;
}

export interface MobilePlaybackReport {
  readonly active: PerformanceWindow & { readonly missedPeriodsShare: number };
  readonly interruptions: readonly (PlaybackInterruption & {
    readonly repetition: number;
    readonly afterSamples: number;
  })[];
  readonly incomplete: readonly number[];
  readonly windows: readonly PlaybackWindow[];
  readonly comparison:
    | { readonly status: "inconclusive"; readonly reasons: readonly string[] }
    | {
        readonly status: "compared";
        readonly first: number;
        readonly last: number;
        readonly p95DeltaMs: number;
        readonly missedShareDelta: number;
        /** Temperatures describe observations only. They cannot establish a cause. */
        readonly temperature: "measured" | "unavailable";
      };
}

/** Compare complete warmed repetitions from one run. A long interval alone never marks a pause. */
export function compareMobileRepetitions(
  repetitions: readonly MobileRepetition[],
): MobilePlaybackReport {
  const active: number[] = [];
  let missed = 0;
  const interruptions: MobilePlaybackReport["interruptions"][number][] = [];
  const incomplete: number[] = [];
  const windows: PlaybackWindow[] = [];
  let first: PlaybackWindow | undefined;
  let last: PlaybackWindow | undefined;
  const reasons: string[] = [];
  for (const [index, part] of repetitions.entries()) {
    const repetition = index + 1;
    if (part.phase === "warmup") continue;
    const intervals: number[] = [];
    let interrupted = false;
    for (const sample of part.intervals) {
      if (typeof sample === "number") {
        intervals.push(sample);
        active.push(sample);
      } else {
        interruptions.push({ ...sample, repetition, afterSamples: intervals.length });
        interrupted = true;
      }
    }
    const { workload, temperatureC } = part;
    const window: PlaybackWindow = {
      repetition,
      workload,
      samples: intervals.length,
      maxMs: intervals.reduce((max, value) => Math.max(max, value), 0),
      ...evaluateMobileIntervals(intervals, workload.quality),
      ...(temperatureC !== undefined && { temperatureC }),
    };
    windows.push(window);
    missed += window.intervalsOverTwoPeriods;
    if (part.phase !== "complete" || interrupted || !intervals.length) {
      incomplete.push(repetition);
      continue;
    }
    if (first) {
      compareWorkloadFields("repetition " + repetition, first.workload, workload, true, reasons);
      last = window;
    } else {
      first = window;
    }
  }
  const report = {
    active: {
      ...summarizeWindow(active),
      missedPeriodsShare: active.length ? missed / active.length : 0,
    },
    interruptions,
    incomplete,
    windows,
  };
  if (first) {
    for (const repetition of incomplete) {
      compareDisplaySettings(
        "repetition " + repetition,
        first.workload,
        repetitions[repetition - 1]!.workload,
        reasons,
      );
    }
  }
  if (!first || !last || reasons.length) {
    if (!last) reasons.push("Two complete warmed repetitions are required");
    return { ...report, comparison: { status: "inconclusive", reasons } };
  }
  return {
    ...report,
    comparison: {
      status: "compared",
      first: first.repetition,
      last: last.repetition,
      p95DeltaMs: last.p95Ms - first.p95Ms,
      missedShareDelta: last.missedPeriodsShare - first.missedPeriodsShare,
      temperature:
        first.temperatureC === undefined || last.temperatureC === undefined
          ? "unavailable"
          : "measured",
    },
  };
}

function compareWorkloadFields(
  label: string,
  expected: BenchmarkWorkload,
  actual: BenchmarkWorkload,
  requireLayout: boolean,
  mismatches: string[],
): void {
  if (expected.scene !== actual.scene) {
    mismatches.push(`${label} scene mismatch: "${expected.scene}" vs "${actual.scene}"`);
  }
  if (expected.seed !== actual.seed) {
    mismatches.push(`${label} seed mismatch: ${expected.seed} vs ${actual.seed}`);
  }
  if (expected.units !== actual.units) {
    mismatches.push(`${label} units mismatch: ${expected.units} vs ${actual.units}`);
  }
  if (expected.steps !== actual.steps) {
    mismatches.push(`${label} steps mismatch: ${expected.steps} vs ${actual.steps}`);
  }
  if (expected.actionDigest !== actual.actionDigest) {
    mismatches.push(
      `${label} actionDigest mismatch: "${expected.actionDigest}" vs "${actual.actionDigest}"`,
    );
  }
  if (requireLayout && expected.layoutHash !== actual.layoutHash) {
    mismatches.push(
      `${label} layoutHash mismatch: "${expected.layoutHash}" vs "${actual.layoutHash}"`,
    );
  }
  if (expected.stateHash !== actual.stateHash) {
    mismatches.push(
      `${label} stateHash mismatch: "${expected.stateHash}" vs "${actual.stateHash}"`,
    );
  }
  if (expected.eventCount !== actual.eventCount) {
    mismatches.push(`${label} eventCount mismatch: ${expected.eventCount} vs ${actual.eventCount}`);
  }
  if (expected.eventDigest !== actual.eventDigest) mismatches.push(label + " event order mismatch");
  if (expected.collisionCount !== actual.collisionCount) {
    mismatches.push(
      `${label} collisionCount mismatch: ${expected.collisionCount} vs ${actual.collisionCount}`,
    );
  }
  if (expected.visibleCount !== actual.visibleCount) {
    mismatches.push(
      `${label} visibleCount mismatch: ${expected.visibleCount} vs ${actual.visibleCount}`,
    );
  }
  compareDisplaySettings(label, expected, actual, mismatches);
}

function compareDisplaySettings(
  label: string,
  expected: BenchmarkWorkload,
  actual: BenchmarkWorkload,
  mismatches: string[],
) {
  if (expected.quality !== actual.quality) {
    mismatches.push(`${label} quality mismatch: "${expected.quality}" vs "${actual.quality}"`);
  }
  if (
    expected.resolution.width !== actual.resolution.width ||
    expected.resolution.height !== actual.resolution.height ||
    expected.resolution.dpr !== actual.resolution.dpr
  ) {
    mismatches.push(
      `${label} resolution mismatch: ${expected.resolution.width}x${expected.resolution.height}@${expected.resolution.dpr} vs ${actual.resolution.width}x${actual.resolution.height}@${actual.resolution.dpr}`,
    );
  }
}

/**
 * Compares two benchmark reports and rejects non-comparable environments or degraded workloads
 * on ANY warmed round (skipped units, missing collisions, reduced resolution, empty samples,
 * different seed/inputs/quality/hashes) instead of passing the gate.
 */
export function compareBenchmarkReports(
  baseline: BenchmarkReport,
  candidate: BenchmarkReport,
  options: BenchmarkComparisonOptions = {},
): BenchmarkComparison {
  const mismatches: string[] = [];
  const requireLayout = options.requireMatchingLayoutHash !== false;

  const be = baseline.environment;
  const ce = candidate.environment;
  if (be.host !== ce.host) {
    mismatches.push(`host mismatch: baseline="${be.host}" vs candidate="${ce.host}"`);
  }
  if (be.os !== ce.os) {
    mismatches.push(`os mismatch: baseline="${be.os}" vs candidate="${ce.os}"`);
  }
  if (be.arch !== ce.arch) {
    mismatches.push(`arch mismatch: baseline="${be.arch}" vs candidate="${ce.arch}"`);
  }
  if (be.runtime !== ce.runtime) {
    mismatches.push(`runtime mismatch: baseline="${be.runtime}" vs candidate="${ce.runtime}"`);
  }
  if (be.build !== ce.build) {
    mismatches.push(`build mismatch: baseline="${be.build}" vs candidate="${ce.build}"`);
  }
  if (be.lockfileHash !== ce.lockfileHash) {
    mismatches.push(
      `lockfileHash mismatch: baseline="${be.lockfileHash ?? ""}" vs candidate="${ce.lockfileHash ?? ""}"`,
    );
  }
  if (be.device !== ce.device) {
    mismatches.push(
      `device mismatch: baseline="${be.device ?? ""}" vs candidate="${ce.device ?? ""}"`,
    );
  }
  if (be.thermalRange !== ce.thermalRange) {
    mismatches.push(
      `thermalRange mismatch: baseline="${be.thermalRange ?? ""}" vs candidate="${ce.thermalRange ?? ""}"`,
    );
  }
  if (Boolean(be.emulator) !== Boolean(ce.emulator)) {
    mismatches.push(
      `emulator mismatch: baseline=${Boolean(be.emulator)} vs candidate=${Boolean(ce.emulator)}`,
    );
  }
  if (
    be.canvasWidth !== ce.canvasWidth ||
    be.canvasHeight !== ce.canvasHeight ||
    be.dpr !== ce.dpr ||
    be.viewWidth !== ce.viewWidth ||
    be.viewHeight !== ce.viewHeight
  ) {
    mismatches.push(
      `viewport mismatch: baseline=${be.canvasWidth}x${be.canvasHeight}@${be.dpr}(${be.viewWidth}x${be.viewHeight}) vs candidate=${ce.canvasWidth}x${ce.canvasHeight}@${ce.dpr}(${ce.viewWidth}x${ce.viewHeight})`,
    );
  }

  if (baseline.recipe !== candidate.recipe) mismatches.push("recipe mismatch");
  const ref = baseline.warmedRuns[0] ?? baseline.medianRun;
  const spatial = baseline.recipe === SPATIAL_RECIPE.name;
  const rounds = spatial ? SPATIAL_RECIPE.rounds : baseline.warmedRuns.length;
  const steps = spatial ? SPATIAL_RECIPE.steps : ref.workload.steps;
  const frames = spatial
    ? be.host === "headless"
      ? SPATIAL_RECIPE.headlessFrames
      : SPATIAL_RECIPE.displayedFrames
    : ref.frame.samples;
  const checkpoints =
    spatial && (be.host === "headless" || ref.checkpoint)
      ? SPATIAL_RECIPE.checkpoints
      : ref.checkpoint?.samples;
  if (baseline.warmedRuns.length !== candidate.warmedRuns.length)
    mismatches.push("warmed round count mismatch");
  for (const [name, report] of [
    ["baseline", baseline],
    ["candidate", candidate],
  ] as const) {
    if (!report.warmedRuns.length || report.warmedRuns.length < rounds)
      mismatches.push(name + " has insufficient warmed rounds");
    const seen = new Set<number>();
    for (const run of report.warmedRuns) {
      const label = name + " round " + run.round;
      if (seen.has(run.round)) mismatches.push(label + " repeated");
      seen.add(run.round);
      if (
        !steps ||
        !frames ||
        run.step.samples !== steps ||
        run.warmedSamples !== steps ||
        run.workload.steps !== steps ||
        run.coldSamples !== 0
      ) {
        mismatches.push(label + " incomplete step samples");
      }
      if (run.frame.samples !== frames) mismatches.push(label + " incomplete frame samples");
      if (run.checkpoint?.samples !== checkpoints || checkpoints === 0)
        mismatches.push(label + " incomplete checkpoint samples");
      if (
        spatial &&
        (run.workload.units !== SPATIAL_RECIPE.units ||
          run.workload.seed !== SPATIAL_RECIPE.seed ||
          run.workload.visibleCount !== SPATIAL_RECIPE.units)
      ) {
        mismatches.push(label + " incomplete spatial workload");
      }
      compareWorkloadFields(label, ref.workload, run.workload, requireLayout, mismatches);
    }
  }

  const addedMedianFrameMs = candidate.medianRun.frame.p50 - baseline.medianRun.frame.p50;
  const addedMeanFrameMs = candidate.medianRun.frame.mean - baseline.medianRun.frame.mean;
  const addedMedianStepMs = candidate.medianRun.step.p50 - baseline.medianRun.step.p50;
  const addedWorstFrameP95Ms = candidate.worstRun.frame.p95 - baseline.worstRun.frame.p95;

  const comparable = mismatches.length === 0;
  const withinBudget =
    options.maxAddedMedianFrameMs === undefined ||
    addedMedianFrameMs <= options.maxAddedMedianFrameMs;
  const unavailable = [...new Set([...baseline.unavailable, ...candidate.unavailable])];

  return {
    comparable,
    passed: comparable && withinBudget,
    mismatches,
    addedMedianFrameMs,
    addedMeanFrameMs,
    addedMedianStepMs,
    addedWorstFrameP95Ms,
    unavailable,
  };
}
