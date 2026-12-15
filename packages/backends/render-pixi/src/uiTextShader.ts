import type { InstanceLayout } from "./instances";
import { MSDF_EVAL_GLSL } from "./msdf";
import { programs, type Programs } from "./programs";
import { UI_CLIP_FADES_GLSL, UI_CLIP_GLSL } from "./uiSdfShader";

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
  vColor = vec4(aColor.rgb * aColor.a, aColor.a) * uWorldColorAlpha;
  vGradColor = vec4(aGradColor.rgb * aGradColor.a, aGradColor.a) * uWorldColorAlpha;
  vOutlineColor = vec4(aOutlineColor.rgb * aOutlineColor.a, aOutlineColor.a) * uWorldColorAlpha;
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
uniform sampler2D uTexture;
${UI_CLIP_FADES_GLSL}
out vec4 finalColor;

${MSDF_EVAL_GLSL}

${UI_CLIP_GLSL}

void main() {
  vec2 texSize = max(vec2(textureSize(uTexture, 0)), vec2(1.0));
  vec2 dx = dFdx(vUv) * texSize;
  vec2 dy = dFdy(vUv) * texSize;
  float texelsPerPx = sqrt(0.5 * (dot(dx, dx) + dot(dy, dy)));
  vec2 clipDx = dFdx(vClipPos);
  vec2 clipDy = dFdy(vClipPos);
  float clipPerPx = max(sqrt(0.5 * (dot(clipDx, clipDx) + dot(clipDy, clipDy))), 1e-6);

  vec4 texel = texture(uTexture, vUv);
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
  if (mode > 2.5) {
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
