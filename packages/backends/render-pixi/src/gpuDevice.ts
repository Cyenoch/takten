import { GpuBlendModesToPixi, RenderTexture, Sprite, Texture, WebGPURenderer } from "pixi.js";

import { replaceBatcherPipe } from "./batcher";
import { LIGHT_BLEND } from "./blend";
import { commonOptions, type OpenRenderer, type RendererOptions } from "./device";
import { FrameSubmit } from "./gpuFrame";
import { GpuPipelines } from "./gpuPipelines";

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

async function openDevice(gpu: GPU): Promise<{ adapter: GPUAdapter; device: GPUDevice }> {
  const adapter = await gpu.requestAdapter();
  if (!adapter) throw new Error("there is no adapter");
  if (adapter.info.isFallbackAdapter) throw new Error("the adapter draws in software");
  const { maxSampledTexturesPerShaderStage, maxSamplersPerShaderStage } = adapter.limits;
  if (Math.min(maxSampledTexturesPerShaderStage, maxSamplersPerShaderStage) < MIN_TEXTURES) {
    throw new Error(`the adapter reads fewer than ${MIN_TEXTURES} textures in a shader`);
  }
  const request = adapter.requestDevice({
    requiredFeatures: (["texture-compression-astc", "timestamp-query"] as const).filter((f) =>
      adapter.features.has(f),
    ),
    requiredLimits: { maxSampledTexturesPerShaderStage, maxSamplersPerShaderStage },
  });
  const device = await request.catch((cause: Error) => {
    throw new Error(`the adapter refused a device: ${cause.message}`, { cause });
  });
  return { adapter, device };
}

/** Draws with the batcher and reads the pixel back: some devices open without errors and then draw nothing. */
async function testDraw(renderer: WebGPURenderer, device: GPUDevice): Promise<void> {
  const container = new Sprite({ texture: Texture.WHITE, tint: 0x3366cc, width: 4, height: 4 });
  const target = RenderTexture.create({ width: 4, height: 4 });
  device.pushErrorScope("validation");
  renderer.render({ container, target, clear: true, clearColor: [0, 0, 0, 0] });
  const { pixels } = renderer.extract.pixels({ target });
  const error = await device.popErrorScope();
  container.destroy();
  target.destroy(true);
  if (error) throw new Error(`the test draw failed: ${error.message}`);
  const drawn = [...pixels.subarray(0, 4)];
  if ([0x33, 0x66, 0xcc, 0xff].some((v, i) => Math.abs(v - (drawn[i] as number)) > 2)) {
    throw new Error(`the test draw gave ${drawn.join(", ")}`);
  }
}

/**
 * Rejects with the reason where WebGPU cannot be used. The canvas is only asked for its WebGPU context after everything
 * else worked, so until then it can still give WebGL2.
 */
export async function openWebGPU(options: RendererOptions): Promise<OpenRenderer> {
  const { webGPU } = options.platform;
  if (!webGPU) throw new Error("the platform has no WebGPU");
  const gpu = await openDevice(webGPU.gpu);
  const { device } = gpu;
  const renderer = new WebGPURenderer();
  try {
    // With a device of its own, Pixi would replace a lost one without the rest of the engine knowing.
    await renderer.init({ ...commonOptions(options), gpu });
    installBlendModes();
    await testDraw(renderer, device);
    webGPU.createContext();
  } catch (error) {
    renderer.destroy();
    device.destroy();
    throw error;
  }
  device.addEventListener("uncapturederror", ({ error }) => {
    reportError(new Error(`[render-pixi] WebGPU: ${error.message}`));
  });
  const readsAstc = device.features.has("texture-compression-astc");
  const pipelines = new GpuPipelines(renderer, device);
  return {
    renderer,
    backend: "webgpu",
    readsAstc,
    compile: (what) => pipelines.compile(what),
    device,
    frameScope: new FrameSubmit(device),
  };
}
