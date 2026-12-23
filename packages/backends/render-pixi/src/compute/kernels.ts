import {
  IndirectStorageBufferAttribute,
  StorageBufferAttribute,
  type WebGPURenderer,
} from "three/webgpu";
import { orderWGSL, particlesWGSL } from "./particles.wgsl";

// r188 exposes these backend methods but @types/three only types the common renderer.
interface AttributeBackend {
  createStorageAttribute(attribute: StorageBufferAttribute): void;
  createIndirectStorageAttribute(attribute: IndirectStorageBufferAttribute): void;
  get(attribute: StorageBufferAttribute): { buffer: GPUBuffer };
}

export class ParticleKernels {
  readonly advance: GPUComputePipeline;
  readonly spawn: GPUComputePipeline;
  readonly compact: GPUComputePipeline;
  readonly cull: GPUComputePipeline;
  readonly sorting: { pipeline: GPUComputePipeline; offset: number; width: number }[] = [];
  readonly parameters: GPUBuffer;
  readonly attributes: AttributeBackend;

  constructor(
    readonly device: GPUDevice,
    renderer: WebGPURenderer,
  ) {
    this.attributes = renderer.backend as unknown as AttributeBackend;
    const limits = device.limits;
    if (
      Math.min(
        limits.maxComputeWorkgroupSizeX,
        limits.maxComputeInvocationsPerWorkgroup,
        limits.maxComputeWorkgroupsPerDimension,
      ) < 256 ||
      limits.maxComputeWorkgroupStorageSize < 4096 ||
      Math.min(limits.maxStorageBufferBindingSize, limits.maxBufferSize) < 65536 * 32
    )
      throw new Error("particle compute: device limits below 256 lanes / 65,536 rows");
    const motion = device.createShaderModule({ label: "particle simulation", code: particlesWGSL });
    const order = device.createShaderModule({ label: "particle view", code: orderWGSL });
    const pipeline = (module: GPUShaderModule, entryPoint: string) =>
      device.createComputePipeline({
        label: "particles " + entryPoint,
        layout: "auto",
        compute: { module, entryPoint },
      });
    this.spawn = pipeline(motion, "spawn");
    this.advance = pipeline(motion, "advance");
    this.compact = pipeline(motion, "compact");
    this.cull = pipeline(order, "cull");
    const local = pipeline(order, "sortBlock");
    const merge = pipeline(order, "merge");
    const alignment = limits.minUniformBufferOffsetAlignment;
    const stages: number[] = [];
    const append = (width: number, stride: number) => {
      const offset = this.sorting.length * alignment;
      this.sorting.push({ pipeline: stride ? merge : local, offset, width });
      stages[offset / 4] = width;
      stages[offset / 4 + 1] = stride;
    };
    append(2, 0);
    for (let width = 512; width <= 65536; width *= 2) {
      for (let stride = width / 2; stride >= 256; stride /= 2) append(width, stride);
      append(width, 0);
    }
    this.parameters = device.createBuffer({
      size: stages.length * 4,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      label: "particle sort stages",
    });
    device.queue.writeBuffer(this.parameters, 0, new Uint32Array(stages));
  }

  bind(pipeline: GPUComputePipeline, bindings: Record<number, GPUBuffer>, offset?: number) {
    const entries: GPUBindGroupEntry[] = Object.entries(bindings).map(([index, buffer]) => ({
      binding: Number(index),
      resource: { buffer },
    }));
    if (offset !== undefined)
      entries.push({ binding: 4, resource: { buffer: this.parameters, offset, size: 8 } });
    const group = this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries });
    return (pass: GPUComputePassEncoder, groups: number) => {
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(groups);
    };
  }
}

export class ParticleBuffers {
  private readonly owned: GPUBuffer[] = [];
  private readonly attributes: StorageBufferAttribute[] = [];
  constructor(readonly kernels: ParticleKernels) {}
  get bytes() {
    return this.owned.reduce((total, b) => total + b.size, 0);
  }

  buffer(label: string, size: number, usage: number = GPUBufferUsage.STORAGE) {
    const buffer = this.kernels.device.createBuffer({
      label: "particles " + label,
      size,
      usage: usage | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
    });
    this.owned.push(buffer);
    return buffer;
  }
  attribute(attribute: StorageBufferAttribute) {
    const { attributes } = this.kernels;
    if (attribute instanceof IndirectStorageBufferAttribute)
      attributes.createIndirectStorageAttribute(attribute);
    else attributes.createStorageAttribute(attribute);
    this.attributes.push(attribute);
    const { buffer } = attributes.get(attribute);
    this.owned.push(buffer);
    return buffer;
  }
  dispose() {
    for (const attribute of this.attributes) attribute.dispose();
    // A play may be cancelled before Three registers the first draw.
    for (const buffer of this.owned) buffer.destroy();
    this.owned.length = 0;
    this.attributes.length = 0;
  }
}
