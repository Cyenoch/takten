import type { App, FrameInfo } from "@takten/core";
import type { TraceRecord, TraceRing } from "@takten/log/effect";

import { FRAME_HISTORY, FrameHistory } from "./frames";
import { Samples } from "./samples";

/** Frames kept for graphs: two seconds at 60 Hz. */
export const HISTORY = 120;
/** How fast averages follow. */
const FOLLOW = 0.1;
/** Name of the end-of-frame callback that writes into `FrameHistory`. */
export const RECORD_FRAME = "debug.record";
/** Default number of slowest startup/loading spans shown in the Time page. */
export const SPAN_ROWS = 12;

/** What one system or frame callback costs. */
export interface Timing {
  /** The phase of a system; "frame" for what runs once per frame. */
  readonly phase: string;
  readonly name: string;
  readonly enabled: boolean;
  /** Milliseconds per step or per frame, averaged over the last ones. */
  readonly ms: number;
}

/** One finished startup or loading span from `@takten/log/effect`'s `TraceRing`. */
export interface SpanTiming {
  readonly name: string;
  /** Milliseconds since 1970. */
  readonly start: number;
  readonly ms: number;
  readonly outcome: TraceRecord["outcome"];
}

/** Returns the slowest spans from a trace ring snapshot, longest duration first. */
export function slowestSpans(records: readonly TraceRecord[], limit = SPAN_ROWS): SpanTiming[] {
  if (records.length === 0 || limit <= 0) return [];
  return records
    .map(({ name, start, ms, outcome }) => ({ name, start, ms, outcome }))
    .sort((a, b) => b.ms - a.ms || b.start - a.start || a.name.localeCompare(b.name))
    .slice(0, limit);
}

/** Times in milliseconds. `update` and `record` read what the App's profiler measured. */
export class Timings {
  /** From one frame to the next: what the player sees. */
  readonly interval = new Samples(HISTORY);
  /** Work of the CPU in a frame, its steps included. */
  readonly frame = new Samples(HISTORY);
  /** Work of the CPU in a step. Only frames that ran one add a value. */
  readonly step = new Samples(HISTORY);
  /** Per-frame breakdown of the last 600 frames, in fixed-size typed arrays outside the World. */
  readonly frames = new FrameHistory(FRAME_HISTORY);
  private last: number | undefined;
  private currentInterval = 0;
  private readonly averages = new Map<object, number>();
  private pendingSystems = new Float32Array(0);
  private pendingStepMs = 0;
  private pendingSteps = 0;
  private stepStart: number | undefined;
  private attached = false;
  private active = true;

  constructor(
    private readonly app: App,
    private readonly now: () => number,
    private readonly traces?: Pick<TraceRing, "records">,
  ) {
    app.setProfiler(now);
  }

  /** Turn off while paused or replaying so recomputed steps and idle redraws are not recorded. */
  get recording(): boolean {
    return this.active;
  }

  set recording(on: boolean) {
    if (on === this.active) return;
    this.active = on;
    this.last = undefined;
    this.stepStart = undefined;
    this.resetPending();
  }

  /** Wires step accumulation and allocates fixed-size buffers once all systems and frames exist. */
  attach(): void {
    if (this.attached) return;
    this.attached = true;
    this.pendingSystems = new Float32Array(this.app.systems.length);
    this.frames.attach(this.app, RECORD_FRAME);
    this.app.onAfterStep(() => this.afterStep());
    this.app.onStepEnd(() => this.endStep());
  }

  /** @internal Called before each step. */
  beginStep(): void {
    if (!this.active) return;
    this.stepStart = this.now();
  }

  /** Call it at the start of the frame callbacks: their own times are then those of the frame before. */
  update({ steps, realDt }: FrameInfo): void {
    if (!this.active) return;
    const { app } = this;
    const now = this.now();
    this.currentInterval = this.last !== undefined ? now - this.last : realDt * 1000;
    if (this.last !== undefined) {
      this.interval.push(now - this.last);
      this.frame.push(app.lastFrameMs);
      for (const info of app.frames) this.follow(info);
    }
    this.last = now;
    if (steps === 0) return;
    this.step.push(app.lastStepMs);
    for (const info of app.systems) this.follow(info);
  }

  /** Call it after rendering finishes so every frame callback and system of this frame is included. */
  record({ steps }: FrameInfo): void {
    if (!this.active) {
      this.resetPending();
      return;
    }
    if (!this.attached) this.attach();
    if (steps === 0 && this.pendingSteps > 0) this.resetPending();
    let cpuMs = this.pendingStepMs;
    const { frames } = this.app;
    for (let i = 0; i < frames.length; i++) {
      const info = frames[i]!;
      if (info.name !== RECORD_FRAME) cpuMs += info.lastMs;
    }
    this.frames.push(this.app.stepIndex, steps, this.currentInterval, cpuMs, this.pendingSystems);
    this.resetPending();
  }

  /** Everything that is timed, the most expensive first. */
  list(): Timing[] {
    const { app, averages } = this;
    return [
      ...app.systems.map((s) => ({ ...s, ms: averages.get(s) ?? 0 })),
      ...app.frames.map((f) => ({
        phase: "frame",
        name: f.name,
        enabled: true,
        ms: averages.get(f) ?? 0,
      })),
    ]
      .map(({ phase, name, enabled, ms }) => ({ phase, name, enabled, ms }))
      .sort((a, b) => b.ms - a.ms);
  }

  /** Slowest finished startup/loading spans recorded in the attached trace ring. */
  spans(limit = SPAN_ROWS): SpanTiming[] {
    return this.traces ? slowestSpans(this.traces.records(), limit) : [];
  }

  private afterStep(): void {
    if (!this.active) return;
    const { systems } = this.app;
    const { pendingSystems } = this;
    for (let i = 0; i < systems.length; i++) {
      pendingSystems[i] = (pendingSystems[i] as number) + systems[i]!.lastMs;
    }
    this.pendingSteps++;
  }

  private endStep(): void {
    const start = this.stepStart;
    this.stepStart = undefined;
    if (!this.active || start === undefined) return;
    this.pendingStepMs += this.now() - start;
  }

  private resetPending(): void {
    this.pendingSystems.fill(0);
    this.pendingStepMs = 0;
    this.pendingSteps = 0;
  }

  private follow(info: { readonly lastMs: number }): void {
    const before = this.averages.get(info) ?? info.lastMs;
    this.averages.set(info, before + (info.lastMs - before) * FOLLOW);
  }
}
