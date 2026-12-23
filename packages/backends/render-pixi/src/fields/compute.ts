import type { FluidFieldPlan, FluidInjection } from "@takten/particles";
import { fluidShader, tracerShader } from "./field.wgsl";

export interface ComputeFluidField {
  readonly plan: FluidFieldPlan;
  readonly device: GPUDevice;
  readonly tick: number;
  /** RGBA16F sampled textures. XYZ positive-face velocities in cells/tick, W divergence before projection. */
  readonly velocity: GPUTexture;
  /** Dye, heat, density, maximum coverage. */
  readonly material: GPUTexture;
  step(source?: FluidInjection): void;
  reset(): void;
  /** Integrate the active prefix of particle rows on this device, once after the matching field tick. */
  trace(encoder: GPUCommandEncoder, rows: GPUBuffer, count: number): void;
  /** Diagnostic copy only. At most one in flight per field. */
  inspect(): Promise<{ tick: number; velocity: Float32Array; material: Float32Array }>;
}

export function allocateField(
  device: GPUDevice,
  plan: FluidFieldPlan,
  owned: (GPUBuffer | GPUTexture)[],
  current: () => boolean,
) {
  const { cells, width, height, depth, pressureIterations } = plan;
  const volume = depth > 1;
  const groups = Math.ceil(cells / 64);
  const limits = device.limits;
  const dimension = volume ? "3d" : "2d";
  const size = volume ? limits.maxTextureDimension3D : limits.maxTextureDimension2D;
  if (
    Math.max(width, height, depth) > size ||
    cells * 32 > Math.min(limits.maxBufferSize, limits.maxStorageBufferBindingSize) ||
    groups > limits.maxComputeWorkgroupsPerDimension ||
    Math.min(limits.maxComputeInvocationsPerWorkgroup, limits.maxComputeWorkgroupSizeX) < 64 ||
    limits.maxStorageBuffersPerShaderStage < 5 ||
    limits.maxStorageTexturesPerShaderStage < 2
  ) {
    throw new Error("fluid: grid exceeds WebGPU texture, storage or dispatch limits");
  }

  function buffer(label: string, size: number, usage: number) {
    const resource = device.createBuffer({ label: "fluid " + label, size, usage });
    owned.push(resource);
    return resource;
  }
  function texture(label: string) {
    const resource = device.createTexture({
      label: "fluid " + label,
      size: { width, height, depthOrArrayLayers: depth },
      dimension,
      format: "rgba16float",
      usage:
        GPUTextureUsage.STORAGE_BINDING |
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_SRC,
    });
    owned.push(resource);
    return resource;
  }
  const { STORAGE, COPY_SRC, COPY_DST, MAP_READ, UNIFORM } = GPUBufferUsage;
  const source = buffer("injection", 48, UNIFORM | COPY_DST);
  const mask = buffer("faces", 4 * cells, STORAGE | COPY_DST);
  const state = buffer("published", 32 * cells, STORAGE | COPY_SRC | COPY_DST);
  const moved = buffer("advection", 32 * cells, STORAGE);
  const p = buffer("pressure", 4 * cells, STORAGE);
  const q = buffer("pressure scratch", 4 * cells, STORAGE);
  const staging = buffer("inspection", 32 * cells, MAP_READ | COPY_DST);
  const velocity = texture("velocity"),
    material = texture("material");
  const speeds = velocity.createView(),
    pigment = material.createView();
  const faces = plan.faces();
  const firstOpen = faces.findIndex((value) => value !== 0);
  device.queue.writeBuffer(mask, 0, faces);

  const visibility = GPUShaderStage.COMPUTE;
  const types: GPUBufferBindingType[] = [
    "uniform",
    "read-only-storage",
    "storage",
    "storage",
    "read-only-storage",
    "storage",
  ];
  const bindingLayout = device.createBindGroupLayout({
    entries: [
      ...types.map((type, binding) => ({ binding, visibility, buffer: { type } })),
      ...[6, 7].map((binding): GPUBindGroupLayoutEntry => ({
        binding,
        visibility,
        storageTexture: { format: "rgba16float", viewDimension: dimension },
      })),
    ],
  });
  const layout = device.createPipelineLayout({ bindGroupLayouts: [bindingLayout] });
  const module = device.createShaderModule({ label: "fluid", code: fluidShader(plan) });
  function pipeline(entryPoint: string) {
    return device.createComputePipeline({
      label: "fluid " + entryPoint,
      layout,
      compute: { module, entryPoint },
    });
  }
  const advect = pipeline("advect"),
    divergence = pipeline("divergence"),
    solve = pipeline("solve"),
    project = pipeline("project");
  const tracePipeline = device.createComputePipeline({
    label: "fluid tracers",
    layout: "auto",
    compute: {
      module: device.createShaderModule({ label: "fluid tracers", code: tracerShader(volume) }),
      entryPoint: "trace",
    },
  });
  function bind(read: GPUBuffer, write: GPUBuffer) {
    return device.createBindGroup({
      layout: bindingLayout,
      entries: [
        ...[source, mask, state, moved, read, write].map((buffer, binding) => ({
          binding,
          resource: { buffer },
        })),
        { binding: 6, resource: speeds },
        { binding: 7, resource: pigment },
      ],
    });
  }
  const forward = bind(p, q),
    backward = bind(q, p);
  const input = new Float32Array(12);
  let tick = 0;
  let generation = 0;
  function check() {
    if (!current()) throw new Error("fluid: inactive WebGPU device or scope");
  }
  function advance(injection?: FluidInjection, reset = false) {
    check();
    plan.injection(input, injection);
    device.queue.writeBuffer(source, 0, input);
    const encoder = device.createCommandEncoder();
    if (reset) {
      generation++;
      encoder.clearBuffer(state);
    }
    const pass = encoder.beginComputePass({ label: "fluid step" });
    function dispatch(kernel: GPUComputePipeline, bindings: GPUBindGroup) {
      pass.setPipeline(kernel);
      pass.setBindGroup(0, bindings);
      pass.dispatchWorkgroups(groups);
    }
    dispatch(advect, backward);
    dispatch(divergence, backward); // Starts the solve with p = 0.
    for (let n = 0; n < pressureIterations; n++) dispatch(solve, n % 2 ? backward : forward);
    dispatch(project, pressureIterations % 2 ? backward : forward);
    pass.end();
    device.queue.submit([encoder.finish()]);
    tick = reset ? 1 : tick + 1;
  }
  const traces = new WeakMap<GPUBuffer, { count: number; group: GPUBindGroup }>();
  const field: ComputeFluidField = {
    device,
    plan,
    velocity,
    material,
    get tick() {
      return tick;
    },
    step: (source) => advance(source),
    reset() {
      advance(undefined, true);
      tick = 0;
    },
    trace(encoder, rows, count) {
      check();
      if (!Number.isInteger(count) || count < 0 || count > 65536 || count * 32 > rows.size)
        throw new RangeError("fluid: invalid tracer count " + count);
      if (!count) return;
      let entry = traces.get(rows);
      if (entry?.count !== count) {
        const group = device.createBindGroup({
          layout: tracePipeline.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: rows, size: 32 * count } },
            { binding: 1, resource: speeds },
          ],
        });
        entry = { count, group };
        traces.set(rows, entry);
      }
      const pass = encoder.beginComputePass({ label: "fluid tracers" });
      pass.setPipeline(tracePipeline);
      pass.setBindGroup(0, entry.group);
      pass.dispatchWorkgroups(Math.ceil(count / 64));
      pass.end();
    },
    async inspect() {
      check();
      if (staging.mapState !== "unmapped") throw new Error("fluid: inspection already in progress");
      const at = tick,
        epoch = generation;
      const encoder = device.createCommandEncoder();
      encoder.copyBufferToBuffer(state, 0, staging, 0, state.size);
      device.queue.submit([encoder.finish()]);
      await staging.mapAsync(GPUMapMode.READ);
      try {
        check();
        if (generation !== epoch) throw new Error("fluid: stale inspection after reset");
        const snapshot = new Float32Array(staging.getMappedRange().slice(0));
        return {
          tick: at,
          velocity: snapshot.subarray(0, 4 * cells),
          material: snapshot.subarray(4 * cells),
        };
      } finally {
        staging.unmap();
      }
    },
  };
  async function qualify() {
    // Verify actual dispatch and storage texture writes on the shared device.
    const i = Math.max(0, firstOpen);
    const x = i % width,
      y = Math.floor(i / width) % height,
      z = Math.floor(i / (width * height));
    field.step({ x, y, z, radius: 1, dye: 0.5 });
    const encoder = device.createCommandEncoder();
    encoder.copyTextureToBuffer(
      { texture: material, origin: { x, y, z } },
      { buffer: staging },
      [1, 1, 1],
    );
    device.queue.submit([encoder.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    try {
      // Half-float 0.5 on an open cell. An entirely solid grid blocks the probe too.
      if (new Uint16Array(staging.getMappedRange())[0] !== (firstOpen < 0 ? 0 : 0x3800))
        throw new Error("fluid: failed rgba16float dispatch probe");
    } finally {
      staging.unmap();
    }
    field.reset();
    return field;
  }
  // Combine clearing and the first replayed tick in one dispatch sequence.
  return { field, qualify, advance };
}
