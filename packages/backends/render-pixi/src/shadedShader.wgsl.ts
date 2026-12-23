import type { ShaderDef } from "@takten/render";
import type { UniformData } from "pixi.js";

import { usesParamAttributes } from "./customUniforms";
import { wgslGlobalParams, wgslMap, wgslParams } from "./postShaders.wgsl";
import { GLOBALS, textureBlock, uniformBlock } from "./wgsl";

/** Both stages of `shadedShader.ts` in WGSL. `params` is how many `vec4`s of parameters there are. */
export function shadedWgsl(
  def: ShaderDef,
  params: number,
  values: Readonly<Record<string, UniformData>>,
): string {
  const attrMode = usesParamAttributes(def);
  const each = (line: (i: number) => string) =>
    attrMode ? Array.from({ length: params }, (_, i) => line(i)).join("\n") : "";
  const custom = attrMode
    ? wgslParams(def, (i) => `in.vParams${i}`)
    : wgslParams(
        def,
        (i) =>
          `uInstanceParams[in.vInstanceIndex * ${params}u + ${typeof i === "number" ? `${i}u` : `(${i})`}]`,
      );
  const globals = wgslGlobalParams(def.globals, 2);
  return `${GLOBALS}
${uniformBlock("shadedValues", values, 1, 0)}
${textureBlock(["uTexture", "uMap"], 1, 1)}
${attrMode ? "" : "@group(1) @binding(5) var<storage, read> uInstanceParams: array<vec4<f32>>;"}
${globals.block}
struct ShadedOut {
  @builtin(position) position: vec4<f32>,
  @location(0) vUv: vec4<f32>,
  @location(1) @interpolate(flat) vColor: vec4<f32>,
  @location(2) @interpolate(flat) vFlash: vec4<f32>,
  @location(3) @interpolate(flat) vUvMatrix: vec4<f32>,
  @location(4) @interpolate(flat) vUvMoveSize: vec4<f32>,
  @location(5) @interpolate(flat) vUvLimits: vec4<f32>,
  @location(6) @interpolate(flat) vTrimBounds: vec4<f32>,
  @location(7) @interpolate(flat) vTime: f32,
${attrMode ? each((i) => `  @location(${8 + i}) @interpolate(flat) vParams${i}: vec4<f32>,`) : "  @location(8) @interpolate(flat) vInstanceIndex: u32,"}
};
@vertex fn mainVertex(
  @location(0) aPosition: vec2<f32>,
  @location(1) aMatrix: vec4<f32>,
  @location(2) aMove: vec2<f32>,
  @location(3) aSize: vec2<f32>,
  @location(4) aColor: vec4<f32>,
  @location(5) aFlash: vec4<f32>,
  @location(6) aUvMatrix: vec4<f32>,
  @location(7) aUvMove: vec2<f32>,
  @location(8) aUvLimits: vec4<f32>,
  @location(9) aTrimUv: vec4<f32>,
  @location(10) aTrimBounds: vec4<f32>,
  @location(11) aTime: f32,
${attrMode ? each((i) => `  @location(${12 + i}) aParams${i}: vec4<f32>,`) : "  @builtin(instance_index) instanceIndex: u32,"}
) -> ShadedOut {
  var out: ShadedOut;
  out.vColor = vec4<f32>(aColor.rgb * aColor.a, aColor.a) * globalUniforms.uWorldColorAlpha;
  out.vFlash = aFlash;
  out.vUvMatrix = aUvMatrix;
  out.vUvMoveSize = vec4<f32>(aUvMove, aSize);
  out.vUvLimits = aUvLimits;
  out.vTrimBounds = aTrimBounds;
  out.vTime = aTime;
${attrMode ? each((i) => `  out.vParams${i} = aParams${i};`) : "  out.vInstanceIndex = instanceIndex;"}
  let projection = globalUniforms.uProjectionMatrix;
  var p = mat2x2<f32>(aMatrix.xy, aMatrix.zw) * aPosition + aMove;
  p = (projection * globalUniforms.uWorldTransformMatrix * vec3<f32>(p, 1.0)).xy;
  out.vUv = vec4<f32>(aPosition * aTrimUv.zw + aTrimUv.xy, vec2<f32>(p.x, p.y * sign(projection[1][1])) * 0.5 + 0.5);
  out.position = vec4<f32>(p, 0.0, 1.0);
  return out;
}
const custom = vec4<f32>(0.0);
var<private> screenUv: vec2<f32>;
var<private> uSize: vec2<f32>;
var<private> uTime: f32;
var<private> uvMatrix: vec4<f32>;
var<private> uvMove: vec2<f32>;
var<private> uvLimits: vec4<f32>;
var<private> trimBounds: vec4<f32>;
fn source(p: vec2<f32>) -> vec4<f32> {
  if (any(p < trimBounds.xy) || any(p > trimBounds.zw)) {
    return vec4<f32>(0.0);
  }
  let uv = mat2x2<f32>(uvMatrix.xy, uvMatrix.zw) * p + uvMove;
  return textureSampleLevel(uTexture, uTextureSampler, clamp(uv, uvLimits.xy, uvLimits.zw), 0.0);
}
${wgslMap("shadedValues")}
${custom.declare}
${globals.declare}
${def.wgsl}
@fragment fn mainFragment(in: ShadedOut) -> @location(0) vec4<f32> {
  screenUv = in.vUv.zw;
  uSize = in.vUvMoveSize.zw;
  uTime = in.vTime;
  uvMatrix = in.vUvMatrix;
  uvMove = in.vUvMoveSize.xy;
  uvLimits = in.vUvLimits;
  trimBounds = in.vTrimBounds;
${custom.assign}
${globals.assign}
  let c = effect(in.vUv.xy) * in.vColor;
  return vec4<f32>(mix(c.rgb, in.vFlash.rgb * c.a, in.vFlash.a), c.a);
}`;
}
