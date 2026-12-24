import { MSDF_EVAL_WGSL } from "./msdf.wgsl";
import { uiClipFadeUniforms } from "./uiSdfShader";
import { GLOBALS, UI_CLIP_WGSL, textureBlock, uniformBlock } from "./wgsl";

/**
 * Paired WGSL shader for `UiTextPipe`.
 * Hoists `dpdx`/`dpdy` before all branches to satisfy WebGPU `derivative_uniformity`.
 */
export function uiTextWgsl(): string {
  return `${GLOBALS}
${textureBlock(["uTexture"], 1, 0)}
${uniformBlock("uiClipFades", uiClipFadeUniforms(), 2, 0)}
struct UiTextOut {
  @builtin(position) position: vec4<f32>,
  @location(0) vUv: vec2<f32>,
  @location(1) vClipPos: vec2<f32>,
  @location(2) vGradT: f32,
  @location(3) @interpolate(flat) vColor: vec4<f32>,
  @location(4) @interpolate(flat) vGradColor: vec4<f32>,
  @location(5) @interpolate(flat) vOutlineColor: vec4<f32>,
  @location(6) @interpolate(flat) vFlash: vec4<f32>,
  @location(7) @interpolate(flat) vParams: vec4<f32>,
  @location(8) @interpolate(flat) vClipHalf: vec2<f32>,
  @location(9) @interpolate(flat) vClipRadii: vec4<f32>,
  @location(10) @interpolate(flat) vClipFade: vec4<f32>,
  @location(11) vFadeDist: vec4<f32>,
  @location(12) vGroupPos: vec2<f32>,
  @location(13) @interpolate(flat) vShadowColor: vec4<f32>,
  @location(14) @interpolate(flat) vShadowBounds: vec4<f32>,
  @location(15) @interpolate(flat) vShadowShift: vec4<f32>,
};

@vertex fn mainVertex(
  @location(0) aPosition: vec2<f32>,
  @location(1) aMatrix: vec4<f32>,
  @location(2) aMove: vec2<f32>,
  @location(3) aUvRect: vec4<f32>,
  @location(4) aColor: vec4<f32>,
  @location(5) aOutlineColor: vec4<f32>,
  @location(6) aFlash: vec4<f32>,
  @location(7) aGradColor: vec4<f32>,
  @location(8) aParams: vec4<f32>,
  @location(9) aClipRect: vec4<f32>,
  @location(10) aClipRadii: vec4<f32>,
  @location(11) aClipFade: vec4<f32>,
  @location(12) aClipFadeBounds: vec4<f32>,
  @location(13) aShadowColor: vec4<f32>,
  @location(14) aShadowBounds: vec4<f32>,
  @location(15) aShadowShift: vec4<f32>,
) -> UiTextOut {
  var out: UiTextOut;
  out.vUv = aUvRect.xy + aPosition * aUvRect.zw;
  let groupPos = mat2x2<f32>(aMatrix.xy, aMatrix.zw) * aPosition + aMove;
  let clipHalf = aClipRect.zw * 0.5;
  out.vClipPos = groupPos - (aClipRect.xy + clipHalf);
  out.vGroupPos = groupPos;
  out.vClipHalf = clipHalf;
  out.vClipRadii = aClipRadii;
  out.vClipFade = aClipFade;
  out.vFadeDist = vec4<f32>(
    groupPos.y - aClipFadeBounds.x,
    aClipFadeBounds.y - groupPos.x,
    aClipFadeBounds.z - groupPos.y,
    groupPos.x - aClipFadeBounds.w
  );
  let combined = aShadowShift.w;
  let tintScale = select(globalUniforms.uWorldColorAlpha, vec4<f32>(globalUniforms.uWorldColorAlpha.rgb, 1.0), combined > 0.5);
  out.vColor = vec4<f32>(aColor.rgb * aColor.a, aColor.a) * tintScale;
  out.vGradColor = vec4<f32>(aGradColor.rgb * aGradColor.a, aGradColor.a) * tintScale;
  out.vOutlineColor = vec4<f32>(aOutlineColor.rgb * aOutlineColor.a, aOutlineColor.a) * tintScale;
  out.vShadowColor = vec4<f32>(aShadowColor.rgb * aShadowColor.a, aShadowColor.a) * tintScale;
  out.vShadowBounds = aShadowBounds;
  out.vShadowShift = vec4<f32>(aShadowShift.xy, aShadowShift.z * globalUniforms.uWorldColorAlpha.a, combined);
  out.vFlash = aFlash;
  let gradDir = floor(aParams.w * 0.5);
  let outlineOnly = aParams.w - gradDir * 2.0;
  out.vGradT = select(select(0.0, aPosition.y, gradDir > 0.5), aPosition.x, gradDir > 1.5);
  out.vParams = vec4<f32>(aParams.xyz, outlineOnly);
  let p = (globalUniforms.uProjectionMatrix * globalUniforms.uWorldTransformMatrix * vec3<f32>(groupPos, 1.0)).xy;
  out.position = vec4<f32>(p, 0.0, 1.0);
  return out;
}

${MSDF_EVAL_WGSL}

${UI_CLIP_WGSL}

fn uvInsideBounds(uv: vec2<f32>, b: vec4<f32>) -> f32 {
  return step(b.x, uv.x) * step(uv.x, b.z) * step(b.y, uv.y) * step(uv.y, b.w);
}

@fragment fn mainFragment(in: UiTextOut) -> @location(0) vec4<f32> {
  let texSize = max(vec2<f32>(textureDimensions(uTexture, 0)), vec2<f32>(1.0));
  let dx = dpdx(in.vUv) * texSize;
  let dy = dpdy(in.vUv) * texSize;
  let texelsPerPx = sqrt(0.5 * (dot(dx, dx) + dot(dy, dy)));
  let clipDx = dpdx(in.vClipPos);
  let clipDy = dpdy(in.vClipPos);
  let clipPerPx = max(sqrt(0.5 * (dot(clipDx, clipDx) + dot(clipDy, clipDy))), 1e-6);

  let combined = in.vShadowShift.w;
  let fgUv = select(in.vUv, clamp(in.vUv, in.vShadowBounds.xy, in.vShadowBounds.zw), combined > 0.5);
  let texel = textureSampleLevel(uTexture, uTextureSampler, fgUv, 0.0);
  let shRawUv = in.vUv - in.vShadowShift.xy;
  let shTexel = textureSampleLevel(
    uTexture,
    uTextureSampler,
    clamp(shRawUv, in.vShadowBounds.xy, in.vShadowBounds.zw),
    0.0,
  );

  let clipDist = sdRoundedBox(in.vClipPos, in.vClipHalf, in.vClipRadii);
  let clipCov =
    clamp(0.5 - clipDist / clipPerPx, 0.0, 1.0) *
    clipFadeEdgesCov(in.vFadeDist, in.vClipFade) *
    outerClipFadesCov(in.vGroupPos, uiClipFades.uOuterFades);
  if (clipCov <= 0.0) { return vec4<f32>(0.0); }

  let fillColor = mix(in.vColor, in.vGradColor, in.vGradT);
  let mode = in.vParams.z;
  var col: vec4<f32>;
  if (combined > 0.5) {
    let fgMask = uvInsideBounds(in.vUv, in.vShadowBounds);
    let shMask = uvInsideBounds(shRawUv, in.vShadowBounds);
    var fg: vec4<f32>;
    var sh: vec4<f32>;
    if (mode > 2.5) {
      fg = texel * fillColor * fgMask;
      sh = shTexel * in.vShadowColor * shMask;
    } else {
      let screenPxRange = max(in.vParams.x / max(texelsPerPx, 1e-6), 1.0);
      fg = evalMsdf(
        texel,
        mode,
        screenPxRange,
        in.vParams.y,
        in.vParams.w,
        fillColor,
        in.vOutlineColor,
      ) * fgMask;
      let shOutlineOnly = select(0.0, 1.0, in.vParams.y > 0.0);
      sh = evalMsdf(
        shTexel,
        mode,
        screenPxRange,
        in.vParams.y,
        shOutlineOnly,
        in.vShadowColor,
        vec4<f32>(0.0),
      ) * shMask;
    }
    col = (fg + sh * (1.0 - fg.a)) * in.vShadowShift.z;
  } else if (mode > 2.5) {
    col = texel * fillColor;
  } else {
    let screenPxRange = max(in.vParams.x / max(texelsPerPx, 1e-6), 1.0);
    col = evalMsdf(
      texel,
      mode,
      screenPxRange,
      in.vParams.y,
      in.vParams.w,
      fillColor,
      in.vOutlineColor,
    );
  }

  col = vec4<f32>(mix(col.rgb, in.vFlash.rgb * col.a, in.vFlash.a), col.a);
  return col * clipCov;
}`;
}
