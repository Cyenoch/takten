import type { App, FrameClock, FrameClockEvent, FrameInfo } from "@takten/core";
import type { TraceRecord, TraceRing } from "@takten/log/effect";
import { Render, type GpuTimingSample } from "@takten/render";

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

interface PerformanceWithMemory {
  readonly memory?: { readonly usedJSHeapSize?: number };
}

function readJsHeapBytes(): number | undefined {
  const perf = (globalThis as { readonly performance?: PerformanceWithMemory }).performance;
  const used = perf?.memory?.usedJSHeapSize;
  return typeof used === "number" && Number.isFinite(used) && used >= 0 ? used : undefined;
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
  private disposed = false;
  private active = true;
  private readonly pendingRequests = new Map<number, string>();
  private intervalRequests: string[] = [];
  private intervalCycleId = -1;
  private intervalTimestampMs = Number.NaN;
  private intervalAppFrames = 0;
  private intervalCallbacks: string[] = [];
  private pendingRenderGpu: GpuTimingSample | undefined;
  private readonly renderSeqToFrameId = new Map<number, number>();
  private readonly frameIdToRenderSeq = new Map<number, number>();
  private readonly cleanups: (() => void)[] = [];
  private readonly observers = new Set<(frame: number) => void>();

  /** Runs synchronously after the renderer and this frame's history row are both available. */
  onRecorded(observer: (frame: number) => void): () => void {
    this.observers.add(observer);
    return () => this.observers.delete(observer);
  }

  constructor(
    private readonly app: App,
    private readonly defaultClock: () => number,
    private readonly traces?: Pick<TraceRing, "records">,
    private readonly clock?: Pick<FrameClock, "onFrameEvent">,
  ) {
    app.setProfiler(defaultClock);
  }

  private now(): number {
    return (this.app.profilerClock ?? this.defaultClock)();
  }

  /** Turn off while paused or replaying so recomputed steps and idle redraws are not recorded. */
  get recording(): boolean {
    return this.active;
  }

  set recording(on: boolean) {
    if (on === this.active) return;
    if (!on) this.cancelMappedGpuQueries();
    this.active = on;
    this.last = undefined;
    this.stepStart = undefined;
    this.resetPending();
    this.resetIntervalState();
  }

  /** Wires step accumulation, clock provenance, seek epochs and GPU timing listeners. */
  attach(): void {
    if (this.attached || this.disposed) return;
    this.attached = true;
    this.pendingSystems = new Float32Array(this.app.systems.length);
    this.frames.attach(this.app, RECORD_FRAME);
    // Exclude work done outside app.frame, including seeks. A frame can resimulate without advancing.
    this.cleanups.push(
      this.app.onFrameStart(() => {
        if (this.pendingSteps > 0) this.resetPending();
      }),
    );
    this.frames.setOverwriteHandler((expiredId) => {
      const seq = this.frameIdToRenderSeq.get(expiredId);
      if (seq !== undefined) {
        this.frameIdToRenderSeq.delete(expiredId);
        this.renderSeqToFrameId.delete(seq);
        this.app.tryGet(Render)?.expireGpuTiming?.(seq);
      }
    });
    this.cleanups.push(this.app.onAfterStep(() => this.afterStep()));
    this.cleanups.push(this.app.onStepEnd(() => this.endStep()));
    this.cleanups.push(
      this.app.onTimelineSeek((deltaSteps) => {
        if (deltaSteps === 1 && this.app.executionPhase === "stepping_once") return;
        this.frames.markRewound(this.app.stepIndex);
        this.last = undefined;
      }),
    );
    if (this.clock?.onFrameEvent) {
      this.cleanups.push(this.clock.onFrameEvent((event) => this.onClockEvent(event)));
    }
    const render = this.app.tryGet(Render);
    if (render) {
      this.cleanups.push(render.onGpuTiming((sample) => this.onGpuTiming(sample)));
    }
  }

  /** Detaches all App, clock and renderer subscriptions cleanly. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.frames.setOverwriteHandler(undefined);
    this.cancelMappedGpuQueries();
    this.active = false;
    this.resetIntervalState();
    for (let i = this.cleanups.length - 1; i >= 0; i--) {
      this.cleanups[i]!();
    }
    this.cleanups.length = 0;
    this.observers.clear();
    this.app.setProfiler(undefined);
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
    // Rendering succeeded but a later callback threw before the history slot was published.
    if (this.pendingRenderGpu) {
      app.tryGet(Render)?.expireGpuTiming?.(this.pendingRenderGpu.frame);
      this.pendingRenderGpu = undefined;
    }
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
    let cpuMs = this.pendingStepMs;
    const { frames } = this.app;
    for (let i = 0; i < frames.length; i++) {
      const info = frames[i]!;
      if (info.name !== RECORD_FRAME) cpuMs += info.lastMs;
    }
    const ts = this.app.frameTimestampMs ?? this.now();
    const cycleId = this.app.frameCycleId ?? -1;
    const sameCycle =
      cycleId >= 0 ? cycleId === this.intervalCycleId : ts === this.intervalTimestampMs;
    if (!sameCycle) {
      this.intervalCycleId = cycleId;
      this.intervalTimestampMs = ts;
      this.intervalAppFrames = 0;
      this.intervalCallbacks = [];
      this.intervalRequests = [];
    }
    this.intervalAppFrames++;
    const owner = this.app.frameOwner;
    if (!this.intervalCallbacks.includes(owner)) {
      this.intervalCallbacks.push(owner);
    }
    const render = this.app.tryGet(Render);
    const requestOwners = this.intervalRequests.slice();
    const callbackOwners =
      this.intervalCallbacks.length > 0 ? this.intervalCallbacks.slice() : undefined;
    const pendingGpu = this.pendingRenderGpu;
    this.pendingRenderGpu = undefined;
    const gpuMs = pendingGpu?.gpuMs;
    const gpuUnavailable =
      gpuMs !== undefined
        ? undefined
        : (pendingGpu?.unavailable ??
          (render ? (render.gpuTimingSupported ? "not_requested" : "unsupported") : "unsupported"));
    const heapBytes = readJsHeapBytes();

    const frameId = this.frames.push(
      this.app.stepIndex,
      steps,
      this.currentInterval,
      cpuMs,
      this.pendingSystems,
      {
        epoch: this.app.timelineEpoch,
        simulationMs: this.pendingStepMs,
        timestampMs: ts,
        ...(cycleId >= 0 ? { cycleId } : {}),
        owner,
        frameRequests: requestOwners.length,
        requestOwners,
        appFrames: this.intervalAppFrames,
        draws: render?.stats.draws ?? 0,
        textureBytes: render?.stats.textureBytes ?? 0,
        entities: this.app.world.aliveCount,
        presents: render?.lastFramePresents ?? 0,
        offscreenWrites: render?.lastFrameOffscreenWrites ?? 0,
        deviceGeneration: pendingGpu?.deviceGeneration ?? render?.deviceGeneration ?? 0,
        ...(gpuMs !== undefined ? { gpuMs } : {}),
        ...(gpuUnavailable !== undefined ? { gpuUnavailable } : {}),
        ...(callbackOwners !== undefined ? { callbackOwners } : {}),
        ...(render ? { resources: render.renderResources() } : {}),
        budgetSampler: (visit) => this.app.sampleBudgets(visit),
        ...(heapBytes !== undefined ? { heapBytes } : {}),
      },
    );
    if (pendingGpu !== undefined && pendingGpu.unavailable === "pending") {
      this.renderSeqToFrameId.set(pendingGpu.frame, frameId);
      this.frameIdToRenderSeq.set(frameId, pendingGpu.frame);
    }
    this.resetPending();
    for (const observer of this.observers) observer(frameId);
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

  private onClockEvent(event: FrameClockEvent): void {
    if (!this.active || (event.app && event.app !== this.app)) return;
    if (event.kind === "request") {
      this.pendingRequests.set(event.handle, event.owner);
    } else {
      const request = this.pendingRequests.get(event.handle);
      this.pendingRequests.delete(event.handle);
      if (event.kind === "cancel") return;
      const cycleId = event.cycleId ?? -1;
      const sameCycle =
        cycleId >= 0
          ? cycleId === this.intervalCycleId
          : event.timestampMs === this.intervalTimestampMs;
      if (!sameCycle) {
        this.intervalCycleId = cycleId;
        this.intervalTimestampMs = event.timestampMs;
        this.intervalAppFrames = 0;
        this.intervalCallbacks = [];
        this.intervalRequests = [];
      }
      if (request !== undefined) this.intervalRequests.push(request);
      if (!this.intervalCallbacks.includes(event.owner)) {
        this.intervalCallbacks.push(event.owner);
      }
      if (this.intervalAppFrames > 0) {
        this.frames.appendCallbackOwnerForCycle(cycleId, event.timestampMs, event.owner, request);
      }
    }
  }

  private onGpuTiming(sample: GpuTimingSample): void {
    if (!this.active) return;
    const mapped = this.renderSeqToFrameId.get(sample.frame);
    if (mapped !== undefined) {
      const matched = this.frames.attachGpuTiming(
        mapped,
        sample.deviceGeneration,
        sample.gpuMs,
        sample.unavailable,
      );
      if (matched && sample.unavailable !== "pending") {
        this.renderSeqToFrameId.delete(sample.frame);
        this.frameIdToRenderSeq.delete(mapped);
      }
      return;
    }
    if (
      (this.pendingRenderGpu?.frame === sample.frame &&
        this.pendingRenderGpu.deviceGeneration === sample.deviceGeneration) ||
      sample.unavailable === "pending" ||
      sample.unavailable === "unsupported" ||
      sample.unavailable === "busy_skipped" ||
      sample.unavailable === "not_requested"
    ) {
      this.pendingRenderGpu = sample;
    }
  }

  private cancelMappedGpuQueries(): void {
    const render = this.app.tryGet(Render);
    if (this.pendingRenderGpu) render?.expireGpuTiming?.(this.pendingRenderGpu.frame);
    if (render && this.renderSeqToFrameId.size > 0) {
      for (const seq of Array.from(this.renderSeqToFrameId.keys())) {
        render.expireGpuTiming?.(seq);
      }
    }
    this.renderSeqToFrameId.clear();
    this.frameIdToRenderSeq.clear();
    this.pendingRenderGpu = undefined;
  }

  private resetIntervalState(): void {
    this.pendingRequests.clear();
    this.intervalRequests = [];
    this.intervalCycleId = -1;
    this.intervalTimestampMs = Number.NaN;
    this.intervalAppFrames = 0;
    this.intervalCallbacks = [];
    this.pendingRenderGpu = undefined;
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
