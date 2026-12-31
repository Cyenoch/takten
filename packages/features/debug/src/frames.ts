import type { App, BudgetUnit, BudgetUse, CapacityInspection } from "@takten/core";
import { emptyRenderResources, type RenderResources } from "@takten/render";

/** Frames kept in the per-frame profiler history (ten seconds at 60 Hz). */
export const FRAME_HISTORY = 600;

const EMPTY_STRINGS: readonly string[] = Object.freeze([]);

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

/** Detached spatial frame record assembled on request from preallocated `FrameHistory` columns. */
export interface FrameRecord3D {
  readonly draws: number;
  readonly textureBytes: number;
  readonly entities: number;
  readonly deviceGeneration: number;
  readonly simulationMs: number;
  readonly frame: number;
  readonly step: number;
  readonly stepCount: number;
  readonly epoch: number;
  readonly cpuMs: number;
  readonly intervalMs: number;
  readonly gpuMs?: number;
  readonly gpuUnavailable?: string;
  readonly owner: string;
  readonly frameRequests: number;
  readonly appFrames: number;
  readonly presents: number;
  readonly offscreenWrites: number;
  readonly timestampMs: number;
  readonly requestOwners: readonly string[];
  readonly callbackOwners: readonly string[];
  readonly stale: boolean;
  readonly resources: RenderResources;
  readonly capacities: readonly BudgetUse[];
  readonly heapBytes?: number;
}

export interface FrameProvenanceInput {
  readonly draws?: number;
  readonly textureBytes?: number;
  readonly entities?: number;
  readonly simulationMs?: number;
  readonly epoch: number;
  readonly timestampMs: number;
  readonly cycleId?: number;
  readonly owner: string;
  readonly frameRequests: number;
  readonly appFrames: number;
  readonly presents: number;
  readonly offscreenWrites: number;
  readonly deviceGeneration: number;
  readonly gpuMs?: number;
  readonly gpuUnavailable?: string;
  readonly requestOwners?: readonly string[];
  readonly callbackOwners?: readonly string[];
  readonly resources?: RenderResources;
  readonly budgets?: CapacityInspection;
  readonly budgetSampler?: (visit: (usage: Readonly<BudgetUse>) => void) => void;
  readonly heapBytes?: number;
}

interface BudgetColumnMeta {
  readonly key: string;
  readonly owner: string;
  readonly resource: string;
  readonly unit: BudgetUnit;
}

/**
 * Fixed-size ring buffer of per-frame timings and spatial provenance outside the World.
 * Pushing a frame writes into preallocated columns with zero per-frame report allocations;
 * reading one frame's breakdown (`frame3D`, `timingsAt`) assembles detached reports on demand.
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
  private readonly simulation: Float32Array;
  private readonly staleFlags: Uint8Array;
  private readonly epochs: Uint32Array;
  private readonly timestamps: Float64Array;
  private readonly cycleIds: Int32Array;
  private readonly gpuTimes: Float32Array;
  private readonly gpuGenerations: Uint32Array;
  private readonly gpuReasons: (string | undefined)[];
  private readonly owners: string[];
  private readonly requests: Uint16Array;
  private readonly appFrameCounts: Uint16Array;
  private readonly draws: Uint32Array;
  private readonly textureBytes: Float64Array;
  private readonly entities: Uint32Array;
  private readonly presentCounts: Uint16Array;
  private readonly offscreenCounts: Uint16Array;
  private readonly heapSizes: Float64Array;
  private readonly requestOwnersAtSlot: (readonly string[])[];
  private readonly callbacksAtSlot: (readonly string[])[];
  private readonly resourcesAtSlot: (RenderResources | undefined)[];
  private readonly budgetMeta: (BudgetColumnMeta | undefined)[] = [];
  private readonly budgetIndex = new Map<string, number>();
  private readonly budgetRefCount: number[] = [];
  private readonly freeBudgetCols: number[] = [];
  private readonly evictScratch: number[] = [];
  private budgetStride = 0;
  private budgetPresent = new Uint8Array(0);
  private budgetUsed = new Float64Array(0);
  private budgetPeak = new Float64Array(0);
  private budgetCap = new Float64Array(0);
  private budgetRej = new Uint32Array(0);
  private entryMs = new Float32Array(0);
  private next = 0;
  private filled = 0;
  private count = 0;
  private onOverwrite: ((expiredFrameId: number) => void) | undefined;

  constructor(readonly capacity: number = FRAME_HISTORY) {
    this.steps = new Int32Array(capacity);
    this.stepCounts = new Uint16Array(capacity);
    this.intervals = new Float32Array(capacity);
    this.cpus = new Float32Array(capacity);
    this.simulation = new Float32Array(capacity);
    this.staleFlags = new Uint8Array(capacity);
    this.epochs = new Uint32Array(capacity);
    this.timestamps = new Float64Array(capacity);
    this.cycleIds = new Int32Array(capacity);
    this.cycleIds.fill(-1);
    this.gpuTimes = new Float32Array(capacity);
    this.gpuTimes.fill(Number.NaN);
    this.gpuGenerations = new Uint32Array(capacity);
    this.gpuReasons = Array.from({ length: capacity }, () => undefined);
    this.owners = Array.from({ length: capacity }, () => "manual");
    this.requests = new Uint16Array(capacity);
    this.appFrameCounts = new Uint16Array(capacity);
    this.draws = new Uint32Array(capacity);
    this.textureBytes = new Float64Array(capacity);
    this.entities = new Uint32Array(capacity);
    this.presentCounts = new Uint16Array(capacity);
    this.offscreenCounts = new Uint16Array(capacity);
    this.heapSizes = new Float64Array(capacity);
    this.heapSizes.fill(Number.NaN);
    this.requestOwnersAtSlot = Array.from({ length: capacity }, () => EMPTY_STRINGS);
    this.callbacksAtSlot = Array.from({ length: capacity }, () => EMPTY_STRINGS);
    this.resourcesAtSlot = Array.from({ length: capacity }, () => undefined);
  }

  /** Registers an internal callback fired when the ring overwrites an expired frame ID. */
  setOverwriteHandler(handler: ((expiredFrameId: number) => void) | undefined): void {
    this.onOverwrite = handler;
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

  /** Number of currently retained distinct budget columns in this history ring. */
  get activeBudgetColumns(): number {
    return this.budgetIndex.size;
  }

  /** Appends a late same-cycle clock callback owner to retained frame(s) from that display cycle. */
  appendCallbackOwnerForCycle(
    cycleId: number,
    timestampMs: number,
    owner: string,
    request?: string,
  ): void {
    for (let i = this.filled - 1; i >= 0; i--) {
      const s = this.slot(i);
      const matchesCycle =
        cycleId >= 0
          ? (this.cycleIds[s] as number) === cycleId
          : (this.timestamps[s] as number) === timestampMs;
      if (!matchesCycle) break;
      if (request !== undefined) {
        this.requestOwnersAtSlot[s] = [...this.requestOwnersAtSlot[s]!, request];
        this.requests[s] = this.requestOwnersAtSlot[s]!.length;
      }
      const existing = this.callbacksAtSlot[s]!;
      if (!existing.includes(owner)) {
        this.callbacksAtSlot[s] = existing.length === 0 ? [owner] : [...existing, owner];
      }
    }
  }

  /** Records one frame into preallocated columns and returns its monotonic frame ID. */
  push(
    step: number,
    stepCount: number,
    intervalMs: number,
    cpuMs: number,
    systemMs: Float32Array,
    provenance?: FrameProvenanceInput,
  ): number {
    const slot = this.next;
    if (this.filled === this.capacity) {
      const expiredId = this.count - this.capacity;
      this.onOverwrite?.(expiredId);
    }
    this.steps[slot] = step;
    this.stepCounts[slot] = stepCount;
    this.intervals[slot] = intervalMs;
    this.cpus[slot] = cpuMs;
    this.simulation[slot] = provenance?.simulationMs ?? 0;
    this.staleFlags[slot] = 0;
    this.epochs[slot] = provenance?.epoch ?? 0;
    this.timestamps[slot] = provenance?.timestampMs ?? 0;
    this.cycleIds[slot] = provenance?.cycleId ?? -1;
    const gpu = provenance?.gpuMs;
    this.gpuTimes[slot] = gpu !== undefined && gpu >= 0 && Number.isFinite(gpu) ? gpu : Number.NaN;
    this.gpuGenerations[slot] = provenance?.deviceGeneration ?? 0;
    this.gpuReasons[slot] =
      gpu === undefined
        ? provenance?.gpuUnavailable
        : Number.isNaN(this.gpuTimes[slot])
          ? "invalid"
          : undefined;
    this.owners[slot] = provenance?.owner ?? "manual";
    this.requests[slot] = provenance?.frameRequests ?? 0;
    this.appFrameCounts[slot] = provenance?.appFrames ?? 1;
    this.draws[slot] = provenance?.draws ?? 0;
    this.textureBytes[slot] = provenance?.textureBytes ?? 0;
    this.entities[slot] = provenance?.entities ?? 0;
    this.presentCounts[slot] = provenance?.presents ?? 0;
    this.offscreenCounts[slot] = provenance?.offscreenWrites ?? 0;
    this.heapSizes[slot] = provenance?.heapBytes ?? Number.NaN;
    this.requestOwnersAtSlot[slot] = provenance?.requestOwners ?? EMPTY_STRINGS;
    this.callbacksAtSlot[slot] =
      provenance?.callbackOwners && provenance.callbackOwners.length > 0
        ? provenance.callbackOwners
        : EMPTY_STRINGS;
    this.resourcesAtSlot[slot] = provenance?.resources;

    if (provenance?.budgetSampler) {
      this.captureBudgetsIntoSlot(slot, provenance.budgetSampler);
    } else if (provenance?.budgets) {
      const inspection = provenance.budgets;
      this.captureBudgetsIntoSlot(slot, (visit) => inspection.forEachBudget(visit));
    } else {
      this.clearSlotBudgets(slot);
      this.evictPendingBudgets();
    }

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
    const frameId = this.count;
    this.next = (slot + 1) % this.capacity;
    if (this.filled < this.capacity) this.filled++;
    this.count++;
    return frameId;
  }

  /**
   * Attaches an asynchronous GPU timing result to a retained frame matching `(frameId, deviceGeneration)`.
   * Discards late results for expired/overwritten slots or mismatched generations.
   */
  attachGpuTiming(
    frameId: number,
    deviceGeneration: number,
    gpuMs: number | undefined,
    unavailable?: string,
  ): boolean {
    const index = this.indexOfId(frameId);
    if (index < 0) return false;
    const s = this.slot(index);
    if ((this.gpuGenerations[s] as number) !== deviceGeneration) return false;
    if (gpuMs !== undefined && Number.isFinite(gpuMs) && gpuMs >= 0) {
      this.gpuTimes[s] = gpuMs;
      this.gpuReasons[s] = undefined;
    } else {
      this.gpuTimes[s] = Number.NaN;
      this.gpuReasons[s] = unavailable ?? "unavailable";
    }
    return true;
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

  epochAt(index: number): number {
    return this.epochs[this.slot(index)] as number;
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

  /**
   * Assembles a detached `FrameRecord3D` on demand for the given monotonic frame ID, or the latest
   * retained frame when omitted. Returns `undefined` when empty or expired.
   */
  frame3D(frame?: number): Readonly<FrameRecord3D> | undefined {
    if (this.filled === 0) return undefined;
    let index: number;
    if (frame === undefined) {
      index = this.filled - 1;
    } else {
      if (!Number.isInteger(frame) || frame < 0) return undefined;
      index = this.indexOfId(frame);
      if (index < 0) return undefined;
    }
    const s = this.slot(index);
    const id = this.count - this.filled + index;
    const rawGpu = this.gpuTimes[s] as number;
    const gpuMs = Number.isFinite(rawGpu) ? rawGpu : undefined;
    const gpuUnavailable = gpuMs === undefined ? this.gpuReasons[s] : undefined;
    const rawHeap = this.heapSizes[s] as number;
    const heapBytes = Number.isFinite(rawHeap) ? rawHeap : undefined;
    const storedCallbacks = this.callbacksAtSlot[s]!;
    const callbackOwners = storedCallbacks.length > 0 ? storedCallbacks.slice() : [];
    const storedResources = this.resourcesAtSlot[s];
    const resources: RenderResources = storedResources
      ? {
          deviceGeneration: storedResources.deviceGeneration,
          ...(storedResources.estimatedPeakBytes !== undefined && {
            estimatedPeakBytes: storedResources.estimatedPeakBytes,
          }),
          targets: { ...storedResources.targets },
          framebuffers: { ...storedResources.framebuffers },
          materials: { ...storedResources.materials },
          skeletons: { ...storedResources.skeletons },
          textures: { ...storedResources.textures },
          buffers: { ...storedResources.buffers },
          views: storedResources.views.map((v) => ({
            ...v,
            view: { ...v.view },
            reasons: v.reasons.slice(),
            ...(v.batches && { batches: v.batches.map((batch) => ({ ...batch })) }),
          })),
        }
      : emptyRenderResources(this.gpuGenerations[s] as number);

    const capacities: BudgetUse[] = [];
    if (this.budgetStride > 0) {
      const base = s * this.budgetStride;
      for (let i = 0; i < this.budgetMeta.length; i++) {
        if (this.budgetPresent[base + i] === 0) continue;
        const meta = this.budgetMeta[i];
        if (!meta) continue;
        capacities.push({
          owner: meta.owner,
          resource: meta.resource,
          used: this.budgetUsed[base + i] as number,
          peak: this.budgetPeak[base + i] as number,
          capacity: this.budgetCap[base + i] as number,
          rejected: this.budgetRej[base + i] as number,
          unit: meta.unit,
        });
      }
    }

    return {
      frame: id,
      deviceGeneration: this.gpuGenerations[s]!,
      simulationMs: this.simulation[s]!,
      step: this.steps[s] as number,
      stepCount: this.stepCounts[s] as number,
      epoch: this.epochs[s] as number,
      cpuMs: this.cpus[s] as number,
      intervalMs: this.intervals[s] as number,
      ...(gpuMs !== undefined ? { gpuMs } : {}),
      ...(gpuUnavailable !== undefined ? { gpuUnavailable } : {}),
      owner: this.owners[s]!,
      frameRequests: this.requests[s] as number,
      appFrames: this.appFrameCounts[s] as number,
      draws: this.draws[s]!,
      textureBytes: this.textureBytes[s]!,
      entities: this.entities[s]!,
      presents: this.presentCounts[s] as number,
      offscreenWrites: this.offscreenCounts[s] as number,
      timestampMs: this.timestamps[s] as number,
      requestOwners: this.requestOwnersAtSlot[s]!.slice(),
      callbackOwners,
      stale: this.staleFlags[s] !== 0,
      resources,
      capacities,
      ...(heapBytes !== undefined ? { heapBytes } : {}),
    };
  }

  /** All retained frame IDs (oldest first) whose recorded `step` equals `step` across all epochs. */
  frameIdsForStep(step: number): number[] {
    const ids: number[] = [];
    for (let i = 0; i < this.filled; i++) {
      const s = this.slot(i);
      if ((this.steps[s] as number) === step) {
        ids.push(this.count - this.filled + i);
      }
    }
    return ids;
  }

  /** All retained frame IDs (oldest first) recorded at the given host `timestampMs`. */
  frameIdsAtTimestamp(timestampMs: number): number[] {
    const ids: number[] = [];
    for (let i = 0; i < this.filled; i++) {
      const s = this.slot(i);
      if ((this.timestamps[s] as number) === timestampMs) {
        ids.push(this.count - this.filled + i);
      }
    }
    return ids;
  }

  /** Index (`0 .. length - 1`) of a frame id, or `-1` if it was overwritten. */
  indexOfId(id: number): number {
    if (!Number.isSafeInteger(id)) return -1;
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

  /** Export only this frame's columns. Computing rolling means here would scan the ring per row. */
  costsAt(index: number): number[] {
    const base = this.slot(index) * this.entryCount;
    return Array.from(this.entryMs.subarray(base, base + this.entryCount));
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

  private clearSlotBudgets(slot: number): void {
    this.evictScratch.length = 0;
    if (this.budgetStride === 0) return;
    const base = slot * this.budgetStride;
    for (let col = 0; col < this.budgetMeta.length; col++) {
      if (this.budgetPresent[base + col] === 0) continue;
      this.budgetPresent[base + col] = 0;
      const nextRef = Math.max(0, (this.budgetRefCount[col] ?? 0) - 1);
      this.budgetRefCount[col] = nextRef;
      if (nextRef === 0) this.evictScratch.push(col);
    }
  }

  private evictPendingBudgets(): void {
    for (let i = 0; i < this.evictScratch.length; i++) {
      const col = this.evictScratch[i]!;
      if ((this.budgetRefCount[col] ?? 0) !== 0) continue;
      const meta = this.budgetMeta[col];
      if (!meta) continue;
      this.budgetIndex.delete(meta.key);
      this.budgetMeta[col] = undefined;
      this.freeBudgetCols.push(col);
    }
    this.evictScratch.length = 0;
  }

  private captureBudgetsIntoSlot(
    slot: number,
    visitBudgets: (visit: (usage: Readonly<BudgetUse>) => void) => void,
  ): void {
    this.clearSlotBudgets(slot);
    visitBudgets((usage) => {
      const key = `${usage.owner}\0${usage.resource}`;
      let col = this.budgetIndex.get(key);
      if (col === undefined) {
        if (this.freeBudgetCols.length > 0) {
          col = this.freeBudgetCols.pop()!;
          this.budgetMeta[col] = {
            key,
            owner: usage.owner,
            resource: usage.resource,
            unit: usage.unit,
          };
          this.budgetRefCount[col] = 0;
        } else {
          col = this.budgetMeta.length;
          this.budgetMeta.push({
            key,
            owner: usage.owner,
            resource: usage.resource,
            unit: usage.unit,
          });
          this.budgetRefCount.push(0);
        }
        this.budgetIndex.set(key, col);
        if (col >= this.budgetStride) {
          this.growBudgetColumns(Math.max(8, this.budgetStride * 2, col + 1));
        }
      }
      const at = slot * this.budgetStride + col;
      if (this.budgetPresent[at] === 0) {
        this.budgetPresent[at] = 1;
        this.budgetRefCount[col] = (this.budgetRefCount[col] ?? 0) + 1;
      }
      this.budgetUsed[at] = usage.used;
      this.budgetPeak[at] = usage.peak;
      this.budgetCap[at] = usage.capacity;
      this.budgetRej[at] = usage.rejected;
    });
    this.evictPendingBudgets();
  }

  private growBudgetColumns(nextStride: number): void {
    const oldStride = this.budgetStride;
    const cap = this.capacity;
    const nextPresent = new Uint8Array(cap * nextStride);
    const nextUsed = new Float64Array(cap * nextStride);
    const nextPeak = new Float64Array(cap * nextStride);
    const nextCap = new Float64Array(cap * nextStride);
    const nextRej = new Uint32Array(cap * nextStride);
    if (oldStride > 0) {
      for (let s = 0; s < cap; s++) {
        const src = s * oldStride;
        const dst = s * nextStride;
        for (let i = 0; i < oldStride; i++) {
          nextPresent[dst + i] = this.budgetPresent[src + i] as number;
          nextUsed[dst + i] = this.budgetUsed[src + i] as number;
          nextPeak[dst + i] = this.budgetPeak[src + i] as number;
          nextCap[dst + i] = this.budgetCap[src + i] as number;
          nextRej[dst + i] = this.budgetRej[src + i] as number;
        }
      }
    }
    this.budgetPresent = nextPresent;
    this.budgetUsed = nextUsed;
    this.budgetPeak = nextPeak;
    this.budgetCap = nextCap;
    this.budgetRej = nextRej;
    this.budgetStride = nextStride;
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
