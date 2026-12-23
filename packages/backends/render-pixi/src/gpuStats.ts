import type { RenderPassRecord } from "@takten/render";
import type { WebGPURenderer } from "pixi.js";

import type { PassTimestampRange } from "./diagnostics";
import { bytesPerPixel, FrameCounter } from "./stats";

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

/** A pass that only clears counts as a switch of the target. */
export class GpuFrameCounter extends FrameCounter {
  private readonly device: GPUDevice;
  private readonly supportsTimestamps: boolean;
  private timestampsArmed = false;
  private readingTimestamps = false;
  private stopped = false;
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
      this.uploadBytes += data.byteLength;
    });
    this.before(
      queue,
      "copyExternalImageToTexture",
      (_from, { texture }: GPUCopyExternalImageDestInfo, size: GPUExtent3D) => {
        this.uploadBytes += areaOf(size) * bytesPerPixel(texture.format);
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

  override reset(): void {
    this.timestampsArmed = false;
    this.timestampSlot = 0;
    super.reset();
  }

  override disarmTimestamps(): void {
    this.timestampsArmed = false;
    this.timestampSlot = 0;
  }

  override currentTimestampSlot(): number {
    return this.timestampSlot;
  }

  override beginTimestamps(): void {
    this.timestampSlot = 0;
    if (!this.supportsTimestamps) {
      this.timestampsArmed = false;
      return;
    }
    if (this.readingTimestamps || (this.readBuffer && this.readBuffer.mapState !== "unmapped")) {
      this.timestampsArmed = false;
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

  override readTimestamps(passes: RenderPassRecord[], ranges: readonly PassTimestampRange[]): void {
    const readBuffer = this.readBuffer;
    const slots = this.timestampSlot;
    this.timestampSlot = 0;
    if (!readBuffer || slots === 0 || ranges.length === 0 || readBuffer.mapState !== "unmapped") {
      return;
    }
    const byteLength = slots * 2 * 8;
    const readMode = (globalThis as WebGpuFlagGlobals).GPUMapMode?.READ ?? MAP_MODE_READ;
    this.readingTimestamps = true;
    void readBuffer.mapAsync(readMode, 0, byteLength).then(
      () => {
        try {
          const data = new BigUint64Array(readBuffer.getMappedRange(0, byteLength));
          for (let i = 0; i < ranges.length; i++) {
            const { passIndex, startSlot, endSlot } = ranges[i]!;
            const pass = passes[passIndex] as { gpuMs: number | undefined } | undefined;
            if (!pass) continue;
            let totalNs = 0n;
            for (let s = startSlot; s < endSlot && s < slots; s++) {
              const begin = data[s * 2]!;
              const end = data[s * 2 + 1]!;
              if (end > begin) totalNs += end - begin;
            }
            pass.gpuMs = Number(totalNs) / 1_000_000;
          }
        } catch {
          // Device lost or buffer destroyed after mapAsync resolved.
        } finally {
          try {
            if (readBuffer.mapState === "mapped") readBuffer.unmap();
          } catch {
            // Buffer already destroyed.
          }
          this.readingTimestamps = false;
          if (this.stopped) this.destroyTimestampResources();
        }
      },
      () => {
        this.readingTimestamps = false;
        if (this.stopped) this.destroyTimestampResources();
      },
    );
  }

  override stop(): void {
    this.stopped = true;
    this.timestampsArmed = false;
    this.timestampSlot = 0;
    if (!this.readingTimestamps) this.destroyTimestampResources();
    super.stop();
  }

  private destroyTimestampResources(): void {
    this.querySet?.destroy();
    this.querySet = undefined;
    this.resolveBuffer?.destroy();
    this.resolveBuffer = undefined;
    this.readBuffer?.destroy();
    this.readBuffer = undefined;
  }

  private attachTimestampWrites(descriptor: GPURenderPassDescriptor): GPURenderPassDescriptor {
    if (
      !this.timestampsArmed ||
      !this.querySet ||
      descriptor.timestampWrites !== undefined ||
      this.timestampSlot >= MAX_TIMESTAMP_PASSES
    ) {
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
