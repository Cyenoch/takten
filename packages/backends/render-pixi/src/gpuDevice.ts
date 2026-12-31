import { GpuBlendModesToPixi, RenderTexture, Sprite, Texture, WebGPURenderer } from "pixi.js";

import { replaceBatcherPipe } from "./batcher";
import { LIGHT_BLEND } from "./blend";
import { commonOptions, type OpenRenderer, type RendererOptions } from "./device";
import { FrameSubmit } from "./gpuFrame";
import { GpuPipelines } from "./gpuPipelines";
import type { SpatialDevice } from "./three/device";

declare const ENGINE_GRAPHICS3D: boolean | undefined;

replaceBatcherPipe();

/** What Pixi's batches need; every adapter of the standard has it, but not those of its compatibility mode. */
const MIN_TEXTURES = 16;

const KEEP_ALPHA: GPUBlendComponent = { srcFactor: "zero", dstFactor: "one", operation: "add" };

/** See `blend.ts`. */
function installBlendModes(): void {
  GpuBlendModesToPixi["subtract"] = {
    color: { srcFactor: "one", dstFactor: "one", operation: "reverse-subtract" },
    alpha: KEEP_ALPHA,
  };
  GpuBlendModesToPixi[LIGHT_BLEND] = {
    color: { srcFactor: "dst", dstFactor: "src", operation: "add" },
    alpha: KEEP_ALPHA,
  };
}

async function openDevice(
  gpu: GPU,
  signal?: AbortSignal,
): Promise<{ adapter: GPUAdapter; device: GPUDevice }> {
  signal?.throwIfAborted();
  const adapter = await gpu.requestAdapter();
  signal?.throwIfAborted();
  if (!adapter) throw new Error("there is no adapter");
  if (adapter.info.isFallbackAdapter) throw new Error("the adapter draws in software");
  const { maxSampledTexturesPerShaderStage, maxSamplersPerShaderStage } = adapter.limits;
  if (Math.min(maxSampledTexturesPerShaderStage, maxSamplersPerShaderStage) < MIN_TEXTURES) {
    throw new Error(`the adapter reads fewer than ${MIN_TEXTURES} textures in a shader`);
  }
  const request = adapter.requestDevice({
    requiredFeatures: [
      "texture-compression-astc",
      "texture-compression-unaligned",
      "timestamp-query",
      "float32-filterable",
    ].filter((feature): feature is GPUFeatureName => adapter.features.has(feature)),
    requiredLimits: { maxSampledTexturesPerShaderStage, maxSamplersPerShaderStage },
  });
  const device = await request.catch((cause: Error) => {
    throw new Error(`the adapter refused a device: ${cause.message}`, { cause });
  });
  return { adapter, device };
}

/** Draws with the batcher and reads the pixel back: some devices open without errors and then draw nothing. */
function testDraw(renderer: WebGPURenderer, texture?: Texture): void {
  const container = new Sprite({
    texture: texture ?? Texture.WHITE,
    tint: texture ? 0xffffff : 0x3366cc,
    width: 4,
    height: 4,
  });
  const target = RenderTexture.create({ width: 4, height: 4 });
  try {
    renderer.render({ container, target, clear: true, clearColor: [0, 0, 0, 0] });
    const { pixels } = renderer.extract.pixels({ target });
    const drawn = [...pixels.subarray(0, 4)];
    if ([0x33, 0x66, 0xcc, 0xff].some((v, i) => Math.abs(v - (drawn[i] as number)) > 2)) {
      throw new Error(`the test draw gave ${drawn.join(", ")}`);
    }
  } finally {
    container.destroy();
    target.destroy(true);
  }
}

/**
 * Rejects with the reason where WebGPU cannot be used. The canvas is only asked for its WebGPU context after everything
 * else worked, so until then it can still give WebGL2.
 */
export async function openWebGPU(
  options: RendererOptions,
  signal?: AbortSignal,
): Promise<OpenRenderer> {
  const { webGPU } = options.platform;
  if (!webGPU) throw new Error("the platform has no WebGPU");
  const gpu = await openDevice(webGPU.gpu, signal);
  const { device } = gpu;
  device.addEventListener("uncapturederror", ({ error }) => {
    reportError(new Error(`[render-pixi] WebGPU: ${error.message}`));
  });
  const renderer = new WebGPURenderer();
  let spatial: SpatialDevice | undefined;
  try {
    signal?.throwIfAborted();
    // With a device of its own, Pixi would replace a lost one without the rest of the engine knowing.
    await renderer.init({ ...commonOptions(options), gpu });
    installBlendModes();
    signal?.throwIfAborted();
    let validation: GPUError | null;
    device.pushErrorScope("validation");
    try {
      testDraw(renderer);
      if (options.particleCompute && !options.graphics3D)
        throw new Error("particle compute requires graphics3D()");
      if ((typeof ENGINE_GRAPHICS3D === "undefined" || ENGINE_GRAPHICS3D) && options.graphics3D) {
        const { openSpatialGPU, probeMesh } = await import("./three/deviceGPU");
        signal?.throwIfAborted();
        spatial = await openSpatialGPU(
          renderer,
          options.platform,
          device,
          options.antialias,
          options.particleCompute,
        );
        signal?.throwIfAborted();
        testDraw(renderer, probeMesh(spatial));
        spatial.release(spatial);
        if (spatial.particleCompute) {
          const { probeParticles } = await import("./compute/probe");
          await probeParticles(spatial, (texture) => testDraw(renderer, texture));
          const { probeVolume } = await import("./fields/probe");
          probeVolume(spatial, (texture) => testDraw(renderer, texture));
        }
      }
    } finally {
      validation = await device.popErrorScope();
    }
    if (validation) throw new Error(`the test draw failed: ${validation.message}`);
    signal?.throwIfAborted();
    webGPU.createContext();
  } catch (error) {
    try {
      await spatial?.dispose();
    } finally {
      renderer.destroy();
      device.destroy();
    }
    throw error;
  }
  const readsAstc = device.features.has("texture-compression-astc");
  const pipelines = new GpuPipelines(renderer, device);
  return {
    renderer,
    backend: "webgpu",
    readsAstc,
    compile: (what, current) => pipelines.compile(what, current),
    device,
    ...(spatial ? { spatial } : { frameScope: new FrameSubmit(device) }),
  };
}
