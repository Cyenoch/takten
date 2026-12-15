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

export function gpuCaps(renderer: Renderer, platform: Platform["name"]): GpuCaps {
  const mobile = isMobile(platform);
  // Part of every WebGPU.
  if (renderer.name === "webgpu") return { mobile, halfFloatTargets: true };
  const { gl } = renderer as WebGLRenderer;
  // Asking for an extension also turns it on.
  const float = gl.getExtension("EXT_color_buffer_float");
  const halfFloat = gl.getExtension("EXT_color_buffer_half_float");
  return { mobile, halfFloatTargets: Boolean(float ?? halfFloat) };
}
