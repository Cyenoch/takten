import type { RenderPassRecord, SpatialLightingCost } from "@takten/render";
import type { WebGPURenderer } from "pixi.js";

import type { PassTimestampRange } from "./diagnostics";
import { bytesPerPixel, FrameCounter, type TimestampReadResult } from "./stats";

const MAX_TIMESTAMP_PASSES = 128;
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

/**
 * Time covered by at least one measured render pass. The GPU may begin passes
 * out of encoding order. Sort the supplied query slots in place by start time.
 */
export function gpuDurationMs(
  times: BigUint64Array,
  slots = Array.from({ length: times.length / 2 }, (_, i) => i),
): number {
  slots.sort((a, b) => Number(times[2 * a]! - times[2 * b]!));
  let total = 0n;
  let end = 0n;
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

/** A pass that only clears counts as a switch of the target. */
export class GpuFrameCounter extends FrameCounter {
  private readonly device: GPUDevice;
  private readonly supportsTimestamps: boolean;
  private timestampsArmed = false;
  private skipped?: "busy_skipped" | "incomplete";
  private pendingRead: number | undefined;
  private timestampSlot = 0;
  private querySet: GPUQuerySet | undefined;
  private resolveBuffer: GPUBuffer | undefined;
  private readBuffer: GPUBuffer | undefined;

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

  override get hasPendingTimestamps(): boolean {
    return this.pendingRead !== undefined;
  }

  override reset(): void {
    this.timestampsArmed = false;
    this.skipped = undefined;
    this.timestampSlot = 0;
    super.reset();
  }

  override disarmTimestamps(): void {
    this.timestampsArmed = false;
    this.skipped = undefined;
    this.timestampSlot = 0;
  }

  override currentTimestampSlot(): number {
    return this.timestampSlot;
  }

  override beginTimestamps(): void {
    this.timestampSlot = 0;
    this.skipped = undefined;
    if (!this.supportsTimestamps) {
      this.timestampsArmed = false;
      return;
    }
    if (
      this.pendingRead !== undefined ||
      (this.readBuffer && this.readBuffer.mapState !== "unmapped")
    ) {
      this.timestampsArmed = false;
      this.skipped = "busy_skipped";
      return;
    }
    if (!this.querySet) {
      const queryCount = MAX_TIMESTAMP_PASSES * 2;
      const bytes = queryCount * 8;
      this.querySet = this.device.createQuerySet({ type: "timestamp", count: queryCount });
      const gpuGlobals = globalThis as WebGpuFlagGlobals;
      this.resolveBuffer = this.device.createBuffer({
        label: "takten-diag-timestamp-resolve",
        size: bytes,
        usage:
          (gpuGlobals.GPUBufferUsage?.QUERY_RESOLVE ?? USAGE_QUERY_RESOLVE) |
          (gpuGlobals.GPUBufferUsage?.COPY_SRC ?? USAGE_COPY_SRC),
      });
      this.readBuffer = this.device.createBuffer({
        label: "takten-diag-timestamp-read",
        size: bytes,
        usage:
          (gpuGlobals.GPUBufferUsage?.COPY_DST ?? USAGE_COPY_DST) |
          (gpuGlobals.GPUBufferUsage?.MAP_READ ?? USAGE_MAP_READ),
      });
    }
    this.timestampsArmed = true;
  }

  override finishTimestamps(): void {
    if (!this.timestampsArmed || this.timestampSlot === 0) {
      this.timestampsArmed = false;
      return;
    }
    const querySet = this.querySet;
    const resolveBuffer = this.resolveBuffer;
    const readBuffer = this.readBuffer;
    if (!querySet || !resolveBuffer || !readBuffer) {
      this.timestampsArmed = false;
      return;
    }
    const queryCount = this.timestampSlot * 2;
    const encoder = this.device.createCommandEncoder();
    encoder.resolveQuerySet(querySet, 0, queryCount, resolveBuffer, 0);
    encoder.copyBufferToBuffer(resolveBuffer, 0, readBuffer, 0, queryCount * 8);
    this.device.queue.submit([encoder.finish()]);
    this.timestampsArmed = false;
  }

  override readTimestamps(
    passes: RenderPassRecord[],
    ranges: readonly PassTimestampRange[],
    onComplete?: (result: TimestampReadResult) => void,
    frameSeq = -1,
  ): void {
    const readBuffer = this.readBuffer;
    const slots = this.timestampSlot;
    const skipped = this.skipped;
    this.timestampSlot = 0;
    this.skipped = undefined;
    if (!this.supportsTimestamps) {
      onComplete?.({ unavailable: "unsupported" });
      return;
    }
    if (
      skipped ||
      this.pendingRead !== undefined ||
      (readBuffer && readBuffer.mapState !== "unmapped")
    ) {
      onComplete?.({ unavailable: skipped ?? "busy_skipped" });
      return;
    }
    if (!readBuffer || slots === 0 || !ranges.some((range) => "passIndex" in range)) {
      onComplete?.({ unavailable: "not_requested" });
      return;
    }
    const byteLength = slots * 2 * 8;
    const readMode = (globalThis as WebGpuFlagGlobals).GPUMapMode?.READ ?? MAP_MODE_READ;
    const read = readBuffer.mapAsync(readMode, 0, byteLength);
    this.pendingRead = frameSeq;
    void read.then(
      () => {
        if (this.readBuffer !== readBuffer) return;
        let totalFrameMs = 0;
        const passGpuMs = new Map<number, number>();
        let shadowGpuMs: Map<SpatialLightingCost, number> | undefined;
        let ok = false;
        try {
          const data = new BigUint64Array(readBuffer.getMappedRange(0, byteLength));
          const frameSlots: number[] = [];
          const slotsByPass = new Map<number | SpatialLightingCost, number[]>();
          for (const range of ranges) {
            const { startSlot, endSlot } = range;
            const key = "shadow" in range ? range.shadow : range.passIndex;
            if (typeof key === "number" && !passes[key]) continue;
            let passSlots = slotsByPass.get(key);
            if (!passSlots) slotsByPass.set(key, (passSlots = []));
            for (let slot = startSlot; slot < endSlot && slot < slots; slot++) {
              passSlots.push(slot);
              if (typeof key === "number") frameSlots.push(slot);
            }
          }
          for (const [key, passSlots] of slotsByPass) {
            const ms = gpuDurationMs(data, passSlots);
            if (typeof key === "number") passGpuMs.set(key, ms);
            else (shadowGpuMs ??= new Map()).set(key, ms);
          }
          totalFrameMs = gpuDurationMs(data, frameSlots);
          ok = true;
        } catch {
          // Device lost or buffer destroyed after mapAsync resolved.
        } finally {
          try {
            if (readBuffer.mapState === "mapped") readBuffer.unmap();
          } catch {
            // Buffer already destroyed.
          }
          this.pendingRead = undefined;
        }
        if (ok) onComplete?.({ gpuMs: totalFrameMs, passGpuMs, shadowGpuMs });
        else onComplete?.({ unavailable: "loss" });
      },
      () => {
        if (this.readBuffer !== readBuffer) return;
        this.pendingRead = undefined;
        onComplete?.({ unavailable: "loss" });
      },
    );
  }

  override cancelTimestamp(frameSeq: number): void {
    if (this.pendingRead === frameSeq) this.destroyTimestampResources();
  }

  override stop(): void {
    this.disarmTimestamps();
    this.destroyTimestampResources();
    super.stop();
  }

  private destroyTimestampResources(): void {
    this.pendingRead = undefined;
    this.querySet?.destroy();
    this.querySet = undefined;
    this.resolveBuffer?.destroy();
    this.resolveBuffer = undefined;
    this.readBuffer?.destroy();
    this.readBuffer = undefined;
  }

  private attachTimestampWrites(descriptor: GPURenderPassDescriptor): GPURenderPassDescriptor {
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
