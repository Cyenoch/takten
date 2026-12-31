import type { PlatformApi as Platform } from "@takten/platform";
import type { GpuCaps } from "@takten/render";
import type { Renderer, WebGLRenderer, WebGPURenderer } from "pixi.js";

import { isMiniGame } from "./miniGame";

/** Mini games only run on phones; in a browser the user agent tells, where iPads claim to be a Mac with a touch screen. */
function isMobile(platform: Platform["name"]): boolean {
  if (isMiniGame(platform)) return true;
  const { navigator } = globalThis;
  if (!navigator) return false;
  const { userAgent = "", maxTouchPoints = 0 } = navigator;
  return (
    /Android|iPhone|iPad|iPod|Mobile/.test(userAgent) ||
    (userAgent.includes("Macintosh") && maxTouchPoints > 1)
  );
}

/** Run once per spatial context generation, before Three acquires the shared state. */
export function webGLReversedDepth(gl: WebGL2RenderingContext, antialias: boolean): boolean {
  if (!gl.getExtension("EXT_clip_control")) return false;
  if (antialias) {
    const samples: Int32Array | null = gl.getInternalformatParameter(
      gl.RENDERBUFFER,
      gl.DEPTH_COMPONENT32F,
      gl.SAMPLES,
    );
    if (!samples?.includes(4)) return false;
  }
  const previous = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING);
  const binding = gl.getParameter(gl.TEXTURE_BINDING_2D);
  const previousBuffer = antialias ? gl.getParameter(gl.RENDERBUFFER_BINDING) : null;
  const target = gl.createFramebuffer();
  const depth = gl.createTexture();
  const multisample = antialias ? gl.createRenderbuffer() : null;
  try {
    if (!target || !depth || (antialias && !multisample)) return false;
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, target);
    gl.bindTexture(gl.TEXTURE_2D, depth);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.DEPTH_COMPONENT32F, 1, 1);
    gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, depth, 0);
    if (gl.checkFramebufferStatus(gl.DRAW_FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) return false;
    if (!multisample) return true;
    gl.bindRenderbuffer(gl.RENDERBUFFER, multisample);
    gl.renderbufferStorageMultisample(gl.RENDERBUFFER, 4, gl.DEPTH_COMPONENT32F, 1, 1);
    gl.framebufferRenderbuffer(
      gl.DRAW_FRAMEBUFFER,
      gl.DEPTH_ATTACHMENT,
      gl.RENDERBUFFER,
      multisample,
    );
    return gl.checkFramebufferStatus(gl.DRAW_FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
  } finally {
    if (multisample) {
      gl.bindRenderbuffer(gl.RENDERBUFFER, previousBuffer);
      gl.deleteRenderbuffer(multisample);
    }
    gl.bindTexture(gl.TEXTURE_2D, binding);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, previous);
    gl.deleteTexture(depth);
    gl.deleteFramebuffer(target);
  }
}

type QualityCaps = Pick<GpuCaps, "mobile" | "halfFloatTargets">;
export interface GlTimerExtension {
  readonly TIME_ELAPSED_EXT: number;
  readonly GPU_DISJOINT_EXT: number;
}

const timers = new WeakMap<WebGL2RenderingContext, GlTimerExtension | null>();
const compilers = new WeakMap<WebGLRenderingContext, KHR_parallel_shader_compile | null>();
const indexed = new WeakMap<WebGLRenderingContext, OES_draw_buffers_indexed | null>();

export function indexedBlending(gl: WebGLRenderingContext) {
  let extension = indexed.get(gl);
  if (extension === undefined) {
    extension = gl.getExtension("OES_draw_buffers_indexed") as OES_draw_buffers_indexed | null;
    indexed.set(gl, extension);
  }
  return extension;
}

export function glTimer(gl: WebGL2RenderingContext) {
  let extension = timers.get(gl);
  if (extension === undefined) {
    extension = gl.getExtension("EXT_disjoint_timer_query_webgl2") as GlTimerExtension | null;
    timers.set(gl, extension);
  }
  return extension;
}

export function glCompiler(gl: WebGLRenderingContext) {
  let extension = compilers.get(gl);
  if (extension === undefined) {
    extension = gl.getExtension("KHR_parallel_shader_compile");
    compilers.set(gl, extension);
  }
  return extension;
}

const quality = new WeakMap<Renderer, QualityCaps>();
const cache = new WeakMap<Renderer, GpuCaps>();

/** A 2D renderer only needs the automatic quality tier. Avoid probing spatial extensions there. */
export function qualityCaps(renderer: Renderer, platform: Platform["name"]): QualityCaps {
  const cached = quality.get(renderer);
  if (cached) return cached;
  const gl = renderer.name === "webgl" ? (renderer as WebGLRenderer).gl : undefined;
  // WebGL2 filters and blends RGBA16F in core. EXT_float_blend and
  // OES_texture_float_linear gate 32-bit channels. Both color extensions
  // guarantee RGBA16F as a renderable attachment. WebGPU requires all three.
  const halfFloatTargets =
    !gl ||
    !!(gl.getExtension("EXT_color_buffer_float") ?? gl.getExtension("EXT_color_buffer_half_float"));
  const caps = { mobile: isMobile(platform), halfFloatTargets };
  quality.set(renderer, caps);
  return caps;
}

export function invalidateGpuCaps(renderer: Renderer): void {
  quality.delete(renderer);
  cache.delete(renderer);
  if (renderer.name === "webgl") {
    const { gl } = renderer as WebGLRenderer;
    timers.delete(gl);
    compilers.delete(gl);
    indexed.delete(gl);
  }
}

export function gpuCaps(
  renderer: Renderer,
  platform: Platform["name"],
  reversedZ?: boolean,
): GpuCaps {
  const cached = cache.get(renderer);
  if (cached) {
    if (reversedZ === undefined || cached.reversedZ === reversedZ) return cached;
    // Three selects the actual depth attachment when opening the spatial device.
    const spatial = { ...cached, reversedZ };
    cache.set(renderer, spatial);
    return spatial;
  }
  const caps = probe(renderer, qualityCaps(renderer, platform), reversedZ);
  cache.set(renderer, caps);
  return caps;
}

function probe(renderer: Renderer, quality: QualityCaps, reversedZ?: boolean): GpuCaps {
  if (renderer.name === "webgpu") {
    const { features, limits } = (renderer as WebGPURenderer).gpu.device;
    return {
      ...quality,
      reversedZ: true,
      // WebGPU exposes no anisotropy limit. The driver clamps sampler requests.
      maxAnisotropy: 16,
      maxTextureImageUnits: limits.maxSampledTexturesPerShaderStage,
      maxTextureSize: limits.maxTextureDimension2D,
      float32Filterable: features.has("float32-filterable"),
      parallelShaderCompile: true,
      timestampQuery: features.has("timestamp-query"),
      drawBuffersIndexed: limits.maxColorAttachments >= 2,
      multiDraw: true,
      depthStencilTexture: true,
    };
  }
  const { gl } = renderer as WebGLRenderer;
  const extension = gl.getExtension("EXT_texture_filter_anisotropic");
  return {
    ...quality,
    reversedZ: reversedZ ?? false,
    maxAnisotropy: extension ? gl.getParameter(extension.MAX_TEXTURE_MAX_ANISOTROPY_EXT) : 1,
    maxTextureImageUnits: gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS),
    maxTextureSize: gl.getParameter(gl.MAX_TEXTURE_SIZE),
    float32Filterable: !!gl.getExtension("OES_texture_float_linear"),
    parallelShaderCompile: !!glCompiler(gl),
    timestampQuery: !!glTimer(gl),
    drawBuffersIndexed: !!indexedBlending(gl) && gl.getParameter(gl.MAX_DRAW_BUFFERS) >= 2,
    multiDraw: !!gl.getExtension("WEBGL_multi_draw"),
    depthStencilTexture: true,
  };
}
