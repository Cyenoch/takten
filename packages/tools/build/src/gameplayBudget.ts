import {
  missingDeviceFrames,
  summarizeDeviceFrames,
  summarizeWindow,
  type DeviceTrace,
} from "@takten/debug";
import type { TargetBudgetReport } from "./targetAudit";
import { decodeTaktenReproRecording, parseTaktenRepro } from "@takten/report";
import { bytesToBase64 } from "@takten/replay";
import { createHash } from "node:crypto";

export function gameplayIdentity(trace: DeviceTrace) {
  if (!trace.replay) throw Error("[gameplay] missing replay");
  const recording = decodeTaktenReproRecording(parseTaktenRepro(trace.replay));
  const hash = createHash("sha256").update(
    JSON.stringify([recording.inputs, recording.firstStep, recording.stepRate]),
  );
  const states = createHash("sha256");
  for (const step of recording.steps) {
    hash.update(step.beforeInput ? bytesToBase64(step.beforeInput) : "-").update(step.input);
    states.update(step.hash.toString(16).padStart(8, "0"));
  }
  return { inputDigest: hash.digest("hex"), stateDigest: states.digest("hex") };
}

export const gameplayBudgets = {
  version: 1,
  warmRuns: 5,
  frames: 600,
  soakMs: 600_000,
  transitions: 20,
  targets: {
    web: { 30: [33.4, 66.7], 60: [16.7, 33.4] },
    wechat: { 30: [33.4, 66.7], 60: [16.7, 33.4] },
    douyin: { 30: [33.4, 66.7], 60: [16.7, 33.4] },
  },
  relative: { startupMs: 1.1, firstInputMs: 1.1, peakHeapBytes: 1.1, correctionP95: 1.1 },
} as const;
export interface GameplayEvidence {
  readonly version: 1;
  readonly target: keyof typeof gameplayBudgets.targets;
  readonly evidence: "build" | "headless" | "desktop" | "emulator" | "physical";
  readonly device: string;
  readonly deviceClass: string;
  readonly runtime: string;
  readonly os: string;
  readonly thermalRange: string;
  readonly buildMode: string;
  readonly game: string;
  readonly revision: string;
  readonly content: string;
  readonly physics: string;
  readonly inputDigest: string;
  readonly stateDigest: string;
  readonly seed: number;
  readonly hz: 30 | 60;
  readonly package?: TargetBudgetReport;
  readonly cold?: {
    readonly startupMs: number;
    readonly firstInputMs: number;
    readonly responseAtMs: number;
  };
  readonly warmed: readonly DeviceTrace[];
  readonly soak?: {
    readonly durationMs: number;
    readonly recording: string;
    readonly offlineRecovered: boolean;
    readonly transitions: readonly {
      readonly step: number;
      readonly hash: number;
      readonly entities: number;
      readonly resources: number;
      readonly heapBytes: number;
      readonly inputs: number;
      readonly audioResumes: number;
      readonly suspends: number;
      readonly returns: number;
      readonly uiReady: boolean;
    }[];
  };
}

function span(values: number[]) {
  if (!values.length) return;
  const { p50, max } = summarizeWindow(values);
  return { median: p50, min: Math.min(...values), max };
}

function matchesSoak(evidence: GameplayEvidence, trace: DeviceTrace | undefined) {
  const soak = evidence.soak;
  if (!soak || !trace) return false;
  try {
    const bundle = parseTaktenRepro(soak.recording);
    if (
      bundle.formatVersion !== 2 ||
      bundle.revision !== evidence.revision ||
      bundle.seed !== evidence.seed ||
      bundle.environment.platformTarget !== evidence.target ||
      bundle.codeHash !== trace.codeHash ||
      bundle.contentHash !== evidence.content ||
      bundle.layoutHash !== trace.layoutHash
    )
      return false;
    const recording = decodeTaktenReproRecording(bundle);
    return soak.transitions.every(
      ({ step, hash }, index) =>
        step > (soak.transitions[index - 1]?.step ?? recording.firstStep) &&
        Number.isInteger(hash) &&
        recording.steps[step - recording.firstStep - 1]?.hash === hash,
    );
  } catch {
    return false;
  }
}

function statistics(evidence: GameplayEvidence) {
  const runs = evidence.warmed
    .filter((trace) => trace.frames.length > 0)
    .map((trace) => ({
      run: trace.run,
      phases: summarizeDeviceFrames(trace),
      interval: summarizeWindow(trace.frames.map((row) => row.intervalMs)),
      heap: trace.frames.flatMap((row) => (row.heapBytes === undefined ? [] : [row.heapBytes])),
      corrections: trace.frames.flatMap((row) => (row.correction ? [row.correction.ms] : [])),
    }));
  const phases = Array.from(
    new Set(runs.flatMap((run) => run.phases.map((p) => p.phase))),
    (phase) => {
      const samples = runs.flatMap((run) => run.phases.filter((p) => p.phase === phase));
      const metrics = Array.from(
        new Set(samples.flatMap((row) => Object.keys(row.windows))),
        (metric) => {
          const windows = samples.flatMap((row) =>
            row.windows[metric] ? [row.windows[metric]] : [],
          );
          return {
            metric,
            runs: windows.length,
            p50: span(windows.map((row) => row.p50)),
            p95: span(windows.map((row) => row.p95)),
            p99: span(windows.map((row) => row.p99)),
          };
        },
      );
      return { phase, metrics };
    },
  );
  const peak = span(
    runs.flatMap((run) =>
      run.heap.length === run.interval.samples && run.heap.length ? [Math.max(...run.heap)] : [],
    ),
  );
  const correction = span(
    runs.flatMap((run) => (run.corrections.length ? [summarizeWindow(run.corrections).p95] : [])),
  );
  const cold = evidence.cold;
  return {
    runs,
    phases,
    intervalP95: span(runs.map((run) => run.interval.p95)),
    intervalP99: span(runs.map((run) => run.interval.p99)),
    peak,
    correction,
    relative: {
      startupMs: cold?.startupMs,
      firstInputMs: cold ? cold.responseAtMs - cold.firstInputMs : undefined,
      peakHeapBytes: runs.every((run) => run.heap.length === run.interval.samples)
        ? peak?.median
        : undefined,
      correctionP95: runs.every((run) => run.corrections.length) ? correction?.median : undefined,
    },
  };
}

/** All missing observations remain open, even when other metrics fit the budget. */
export function qualifyGameplay(candidate: GameplayEvidence, baseline?: GameplayEvidence) {
  const missing: string[] = [];
  const mismatches: string[] = [];
  const ref = candidate.warmed[0];
  if (baseline)
    for (const key of [
      "version",
      "target",
      "evidence",
      "device",
      "deviceClass",
      "runtime",
      "os",
      "thermalRange",
      "buildMode",
      "game",
      "content",
      "physics",
      "inputDigest",
      "stateDigest",
      "seed",
      "hz",
    ] as const) {
      if (candidate[key] !== baseline[key]) mismatches.push(key);
    }
  for (const source of baseline ? [candidate, baseline] : [candidate]) {
    const runs = source.warmed;
    if (
      runs.length !== gameplayBudgets.warmRuns ||
      new Set(runs.map((t) => t.run)).size !== runs.length
    )
      missing.push(source.revision + " · five independent runs");
    if (
      !source.revision ||
      !source.device ||
      !source.deviceClass ||
      !source.runtime ||
      !source.os ||
      !source.thermalRange ||
      !source.game ||
      !source.physics ||
      !source.buildMode ||
      !source.content
    )
      missing.push("host or build identity");
    if (source.evidence !== "physical") missing.push(source.target + " · physical device");
    if (
      !source.cold ||
      !Object.values(source.cold).every((n) => Number.isFinite(n) && n >= 0) ||
      source.cold.responseAtMs < source.cold.firstInputMs ||
      source.cold.firstInputMs < source.cold.startupMs
    )
      missing.push(source.revision + " · cold start and input");
    for (const trace of runs) {
      if (trace.replay) {
        const identity = gameplayIdentity(trace);
        if (
          identity.inputDigest !== source.inputDigest ||
          identity.stateDigest !== source.stateDigest
        )
          mismatches.push(trace.run + " · input or step hashes");
      }
      if (!trace.revision) missing.push(trace.run + " · project revision");
      if (
        !trace.entries.some((entry) => entry.name === "render.draw") ||
        trace.frames.some(
          (row) =>
            !row.passCosts.length ||
            row.splits.length !== row.breakCount ||
            (row.draws > 0 && !row.splits.length) ||
            row.missing.some((reason) => reason !== "unattributed upload bytes"),
        )
      )
        missing.push(trace.run + " · diagnostics");
      if (trace.revision && trace.revision !== source.revision)
        mismatches.push(trace.run + " · project revision");
      const phases = trace.frames.map((row) => row.phase);
      const fight = phases.indexOf("battle");
      const transition = phases.indexOf("transition", fight + 1);
      if (fight < 0 || transition < 0 || phases.indexOf("restart", transition + 1) < 0)
        missing.push(trace.run + " · battle, transition and restart");
      if (
        trace.host !== source.target ||
        trace.seed !== source.seed ||
        trace.contentHash !== source.content ||
        trace.codeHash !== runs[0]?.codeHash
      )
        mismatches.push(trace.run + " · host, seed or revision");
      if (
        !trace.replay ||
        trace.frames.length < gameplayBudgets.frames ||
        missingDeviceFrames(trace).length ||
        trace.frames.some((row) => !row.presents)
      )
        missing.push(trace.run + " · recording or displayed frames");
      if (ref) {
        for (const key of ["quality", "backend", "width", "height", "dpr", "layoutHash"] as const)
          if (trace[key] !== ref[key]) mismatches.push(trace.run + " · " + key);
        if (
          trace.frames.some((row, i) => {
            const expected = ref.frames[i];
            return (
              !expected ||
              row.step !== expected.step ||
              row.steps !== expected.steps ||
              row.phase !== expected.phase
            );
          })
        )
          mismatches.push(trace.run + " · workload boundaries");
      }
    }
  }
  const soak = candidate.soak;
  if (!candidate.package) missing.push("package report");
  else if (
    candidate.package.target !== candidate.target ||
    candidate.package.revision !== candidate.revision ||
    !candidate.package.sizes.length ||
    candidate.package.issues.some((issue) => issue.severity === "error") ||
    candidate.package.sizes.some(
      (size) => size.used > Math.min(size.budget ?? Infinity, size.limit ?? Infinity),
    )
  )
    mismatches.push("package target or budget");
  if (
    !soak ||
    !Number.isFinite(soak.durationMs) ||
    soak.durationMs < gameplayBudgets.soakMs ||
    soak.transitions.length < gameplayBudgets.transitions ||
    !soak.recording
  )
    missing.push("ten-minute soak and 20 transitions");
  if (!soak?.offlineRecovered) missing.push("offline recovery");
  if (soak && !matchesSoak(candidate, ref)) mismatches.push("soak recording");
  const failures =
    soak?.transitions.flatMap((row, i) => {
      const initial = soak.transitions[0]!;
      return !Number.isFinite(row.heapBytes) ||
        row.heapBytes < 0 ||
        row.entities !== initial.entities ||
        row.resources !== initial.resources ||
        row.suspends !== 1 ||
        row.returns !== 1 ||
        row.inputs !== 1 ||
        row.audioResumes !== 1 ||
        !row.uiReady
        ? [i + 1]
        : [];
    }) ?? [];
  const stats = statistics(candidate);
  const previous = baseline && statistics(baseline);
  const [p95, p99] = gameplayBudgets.targets[candidate.target][candidate.hz];
  const metrics: {
    metric: string;
    actual?: number;
    limit?: number;
    verdict: "pass" | "fail" | "missing" | "incomparable";
  }[] = [];
  function check(metric: string, actual: number | undefined, limit: number | undefined) {
    const verdict = mismatches.length
      ? "incomparable"
      : actual === undefined ||
          limit === undefined ||
          !Number.isFinite(actual) ||
          !Number.isFinite(limit) ||
          actual < 0 ||
          limit < 0
        ? "missing"
        : actual > limit
          ? "fail"
          : "pass";
    metrics.push({ metric, actual, limit, verdict });
  }
  check("intervalP95", stats.intervalP95?.median, p95);
  check("intervalP99", stats.intervalP99?.median, p99);
  for (const key of ["startupMs", "firstInputMs", "peakHeapBytes", "correctionP95"] as const) {
    const prior = previous?.relative[key];
    check(
      key,
      stats.relative[key],
      prior === undefined ? undefined : prior * gameplayBudgets.relative[key],
    );
  }
  const passed =
    !mismatches.length &&
    !missing.length &&
    !failures.length &&
    metrics.every((m) => m.verdict === "pass");
  return {
    version: gameplayBudgets.version,
    target: candidate.target,
    device: candidate.device,
    evidence: candidate,
    passed,
    metrics,
    stats,
    missing,
    mismatches,
    failedTransitions: failures,
  };
}
