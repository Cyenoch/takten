import { GLOBALS, textureBlock, uniformBlock } from "./wgsl";
import type { UniformData } from "pixi.js";

/** WGSL composite shader for `CanvasGroupPipe`. */
export function canvasGroupWgsl(values: Readonly<Record<string, UniformData>>): string {
  return `${GLOBALS}
${uniformBlock("canvasGroupValues", values, 1, 0)}
${textureBlock(["uTexture"], 1, 1)}
struct CanvasGroupOut {
  @builtin(position) position: vec4<f32>,
  @location(0) vUv: vec2<f32>,
};
@vertex fn mainVertex(@location(0) aPosition: vec2<f32>) -> CanvasGroupOut {
  var out: CanvasGroupOut;
  let p = canvasGroupValues.uRect.xy + aPosition * canvasGroupValues.uRect.zw;
  out.vUv = mix(canvasGroupValues.uUvRect.xy, canvasGroupValues.uUvRect.zw, aPosition);
  let clip = (globalUniforms.uProjectionMatrix * vec3<f32>(p, 1.0)).xy;
  out.position = vec4<f32>(clip, 0.0, 1.0);
  return out;
}
@fragment fn mainFragment(in: CanvasGroupOut) -> @location(0) vec4<f32> {
  let uv = clamp(in.vUv, canvasGroupValues.uUvClamp.xy, canvasGroupValues.uUvClamp.zw);
  let c = textureSampleLevel(uTexture, uTextureSampler, uv, 0.0);
  return c * canvasGroupValues.uAlpha * globalUniforms.uWorldColorAlpha;
}`;
}
