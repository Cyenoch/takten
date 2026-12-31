import { expect, test } from "bun:test";
import type { Renderer } from "pixi.js";
import { gpuCaps, invalidateGpuCaps } from "./gpuCaps";
import { supportsWboit } from "./three/transparency";

test("WebGL2 only reads the anisotropy limit when the extension is available", () => {
  const extension = { MAX_TEXTURE_MAX_ANISOTROPY_EXT: 0x84ff };
  let supported = false;
  let probes = 0;
  const gl = {
    MAX_TEXTURE_IMAGE_UNITS: 0x8872,
    MAX_TEXTURE_SIZE: 0x0d33,
    getExtension: (name: string) =>
      supported && name === "EXT_texture_filter_anisotropic" ? extension : null,
    getParameter(name: number) {
      probes++;
      if (name === gl.MAX_TEXTURE_IMAGE_UNITS) return 24;
      if (name === gl.MAX_TEXTURE_SIZE) return 4096;
      if (!supported || name !== extension.MAX_TEXTURE_MAX_ANISOTROPY_EXT)
        throw new Error("unsupported WebGL2 parameter " + name);
      return 2;
    },
  };
  const renderer = { name: "webgl", gl } as unknown as Renderer;
  expect(gpuCaps(renderer, "web").maxAnisotropy).toBe(1);
  supported = true;
  expect(gpuCaps(renderer, "web")).toMatchObject({
    maxTextureImageUnits: 24,
    maxTextureSize: 4096,
    maxAnisotropy: 1,
    parallelShaderCompile: false,
    timestampQuery: false,
    depthStencilTexture: true,
  });
  expect(probes).toBe(2);
  invalidateGpuCaps(renderer);
  expect(gpuCaps(renderer, "web").maxAnisotropy).toBe(2);
  expect(probes).toBe(5);
});

test("WebGPU reports enabled device features and granted per-stage limits", () => {
  const device = {
    features: new Set(["timestamp-query"]),
    limits: {
      maxTextureDimension2D: 16384,
      maxSampledTexturesPerShaderStage: 32,
      maxColorAttachments: 4,
    },
  };
  const renderer = { name: "webgpu", gpu: { device } } as unknown as Renderer;
  expect(gpuCaps(renderer, "web")).toMatchObject({
    maxAnisotropy: 16,
    maxTextureSize: 16384,
    maxTextureImageUnits: 32,
    timestampQuery: true,
    drawBuffersIndexed: true,
    float32Filterable: false,
    reversedZ: true,
  });
  expect(supportsWboit(gpuCaps(renderer, "web"), true)).toBe(true);
  device.limits.maxColorAttachments = 1;
  invalidateGpuCaps(renderer);
  expect(supportsWboit(gpuCaps(renderer, "web"), true)).toBe(false);
});

test("weighted transparency needs float color, two independently blended outputs and an HDR view", () => {
  const required = ["EXT_color_buffer_half_float", "OES_draw_buffers_indexed"];
  const extensions = new Set(required);
  let outputs = 2;
  const gl = {
    MAX_DRAW_BUFFERS: 0x8824,
    getParameter: (limit: number) => (limit === gl.MAX_DRAW_BUFFERS ? outputs : 16),
    getExtension: (name: string) => (extensions.has(name) ? {} : null),
  };
  const renderer = { name: "webgl", gl } as unknown as Renderer;
  const active = () => supportsWboit(gpuCaps(renderer, "web"), true);
  expect(active()).toBe(true);
  expect(supportsWboit(gpuCaps(renderer, "web"), false)).toBe(false);
  outputs = 1;
  invalidateGpuCaps(renderer);
  expect(active()).toBe(false);
  outputs = 2;
  for (const missing of required) {
    extensions.delete(missing);
    invalidateGpuCaps(renderer);
    expect(active()).toBe(false);
    extensions.add(missing);
  }
  invalidateGpuCaps(renderer);
  expect(active()).toBe(true);
});
