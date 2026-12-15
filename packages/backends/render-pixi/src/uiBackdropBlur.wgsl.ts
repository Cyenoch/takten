import type { UniformData } from "pixi.js";

import { GLOBALS, SD_ROUNDED_BOX_WGSL, textureBlock, uniformBlock } from "./wgsl";

const BLUR_PASS_VERTEX_WGSL = `struct BlurPassOut {
  @builtin(position) position: vec4<f32>,
  @location(0) vUv: vec2<f32>,
};
@vertex fn mainVertex(@location(0) aPosition: vec2<f32>) -> BlurPassOut {
  var out: BlurPassOut;
  let u = passValues;
  out.vUv = u.uUvRect.xy + aPosition * u.uUvRect.zw;
  let up = sign(globalUniforms.uProjectionMatrix[1][1]);
  out.position = vec4<f32>(aPosition.x * 2.0 - 1.0, (aPosition.y * 2.0 - 1.0) * up, 0.0, 1.0);
  return out;
}`;

export const UI_BLUR_DOWN_WGSL = `
fn sampleClamped(uv: vec2<f32>) -> vec4<f32> {
  return textureSampleLevel(uTexture, uTextureSampler, clamp(uv, passValues.uUvClamp.xy, passValues.uUvClamp.zw), 0.0);
}
@fragment fn mainFragment(in: BlurPassOut) -> @location(0) vec4<f32> {
  let uv = in.vUv;
  if (passValues.uOffset < -0.25) {
    return sampleClamped(uv);
  }
  let d = passValues.uTexel * (0.5 + passValues.uOffset);
  var sum = sampleClamped(uv) * 4.0;
  sum += sampleClamped(uv + vec2<f32>(-d.x, -d.y));
  sum += sampleClamped(uv + vec2<f32>( d.x, -d.y));
  sum += sampleClamped(uv + vec2<f32>(-d.x,  d.y));
  sum += sampleClamped(uv + vec2<f32>( d.x,  d.y));
  return sum * 0.125;
}`;

export const UI_BLUR_UP_WGSL = `
fn sampleClamped(uv: vec2<f32>) -> vec4<f32> {
  return textureSampleLevel(uTexture, uTextureSampler, clamp(uv, passValues.uUvClamp.xy, passValues.uUvClamp.zw), 0.0);
}
@fragment fn mainFragment(in: BlurPassOut) -> @location(0) vec4<f32> {
  let uv = in.vUv;
  let d = passValues.uTexel * (0.5 + passValues.uOffset);
  var sum = vec4<f32>(0.0);
  sum += sampleClamped(uv + vec2<f32>(-d.x * 2.0, 0.0));
  sum += sampleClamped(uv + vec2<f32>( d.x * 2.0, 0.0));
  sum += sampleClamped(uv + vec2<f32>(0.0, -d.y * 2.0));
  sum += sampleClamped(uv + vec2<f32>(0.0,  d.y * 2.0));
  sum += sampleClamped(uv + vec2<f32>(-d.x, -d.y)) * 2.0;
  sum += sampleClamped(uv + vec2<f32>( d.x, -d.y)) * 2.0;
  sum += sampleClamped(uv + vec2<f32>(-d.x,  d.y)) * 2.0;
  sum += sampleClamped(uv + vec2<f32>( d.x,  d.y)) * 2.0;
  return sum * (1.0 / 12.0);
}`;

export function uiBlurPassWgsl(
  fragment: string,
  values: Readonly<Record<string, UniformData>>,
): string {
  return `${GLOBALS}
${uniformBlock("passValues", values, 1, 0)}
${textureBlock(["uTexture"], 1, 1)}
${BLUR_PASS_VERTEX_WGSL}
${fragment}`;
}

export function uiBlurCompositeWgsl(values: Readonly<Record<string, UniformData>>): string {
  return `${GLOBALS}
${uniformBlock("uiBlurCompositeValues", values, 1, 0)}
${textureBlock(["uTexture"], 1, 1)}
struct BlurOut {
  @builtin(position) position: vec4<f32>,
  @location(0) vCoords: vec4<f32>,
  @location(1) vScreenUv: vec2<f32>,
};
@vertex fn mainVertex(@location(0) aPosition: vec2<f32>) -> BlurOut {
  var out: BlurOut;
  let u = uiBlurCompositeValues;
  let localPos = aPosition * u.uMoveSize.zw;
  let groupPos = mat2x2<f32>(u.uMatrix.xy, u.uMatrix.zw) * aPosition + u.uMoveSize.xy;
  let clipHalf = u.uClipRect.zw * 0.5;
  let clipPos = groupPos - (u.uClipRect.xy + clipHalf);
  out.vCoords = vec4<f32>(localPos, clipPos);
  let projection = globalUniforms.uProjectionMatrix;
  let p = (projection * globalUniforms.uWorldTransformMatrix * vec3<f32>(groupPos, 1.0)).xy;
  out.vScreenUv = vec2<f32>(p.x, p.y * sign(projection[1][1])) * 0.5 + 0.5;
  out.position = vec4<f32>(p, 0.0, 1.0);
  return out;
}${SD_ROUNDED_BOX_WGSL}
@fragment fn mainFragment(in: BlurOut) -> @location(0) vec4<f32> {
  let dxLocal = dpdx(in.vCoords.xy);
  let dyLocal = dpdy(in.vCoords.xy);
  let localPerPx = max(0.5 * (length(vec2<f32>(dxLocal.x, dyLocal.x)) + length(vec2<f32>(dxLocal.y, dyLocal.y))), 1e-6);
  let dxClip = dpdx(in.vCoords.zw);
  let dyClip = dpdy(in.vCoords.zw);
  let clipPerPx = max(sqrt(0.5 * (dot(dxClip, dxClip) + dot(dyClip, dyClip))), 1e-6);

  let u = uiBlurCompositeValues;
  let boxHalf = u.uMoveSize.zw * 0.5;
  let dBox = sdRoundedBox(in.vCoords.xy - boxHalf, boxHalf, u.uRadii);
  let boxCov = clamp(0.5 - dBox / localPerPx, 0.0, 1.0);
  let dClip = sdRoundedBox(in.vCoords.zw, u.uClipRect.zw * 0.5, u.uClipRadii);
  let clipCov = clamp(0.5 - dClip / clipPerPx, 0.0, 1.0);
  let cov = boxCov * clipCov;
  if (cov <= 0.0) { return vec4<f32>(0.0); }
  let uv = clamp(in.vScreenUv * u.uResultUv.xy, u.uResultClamp.xy, u.uResultClamp.zw);
  let blurSample = textureSampleLevel(uTexture, uTextureSampler, uv, 0.0);
  return blurSample * (u.uAlpha.x * cov * globalUniforms.uWorldColorAlpha.a);
}`;
}
