import { GLOBALS, LOCALS, textureBlock, uniformBlock } from "./wgsl";

const MSDF_UNIFORMS = {
  uFieldParams: { value: new Float32Array(4), type: "vec4<f32>" as const },
  uOutlineParams: { value: new Float32Array(4), type: "vec4<f32>" as const },
  uOutlineColor: { value: new Float32Array(4), type: "vec4<f32>" as const },
};

export const MSDF_EVAL_WGSL = `fn median3(r: f32, g: f32, b: f32) -> f32 {
  return max(min(r, g), min(max(r, g), b));
}
fn evalMsdf(
  texel: vec4<f32>,
  mode: f32,
  screenPxRange: f32,
  outlineNorm: f32,
  outlineOnly: f32,
  fillColor: vec4<f32>,
  outlinePremul: vec4<f32>,
) -> vec4<f32> {
  var sd: f32;
  var sdOuter: f32;
  if (mode < 0.5) {
    sd = texel.r * texel.a - 0.5;
    sdOuter = sd;
  } else if (mode < 1.5) {
    sd = median3(texel.r, texel.g, texel.b) - 0.5;
    sdOuter = sd;
  } else {
    sd = median3(texel.r, texel.g, texel.b) - 0.5;
    sdOuter = texel.a - 0.5;
  }

  let maxSafeOutline = max(0.0, 0.5 - 0.5 / screenPxRange);
  let effOutline = min(outlineNorm, maxSafeOutline);
  if (outlineOnly > 0.5) {
    let cov = clamp((sdOuter + effOutline) * screenPxRange + 0.5, 0.0, 1.0);
    return fillColor * cov;
  }
  let fillCov = clamp(sd * screenPxRange + 0.5, 0.0, 1.0);
  if (effOutline > 0.0) {
    let outerCov = clamp((sdOuter + effOutline) * screenPxRange + 0.5, 0.0, 1.0);
    return mix(outlinePremul, fillColor, fillCov) * outerCov;
  }
  return fillColor * fillCov;
}`;

/**
 * WGSL MSDF / MTSDF / SDF text and vector shader.
 * Computes `dpdx`/`dpdy` unconditionally at the entry of `mainFragment` before any branch
 * so WebGPU `derivative_uniformity` validation always passes, and samples level 0 explicitly.
 */
export function msdfWgsl(): string {
  return `${GLOBALS}
${LOCALS}
${uniformBlock("msdfValues", MSDF_UNIFORMS, 2, 0)}
${textureBlock(["uTexture"], 2, 1)}
struct MsdfOut {
  @builtin(position) position: vec4<f32>,
  @location(0) vUv: vec2<f32>,
  @location(1) vColor: vec4<f32>,
};
@vertex fn mainVertex(
  @location(0) aPosition: vec2<f32>,
  @location(1) aUV: vec2<f32>,
) -> MsdfOut {
  var out: MsdfOut;
  out.vUv = aUV;
  out.vColor = localUniforms.uColor * globalUniforms.uWorldColorAlpha;
  let p = (globalUniforms.uProjectionMatrix * globalUniforms.uWorldTransformMatrix * localUniforms.uTransformMatrix * vec3<f32>(aPosition, 1.0)).xy;
  out.position = vec4<f32>(p, 0.0, 1.0);
  return out;
}
${MSDF_EVAL_WGSL}
@fragment fn mainFragment(in: MsdfOut) -> @location(0) vec4<f32> {
  let texSize = max(msdfValues.uFieldParams.yz, vec2<f32>(1.0));
  let dx = dpdx(in.vUv) * texSize;
  let dy = dpdy(in.vUv) * texSize;
  let texelsPerPx = sqrt(0.5 * (dot(dx, dx) + dot(dy, dy)));
  let screenPxRange = max(msdfValues.uFieldParams.x / max(texelsPerPx, 1e-6), 1.0);

  let texel = textureSampleLevel(uTexture, uTextureSampler, in.vUv, 0.0);
  let outlineNorm = msdfValues.uOutlineParams.x;
  var outlinePremul = vec4<f32>(0.0);
  if (outlineNorm > 0.0) {
    outlinePremul = msdfValues.uOutlineColor * in.vColor.a;
  }
  return evalMsdf(
    texel,
    msdfValues.uFieldParams.w,
    screenPxRange,
    outlineNorm,
    msdfValues.uOutlineParams.y,
    in.vColor,
    outlinePremul,
  );
}`;
}
