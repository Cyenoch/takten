import type { EntityId, World } from "@takten/ecs";
import type { GpuBackend } from "./contract";
import type { SpatialLightingCost, SpatialLightingDiagnostic } from "./lightingDiagnostic";
import type { QualityTier } from "./quality";
import type { SpatialQualityDiagnostic } from "./spatialQuality";
import type { RenderStats } from "./stats";

export type BatchBreakReason =
  | "initial"
  | "pipeline_switch"
  | "shader_change"
  | "blend_mode"
  | "texture_limit"
  | "material_map"
  | "instance_limit"
  | "texture_sampling"
  | "target_read"
  | "non_opaque_additive"
  | "material_over_16_floats"
  | "fading_group_filter"
  | "mask_switch"
  | "render_target_switch";

export type ResourceClass =
  "target" | "framebuffer" | "material" | "skeleton" | "texture" | "buffer";

export interface ResourceCounts {
  readonly created: number;
  readonly released: number;
  readonly live: number;
  readonly peak: number;
  readonly estimatedBytes: number;
  readonly retired?: number;
  readonly lost?: number;
}

export interface BatchStats {
  readonly key: string;
  /** Present only when the entire group comes from a single captured model path. */
  readonly model?: string;
  readonly capacity: number;
  readonly instances: number;
  readonly draws: number;
  readonly reallocations: number;
  readonly uploadedBytes: number;
  readonly fallback?: string;
  /** Measured geometry of this physical run. Shared emitters appear together. */
  readonly triangles?: number;
  readonly particleSources?: readonly string[];
}

/** A complete batch is the smallest unit that can retire one material binding. */
export interface SpatialOcclusionDiagnostic {
  readonly mode: "software" | "two-phase";
  readonly testedBatches: number;
  /** GPU counts arrive with the requested frame's asynchronous diagnostic sample. */
  readonly occludedBatches?: number;
  readonly occludedMembers?: number;
  /** Batches that emitted geometry in each WebGPU pass. */
  readonly phase1?: number;
  readonly phase2?: number;
}

export interface ViewCost {
  readonly batches?: readonly BatchStats[];
  readonly depthBytes?: number;
  readonly resolveBytes?: number;
  readonly multisampleBytes?: number;
  readonly view: {
    readonly world: "game" | "presentation";
    readonly entity: EntityId;
    readonly seat: number;
    readonly destination?: number;
  };
  readonly hdr: boolean;
  readonly physicalWidth: number;
  readonly physicalHeight: number;
  readonly resolution?: {
    readonly mode: "fixed" | "adaptive";
    readonly scale: number;
    readonly timing?: "cpu-render";
  };
  readonly samples: number;
  readonly passes: number;
  readonly draws: number;
  readonly instances: number;
  readonly triangles?: number;
  readonly resolves: number;
  readonly opaqueCopies: number;
  readonly intermediateBytes: number;
  readonly reasons: readonly string[];
}

export interface RenderResources {
  readonly deviceGeneration: number;
  /** Largest simultaneous byte estimate across tracked physical allocations in this frame. */
  readonly estimatedPeakBytes?: number;
  readonly targets: ResourceCounts;
  readonly framebuffers: ResourceCounts;
  readonly materials: ResourceCounts;
  readonly skeletons: ResourceCounts;
  readonly textures: ResourceCounts;
  readonly buffers: ResourceCounts;
  readonly views: readonly ViewCost[];
}

export type LifetimeKind = "create" | "retire" | "release" | "loss";

export interface LifetimeSample {
  readonly kind: LifetimeKind;
  readonly id: number;
  readonly owner: string;
  readonly deviceGeneration: number;
  readonly frame: number;
  readonly bytes: number;
  readonly pass?: string;
  readonly stackId?: number;
  readonly resourceClass?: ResourceClass;
  readonly readers?: readonly string[];
}

export type GpuTimingUnavailableReason =
  | "not_requested"
  | "busy_skipped"
  | "incomplete"
  | "pending"
  | "unsupported"
  | "disjoint"
  | "loss"
  | "expired"
  | "interrupted"
  | "disabled";

export interface GpuTimingSample {
  readonly frame: number;
  readonly deviceGeneration: number;
  readonly gpuMs?: number;
  readonly unavailable?: GpuTimingUnavailableReason;
  readonly passGpuMs?: ReadonlyMap<number, number>;
  readonly stageGpuMs?: ReadonlyMap<number, NonNullable<RenderPassRecord["gpuTimings"]>>;
}

export function emptyResourceCounts(): ResourceCounts {
  return { created: 0, released: 0, live: 0, peak: 0, estimatedBytes: 0, retired: 0, lost: 0 };
}

export function emptyRenderResources(deviceGeneration = 0): RenderResources {
  return {
    deviceGeneration,
    targets: emptyResourceCounts(),
    framebuffers: emptyResourceCounts(),
    materials: emptyResourceCounts(),
    skeletons: emptyResourceCounts(),
    textures: emptyResourceCounts(),
    buffers: emptyResourceCounts(),
    views: [],
  };
}

interface MutableResourceCounts {
  created: number;
  released: number;
  live: number;
  peak: number;
  estimatedBytes: number;
  retired: number;
  lost: number;
}

interface PhysicalAllocation {
  readonly id: number;
  readonly resourceClass: ResourceClass;
  readonly owner: string;
  readonly deviceGeneration: number;
  readonly bytes: number;
  readonly pass: string | undefined;
  readonly stackId: number | undefined;
  state: "live" | "retired" | "released" | "lost";
  readers: Set<string> | undefined;
}

export interface ResourceReconciliation {
  readonly deviceGeneration: number;
  readonly created: number;
  readonly released: number;
  readonly lost: number;
  readonly live: number;
  readonly retired: number;
  readonly liveBytes: number;
  readonly outstandingReaders: ReadonlyMap<number, readonly string[]>;
}

const MAX_INTERNED_STACKS = 1024;

interface InternedStack {
  readonly text: string;
  refs: number;
}

/**
 * Tracks physical GPU/host resource lifetimes, surviving readers, and optional stack sites.
 * Zero stack capture or LifetimeSample allocation when no trace listener is subscribed.
 */
export class PhysicalResourceLedger {
  private generation: number;
  private nextId = 1;
  private nextStackId = 1;
  private currentFrame = 0;
  private liveBytes = 0;
  private peakBytes = 0;
  private readonly live = new Map<number, PhysicalAllocation>();
  private readonly counts: Record<ResourceClass, MutableResourceCounts> = {
    target: { created: 0, released: 0, live: 0, peak: 0, estimatedBytes: 0, retired: 0, lost: 0 },
    framebuffer: {
      created: 0,
      released: 0,
      live: 0,
      peak: 0,
      estimatedBytes: 0,
      retired: 0,
      lost: 0,
    },
    material: { created: 0, released: 0, live: 0, peak: 0, estimatedBytes: 0, retired: 0, lost: 0 },
    skeleton: { created: 0, released: 0, live: 0, peak: 0, estimatedBytes: 0, retired: 0, lost: 0 },
    texture: { created: 0, released: 0, live: 0, peak: 0, estimatedBytes: 0, retired: 0, lost: 0 },
    buffer: { created: 0, released: 0, live: 0, peak: 0, estimatedBytes: 0, retired: 0, lost: 0 },
  };
  private readonly listeners = new Set<(entry: LifetimeSample) => void>();
  private readonly stackTable = new Map<number, InternedStack>();
  private readonly stackToId = new Map<string, number>();

  constructor(initialGeneration = 0) {
    this.generation = initialGeneration;
  }

  /** Owners skip creating records outside a collection window, but still release existing IDs. */
  tracking = true;

  isLive(id: number | undefined): boolean {
    return id !== undefined && this.live.has(id);
  }

  get deviceGeneration(): number {
    return this.generation;
  }

  get hasTraceListeners(): boolean {
    return this.listeners.size > 0;
  }

  get internedStackCount(): number {
    return this.stackTable.size;
  }

  setFrame(frame: number): void {
    this.currentFrame = frame;
    this.peakBytes = this.liveBytes;
  }

  setGeneration(generation: number): void {
    if (this.generation !== generation) this.peakBytes = this.liveBytes;
    this.generation = generation;
  }

  trace(listener: (entry: LifetimeSample) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) {
        this.pruneUnreferencedStacks();
      }
    };
  }

  stackOf(stackId: number): string | undefined {
    return this.stackTable.get(stackId)?.text;
  }

  create(options: {
    readonly resourceClass: ResourceClass;
    readonly owner: string;
    readonly bytes: number;
    readonly pass?: string;
    readonly frame?: number;
    readonly deviceGeneration?: number;
  }): number {
    const id = this.nextId++;
    const gen = options.deviceGeneration ?? this.generation;
    const bytes = finiteNonNegative(options.bytes);
    const frame = options.frame ?? this.currentFrame;
    const stackId = this.listeners.size > 0 ? this.captureStack() : undefined;
    const entry: PhysicalAllocation = {
      id,
      resourceClass: options.resourceClass,
      owner: options.owner,
      deviceGeneration: gen,
      bytes,
      pass: options.pass,
      stackId,
      state: "live",
      readers: undefined,
    };
    this.live.set(id, entry);
    const c = this.counts[options.resourceClass];
    c.created++;
    c.live++;
    if (c.live > c.peak) c.peak = c.live;
    c.estimatedBytes += bytes;
    this.liveBytes += bytes;
    this.peakBytes = Math.max(this.peakBytes, this.liveBytes);
    if (this.listeners.size > 0) {
      this.emit({
        kind: "create",
        id,
        owner: options.owner,
        resourceClass: options.resourceClass,
        deviceGeneration: gen,
        frame,
        bytes,
        ...(options.pass !== undefined && { pass: options.pass }),
        ...(stackId !== undefined && { stackId }),
      });
    }
    return id;
  }

  addReader(id: number, reader: string): void {
    const entry = this.live.get(id);
    if (!entry) return;
    (entry.readers ??= new Set()).add(reader);
  }

  removeReader(id: number, reader: string): void {
    const entry = this.live.get(id);
    entry?.readers?.delete(reader);
  }

  readersOf(id: number): readonly string[] {
    const readers = this.live.get(id)?.readers;
    return readers && readers.size > 0 ? [...readers] : [];
  }

  /** Marks an allocation retired while keeping it counted as live until terminal release or loss. */
  retire(id: number, frame = this.currentFrame, pass?: string): void {
    const entry = this.live.get(id);
    if (!entry || entry.state !== "live") return;
    entry.state = "retired";
    this.counts[entry.resourceClass].retired++;
    if (this.listeners.size > 0) {
      const readers = entry.readers && entry.readers.size > 0 ? [...entry.readers] : undefined;
      this.emit({
        kind: "retire",
        id: entry.id,
        owner: entry.owner,
        resourceClass: entry.resourceClass,
        deviceGeneration: entry.deviceGeneration,
        frame,
        bytes: entry.bytes,
        ...(pass !== undefined ? { pass } : entry.pass !== undefined ? { pass: entry.pass } : {}),
        ...(entry.stackId !== undefined && { stackId: entry.stackId }),
        ...(readers !== undefined && { readers }),
      });
    }
  }

  /** A retired version becomes reusable only after its last reader releases it. */
  reuse(id: number): void {
    const entry = this.live.get(id);
    if (!entry || entry.state !== "retired") return;
    if (entry.readers?.size) throw new Error("[render] allocation " + id + " still has readers");
    this.counts[entry.resourceClass].retired--;
    entry.state = "live";
  }

  /** Terminal release of a live or retired allocation. */
  release(id: number, frame = this.currentFrame, pass?: string): void {
    const entry = this.live.get(id);
    if (!entry) return;
    const wasRetired = entry.state === "retired";
    entry.state = "released";
    this.live.delete(id);
    const c = this.counts[entry.resourceClass];
    c.released++;
    c.live = Math.max(0, c.live - 1);
    if (wasRetired) c.retired = Math.max(0, c.retired - 1);
    c.estimatedBytes = Math.max(0, c.estimatedBytes - entry.bytes);
    this.liveBytes -= entry.bytes;
    const readers = entry.readers && entry.readers.size > 0 ? [...entry.readers] : undefined;
    entry.readers?.clear();
    if (this.listeners.size > 0) {
      this.emit({
        kind: "release",
        id: entry.id,
        owner: entry.owner,
        resourceClass: entry.resourceClass,
        deviceGeneration: entry.deviceGeneration,
        frame,
        bytes: entry.bytes,
        ...(pass !== undefined ? { pass } : entry.pass !== undefined ? { pass: entry.pass } : {}),
        ...(entry.stackId !== undefined && { stackId: entry.stackId }),
        ...(readers !== undefined && { readers }),
      });
    }
    if (entry.stackId !== undefined) this.releaseStackRef(entry.stackId);
  }

  /** Terminates all live and retired allocations up to `lostGeneration` as lost and advances generation. */
  loseGeneration(
    lostGeneration = this.generation,
    nextGeneration = lostGeneration + 1,
    frame = this.currentFrame,
  ): void {
    const lostEntries: PhysicalAllocation[] = [];
    for (const entry of this.live.values()) {
      if (entry.deviceGeneration <= lostGeneration) lostEntries.push(entry);
    }
    for (let i = 0; i < lostEntries.length; i++) {
      const entry = lostEntries[i]!;
      const wasRetired = entry.state === "retired";
      entry.state = "lost";
      this.live.delete(entry.id);
      const c = this.counts[entry.resourceClass];
      c.lost++;
      c.live = Math.max(0, c.live - 1);
      if (wasRetired) c.retired = Math.max(0, c.retired - 1);
      c.estimatedBytes = Math.max(0, c.estimatedBytes - entry.bytes);
      this.liveBytes -= entry.bytes;
      const readers = entry.readers && entry.readers.size > 0 ? [...entry.readers] : undefined;
      entry.readers?.clear();
      if (this.listeners.size > 0) {
        this.emit({
          kind: "loss",
          id: entry.id,
          owner: entry.owner,
          resourceClass: entry.resourceClass,
          deviceGeneration: entry.deviceGeneration,
          frame,
          bytes: entry.bytes,
          ...(entry.pass !== undefined && { pass: entry.pass }),
          ...(entry.stackId !== undefined && { stackId: entry.stackId }),
          ...(readers !== undefined && { readers }),
        });
      }
      if (entry.stackId !== undefined) this.releaseStackRef(entry.stackId);
    }
    this.setGeneration(nextGeneration);
  }

  snapshot(views: readonly ViewCost[] = []): RenderResources {
    const clone = (c: MutableResourceCounts): ResourceCounts => ({
      created: c.created,
      released: c.released,
      live: c.live,
      peak: c.peak,
      estimatedBytes: c.estimatedBytes,
      retired: c.retired,
      lost: c.lost,
    });
    return {
      deviceGeneration: this.generation,
      ...(this.peakBytes > 0 && { estimatedPeakBytes: this.peakBytes }),
      targets: clone(this.counts.target),
      framebuffers: clone(this.counts.framebuffer),
      materials: clone(this.counts.material),
      skeletons: clone(this.counts.skeleton),
      textures: clone(this.counts.texture),
      buffers: clone(this.counts.buffer),
      views,
    };
  }

  reconcile(): ResourceReconciliation {
    let created = 0;
    let released = 0;
    let lost = 0;
    let live = 0;
    let retired = 0;
    for (const c of Object.values(this.counts)) {
      created += c.created;
      released += c.released;
      lost += c.lost;
      live += c.live;
      retired += c.retired;
    }
    const outstandingReaders = new Map<number, readonly string[]>();
    for (const entry of this.live.values()) {
      if (entry.readers && entry.readers.size > 0) {
        outstandingReaders.set(entry.id, [...entry.readers]);
      }
    }
    return {
      deviceGeneration: this.generation,
      created,
      released,
      lost,
      live,
      retired,
      liveBytes: this.liveBytes,
      outstandingReaders,
    };
  }

  dispose(): void {
    this.listeners.clear();
    this.live.clear();
    this.stackTable.clear();
    this.stackToId.clear();
  }

  private captureStack(): number {
    const raw = new Error().stack ?? "";
    const lines = raw.split("\n").slice(2, 8).join("\n");
    const existing = this.stackToId.get(lines);
    if (existing !== undefined) {
      const record = this.stackTable.get(existing);
      if (record) {
        record.refs++;
        return existing;
      }
    }
    if (this.stackTable.size >= MAX_INTERNED_STACKS) {
      this.pruneUnreferencedStacks();
      if (this.stackTable.size >= MAX_INTERNED_STACKS) {
        const oldestKey = this.stackTable.keys().next().value;
        if (oldestKey !== undefined) {
          const oldest = this.stackTable.get(oldestKey);
          if (oldest) this.stackToId.delete(oldest.text);
          this.stackTable.delete(oldestKey);
        }
      }
    }
    const id = this.nextStackId++;
    this.stackTable.set(id, { text: lines, refs: 1 });
    this.stackToId.set(lines, id);
    return id;
  }

  private releaseStackRef(stackId: number): void {
    const record = this.stackTable.get(stackId);
    if (!record) return;
    record.refs = Math.max(0, record.refs - 1);
    if (record.refs === 0 && this.listeners.size === 0) {
      this.stackTable.delete(stackId);
      this.stackToId.delete(record.text);
    }
  }

  private pruneUnreferencedStacks(): void {
    for (const [id, record] of this.stackTable) {
      if (record.refs <= 0) {
        this.stackTable.delete(id);
        this.stackToId.delete(record.text);
      }
    }
  }

  private emit(sample: LifetimeSample): void {
    for (const listener of Array.from(this.listeners)) listener(sample);
  }
}

/**
 * Correlates asynchronous GPU timing queries by `(frame, deviceGeneration)`.
 * Handles out-of-order completion, disjoint intervals, ring expiry, and device resets cleanly.
 */
export class GpuTimingCorrelator {
  private generation: number;
  private readonly pending = new Map<
    number,
    { generation: number; report?: RenderFrameDiagnostic }
  >();
  private readonly listeners = new Set<(sample: GpuTimingSample) => void>();

  constructor(initialGeneration = 0) {
    this.generation = initialGeneration;
  }

  get deviceGeneration(): number {
    return this.generation;
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  /** A delayed handle must never retire another device's query for the same frame number. */
  owns(frame: number, report: RenderFrameDiagnostic): boolean {
    const entry = this.pending.get(frame);
    return (
      entry?.report === report && entry.generation === (report.deviceGeneration ?? this.generation)
    );
  }

  get hasListeners(): boolean {
    return this.listeners.size > 0;
  }

  subscribe(listener: (sample: GpuTimingSample) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  skipFrame(
    frame: number,
    deviceGeneration: number,
    unavailable: "not_requested" | "busy_skipped" | "unsupported",
  ): void {
    if (deviceGeneration > this.generation) this.onDeviceLoss(deviceGeneration);
    if (this.pending.has(frame)) this.complete(frame, deviceGeneration, { unavailable });
    else this.emit({ frame, deviceGeneration, unavailable });
  }

  beginFrame(
    frame: number,
    deviceGeneration: number,
    supported: boolean,
    report?: RenderFrameDiagnostic,
  ): void {
    if (deviceGeneration > this.generation) this.onDeviceLoss(deviceGeneration);
    // A capture can outlive its consumer or never reach the history recorder.
    if (this.pending.size >= 600) this.expire(this.pending.keys().next().value!);
    this.pending.set(frame, { generation: deviceGeneration, ...(report && { report }) });
    if (deviceGeneration !== this.generation)
      this.finish({ frame, deviceGeneration, unavailable: "loss" });
    else if (!supported) this.finish({ frame, deviceGeneration, unavailable: "unsupported" });
    else this.emit({ frame, deviceGeneration, unavailable: "pending" });
  }

  complete(
    frame: number,
    deviceGeneration: number,
    result: {
      readonly gpuMs?: number;
      readonly disjoint?: boolean;
      readonly unavailable?: GpuTimingUnavailableReason;
      readonly passGpuMs?: ReadonlyMap<number, number>;
      readonly stageGpuMs?: ReadonlyMap<number, NonNullable<RenderPassRecord["gpuTimings"]>>;
      readonly shadowGpuMs?: ReadonlyMap<Readonly<SpatialLightingCost>, number>;
    },
  ): boolean {
    const entry = this.pending.get(frame);
    if (entry?.generation !== deviceGeneration || deviceGeneration !== this.generation)
      return false;
    const unavailable = result.disjoint ? "disjoint" : result.unavailable;
    const { gpuMs, passGpuMs } = result;
    if (unavailable === "pending") return false;
    if (unavailable || gpuMs === undefined || !Number.isFinite(gpuMs) || gpuMs < 0) {
      this.finish({ frame, deviceGeneration, unavailable: unavailable ?? "unsupported" });
    } else {
      if (result.shadowGpuMs) {
        for (const { lighting } of entry.report?.spatial?.views ?? []) {
          if (!lighting) continue;
          const shadowGpuMs = result.shadowGpuMs.get(lighting.cost);
          if (shadowGpuMs !== undefined && Number.isFinite(shadowGpuMs) && shadowGpuMs >= 0)
            Object.assign(lighting.cost, { shadowGpuMs });
        }
      }
      this.finish({
        frame,
        deviceGeneration,
        gpuMs,
        ...(passGpuMs && { passGpuMs }),
        ...(result.stageGpuMs && { stageGpuMs: result.stageGpuMs }),
      });
    }
    return true;
  }

  private finish(sample: GpuTimingSample): void {
    const entry = this.pending.get(sample.frame);
    if (!entry) return;
    this.pending.delete(sample.frame);
    // A caller may already have consumed this exact report. Only accepted results can write it.
    const { report } = entry;
    if (report) {
      if (sample.unavailable) Object.assign(report, { gpuUnavailable: sample.unavailable });
      else {
        Reflect.deleteProperty(report, "gpuUnavailable");
        Object.assign(report, { gpuMs: sample.gpuMs });
        sample.passGpuMs?.forEach((gpuMs, index) => {
          const pass = report.passes[index];
          if (pass) {
            const gpuTimings = sample.stageGpuMs?.get(index);
            Object.assign(pass, { gpuMs, ...(gpuTimings && { gpuTimings }) });
          }
        });
      }
    }
    this.emit(sample);
  }

  expire(frame: number): void {
    const entry = this.pending.get(frame);
    if (entry) this.finish({ frame, deviceGeneration: entry.generation, unavailable: "expired" });
  }

  cancelAll(reason: "expired" | "interrupted" | "loss" = "interrupted"): void {
    for (const [frame, { generation }] of this.pending) {
      this.finish({ frame, deviceGeneration: generation, unavailable: reason });
    }
  }

  onDeviceLoss(nextGeneration = this.generation + 1): void {
    this.generation = nextGeneration;
    this.cancelAll("loss");
  }

  dispose(): void {
    this.cancelAll();
    this.listeners.clear();
  }

  private emit(sample: GpuTimingSample): void {
    for (const listener of Array.from(this.listeners)) listener(sample);
  }
}

export type SpatialGpuStage =
  | "shadowAtlas"
  | "depthNormalPrepass"
  | "opaque"
  | "gtaoSsil"
  | "subsurface"
  | "hizSsr"
  | "planarReflection"
  | "waterRipples"
  | "transparent"
  | "transparentWboit"
  | "particles"
  | "postProcess";

export interface RenderPassRecord {
  /** Milliseconds per stage. Combined passes include work without an independent timestamp. */
  readonly gpuTimings?: Readonly<Partial<Record<SpatialGpuStage, number>>>;
  readonly id: string;
  readonly targetName: string;
  readonly targetFormat: string;
  readonly width: number;
  readonly height: number;
  readonly draws: number;
  readonly vertices: number;
  readonly cpuMs: number;
  readonly gpuMs: number | undefined;
  readonly gpuUnavailable?: GpuTimingUnavailableReason;
  readonly aliasedFrom?: string;
  readonly targetBytes?: number;
  readonly deviceGeneration?: number;
  readonly physicalId?: number;
  /** IDs of the physical attachments sampled by this pass. */
  readonly reads?: readonly number[];
  readonly view?: {
    readonly seat?: number;
    readonly world: "game" | "presentation";
    readonly entity: EntityId;
    readonly destination?: number;
  };
  readonly instances?: number;
  readonly triangles?: number;
  readonly copies?: number;
  readonly resolves?: number;
  readonly shader?: string;
  readonly material?: string;
  readonly model?: string;
  readonly uiGroup?: string;
  readonly readers?: readonly string[];
}

export interface BatchBreakRecord {
  /** The first submitted sprite, when the draw belongs to an ECS sprite. */
  readonly entity?: EntityId;
  readonly world?: "game" | "presentation";
  readonly texture?: number;
  readonly material?: string;
  readonly view?: RenderPassRecord["view"];
  readonly sourceSlots?: number;
  readonly ineligible?: "independent_program" | "parameter_capacity" | "target_read";
  readonly passId: string;
  readonly drawIndex: number;
  readonly reason: BatchBreakReason;
  readonly detail: string;
}

export interface UiFrameDiagnostic {
  readonly sdfDraws: number;
  readonly textDraws: number;
  readonly stencilMasks: number;
  readonly canvasGroups: number;
  readonly backdropBlurs: number;
  readonly backdropBlurPasses: number;
  readonly placements: number;
  readonly syncMs: number;
  readonly groups?: readonly string[];
  readonly layouts?: number;
  readonly textMeasures?: number;
  readonly vectorRebuilds?: number;
  readonly vectorGeometryBytes?: number;
  readonly groupBytes?: number;
  readonly groupAllocations?: readonly {
    readonly nodeId: number;
    readonly width: number;
    readonly height: number;
    readonly format: string;
    readonly reason: string;
    readonly bytes: number;
  }[];
}

export interface ParticleOutputDiagnostic {
  readonly emitter?: string;
  readonly layer: number;
  readonly kind: string;
  readonly requested: number;
  readonly admitted: number;
  readonly reason?:
    "limit" | "lights" | "triangles" | "trailPoints" | "instances" | "batches" | "endpoints";
}

export type SpatialMaterialPath = "unlit" | "lit" | "physical" | "managedLit" | "managedUnlit";

export type SpatialDecalDiagnostic = {
  readonly world: "game" | "presentation";
  readonly entity: number;
} & (
  | { readonly status: "normal" }
  | { readonly status: "color"; readonly reason?: "unlit" | "loading" | "slots" | "bytes" }
  | { readonly status: "skipped"; readonly reason: "loading" | "shader" }
);

/** Decisions for submitted color surfaces. Projection is evaluated per covered fragment. */
export interface SpatialParticleDraw {
  readonly emitters: readonly string[];
  readonly instances: number;
  readonly triangles: number;
}
export interface SpatialSurfaceDiagnostic {
  /** One entry per physical color submission, including merged sources only once. */
  readonly particleDraws?: readonly SpatialParticleDraw[];
  readonly materials: readonly SpatialMaterialPath[];
  readonly decals: readonly SpatialDecalDiagnostic[];
  readonly particles: number;
}

/** Record each distinct decision once, even across repeated instances and material slots. */
export class SpatialSurfaceCapture {
  readonly particleDraws: SpatialParticleDraw[] = [];
  private readonly materials = new Set<SpatialMaterialPath>();
  private readonly decals = new Map<string, SpatialDecalDiagnostic>();
  particles = 0;

  material(path: SpatialMaterialPath) {
    this.materials.add(path);
  }

  decal(row: SpatialDecalDiagnostic) {
    const reason = row.status === "normal" ? "" : (row.reason ?? "");
    this.decals.set([row.world, row.entity, row.status, reason].join("/"), row);
  }

  snapshot(): SpatialSurfaceDiagnostic {
    return {
      materials: [...this.materials],
      decals: [...this.decals.values()],
      ...(this.particleDraws.length && { particleDraws: this.particleDraws }),
      particles: this.particles,
    };
  }
}

/** Optional, frame-local attribution. Keep live identities out of serialized diagnostics. */
export class FrameSubmissions {
  readonly entities = new Set<EntityId>();
  /** Controlled effect views, CPU program rows and resident compute plays. */
  readonly particles = new Set<object>();

  constructor(readonly world: World) {}
}

/** Current byte categories are disjoint. Peaks and releases span the loader lifetime. */
interface ModelStorageDiagnostic {
  readonly limit: number;
  readonly peak: number;
  readonly reserved: number;
  readonly resident: number;
  readonly retiring: number;
  readonly released: number;
}

export interface RenderFrameDiagnostic {
  /** A mismatched submission cannot supply measurements for this observer. */
  readonly captureError?: string;
  /** Only the requested pixel was unavailable or belonged to another observer. */
  readonly pixelError?: string;
  /** Renderer frame and displayed simulation step, independent of when a tool consumes it. */
  readonly frame?: number;
  readonly step?: number;
  /** Named camera textures remain resident between refreshes, even without a pass. */
  readonly outputs?: readonly {
    readonly targetName: string;
    readonly targetBytes: number;
    readonly physicalId?: number;
    readonly readers?: readonly string[];
  }[];
  readonly planar?: {
    /** Live particles across all layers, counted once before camera selection. */
    readonly particles: number;
    /** Live quads in meshes rejected by the renderer's whole-mesh visibility test. */
    readonly culledParticles: number;
    readonly trailPoints?: number;
    /** Shader or blend changes within recorded Pixi passes, including screen layers. */
    readonly materialSwitches: number;
    readonly views: readonly {
      readonly camera: number;
      readonly world: "game" | "presentation";
      readonly target?: number;
      readonly refreshed: boolean;
      /** Backend calls and vertices or indices (including instances) for the camera's compositor passes. */
      readonly draws: number;
      readonly vertices: number;
      /** Shader or blend changes between consecutive Pixi draws within a pass. */
      readonly materialSwitches: number;
      /** Projected bounds of live quads in eligible world meshes, independent of batch size. */
      readonly particlesInView: number;
      readonly particlesOutsideView: number;
      readonly estimatedParticleCoveragePx?: number;
    }[];
  };
  /** Spatial draws for this frame and resident scene resources counted once across cameras. */
  readonly spatial?: {
    readonly caps?: import("./quality").GpuCaps;
    /** Shared across worlds, refreshed views and private preparation scenes. */
    readonly modelResidency?: {
      readonly maxLoads: number;
      readonly peakLoads: number;
      readonly activeLoads: number;
      readonly queuedLoads: number;
      readonly queued: Readonly<Record<import("@takten/assets").AssetDemand["priority"], number>>;
      readonly cancelledLoads: number;
      readonly failedLoads: number;
      readonly refusals: number;
      readonly source: ModelStorageDiagnostic;
      readonly staging: Pick<ModelStorageDiagnostic, "limit" | "peak" | "reserved">;
      readonly estimatedDevice: ModelStorageDiagnostic;
      /** Model admission per transfer slice, distinct from all device writes in stats.uploadBytes. */
      readonly upload: {
        readonly limit: number;
        readonly bytes: number;
        readonly peak: number;
        readonly slices: number;
        readonly deferred: number;
        readonly refused: number;
      };
    };
    /** These breakdowns are included in the geometry, texture and target totals. */
    readonly batchBytes?: number;
    readonly directionalShadowBytes?: number;
    readonly localShadowBytes?: number;
    readonly shadowAtlasBytes?: number;
    readonly cachedShadowBytes?: number;
    readonly probeBytes?: number;
    readonly dormantActors?: number;
    readonly dormantBytes?: number;
    readonly scratchBytes?: number;
    readonly environmentBytes?: number;
    readonly mipBytes?: number;
    readonly conversionBytes?: number;
    readonly retiredBytes?: number;
    readonly instances: number;
    readonly geometryBytes: number;
    readonly particleOutputs?: {
      readonly particles: number;
      readonly lights: number;
      readonly trailPoints: number;
      readonly layers: readonly ParticleOutputDiagnostic[];
    };
    readonly skeletons?: number;
    readonly skeletonBytes?: number;
    readonly skinnedVertices?: number;
    readonly posedModels?: number;
    readonly paletteUploads?: number;
    readonly paletteUploadBytes?: number;
    readonly sampledChannels?: number;
    readonly textureBytes: number;
    /** Estimated storage for spatial targets outside the compositor's pass graph. */
    readonly targetBytes: number;
    readonly views: readonly {
      readonly camera: number;
      readonly world: "game" | "presentation";
      readonly seat?: number;
      readonly target?: number;
      readonly lighting?: SpatialLightingDiagnostic;
      /** Work submitted at this refresh. Held outputs have no new camera work. */
      readonly quality?: SpatialQualityDiagnostic;
      readonly surfaces?: SpatialSurfaceDiagnostic;
      /** Per-output visibility after live admission and before shared run attribution. */
      readonly particleRuns?: readonly {
        readonly emitter: string;
        readonly kind: string;
        readonly layer: number;
        readonly admitted: number;
        readonly culled: number;
        readonly dropped: number;
        readonly reason?: "batches";
      }[];
      /** Peak planned fragment texture bindings of submitted material variants. */
      readonly peakSamplers?: number;
      readonly targetBytes?: Readonly<{
        /** Accumulation and revealage, including MSAA color storage. Depth belongs to the view. */
        wboit: number;
        /** The shared snapshot for ordered destination readers. */
        destination: number;
        /** Unfiltered color and depth at full resolution. */
        opaque: number;
        /** Filtered color mip levels and their half-resolution scratch image. */
        pyramid: number;
        hiz: number;
        ssr: number;
        /** Non-recursive HDR mirror slots, including depth and optional blur mips. */
        planar: number;
        /** Both RG16F wave histories for every active water body. */
        ripples: number;
        ssil: number;
        subsurface: number;
        surface: number;
        optics: number;
      }>;
      readonly instances: number;
      readonly draws: number;
      readonly indirectDraws?: number;
      readonly occlusion?: SpatialOcclusionDiagnostic;
      /** Unavailable when a draw's arguments are resident on the GPU. */
      readonly triangles?: number;
      /** Completed opaque spatial inputs shared by all consumers of this view. */
      readonly selection?: {
        readonly testedChunks: number;
        readonly rejectedChunks: number;
        readonly hiddenInteriors: number;
        /** Zones left open because their opaque boundary could not be proved. */
        readonly unsealedInteriors: number;
        /** Worlds that admitted all zones after exhausting the opening traversal budget. */
        readonly portalOverflows: number;
        /** Bounded local lights outside this camera's frustum. */
        readonly culledLights: number;
        /** Visible local lights beyond the quality limit. */
        readonly omittedLights: number;
        /** Independently selected caster meshes, measured on the active light maps. */
        readonly shadowLevels: readonly {
          readonly entity: number;
          readonly requested: number;
          readonly displayed: number;
          readonly excessTexels: number;
          readonly fallback?: string;
        }[];
        readonly levels: readonly {
          readonly entity: number;
          readonly requested: number;
          readonly displayed: number;
          readonly excessPx: number;
          readonly fallback?: string;
        }[];
      };
      readonly batches?: readonly BatchStats[];
      readonly captures?: number;
      /** Resident opaque inputs shared by soft depth and other readers of this view. */
      readonly captureBytes?: number;
      /** Shader sources omitted because the tier exhausted its shared scene captures. */
      readonly skippedSceneInputs?: readonly string[];
      readonly estimatedParticleCoveragePx?: number;
      readonly refreshed: boolean;
    }[];
  };
  readonly backend: GpuBackend | "native" | "none";
  readonly tier: QualityTier;
  readonly deviceGeneration?: number;
  /** WebGL measures the whole frame. WebGPU measures the union of timestamped render passes. */
  readonly gpuMs?: number;
  readonly gpuUnavailable?: GpuTimingUnavailableReason;
  readonly stats: RenderStats;
  readonly passes: readonly RenderPassRecord[];
  readonly batchBreaks: readonly BatchBreakRecord[];
  readonly ui?: UiFrameDiagnostic;
  readonly resources?: RenderResources;
}

export interface BatchBreakSummaryEntry {
  readonly reason: BatchBreakReason;
  readonly count: number;
}

type CapturedSpatialView = NonNullable<RenderFrameDiagnostic["spatial"]>["views"][number];

export interface SpatialGroupRanking extends Pick<
  CapturedSpatialView,
  "world" | "camera" | "seat" | "target" | "refreshed"
> {
  readonly byDraws: readonly BatchStats[];
  readonly byUploadedBytes: readonly BatchStats[];
}

/** Rank physical submission rows at inspection time, without assigning pass time to members. */
export function rankSpatialGroups(
  view: Pick<CapturedSpatialView, "world" | "camera" | "seat" | "target" | "refreshed" | "batches">,
): SpatialGroupRanking {
  const { world, camera, seat, target, refreshed } = view;
  const submitted = refreshed ? (view.batches?.filter((row) => row.draws > 0) ?? []) : [];
  const byKey = (a: BatchStats, b: BatchStats) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  return {
    world,
    camera,
    seat,
    target,
    refreshed,
    byDraws: submitted.sort((a, b) => b.draws - a.draws || byKey(a, b)),
    byUploadedBytes: submitted
      .filter((row) => row.uploadedBytes > 0)
      .sort((a, b) => b.uploadedBytes - a.uploadedBytes || byKey(a, b)),
  };
}

export interface RenderDiagnosticSummary {
  readonly backend: RenderFrameDiagnostic["backend"];
  readonly tier: QualityTier;
  readonly draws: number;
  readonly vertices: number;
  readonly passes: number;
  readonly totalCpuMs: number;
  readonly totalGpuMs: number | undefined;
  readonly timing: {
    readonly scope: "shared-passes";
    readonly cpu: "measured" | "partial" | "unavailable";
    readonly gpu: "measured" | "partial" | "unavailable";
  };
  readonly spatialGroups?: readonly SpatialGroupRanking[];
  readonly topBatchBreaks: readonly BatchBreakSummaryEntry[];
  readonly over16FloatFallbacks: readonly string[];
  readonly totalTargetBytes: number;
  readonly aliasedTargetBytes: number;
  /** Physical attachment storage deduplicated by `(deviceGeneration, physicalId)` across all aliases. */
  readonly uniquePhysicalTargetBytes: number;
}

function estimateBytesPerPixel(format: string): number {
  const [, channels = "rgba", bits = "8"] = /^(rgba|bgra|rg|r)(8|16|32)/.exec(format) ?? [];
  return (channels.length * Number(bits)) / 8;
}

function finiteNonNegative(v: number): number {
  return Number.isFinite(v) && v > 0 ? v : 0;
}

function passTargetBytes(pass: RenderPassRecord): number {
  if (pass.targetBytes !== undefined) return finiteNonNegative(pass.targetBytes);
  if (pass.targetName === "canvas" || pass.targetFormat === "none") return 0;
  return (
    finiteNonNegative(pass.width) *
    finiteNonNegative(pass.height) *
    estimateBytesPerPixel(pass.targetFormat)
  );
}

/**
 * Produces a compact, JSON-serializable diagnostic summary for editor UI and AI agent audits.
 */
export function summarizeRenderDiagnostic(diag: RenderFrameDiagnostic): RenderDiagnosticSummary {
  const breakCounts = new Map<BatchBreakReason, number>();
  const over16FloatFallbacks = new Set<string>();

  for (let i = 0; i < diag.batchBreaks.length; i++) {
    const entry = diag.batchBreaks[i]!;
    breakCounts.set(entry.reason, (breakCounts.get(entry.reason) ?? 0) + 1);
    if (entry.reason === "material_over_16_floats") {
      over16FloatFallbacks.add(entry.detail);
    }
  }

  const topBatchBreaks: BatchBreakSummaryEntry[] = [];
  for (const [reason, count] of breakCounts) {
    topBatchBreaks.push({ reason, count });
  }
  topBatchBreaks.sort(
    (a, b) => b.count - a.count || (a.reason < b.reason ? -1 : a.reason > b.reason ? 1 : 0),
  );

  let totalCpuMs = 0;
  let gpuSum = 0;
  let gpuSamples = 0;
  let cpuSamples = 0;
  const provenance = (count: number) =>
    diag.backend === "none" || count === 0
      ? "unavailable"
      : count === diag.passes.length
        ? "measured"
        : "partial";
  const targetStats = new Map<string, { bytes: number; aliased: boolean }>();
  const physicalStats = new Map<string, number>();
  const defaultGen = diag.deviceGeneration ?? 0;
  for (const output of diag.outputs ?? []) {
    const bytes = finiteNonNegative(output.targetBytes);
    targetStats.set(output.targetName, { bytes, aliased: false });
    physicalStats.set(
      output.physicalId === undefined
        ? "name:" + output.targetName
        : "phys:" + defaultGen + ":" + output.physicalId,
      bytes,
    );
  }

  for (let i = 0; i < diag.passes.length; i++) {
    const pass = diag.passes[i]!;
    totalCpuMs += finiteNonNegative(pass.cpuMs);
    if (Number.isFinite(pass.cpuMs) && pass.cpuMs >= 0) cpuSamples++;
    if (pass.gpuMs !== undefined && Number.isFinite(pass.gpuMs) && pass.gpuMs >= 0) {
      gpuSum += finiteNonNegative(pass.gpuMs);
      gpuSamples++;
    }
    const bytes = passTargetBytes(pass);
    const existing = targetStats.get(pass.targetName);
    if (!existing) {
      targetStats.set(pass.targetName, { bytes, aliased: pass.aliasedFrom !== undefined });
    } else {
      if (bytes > existing.bytes) existing.bytes = bytes;
      if (pass.aliasedFrom !== undefined) existing.aliased = true;
    }
    const physKey =
      pass.physicalId !== undefined
        ? `phys:${pass.deviceGeneration ?? defaultGen}:${pass.physicalId}`
        : `name:${pass.aliasedFrom ?? pass.targetName}`;
    const prevPhys = physicalStats.get(physKey) ?? 0;
    if (bytes > prevPhys) physicalStats.set(physKey, bytes);
  }

  // Individual pass durations can overlap. Only the frame measurement accounts for this.
  const { gpuMs } = diag;
  const measuredGpuMs =
    diag.backend !== "none" && gpuMs !== undefined && Number.isFinite(gpuMs) && gpuMs >= 0
      ? gpuMs
      : undefined;
  const spatialBytes = finiteNonNegative(diag.spatial?.targetBytes ?? 0);
  let totalTargetBytes = spatialBytes;
  let aliasedTargetBytes = 0;
  for (const entry of targetStats.values()) {
    totalTargetBytes += entry.bytes;
    if (entry.aliased) aliasedTargetBytes += entry.bytes;
  }
  let uniquePhysicalTargetBytes = spatialBytes;
  for (const bytes of physicalStats.values()) {
    uniquePhysicalTargetBytes += bytes;
  }

  return {
    backend: diag.backend,
    tier: diag.tier,
    draws: finiteNonNegative(diag.stats.draws),
    vertices: finiteNonNegative(diag.stats.vertices),
    passes: diag.passes.length,
    totalCpuMs,
    totalGpuMs: measuredGpuMs ?? (provenance(gpuSamples) === "unavailable" ? undefined : gpuSum),
    timing: { scope: "shared-passes", cpu: provenance(cpuSamples), gpu: provenance(gpuSamples) },
    ...(diag.spatial && { spatialGroups: diag.spatial.views.map(rankSpatialGroups) }),
    topBatchBreaks,
    over16FloatFallbacks: [...over16FloatFallbacks],
    totalTargetBytes,
    aliasedTargetBytes,
    uniquePhysicalTargetBytes,
  };
}
