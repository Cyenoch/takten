import type { PlatformApi as Platform } from "@takten/platform";
import type { GpuCaps } from "@takten/render";
import type { Renderer, WebGLRenderer } from "pixi.js";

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

export function gpuCaps(
  renderer: Renderer,
  platform: Platform["name"],
  reversedDepth = renderer.name === "webgpu",
): GpuCaps {
  const mobile = isMobile(platform);
  // WebGPU exposes no anisotropy limit. The platform clamps sampler requests.
  if (renderer.name === "webgpu")
    return { mobile, reversedDepth, halfFloatTargets: true, maxAnisotropy: 16 };
  const { gl } = renderer as WebGLRenderer;
  // Asking for an extension also turns it on.
  const float = gl.getExtension("EXT_color_buffer_float");
  const halfFloat = gl.getExtension("EXT_color_buffer_half_float");
  const extension = gl.getExtension("EXT_texture_filter_anisotropic");
  return {
    mobile,
    reversedDepth,
    halfFloatTargets: Boolean(float ?? halfFloat),
    maxAnisotropy: extension ? gl.getParameter(extension.MAX_TEXTURE_MAX_ANISOTROPY_EXT) : 1,
  };
}
