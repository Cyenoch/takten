import type { UniformData } from "pixi.js";

import { GLOBALS, LOCALS, textureBlock, uniformBlock, UI_CLIP_WGSL, WRAP_WGSL } from "./wgsl";

/**
 * Paired WGSL shader for ordinary UI image/drawing meshes inside faded `Scroll` clips.
 * Reuses `GLOBALS`, `LOCALS`, `WRAP_WGSL`, and shared `UI_CLIP_WGSL` coverage helpers.
 */
export function uiClipMeshWgsl(values: Readonly<Record<string, UniformData>>): string {
  return `${GLOBALS}
${LOCALS}
${uniformBlock("uiClipMeshValues", values, 2, 0)}
${textureBlock(["uTexture"], 2, 1)}
struct UiClipMeshOut {
  @builtin(position) position: vec4<f32>,
  @location(0) vUv: vec2<f32>,
  @location(1) vColor: vec4<f32>,
  @location(2) vClipPos: vec2<f32>,
  @location(3) vFadeDist: vec4<f32>,
  @location(4) @interpolate(flat) vClipHalf: vec2<f32>,
  @location(5) vGroupPos: vec2<f32>,
};

@vertex fn mainVertex(
  @location(0) aPosition: vec2<f32>,
  @location(1) aUV: vec2<f32>,
  @location(2) aColor: vec4<f32>,
) -> UiClipMeshOut {
  var out: UiClipMeshOut;
  let color = aColor.abgr;
  out.vUv = aUV;
  out.vColor = vec4<f32>(color.rgb * color.a, color.a) * localUniforms.uColor * globalUniforms.uWorldColorAlpha;
  let groupPos = (localUniforms.uTransformMatrix * vec3<f32>(aPosition, 1.0)).xy;
  out.vGroupPos = groupPos;
  let clipHalf = uiClipMeshValues.uClipRect.zw * 0.5;
  out.vClipPos = groupPos - (uiClipMeshValues.uClipRect.xy + clipHalf);
  out.vClipHalf = clipHalf;
  out.vFadeDist = vec4<f32>(
    groupPos.y - uiClipMeshValues.uClipFadeBounds.x,
    uiClipMeshValues.uClipFadeBounds.y - groupPos.x,
    uiClipMeshValues.uClipFadeBounds.z - groupPos.y,
    groupPos.x - uiClipMeshValues.uClipFadeBounds.w
  );
  let p = (globalUniforms.uProjectionMatrix * globalUniforms.uWorldTransformMatrix * vec3<f32>(groupPos, 1.0)).xy;
  out.position = vec4<f32>(p, 0.0, 1.0);
  return out;
}

${UI_CLIP_WGSL}
${WRAP_WGSL}

@fragment fn mainFragment(in: UiClipMeshOut) -> @location(0) vec4<f32> {
  let clipDx = dpdx(in.vClipPos);
  let clipDy = dpdy(in.vClipPos);
  let clipPerPx = max(sqrt(0.5 * (dot(clipDx, clipDx) + dot(clipDy, clipDy))), 1e-6);

  let w = wrapped(in.vUv, uiClipMeshValues.uWrap.xy);
  let uv = (uiClipMeshValues.uTextureMatrix * vec3<f32>(w, 1.0)).xy;
  let frame = uiClipMeshValues.uClampFrame;
  var texel = textureSampleLevel(uTexture, uTextureSampler, clamp(uv, frame.xy, frame.zw), 0.0);
  if (any(w < uiClipMeshValues.uTrimBounds.xy) || any(w > uiClipMeshValues.uTrimBounds.zw)) {
    texel = vec4<f32>(0.0);
  }

  let clipDist = sdRoundedBox(in.vClipPos, in.vClipHalf, uiClipMeshValues.uClipRadii);
  let clipCov =
    clamp(0.5 - clipDist / clipPerPx, 0.0, 1.0) *
    clipFadeEdgesCov(in.vFadeDist, uiClipMeshValues.uClipFade) *
    outerClipFadesCov(in.vGroupPos, uiClipMeshValues.uOuterFades);
  if (clipCov <= 0.0) { return vec4<f32>(0.0); }

  let col = texel * in.vColor;
  let flash = uiClipMeshValues.uFlash;
  let flashed = vec4<f32>(mix(col.rgb, flash.rgb * col.a, flash.a), col.a);
  return flashed * clipCov;
}`;
}
