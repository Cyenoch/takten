import type { QualityTier, ShaderDef } from "@takten/render";
import type { UniformData } from "pixi.js";

import { meshSamplingWgsl } from "./meshNode.wgsl";
import { TAPS } from "./lightShaders";
import { GLOBALS, LOCALS, textureBlock, uniformBlock, WRAP_WGSL } from "./wgsl";

/** The WGSL of `lightShaders.ts`. Textures have no mipmaps, so everything samples level 0, also inside branches. */

export const COPY_WGSL = `
@fragment fn mainFragment(in: PassOut) -> @location(0) vec4<f32> {
  return textureSampleLevel(uTexture, uTextureSampler, in.vUv, 0.0);
}`;

export const COMPOSITE_WGSL = `
@fragment fn mainFragment(in: PassOut) -> @location(0) vec4<f32> {
  let noise = fract(52.9829189 * fract(dot(in.position.xy, vec2<f32>(0.06711056, 0.00583715))));
  var light = textureSampleLevel(uLight, uLightSampler, in.vUv, 0.0).rgb;
  let peak = max(light.r, max(light.g, light.b)) * 2.0;
  if (peak > 1.0) {
    let room = max(passValues.uLimit - 1.0, 1e-3);
    light *= (1.0 + room * (1.0 - exp((1.0 - peak) / room))) / peak;
  }
  return vec4<f32>(light + (noise - 0.5) * passValues.uDither, 1.0);
}`;

export const SURFACE_CODE_WGSL = `
const FLAT = vec4<f32>(0.5, 0.5, 0.0, 1.0);
fn surface(map: vec4<f32>, right: vec2<f32>, down: vec2<f32>, strength: f32, specular: f32) -> vec4<f32> {
  let slope = (map.rg * 2.0 - 1.0) * vec2<f32>(1.0, -1.0) * strength;
  var world = right * slope.x + down * slope.y;
  world /= max(1.0, length(world) / 0.98);
  return vec4<f32>(world * 0.5 + 0.5, 0.5 + 0.5 * clamp(specular, 0.0, 1.0), 1.0);
}`;

const REPEATING = `
fn within(region: mat3x3<f32>, limits: vec4<f32>, uv: vec2<f32>) -> vec2<f32> {
  return clamp((region * vec3<f32>(uv, 1.0)).xy, limits.xy, limits.zw);
}`;

/** Both stages of `surfaceFragment`. `repeated` are the uniforms of a picture that repeats. */
export const surfaceWgsl = (
  repeated?: Readonly<Record<string, UniformData>>,
  def?: ShaderDef,
  values?: Readonly<Record<string, UniformData>>,
): string => {
  const material = def && meshSamplingWgsl(def, 2);
  const wrap = def ? "meshValues.uWrap" : "repeated.uWrap";
  return `${GLOBALS}
${textureBlock(["uTexture", "uNormalMap"], 1, 0)}
${repeated ? uniformBlock("repeated", repeated, 1, 4) : ""}
${values ? uniformBlock("meshValues", values, 1, 5) : ""}
${def ? textureBlock(["uMap"], 1, 6) : ""}
${material?.globals.block ?? ""}
struct SurfaceOut {
  @location(3) vScreenUv: vec2<f32>,
  @builtin(position) position: vec4<f32>,
  @location(0) vWorld: vec2<f32>,
  @location(1) vUv: vec4<f32>,
  @location(2) @interpolate(flat) vSurface: vec4<f32>,
  @location(4) @interpolate(flat) vAxes: vec4<f32>,
};
@vertex fn mainVertex(
  @location(0) aPosition: vec2<f32>,
  @location(1) aUv: vec4<f32>,
  @location(2) aSurface: vec4<f32>,
  @location(3) aAxes: vec4<f32>,
) -> SurfaceOut {
  var out: SurfaceOut;
  out.vWorld = aPosition;
  out.vUv = aUv;
  out.vSurface = aSurface;
  if (any(aAxes.xy != vec2<f32>(0.0)) && any(aAxes.zw != vec2<f32>(0.0))) {
    out.vAxes = vec4<f32>(normalize(aAxes.xy), normalize(aAxes.zw));
  }
  let mvp = globalUniforms.uProjectionMatrix * globalUniforms.uWorldTransformMatrix;
  out.position = vec4<f32>((mvp * vec3<f32>(aPosition, 1.0)).xy, 0.0, 1.0);
  out.vScreenUv = vec2<f32>(out.position.x, out.position.y * sign(globalUniforms.uProjectionMatrix[1][1])) * 0.5 + 0.5;
  return out;
}
${SURFACE_CODE_WGSL}
${material ? material.sampling : repeated ? WRAP_WGSL : ""}
${repeated ? REPEATING : ""}
fn unit(v: vec2<f32>) -> vec2<f32> { return v / max(length(v), 1e-9); }
@fragment fn mainFragment(in: SurfaceOut) -> @location(0) vec4<f32> {
  let worldX = dpdx(in.vWorld);
  let worldY = dpdy(in.vWorld);
  let uvX = dpdx(in.vUv.xy);
  let uvY = dpdy(in.vUv.xy);
  var right = in.vAxes.xy;
  var down = in.vAxes.zw;
  if (all(in.vAxes == vec4<f32>(0.0))) {
    let side = sign(uvX.x * uvY.y - uvY.x * uvX.y);
    right = unit(worldX * uvY.y - worldY * uvX.y) * side;
    down = unit(worldY * uvX.x - worldX * uvY.x) * side;
  }
  ${
    repeated
      ? `let uv = wrapped(in.vUv.xy, ${wrap});
  let second = step(vec2<f32>(1.0), in.vUv.xy - 2.0 * floor(in.vUv.xy / 2.0));
  let mirrored = select(vec2<f32>(0.0), second, ${wrap} == vec2<f32>(2.0));
  right *= 1.0 - 2.0 * mirrored.x;
  down *= 1.0 - 2.0 * mirrored.y;
  let mapUv = within(repeated.uNormalMatrix, repeated.uNormalLimits, uv);
  ${def ? "" : "let pictureUv = within(repeated.uTextureMatrix, repeated.uTextureLimits, uv);"}`
      : `let mapUv = in.vUv.zw;
  let pictureUv = in.vUv.xy;`
  }
  let map = textureSampleLevel(uNormalMap, uNormalMapSampler, mapUv, 0.0);
  ${
    material?.params
      ? `screenUv = in.vScreenUv;
  uSize = meshValues.uSize;
  uTime = meshValues.uTime;
  ${material.params.assign}
  ${material.globals.assign}`
      : ""
  }
  let alpha = ${def ? "effect(in.vUv.xy)" : "textureSampleLevel(uTexture, uTextureSampler, pictureUv, 0.0)"}.a * in.vSurface.w;
  if (in.vSurface.x < 0.5) { return FLAT * alpha; }
  return surface(map, right, down, in.vSurface.y, in.vSurface.z) * alpha;
}`;
};

/** Both stages of a light. */
export function lightWgsl(
  tier: QualityTier,
  normals: boolean,
  values: Readonly<Record<string, UniformData>>,
): string {
  const { search, blur } = TAPS[tier];
  const soft = `
  let softness = in.vShadow.z;
  if (softness > 0.0) {
    let toBins = select(bins / (TAU * max(dist, 1.0)), bins / (2.0 * range), sun);
    let reach = min(select(softness * 4.0, softness * away, sun), 0.06 * bins / toBins) * toBins;
    var sum = 0.0;
    var found = 0.0;
    for (var i = 0; i < ${search}; i++) {
      let at = (f32(i) + 0.5) / ${search}.0 * 2.0 - 1.0;
      let blocker = blockerAt(in, floor(x + at * reach));
      let hit = step(blocker, depth);
      sum += blocker * hit;
      found += hit;
    }
    if (found > 0.0) {
      let blocker = sum / found * span;
      let width = select(softness * (away - blocker) / max(blocker, 1.0), softness * (away - blocker), sun);
      let blur = clamp(width * toBins, 0.5, max(reach, 0.5));
      var light = 0.0;
      var total = 0.0;
      for (var i = 0; i < ${blur}; i++) {
        let at = (f32(i) + 0.5) / ${blur}.0 * 2.0 - 1.0;
        let weight = 1.0 - 0.7 * at * at;
        light += weight * reaches(in, x + at * blur, depth);
        total += weight;
      }
      return light / total;
    }
  }`;
  const facing = `
  let surface = textureSampleLevel(uNormals, uNormalsSampler, in.position.xy / lightValues.uBufferSize, 0.0);
  if (surface.b > 0.25) {
    let slope = surface.rg * 2.0 - 1.0;
    let normal = normalize(vec3<f32>(slope, sqrt(max(1.0 - dot(slope, slope), 0.04))));
    let height = max(in.vCentre.w, 0.01);
    let toLight = normalize(select(
      vec3<f32>(-in.vOffset, height),
      vec3<f32>(-in.vCone.xy * (1.0 - in.vCentre.w), height),
      sun,
    ));
    let shine = pow(max(dot(normal, normalize(toLight + vec3<f32>(0.0, 0.0, 1.0))), 0.0), 32.0);
    strength *= max(1.0 + dot(normal, toLight) - toLight.z, 0.0) + shine * (surface.b * 2.0 - 1.0);
  }`;
  return `${GLOBALS}
${LOCALS}
${uniformBlock("lightValues", values, 2, 0)}
@group(2) @binding(1) var uShadowMap: texture_2d<f32>;
${textureBlock(normals ? ["uCookie", "uNormals"] : ["uCookie"], 2, 2)}
const TAU = 6.283185307;
struct LightOut {
  @builtin(position) position: vec4<f32>,
  @location(0) vOffset: vec2<f32>,
  @location(1) @interpolate(flat) vCentre: vec4<f32>,
  @location(2) @interpolate(flat) vColor: vec4<f32>,
  @location(3) @interpolate(flat) vCone: vec4<f32>,
  @location(4) @interpolate(flat) vShadow: vec4<f32>,
  @location(5) @interpolate(flat) vDistance: f32,
};
@vertex fn mainVertex(
  @location(0) aPosition: vec2<f32>,
  @location(1) aCentre: vec4<f32>,
  @location(2) aColor: vec4<f32>,
  @location(3) aCone: vec4<f32>,
  @location(4) aShadow: vec4<f32>,
  @location(5) aDistance: f32,
) -> LightOut {
  var out: LightOut;
  out.vOffset = (aPosition * 2.0 - 1.0) * aCentre.z;
  out.vCentre = aCentre;
  out.vColor = aColor;
  out.vCone = aCone;
  out.vShadow = aShadow;
  out.vDistance = aDistance;
  let mvp = globalUniforms.uProjectionMatrix * globalUniforms.uWorldTransformMatrix * localUniforms.uTransformMatrix;
  out.position = vec4<f32>((mvp * vec3<f32>(aCentre.xy + out.vOffset, 1.0)).xy, 0.0, 1.0);
  return out;
}

fn blockerAt(in: LightOut, bin: f32) -> f32 {
  let bins = f32(textureDimensions(uShadowMap).x);
  let i = select(bin - bins * floor(bin / bins), clamp(bin, 0.0, bins - 1.0), in.vShadow.x > 0.5);
  return textureLoad(uShadowMap, vec2<i32>(i32(i), i32(in.vShadow.y)), 0).r;
}

fn reaches(in: LightOut, x: f32, depth: f32) -> f32 {
  let i = floor(x - 0.5);
  return mix(step(depth, blockerAt(in, i)), step(depth, blockerAt(in, i + 1.0)), x - 0.5 - i);
}

fn visibility(in: LightOut, dist: f32) -> f32 {
  if (in.vShadow.y < 0.0) { return 1.0; }
  let bins = f32(textureDimensions(uShadowMap).x);
  let range = in.vCentre.z;
  let sun = in.vShadow.x > 0.5;
  let span = select(range, 2.0 * range + in.vDistance, sun);
  let away = select(dist, dot(in.vOffset, in.vCone.xy) + range + in.vDistance, sun);
  var x: f32;
  if (sun) {
    x = (dot(in.vOffset, vec2<f32>(-in.vCone.y, in.vCone.x)) / range * 0.5 + 0.5) * bins;
  } else {
    x = atan2(in.vOffset.y, in.vOffset.x) / TAU * bins;
  }
  let depth = (away - 0.5) / span;
  ${blur > 0 ? soft : ""}
  return reaches(in, x, depth);
}

@fragment fn mainFragment(in: LightOut) -> @location(0) vec4<f32> {
  let sun = in.vShadow.x > 0.5;
  let range = in.vCentre.z;
  let dist = length(in.vOffset);
  var strength = 1.0;
  if (!sun) {
    if (dist >= range) { discard; }
    let t = dist / range;
    strength = pow(max(1.0 - t * t, 1e-6), in.vColor.w);
    strength *= smoothstep(in.vCone.z, in.vCone.w, dot(in.vOffset, in.vCone.xy) / max(dist, 1e-3));
  }
  var color = in.vColor.rgb;
  if (lightValues.uCookieOn > 0.5) {
    let local = vec2<f32>(dot(in.vOffset, in.vCone.xy), dot(in.vOffset, vec2<f32>(-in.vCone.y, in.vCone.x)));
    let frame = lightValues.uCookieFrame;
    color *= textureSampleLevel(uCookie, uCookieSampler, frame.xy + (local / range * 0.5 + 0.5) * frame.zw, 0.0).rgb;
  }
  strength *= mix(1.0, visibility(in, dist), in.vShadow.w);
  ${normals ? facing : ""}
  if (lightValues.uMix > 0.5) {
    let amount = clamp(strength, 0.0, 1.0);
    return vec4<f32>(color * 0.5 * amount, amount);
  }
  return vec4<f32>(color * 0.5 * strength, 0.0);
}`;
}
