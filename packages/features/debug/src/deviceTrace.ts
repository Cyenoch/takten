import { utf8ByteLength } from "@takten/ecs";
import type { FrameHistory, TimedEntry } from "./frames";
import { summarizeWindow, type PerformanceWindow } from "./benchmark";

export const DEVICE_TRACE_LIMITS = {
  frames: 600,
  bytes: 8 * 1024 * 1024,
  replayBytes: 2 * 1024 * 1024,
  durationMs: 30_000,
  steps: 72_000,
  details: 64,
} as const;

export interface DeviceFrame {
  readonly frame: number;
  readonly generation: number;
  readonly epoch: number;
  readonly step: number;
  readonly steps: number;
  readonly phase: string;
  readonly timestampMs: number;
  readonly intervalMs: number;
  readonly cpuMs: number;
  readonly simulationMs: number;
  readonly systems: readonly number[];
  readonly gpuMs?: number;
  readonly gpuUnavailable?: string;
  readonly heapBytes?: number;
  readonly residentBytes?: number;
  readonly uploadBytes: number;
  readonly textureBytes: number;
  readonly targetBytes: number;
  readonly draws: number;
  readonly visible: number;
  readonly programs: number;
  readonly passes: number;
  readonly presents: number;
  readonly breakCount: number;
  readonly correction?: { readonly steps: number; readonly ms: number };
  /** The current replay holds corrected inputs for this observed prediction. */
  readonly corrected?: true;
  readonly passCosts: readonly {
    readonly id: string;
    readonly cpuMs: number;
    readonly draws: number;
    readonly material?: string;
  }[];
  readonly sprites?: readonly {
    readonly entity: number;
    readonly world: "game" | "presentation";
    readonly texture: string;
    readonly matrix: Readonly<import("@takten/math").Mat2d>;
    readonly anchor: readonly [number, number];
    readonly trim?: readonly [number, number, number, number];
    readonly camera?: Readonly<import("@takten/math").Mat2d>;
    readonly view?: number;
  }[];
  readonly splits: readonly {
    readonly passId: string;
    readonly drawIndex: number;
    readonly reason: string;
    readonly detail: string;
    readonly entity?: number;
    readonly world?: "game" | "presentation";
    readonly material?: string;
    readonly texture?: number;
    readonly asset?: string;
    readonly sourceSlots?: number;
    readonly ineligible?: string;
    readonly view?: {
      readonly world: "game" | "presentation";
      readonly entity: number;
      readonly destination?: number;
      readonly seat?: number;
    };
  }[];
  readonly uploads: readonly {
    readonly owner: string;
    readonly bytes: number;
    readonly id: number;
  }[];
  readonly missing: readonly string[];
}

export interface DeviceTrace {
  readonly version: 1;
  readonly run: string;
  readonly host: string;
  readonly backend: string;
  readonly quality: string;
  readonly width: number;
  readonly height: number;
  readonly dpr: number;
  readonly buildId?: string;
  readonly revision?: string;
  readonly spriteGenerations?: Readonly<Record<string, string>>;
  readonly codeHash: string;
  readonly contentHash: string;
  readonly layoutHash: string;
  readonly seed: number;
  readonly first: number;
  readonly through: number;
  readonly elapsedMs: number;
  readonly entries: readonly TimedEntry[];
  readonly frames: readonly DeviceFrame[];
  readonly replay?: string;
  readonly replayUnavailable?: string;
}

/** Inclusive ranges. The prefix may have expired from the ring before transfer. */
export function missingDeviceFrames(trace: Pick<DeviceTrace, "first" | "through" | "frames">) {
  const gaps: { from: number; through: number }[] = [];
  let next = trace.first;
  for (const row of trace.frames) {
    if (row.frame < next || row.frame > trace.through)
      throw new Error("[trace] invalid frame order or range");
    if (row.frame > next) gaps.push({ from: next, through: row.frame - 1 });
    next = row.frame + 1;
  }
  if (next <= trace.through) gaps.push({ from: next, through: trace.through });
  return gaps;
}

/** Read only at export. A late result must still match the original generation and timeline. */
export function deviceGpu(history: FrameHistory, frame: number, generation: number, epoch: number) {
  const row = history.frame3D(frame);
  if (!row || row.epoch !== epoch || row.stale) return { gpuUnavailable: "expired" };
  if (row.deviceGeneration !== generation) return { gpuUnavailable: "loss" };
  if (row.gpuMs !== undefined) return { gpuMs: row.gpuMs };
  return {
    gpuUnavailable:
      row.gpuUnavailable === "pending" ? "expired" : (row.gpuUnavailable ?? "not_requested"),
  };
}

/** Byte accounting includes separators and UTF-8. Keep the newest complete rows on overflow. */
export function encodeDeviceTrace(trace: DeviceTrace): string {
  const { frames, ...header } = trace;
  const prefix = JSON.stringify(header).slice(0, -1) + ',"frames":[';
  let bytes = utf8ByteLength(prefix) + 2;
  if (bytes > DEVICE_TRACE_LIMITS.bytes) throw new RangeError("[trace] header exceeds byte limit");
  const rows: string[] = [];
  for (let i = frames.length - 1; i >= 0 && rows.length < DEVICE_TRACE_LIMITS.frames; i--) {
    const row = JSON.stringify(frames[i]);
    bytes += utf8ByteLength(row) + Number(rows.length > 0);
    if (bytes > DEVICE_TRACE_LIMITS.bytes) break;
    rows.push(row);
  }
  return prefix + rows.reverse().join(",") + "]}";
}

export function summarizeDeviceFrames(trace: Pick<DeviceTrace, "frames" | "entries">) {
  const phases = new Map<string, DeviceFrame[]>();
  for (const row of trace.frames) {
    let rows = phases.get(row.phase);
    if (!rows) phases.set(row.phase, (rows = []));
    rows.push(row);
  }
  return Array.from(phases, ([phase, rows]) => {
    const windows: Record<string, PerformanceWindow> = {};
    function metric(name: string, get: (row: DeviceFrame) => number | undefined) {
      const values = rows
        .map(get)
        .filter((n): n is number => n !== undefined && n >= 0 && Number.isFinite(n));
      if (values.length) windows[name] = summarizeWindow(values);
    }
    for (const key of [
      "intervalMs",
      "cpuMs",
      "simulationMs",
      "steps",
      "gpuMs",
      "heapBytes",
      "residentBytes",
      "uploadBytes",
      "textureBytes",
      "targetBytes",
      "draws",
      "visible",
      "passes",
      "programs",
      "breakCount",
    ] as const)
      metric(key, (row) => row[key]);
    const draw = trace.entries.findIndex(
      (entry) => !entry.isSystem && entry.name === "render.draw",
    );
    if (draw >= 0) metric("submissionMs", (row) => row.systems[draw]);
    metric("correctionMs", (row) => row.correction?.ms);
    metric("correctionSteps", (row) => row.correction?.steps);
    const gpuUnavailable = Array.from(
      new Set(rows.flatMap((row) => (row.gpuUnavailable ? [row.gpuUnavailable] : []))),
    );
    const systems = trace.entries.map(({ phase, name }, index) => ({
      phase,
      name,
      ...summarizeWindow(rows.map((row) => row.systems[index]!)),
    }));
    return { phase, count: rows.length, windows, gpuUnavailable, systems };
  });
}
