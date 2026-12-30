import type { ShaderDef } from "@takten/render";
import type { UniformData } from "pixi.js";

import { paramUniformName } from "./customUniforms";
import { wgslGlobalParams, wgslMap, wgslParams } from "./postShaders.wgsl";
import { GLOBALS, LOCALS, textureBlock, uniformBlock, WRAP_WGSL } from "./wgsl";

/** Both stages in WGSL. What custom code reads are variables there, filled before it is called. */
export function meshWgsl(
  instanced: boolean,
  values: Readonly<Record<string, UniformData>>,
  def?: ShaderDef,
): string {
  const { params, globals, sampling } = meshSamplingWgsl(def);
  return `${GLOBALS}
${LOCALS}
${uniformBlock("meshValues", values, 2, 0)}
${textureBlock(def ? ["uTexture", "uMap"] : ["uTexture"], 2, 1)}
${globals.block}
struct MeshOut {
  @builtin(position) position: vec4<f32>,
  @location(0) vUv: vec2<f32>,
  @location(1) vColor: vec4<f32>,
  @location(2) vCustom: vec4<f32>,
  @location(3) vScreenUv: vec2<f32>,
};
@vertex fn mainVertex(
  @location(0) aPosition: vec2<f32>,
  @location(1) aUV: vec2<f32>,
  @location(2) aColor: vec4<f32>,
  ${
    instanced
      ? `@location(3) aMatrix: vec4<f32>,
  @location(4) aMove: vec2<f32>,
  @location(5) aTint: vec4<f32>,
  @location(6) aCustom: vec4<f32>,`
      : ""
  }
) -> MeshOut {
  var out: MeshOut;
  var p = aPosition;
  var color = aColor.abgr;
  ${instanced ? "p = mat2x2<f32>(aMatrix.xy, aMatrix.zw) * p + aMove;\n  color *= aTint;\n  out.vCustom = aCustom;" : ""}
  out.vUv = aUV;
  out.vColor = vec4<f32>(color.rgb * color.a, color.a) * localUniforms.uColor * globalUniforms.uWorldColorAlpha;
  let projection = globalUniforms.uProjectionMatrix;
  p = (projection * globalUniforms.uWorldTransformMatrix * localUniforms.uTransformMatrix * vec3<f32>(p, 1.0)).xy;
  out.vScreenUv = vec2<f32>(p.x, p.y * sign(projection[1][1])) * 0.5 + 0.5;
  out.position = vec4<f32>(p, 0.0, 1.0);
  return out;
}
${sampling}
@fragment fn mainFragment(in: MeshOut) -> @location(0) vec4<f32> {
  ${
    params
      ? `screenUv = in.vScreenUv;
  custom = in.vCustom;
  uSize = meshValues.uSize;
  uTime = meshValues.uTime;
${params.assign}
${globals.assign}`
      : ""
  }
  let c = ${def ? "effect" : "source"}(in.vUv) * in.vColor;
  let flash = meshValues.uFlash;
  return vec4<f32>(mix(c.rgb, flash.rgb * c.a, flash.a), c.a);
}`;
}

export function meshSamplingWgsl(def?: ShaderDef, globalGroup = 3) {
  const paramField = paramUniformName(def);
  const params = def && wgslParams(def, (i) => `meshValues.${paramField}[${i}]`);
  const globals = wgslGlobalParams(def?.globals, globalGroup);
  const sampling = `${WRAP_WGSL}
fn source(p: vec2<f32>) -> vec4<f32> {
  let mapped = meshValues.uSourceRect.xy + p * meshValues.uSourceRect.zw;
  let w = wrapped(mapped, meshValues.uWrap);
  if (any(w < meshValues.uTrimBounds.xy) || any(w > meshValues.uTrimBounds.zw)) {
    return vec4<f32>(0.0);
  }
  let uv = (meshValues.uTextureMatrix * vec3<f32>(w, 1.0)).xy;
  let frame = meshValues.uClampFrame;
  return textureSampleLevel(uTexture, uTextureSampler, clamp(uv, frame.xy, frame.zw), 0.0);
}
${
  def && params
    ? `var<private> screenUv: vec2<f32>;
var<private> custom: vec4<f32>;
var<private> uSize: vec2<f32>;
var<private> uTime: f32;
${wgslMap("meshValues")}
${params.declare}
${globals.declare}
${def.wgsl}`
    : ""
}
`;
  return { sampling, params, globals };
}
