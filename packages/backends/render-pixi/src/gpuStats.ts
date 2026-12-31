import type { RenderPassRecord, SpatialOcclusionDiagnostic } from "@takten/render";
import type { WebGPURenderer } from "pixi.js";

import type { PassTimestampRange } from "./diagnostics";
import {
  bytesPerPixel,
  FrameCounter,
  timestampResults,
  TIMESTAMP_FRAMES,
  type TimestampReadResult,
} from "./stats";

const MAX_TIMESTAMP_PASSES = 128;
const COUNTER_BYTES = 4 * Uint32Array.BYTES_PER_ELEMENT;
const USAGE_MAP_READ = 0x0001;
const USAGE_COPY_SRC = 0x0004;
const USAGE_COPY_DST = 0x0008;
const USAGE_QUERY_RESOLVE = 0x0200;
const MAP_MODE_READ = 0x0001;

interface WebGpuFlagGlobals {
  readonly GPUBufferUsage?: {
    readonly QUERY_RESOLVE?: number;
    readonly COPY_SRC?: number;
    readonly COPY_DST?: number;
    readonly MAP_READ?: number;
  };
  readonly GPUMapMode?: {
    readonly READ?: number;
  };
}

/**
 * Time covered by at least one measured render pass. The GPU may begin passes
 * out of encoding order. Sort the supplied query slots in place by start time.
 */
function gpuDurationMs(times: BigUint64Array, slots: number[]): number {
  slots.sort((a, b) => Number(times[2 * a]! - times[2 * b]!));
  let total = BigInt(0);
  let end = BigInt(0);
  for (const slot of slots) {
    const from = times[2 * slot]!;
    const to = times[2 * slot + 1]!;
    const start = from > end ? from : end;
    if (to <= start) continue;
    total += to - start;
    end = to;
  }
  return Number(total) / 1_000_000;
}

/** Bytes that a `writeBuffer` sends: sizes are in elements of a typed array, and in bytes of a buffer. */
function writtenBytes(
  data: ArrayBuffer | ArrayBufferView,
  from = 0,
  size: number | undefined = undefined,
): number {
  const element = "BYTES_PER_ELEMENT" in data ? Number(data.BYTES_PER_ELEMENT) : 1;
  return size === undefined ? data.byteLength - from * element : size * element;
}

const areaOf = (size: GPUExtent3D): number => {
  if (Symbol.iterator in size) {
    const [width = 1, height = 1] = size;
    return width * height;
  }
  return size.width * (size.height ?? 1);
};

/** A pass that only clears counts as a switch of the target. */
export class GpuFrameCounter extends FrameCounter {
  private readonly device: GPUDevice;
  private readonly supportsTimestamps: boolean;
  private timestampsArmed = false;
  private skipped?: "busy_skipped" | "incomplete";
  // The queue serializes resolve and copy. Only CPU-mapped staging buffers need independent ownership.
  private readonly staging = new Map<GPUBuffer, number | undefined>();
  private timestampSlot = 0;
  private querySet: GPUQuerySet | undefined;
  private resolveBuffer: GPUBuffer | undefined;
  private readBuffer: GPUBuffer | undefined;
  private readonly occlusion: { source: GPUBuffer; report: SpatialOcclusionDiagnostic }[] = [];

  constructor(renderer: WebGPURenderer) {
    super(renderer);
    const { device } = renderer.gpu;
    this.device = device;
    this.supportsTimestamps = Boolean(
      device.features?.has?.("timestamp-query") && typeof device.createQuerySet === "function",
    );
    const { queue } = device;
    const none = () => {};
    this.before(device, "createRenderPipeline", () => this.programsCompiled++);
    this.before(device, "createBuffer", ({ mappedAtCreation, size }: GPUBufferDescriptor) => {
      if (mappedAtCreation) this.uploadBytes += size;
    });
    this.before(
      queue,
      "writeBuffer",
      (_buffer, _to, data: ArrayBuffer | ArrayBufferView, from?: number, size?: number) => {
        this.uploadBytes += writtenBytes(data, from, size);
      },
    );
    this.before(queue, "writeTexture", (_to, data: ArrayBufferView) => {
      this.uploaded(data, data.byteLength);
    });
    this.before(
      queue,
      "copyExternalImageToTexture",
      (
        { source }: GPUCopyExternalImageSourceInfo,
        { texture }: GPUCopyExternalImageDestInfo,
        size: GPUExtent3D,
      ) => {
        this.uploaded(source, areaOf(size) * bytesPerPixel(texture.format));
      },
    );
    // Encoders and passes live for one frame, so what stands in front of them goes with them.
    this.before(device, "createCommandEncoder", none, (encoder: GPUCommandEncoder) => {
      const begin = encoder.beginRenderPass.bind(encoder);
      encoder.beginRenderPass = (descriptor) => {
        const patched = this.attachTimestampWrites(descriptor);
        return this.watch(begin(patched));
      };
    });
  }

  override get supportsGpuTiming(): boolean {
    return this.supportsTimestamps;
  }

  override recordOcclusion(source: GPUBuffer, report: SpatialOcclusionDiagnostic) {
    this.occlusion.push({ source, report });
  }

  override get hasOcclusionResults() {
    return this.occlusion.length > 0;
  }

  override get hasPendingTimestamps(): boolean {
    for (const owner of this.staging.values()) if (owner !== undefined) return true;
    return false;
  }

  override reset(): void {
    this.timestampsArmed = false;
    this.skipped = undefined;
    this.timestampSlot = 0;
    super.reset();
  }

  override disarmTimestamps(): void {
    this.occlusion.length = 0;
    this.timestampsArmed = false;
    this.skipped = undefined;
    this.timestampSlot = 0;
  }

  override currentTimestampSlot(): number {
    return this.timestampSlot;
  }

  override beginTimestamps(): void {
    this.occlusion.length = 0;
    this.readBuffer = undefined;
    this.timestampSlot = 0;
    this.skipped = undefined;
    if (!this.supportsTimestamps) {
      this.timestampsArmed = false;
      return;
    }
    const queryCount = MAX_TIMESTAMP_PASSES * 2;
    const bytes = queryCount * 8;
    const gpuGlobals = globalThis as WebGpuFlagGlobals;
    if (!this.querySet) {
      this.querySet = this.device.createQuerySet({ type: "timestamp", count: queryCount });
      this.resolveBuffer = this.device.createBuffer({
        label: "takten-diag-timestamp-resolve",
        size: bytes,
        usage:
          (gpuGlobals.GPUBufferUsage?.QUERY_RESOLVE ?? USAGE_QUERY_RESOLVE) |
          (gpuGlobals.GPUBufferUsage?.COPY_SRC ?? USAGE_COPY_SRC),
      });
    }
    this.timestampsArmed =
      this.staging.size < TIMESTAMP_FRAMES || Array.from(this.staging.values()).includes(undefined);
    if (!this.timestampsArmed) this.skipped = "busy_skipped";
  }

  private acquireReadBuffer(bytes: number) {
    for (const [buffer, owner] of this.staging) {
      if (owner !== undefined || buffer.mapState !== "unmapped") continue;
      if (buffer.size < bytes) {
        this.staging.delete(buffer);
        buffer.destroy();
        break;
      }
      return buffer;
    }
    if (this.staging.size < TIMESTAMP_FRAMES) {
      const gpuGlobals = globalThis as WebGpuFlagGlobals;
      const buffer = this.device.createBuffer({
        label: "takten-diag-timestamp-read",
        size: Math.max(MAX_TIMESTAMP_PASSES * 16, bytes),
        usage:
          (gpuGlobals.GPUBufferUsage?.COPY_DST ?? USAGE_COPY_DST) |
          (gpuGlobals.GPUBufferUsage?.MAP_READ ?? USAGE_MAP_READ),
      });
      this.staging.set(buffer, undefined);
      return buffer;
    }
    return undefined;
  }

  override finishTimestamps(): void {
    this.timestampsArmed = false;
    if (this.skipped || (!this.timestampSlot && !this.occlusion.length)) return;
    const bytes = this.timestampSlot * 16;
    const readBuffer = this.acquireReadBuffer(bytes + COUNTER_BYTES * this.occlusion.length);
    if (!readBuffer) {
      this.skipped = "busy_skipped";
      return;
    }
    this.readBuffer = readBuffer;
    const encoder = this.device.createCommandEncoder();
    if (bytes) {
      encoder.resolveQuerySet(this.querySet!, 0, this.timestampSlot * 2, this.resolveBuffer!, 0);
      encoder.copyBufferToBuffer(this.resolveBuffer!, 0, readBuffer, 0, bytes);
    }
    for (const [index, { source }] of this.occlusion.entries())
      encoder.copyBufferToBuffer(
        source,
        0,
        readBuffer,
        bytes + index * COUNTER_BYTES,
        COUNTER_BYTES,
      );
    this.device.queue.submit([encoder.finish()]);
  }

  override readTimestamps(
    passes: RenderPassRecord[],
    ranges: readonly PassTimestampRange[],
    onComplete?: (result: TimestampReadResult) => void,
    frameSeq = -1,
  ): void {
    const readBuffer = this.readBuffer;
    const slots = this.timestampSlot;
    const reports = this.occlusion.map(({ report }) => report);
    const skipped = this.skipped;
    this.timestampSlot = 0;
    this.skipped = undefined;
    if (!this.supportsTimestamps && !reports.length) {
      onComplete?.({ unavailable: "unsupported" });
      return;
    }
    if (skipped || (readBuffer && readBuffer.mapState !== "unmapped")) {
      onComplete?.({ unavailable: skipped ?? "busy_skipped" });
      return;
    }
    if (
      !readBuffer ||
      (!reports.length && (!slots || !ranges.some((range) => "passIndex" in range)))
    ) {
      onComplete?.({ unavailable: "not_requested" });
      return;
    }
    const byteLength = slots * 16 + COUNTER_BYTES * reports.length;
    const readMode = (globalThis as WebGpuFlagGlobals).GPUMapMode?.READ ?? MAP_MODE_READ;
    const read = readBuffer.mapAsync(readMode, 0, byteLength);
    this.staging.set(readBuffer, frameSeq);
    void read.then(
      () => {
        if (!this.staging.has(readBuffer)) return;
        let result: TimestampReadResult;
        try {
          const data = readBuffer.getMappedRange(0, byteLength);
          const counts = new Uint32Array(data, slots * 16);
          for (const [index, report] of reports.entries()) {
            const offset = index * 4;
            Object.assign(report, {
              occludedBatches: counts[offset],
              occludedMembers: counts[offset + 1],
              phase1: counts[offset + 2],
              phase2: counts[offset + 3],
            });
          }
          if (slots) {
            const times = new BigUint64Array(data, 0, slots * 2);
            result = timestampResults(
              slots,
              (indices) => gpuDurationMs(times, indices),
              passes,
              ranges,
            );
          } else result = { unavailable: "unsupported" };
        } catch {
          // getMappedRange can fail on device loss after mapping completed.
          result = { unavailable: "loss" };
        } finally {
          if (readBuffer.mapState === "mapped") readBuffer.unmap();
          this.staging.set(readBuffer, undefined);
        }
        onComplete?.(result);
      },
      () => {
        if (!this.staging.has(readBuffer)) return;
        this.staging.set(readBuffer, undefined);
        onComplete?.({ unavailable: "loss" });
      },
    );
  }

  override cancelTimestamp(frameSeq: number): void {
    for (const [buffer, owner] of this.staging) {
      if (owner !== frameSeq) continue;
      this.staging.delete(buffer);
      buffer.destroy();
    }
  }

  override stop(): void {
    this.disarmTimestamps();
    this.destroyTimestampResources();
    super.stop();
  }

  private destroyTimestampResources(): void {
    for (const buffer of this.staging.keys()) buffer.destroy();
    this.staging.clear();
    this.querySet?.destroy();
    this.querySet = undefined;
    this.resolveBuffer?.destroy();
    this.resolveBuffer = undefined;
    this.readBuffer = undefined;
  }

  override computeDescriptor(): GPUComputePassDescriptor {
    return this.attachTimestampWrites({});
  }

  private attachTimestampWrites<T extends GPURenderPassDescriptor | GPUComputePassDescriptor>(
    descriptor: T,
  ): T {
    if (!this.timestampsArmed || !this.querySet) return descriptor;
    if (descriptor.timestampWrites !== undefined || this.timestampSlot >= MAX_TIMESTAMP_PASSES) {
      this.skipped = "incomplete";
      this.timestampsArmed = false;
      return descriptor;
    }
    const slot = this.timestampSlot++;
    return {
      ...descriptor,
      timestampWrites: {
        querySet: this.querySet,
        beginningOfPassWriteIndex: slot * 2,
        endOfPassWriteIndex: slot * 2 + 1,
      },
    };
  }

  private watch(pass: GPURenderPassEncoder): GPURenderPassEncoder {
    this.targetSwitches++;
    let drawn = false;
    const drew = (vertices: number, instances = 1) => {
      this.draws++;
      this.vertices += vertices * instances;
      this.triangles += Math.floor(vertices / 3) * instances;
      if (!drawn) this.passes++;
      drawn = true;
    };
    const draw = pass.draw.bind(pass);
    const drawIndexed = pass.drawIndexed.bind(pass);
    // Indirect arguments stay on the GPU. Count the call without reading back the command.
    for (const method of ["drawIndirect", "drawIndexedIndirect"] as const) {
      const indirect = pass[method].bind(pass);
      pass[method] = (buffer, offset) => {
        this.indirect++;
        drew(0);
        return indirect(buffer, offset);
      };
    }
    const setStencilReference = pass.setStencilReference.bind(pass);
    const setScissorRect = pass.setScissorRect.bind(pass);
    pass.draw = (vertices, instances, ...rest) => {
      drew(vertices, instances);
      draw(vertices, instances, ...rest);
    };
    pass.drawIndexed = (indices, instances, ...rest) => {
      drew(indices, instances);
      drawIndexed(indices, instances, ...rest);
    };
    pass.setStencilReference = (reference) => {
      this.maskSwitches++;
      setStencilReference(reference);
    };
    pass.setScissorRect = (x, y, width, height) => {
      this.maskSwitches++;
      setScissorRect(x, y, width, height);
    };
    return pass;
  }
}
