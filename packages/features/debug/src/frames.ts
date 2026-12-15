import type { App } from "@takten/core";

/** Frames kept in the per-frame profiler history (ten seconds at 60 Hz). */
export const FRAME_HISTORY = 600;

/** One timed system or frame callback tracked by `FrameHistory`. */
export interface TimedEntry {
  /** Simulation phase, or `"frame"` for a per-frame callback. */
  readonly phase: string;
  readonly name: string;
  readonly isSystem: boolean;
}

/** What one system or frame callback took in a recorded frame, beside its usual cost. */
export interface FrameTiming {
  readonly phase: string;
  readonly name: string;
  readonly enabled: boolean;
  /** Milliseconds in that frame (sum of all steps in the frame for systems). */
  readonly ms: number;
  /** Mean milliseconds per recorded frame. */
  readonly usualMs: number;
}

/** Summary of one recorded frame. */
export interface FrameRecord {
  /** Monotonic frame id (0, 1, 2, ...), stable even as the ring wraps. */
  readonly id: number;
  /** `app.stepIndex` at the end of the frame (after the last step it ran). */
  readonly step: number;
  /** How many simulation steps ran in this frame. */
  readonly steps: number;
  /** Milliseconds since the previous recorded frame. */
  readonly intervalMs: number;
  /** Total CPU milliseconds spent in this frame. */
  readonly cpuMs: number;
  /** True after the run rewound to an earlier step and continued another way. */
  readonly stale: boolean;
}

/**
 * Fixed-size ring buffer of per-frame timings outside the World.
 * Pushing a frame allocates nothing; reading one frame's breakdown computes usual times on demand.
 */
export class FrameHistory {
  private app: App | undefined;
  private entriesList: TimedEntry[] = [];
  private frameIndices: number[] = [];
  private sysCount = 0;
  private entryCount = 0;
  private readonly steps: Int32Array;
  private readonly stepCounts: Uint16Array;
  private readonly intervals: Float32Array;
  private readonly cpus: Float32Array;
  private readonly staleFlags: Uint8Array;
  private entryMs = new Float32Array(0);
  private next = 0;
  private filled = 0;
  private count = 0;

  constructor(readonly capacity: number = FRAME_HISTORY) {
    this.steps = new Int32Array(capacity);
    this.stepCounts = new Uint16Array(capacity);
    this.intervals = new Float32Array(capacity);
    this.cpus = new Float32Array(capacity);
    this.staleFlags = new Uint8Array(capacity);
  }

  /** Called once all systems and frame callbacks of `app` are registered. */
  attach(app: App, ignoreFrame?: string): void {
    if (this.app) return;
    this.app = app;
    this.sysCount = app.systems.length;
    const entries: TimedEntry[] = app.systems.map(({ phase, name }) => ({
      phase,
      name,
      isSystem: true,
    }));
    const frameIndices: number[] = [];
    for (let i = 0; i < app.frames.length; i++) {
      const info = app.frames[i]!;
      if (info.name === ignoreFrame) continue;
      frameIndices.push(i);
      entries.push({ phase: "frame", name: info.name, isSystem: false });
    }
    this.entriesList = entries;
    this.frameIndices = frameIndices;
    this.entryCount = entries.length;
    this.entryMs = new Float32Array(this.capacity * this.entryCount);
  }

  get entries(): readonly TimedEntry[] {
    return this.entriesList;
  }

  /** Frames currently in the buffer, at most `capacity`. */
  get length(): number {
    return this.filled;
  }

  /** Total frames recorded since the start. */
  get total(): number {
    return this.count;
  }

  /** Records one frame with zero allocations. */
  push(
    step: number,
    stepCount: number,
    intervalMs: number,
    cpuMs: number,
    systemMs: Float32Array,
  ): void {
    const slot = this.next;
    this.steps[slot] = step;
    this.stepCounts[slot] = stepCount;
    this.intervals[slot] = intervalMs;
    this.cpus[slot] = cpuMs;
    this.staleFlags[slot] = 0;
    const { entryCount, sysCount, entryMs, frameIndices } = this;
    const base = slot * entryCount;
    for (let i = 0; i < sysCount; i++) {
      entryMs[base + i] = systemMs[i] as number;
    }
    const frames = this.app?.frames;
    if (frames) {
      for (let i = 0; i < frameIndices.length; i++) {
        entryMs[base + sysCount + i] = frames[frameIndices[i] as number]!.lastMs;
      }
    }
    this.next = (slot + 1) % this.capacity;
    if (this.filled < this.capacity) this.filled++;
    this.count++;
  }

  /** Marks recorded frames whose step was replaced after rewinding to `step`. */
  markRewound(step: number): void {
    for (let i = 0; i < this.filled; i++) {
      if ((this.steps[i] as number) > step) this.staleFlags[i] = 1;
    }
  }

  /** Monotonic id of frame `index` (`0` is oldest, `length - 1` is newest). */
  idAt(index: number): number {
    this.checkIndex(index);
    return this.count - this.filled + index;
  }

  stepAt(index: number): number {
    return this.steps[this.slot(index)] as number;
  }

  stepCountAt(index: number): number {
    return this.stepCounts[this.slot(index)] as number;
  }

  intervalAt(index: number): number {
    return this.intervals[this.slot(index)] as number;
  }

  cpuAt(index: number): number {
    return this.cpus[this.slot(index)] as number;
  }

  isStaleAt(index: number): boolean {
    return this.staleFlags[this.slot(index)] !== 0;
  }

  frameAt(index: number): FrameRecord {
    const s = this.slot(index);
    return {
      id: this.count - this.filled + index,
      step: this.steps[s] as number,
      steps: this.stepCounts[s] as number,
      intervalMs: this.intervals[s] as number,
      cpuMs: this.cpus[s] as number,
      stale: this.staleFlags[s] !== 0,
    };
  }

  /** Index (`0 .. length - 1`) of a frame id, or `-1` if it was overwritten. */
  indexOfId(id: number): number {
    const index = id - (this.count - this.filled);
    return index >= 0 && index < this.filled ? index : -1;
  }

  /**
   * Latest non-stale frame that ran the step after which `step` steps were done, or `-1` if none is in the buffer.
   * Without one, a frame that ran no step while the game was there.
   */
  indexOfStep(step: number): number {
    let fallback = -1;
    for (let i = this.filled - 1; i >= 0; i--) {
      const s = this.slot(i);
      if (this.staleFlags[s] !== 0) continue;
      const frameStep = this.steps[s] as number;
      const count = this.stepCounts[s] as number;
      if (frameStep === step) {
        if (count > 0) return i;
        if (fallback < 0) fallback = i;
      } else if (count > 1 && frameStep > step && frameStep - count < step) {
        return i;
      }
    }
    return fallback;
  }

  maxCpu(): number {
    let max = 0;
    for (let i = 0; i < this.filled; i++) {
      const v = this.cpus[i] as number;
      if (v > max) max = v;
    }
    return max;
  }

  maxInterval(): number {
    let max = 0;
    for (let i = 0; i < this.filled; i++) {
      const v = this.intervals[i] as number;
      if (v > max) max = v;
    }
    return max;
  }

  /** Systems and frame callbacks for frame `index`, slowest first, with their usual per-frame cost. */
  timingsAt(index: number): FrameTiming[] {
    const s = this.slot(index);
    const { entryCount, sysCount, filled, entryMs, entriesList, app } = this;
    const base = s * entryCount;
    const result: FrameTiming[] = [];
    for (let j = 0; j < entryCount; j++) {
      let sum = 0;
      for (let k = 0; k < filled; k++) sum += entryMs[k * entryCount + j] as number;
      const entry = entriesList[j]!;
      result.push({
        phase: entry.phase,
        name: entry.name,
        enabled: j < sysCount ? (app?.systems[j]?.enabled ?? true) : true,
        ms: entryMs[base + j] as number,
        usualMs: filled === 0 ? 0 : sum / filled,
      });
    }
    result.sort((a, b) => b.ms - a.ms || b.usualMs - a.usualMs || a.name.localeCompare(b.name));
    return result;
  }

  private checkIndex(index: number): void {
    if (!Number.isInteger(index) || index < 0 || index >= this.filled) {
      throw new RangeError(`[debug] frame index ${index} out of range (0..${this.filled - 1})`);
    }
  }

  private slot(index: number): number {
    this.checkIndex(index);
    const oldest = this.filled < this.capacity ? 0 : this.next;
    return (oldest + index) % this.capacity;
  }
}
