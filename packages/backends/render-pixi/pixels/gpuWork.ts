import { BufferUsage } from "pixi.js";

import { BACKEND, type Scene } from "./scene";

type Method = (this: unknown, ...args: never[]) => unknown;

/** Calls of one frame, by what they do. Both APIs have the same names, as far as they have the thing. */
export interface GpuWork {
  /** New GPU objects. */
  buffers: number;
  textures: number;
  bindGroups: number;
  pipelines: number;
  /** Samplers, layouts, shader modules; framebuffers and vertex arrays on WebGL2. */
  others: number;
  /** `writeBuffer`; `bufferData` and `bufferSubData` on WebGL2. */
  bufferWrites: number;
  textureWrites: number;
  submits: number;
  /** Direct and replayed draw calls. */
  draws: number;
  bundles: number;
  passes: number;
}

const none = (): GpuWork => ({
  buffers: 0,
  textures: 0,
  bindGroups: 0,
  pipelines: 0,
  others: 0,
  bufferWrites: 0,
  textureWrites: 0,
  submits: 0,
  draws: 0,
  bundles: 0,
  passes: 0,
});

const webGPUCalls = (): [object, Record<string, keyof GpuWork>][] => [
  [
    GPUDevice.prototype,
    {
      createBuffer: "buffers",
      createTexture: "textures",
      createBindGroup: "bindGroups",
      createRenderPipeline: "pipelines",
      createRenderPipelineAsync: "pipelines",
      createSampler: "others",
      createShaderModule: "others",
      createBindGroupLayout: "others",
      createPipelineLayout: "others",
    },
  ],
  [
    GPUQueue.prototype,
    {
      writeBuffer: "bufferWrites",
      writeTexture: "textureWrites",
      copyExternalImageToTexture: "textureWrites",
      submit: "submits",
    },
  ],
  [GPUCommandEncoder.prototype, { beginRenderPass: "passes" }],
  [
    GPURenderPassEncoder.prototype,
    { draw: "draws", drawIndexed: "draws", drawIndirect: "draws", drawIndexedIndirect: "draws" },
  ],
];

const webGLCalls = (): [object, Record<string, keyof GpuWork>][] => [
  [
    WebGL2RenderingContext.prototype,
    {
      createBuffer: "buffers",
      createTexture: "textures",
      createProgram: "pipelines",
      createFramebuffer: "others",
      createVertexArray: "others",
      createSampler: "others",
      bufferData: "bufferWrites",
      bufferSubData: "bufferWrites",
      texImage2D: "textureWrites",
      texSubImage2D: "textureWrites",
      bindFramebuffer: "passes",
      drawArrays: "draws",
      drawElements: "draws",
      drawArraysInstanced: "draws",
      drawElementsInstanced: "draws",
    },
  ],
];

/** Counts on the prototypes of the API, under everything the engine and Pixi do. */
export class GpuWorkCounter {
  private readonly restore: (() => void)[] = [];
  private work = none();

  constructor() {
    for (const [prototype, calls] of BACKEND === "webgpu" ? webGPUCalls() : webGLCalls()) {
      const methods = prototype as Record<string, Method>;
      for (const [name, counts] of Object.entries(calls)) {
        const original = methods[name] as Method;
        const count = () => this.work[counts]++;
        methods[name] = function (this: unknown, ...args: never[]) {
          count();
          return original.apply(this, args);
        };
        this.restore.push(() => (methods[name] = original));
      }
    }
    if (BACKEND === "webgpu") this.watchBundles();
  }

  private watchBundles(): void {
    const encoder = GPURenderBundleEncoder.prototype;
    const pass = GPURenderPassEncoder.prototype;
    const finish = encoder.finish;
    const execute = pass.executeBundles;
    const recorded = new WeakMap<GPURenderBundleEncoder, number>();
    const drawCounts = new WeakMap<GPURenderBundle, number>();
    for (const method of ["draw", "drawIndexed"] as const) {
      const original: (...args: number[]) => void = encoder[method];
      encoder[method] = function (...args: number[]) {
        original.apply(this, args);
        recorded.set(this, (recorded.get(this) ?? 0) + 1);
      };
      this.restore.push(() => (encoder[method] = original));
    }
    encoder.finish = function (descriptor) {
      const bundle = finish.call(this, descriptor);
      drawCounts.set(bundle, recorded.get(this) ?? 0);
      return bundle;
    };
    const replayed = (list: readonly GPURenderBundle[]) => {
      this.work.bundles += list.length;
      for (const bundle of list) {
        const draws = drawCounts.get(bundle);
        if (draws === undefined) {
          throw new Error("[pixels] started counting after a bundle was recorded");
        }
        this.work.draws += draws;
      }
    };
    pass.executeBundles = function (bundles) {
      const list = Array.from(bundles);
      execute.call(this, list);
      replayed(list);
    };
    this.restore.push(
      () => (encoder.finish = finish),
      () => (pass.executeBundles = execute),
    );
  }

  /** What there was since the last call. */
  take(): GpuWork {
    const { work } = this;
    this.work = none();
    return work;
  }

  stop(): void {
    for (const restore of this.restore) restore();
  }
}

const MAX_PASSES = 64;
/** `GPUMapMode.READ`, which the types of the API leave out. */
const MAP_READ = 1;

/**
 * GPU time of a WebGPU frame: every render pass says when it began and ended. Passes overlap on the GPUs of phones and
 * Macs, so it is the time in which at least one ran. The device needs `timestamp-query`.
 */
export class GpuTimer {
  private readonly set: GPUQuerySet;
  private readonly resolved: GPUBuffer;
  private readonly read: GPUBuffer;
  private readonly original = GPUCommandEncoder.prototype.beginRenderPass;
  private passes = 0;

  constructor(private readonly device: GPUDevice) {
    const size = MAX_PASSES * 2 * 8;
    this.set = device.createQuerySet({ type: "timestamp", count: MAX_PASSES * 2 });
    this.resolved = device.createBuffer({
      size,
      usage: BufferUsage.QUERY_RESOLVE | BufferUsage.COPY_SRC,
    });
    this.read = device.createBuffer({
      size,
      usage: BufferUsage.MAP_READ | BufferUsage.COPY_DST,
    });
    const { set, original } = this;
    const next = () => this.passes++;
    GPUCommandEncoder.prototype.beginRenderPass = function (descriptor) {
      const at = next() * 2;
      if (at >= MAX_PASSES * 2) throw new Error(`[pixels] more than ${MAX_PASSES} passes`);
      const timestampWrites = {
        querySet: set,
        beginningOfPassWriteIndex: at,
        endOfPassWriteIndex: at + 1,
      };
      return original.call(this, { ...descriptor, timestampWrites });
    };
  }

  /** Milliseconds of the passes since the last call. */
  async take(): Promise<number> {
    const { device, passes } = this;
    this.passes = 0;
    const encoder = device.createCommandEncoder();
    encoder.resolveQuerySet(this.set, 0, passes * 2, this.resolved, 0);
    encoder.copyBufferToBuffer(this.resolved, 0, this.read, 0, passes * 16);
    device.queue.submit([encoder.finish()]);
    await this.read.mapAsync(MAP_READ, 0, passes * 16);
    const times = new BigInt64Array(this.read.getMappedRange(0, passes * 16)).slice();
    this.read.unmap();
    const spans = Array.from({ length: passes }, (_, i) => ({
      from: times[2 * i] as bigint,
      to: times[2 * i + 1] as bigint,
    })).sort((a, b) => Number(a.from - b.from));
    let total = 0n;
    let end = 0n;
    for (const { from, to } of spans) {
      const start = from > end ? from : end;
      if (to > start) total += to - start;
      if (to > end) end = to;
    }
    return Number(total) / 1e6;
  }

  stop(): void {
    GPUCommandEncoder.prototype.beginRenderPass = this.original;
    this.set.destroy();
    this.resolved.destroy();
    this.read.destroy();
  }
}

/** Waits until the GPU has drawn everything, so that frames do not pile up. */
export async function gpuIdle(s: Pick<Scene, "canvas" | "devices">): Promise<void> {
  if (BACKEND === "webgpu") {
    await s.devices.at(-1)?.queue.onSubmittedWorkDone();
    return;
  }
  const gl = s.canvas.getContext("webgl2") as WebGL2RenderingContext;
  gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
}

/**
 * Changes every shader source a little without changing its picture, so that neither the browser nor the system has it in
 * a cache from an earlier run. Returns what ends it.
 */
export function saltShaders(salt: number): () => void {
  const number = salt.toFixed(12);
  if (BACKEND === "webgpu") {
    const { prototype } = GPUDevice;
    const original = prototype.createShaderModule;
    prototype.createShaderModule = function (descriptor) {
      // No texture has more than one level there.
      const code = descriptor.code
        .replace(/(textureSampleLevel\([^;]*), 0\.0\)/g, `$1, ${number})`)
        .replace(
          /out\.position = vec4<f32>\(([^;]*), 0\.0, 1\.0\);/g,
          `out.position = vec4<f32>($1, ${number}, 1.0);`,
        );
      return original.call(this, { ...descriptor, code });
    };
    return () => (prototype.createShaderModule = original);
  }
  const { prototype } = WebGL2RenderingContext;
  const original = prototype.shaderSource;
  prototype.shaderSource = function (shader, source) {
    const code = source.replace(
      /gl_Position = vec4\(([^;]*), 0\.0, 1\.0\);/g,
      `gl_Position = vec4($1, ${number}, 1.0);`,
    );
    original.call(
      this,
      shader,
      code.replace(/}\s*$/, (end) =>
        source.includes("out vec4 finalColor") ? `finalColor += ${number};${end}` : end,
      ),
    );
  };
  return () => (prototype.shaderSource = original);
}
