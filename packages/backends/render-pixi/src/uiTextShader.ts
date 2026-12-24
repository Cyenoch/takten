import type { InstanceLayout } from "./instances";
import { MSDF_EVAL_GLSL } from "./msdf";
import { programs, type Programs } from "./programs";
import { UI_CLIP_FADES_GLSL, UI_CLIP_GLSL } from "./uiSdfShader";

/**
 * 16 vertex attributes total (aPosition + 15 instanced attributes), fitting the WebGL2/WebGPU floor.
 * Locations 13..15 carry single-pass combined shadowed-text group-opacity parameters so ordinary
 * isolated shadowed labels apply group opacity once without allocating a `CanvasGroup` RT.
 */
export const UI_TEXT_LAYOUT: InstanceLayout = {
  aMatrix: 4,
  aMove: 2,
  aUvRect: 4,
  aColor: "unorm8x4",
  aOutlineColor: "unorm8x4",
  aFlash: "unorm8x4",
  aGradColor: "unorm8x4",
  aParams: 4,
  aClipRect: 4,
  aClipRadii: 4,
  aClipFade: 4,
  aClipFadeBounds: 4,
  aShadowColor: "unorm8x4",
  aShadowBounds: 4,
  aShadowShift: 4,
};

export const UI_TEXT_GL_VERTEX = `#version 300 es
in vec2 aPosition;
in vec4 aMatrix;
in vec2 aMove;
in vec4 aUvRect;
in vec4 aColor;
in vec4 aOutlineColor;
in vec4 aFlash;
in vec4 aGradColor;
in vec4 aParams;
in vec4 aClipRect;
in vec4 aClipRadii;
in vec4 aClipFade;
in vec4 aClipFadeBounds;
in vec4 aShadowColor;
in vec4 aShadowBounds;
in vec4 aShadowShift;
uniform mat3 uProjectionMatrix;
uniform mat3 uWorldTransformMatrix;
uniform vec4 uWorldColorAlpha;
out vec2 vUv;
out vec2 vClipPos;
out float vGradT;
out vec4 vFadeDist;
out vec2 vGroupPos;
flat out vec4 vColor;
flat out vec4 vGradColor;
flat out vec4 vOutlineColor;
flat out vec4 vFlash;
flat out vec4 vParams;
flat out vec2 vClipHalf;
flat out vec4 vClipRadii;
flat out vec4 vClipFade;
flat out vec4 vShadowColor;
flat out vec4 vShadowBounds;
flat out vec4 vShadowShift;
void main() {
  vUv = aUvRect.xy + aPosition * aUvRect.zw;
  vec2 groupPos = mat2(aMatrix.xy, aMatrix.zw) * aPosition + aMove;
  vec2 clipHalf = aClipRect.zw * 0.5;
  vClipPos = groupPos - (aClipRect.xy + clipHalf);
  vGroupPos = groupPos;
  vClipHalf = clipHalf;
  vClipRadii = aClipRadii;
  vClipFade = aClipFade;
  vFadeDist = vec4(
    groupPos.y - aClipFadeBounds.x,
    aClipFadeBounds.y - groupPos.x,
    aClipFadeBounds.z - groupPos.y,
    groupPos.x - aClipFadeBounds.w
  );
  float combined = aShadowShift.w;
  vec4 tintScale = combined > 0.5 ? vec4(uWorldColorAlpha.rgb, 1.0) : uWorldColorAlpha;
  vColor = vec4(aColor.rgb * aColor.a, aColor.a) * tintScale;
  vGradColor = vec4(aGradColor.rgb * aGradColor.a, aGradColor.a) * tintScale;
  vOutlineColor = vec4(aOutlineColor.rgb * aOutlineColor.a, aOutlineColor.a) * tintScale;
  vShadowColor = vec4(aShadowColor.rgb * aShadowColor.a, aShadowColor.a) * tintScale;
  vShadowBounds = aShadowBounds;
  vShadowShift = vec4(aShadowShift.xy, aShadowShift.z * uWorldColorAlpha.a, combined);
  vFlash = aFlash;
  float gradDir = floor(aParams.w * 0.5);
  float outlineOnly = aParams.w - gradDir * 2.0;
  vGradT = gradDir > 1.5 ? aPosition.x : (gradDir > 0.5 ? aPosition.y : 0.0);
  vParams = vec4(aParams.xyz, outlineOnly);
  vec2 p = (uProjectionMatrix * uWorldTransformMatrix * vec3(groupPos, 1.0)).xy;
  gl_Position = vec4(p, 0.0, 1.0);
}`;

export const UI_TEXT_GL_FRAGMENT = `#version 300 es
precision highp float;
in vec2 vUv;
in vec2 vClipPos;
in float vGradT;
in vec4 vFadeDist;
in vec2 vGroupPos;
flat in vec4 vColor;
flat in vec4 vGradColor;
flat in vec4 vOutlineColor;
flat in vec4 vFlash;
flat in vec4 vParams;
flat in vec2 vClipHalf;
flat in vec4 vClipRadii;
flat in vec4 vClipFade;
flat in vec4 vShadowColor;
flat in vec4 vShadowBounds;
flat in vec4 vShadowShift;
uniform sampler2D uTexture;
${UI_CLIP_FADES_GLSL}
out vec4 finalColor;

${MSDF_EVAL_GLSL}

${UI_CLIP_GLSL}

float uvInsideBounds(vec2 uv, vec4 b) {
  return step(b.x, uv.x) * step(uv.x, b.z) * step(b.y, uv.y) * step(uv.y, b.w);
}

void main() {
  vec2 texSize = max(vec2(textureSize(uTexture, 0)), vec2(1.0));
  vec2 dx = dFdx(vUv) * texSize;
  vec2 dy = dFdy(vUv) * texSize;
  float texelsPerPx = sqrt(0.5 * (dot(dx, dx) + dot(dy, dy)));
  vec2 clipDx = dFdx(vClipPos);
  vec2 clipDy = dFdy(vClipPos);
  float clipPerPx = max(sqrt(0.5 * (dot(clipDx, clipDx) + dot(clipDy, clipDy))), 1e-6);

  float combined = vShadowShift.w;
  vec2 fgUv = combined > 0.5 ? clamp(vUv, vShadowBounds.xy, vShadowBounds.zw) : vUv;
  vec4 texel = texture(uTexture, fgUv);
  vec2 shRawUv = vUv - vShadowShift.xy;
  vec4 shTexel = combined > 0.5
    ? texture(uTexture, clamp(shRawUv, vShadowBounds.xy, vShadowBounds.zw))
    : vec4(0.0);

  float clipDist = sdRoundedBox(vClipPos, vClipHalf, vClipRadii);
  float clipCov =
    clamp(0.5 - clipDist / clipPerPx, 0.0, 1.0) *
    clipFadeEdgesCov(vFadeDist, vClipFade) *
    outerClipFadesCov(vGroupPos, uOuterFades);
  if (clipCov <= 0.0) {
    finalColor = vec4(0.0);
    return;
  }

  vec4 fillColor = mix(vColor, vGradColor, vGradT);
  float mode = vParams.z;
  vec4 col;
  if (combined > 0.5) {
    float fgMask = uvInsideBounds(vUv, vShadowBounds);
    float shMask = uvInsideBounds(shRawUv, vShadowBounds);
    vec4 fg;
    vec4 sh;
    if (mode > 2.5) {
      fg = texel * fillColor * fgMask;
      sh = shTexel * vShadowColor * shMask;
    } else {
      float screenPxRange = max(vParams.x / max(texelsPerPx, 1e-6), 1.0);
      fg = evalMsdf(texel, mode, screenPxRange, vParams.y, vParams.w, fillColor, vOutlineColor) * fgMask;
      float shOutlineOnly = vParams.y > 0.0 ? 1.0 : 0.0;
      sh = evalMsdf(shTexel, mode, screenPxRange, vParams.y, shOutlineOnly, vShadowColor, vec4(0.0)) * shMask;
    }
    col = (fg + sh * (1.0 - fg.a)) * vShadowShift.z;
  } else if (mode > 2.5) {
    col = texel * fillColor;
  } else {
    float screenPxRange = max(vParams.x / max(texelsPerPx, 1e-6), 1.0);
    col = evalMsdf(texel, mode, screenPxRange, vParams.y, vParams.w, fillColor, vOutlineColor);
  }

  col.rgb = mix(col.rgb, vFlash.rgb * col.a, vFlash.a);
  finalColor = col * clipCov;
}`;

export const uiTextPrograms = (): Programs =>
  programs("ui-text", { vertex: UI_TEXT_GL_VERTEX, fragment: UI_TEXT_GL_FRAGMENT }, (code) =>
    code.uiTextWgsl(),
  );

/**
 * Pure reference evaluator matching the GPU single-pass combined shadowed glyph composition
 * (`(fg + sh * (1 - fg.a)) * groupAlpha`) vs two-pass cascade (`fg * g` over `sh * g`) over a background.
 */
export function compositeCombinedShadowOver(
  fg: readonly [number, number, number, number],
  sh: readonly [number, number, number, number],
  groupAlpha: number,
  bg: readonly [number, number, number, number],
): readonly [number, number, number, number] {
  const cR = (fg[0] + sh[0] * (1 - fg[3])) * groupAlpha;
  const cG = (fg[1] + sh[1] * (1 - fg[3])) * groupAlpha;
  const cB = (fg[2] + sh[2] * (1 - fg[3])) * groupAlpha;
  const cA = (fg[3] + sh[3] * (1 - fg[3])) * groupAlpha;
  const invA = 1 - cA;
  return [cR + bg[0] * invA, cG + bg[1] * invA, cB + bg[2] * invA, cA + bg[3] * invA];
}
