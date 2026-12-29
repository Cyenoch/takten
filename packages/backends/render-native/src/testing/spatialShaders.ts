import type { SurfaceProgram } from "@takten/render";
import { spatialWgsl } from "../spatial.wgsl";

export const dissolve: SurfaceProgram = {
  name: "dissolve",
  sourceFile: "dissolve.shader.wgsl",
  sourceHash: "1",
  lighting: "unlit",
  reads: ["map", "detail", "layers", "opaqueColor", "depth"],
  spatial: {
    stage: "opaque",
    uv: true,
    normal: false,
    color: true,
    depth: true,
    map: true,
    detail: true,
    layers: true,
  },
  uniforms: { radius: "float", tint: "vec3" },
  fragment: "",
  wgsl: `fn taktenSurface(uv: vec2f, local: vec3f, basis: mat3x3f, normal: vec3f,
    direction: vec3f, pixel: vec2f, frame: vec2f, time: f32, gap: f32,
    scene: texture_2d<f32>, sceneFilter: sampler, base: texture_2d<f32>, baseFilter: sampler,
    detail: texture_2d<f32>, detailFilter: sampler, layers: texture_2d_array<f32>, layerFilter: sampler,
    radius: f32, tint: vec3f) -> vec4f {
    let mask = textureSample(detail, detailFilter, uv).r * textureSample(layers, layerFilter, uv, 0).r;
    return mix(textureSample(scene, sceneFilter, pixel), textureSample(base, baseFilter, uv) * vec4f(tint, 1),
      smoothstep(0, radius, gap) * mask);
  }`,
};

export const masked: SurfaceProgram = {
  name: "masked",
  sourceFile: "masked.shader.wgsl",
  sourceHash: "1",
  lighting: "pbr",
  reads: [],
  uniforms: { threshold: "float" },
  spatial: { stage: "opaque", uv: true, normal: false, color: false, depth: false, map: false },
  wgsl: `fn taktenSurface(uv: vec2f, local: vec3f, basis: mat3x3f, normal: vec3f,
    direction: vec3f, pixel: vec2f, frame: vec2f, time: f32, threshold: f32) -> vec4f {
    return vec4f(1, 1, 1, select(0.0, 1.0, uv.y >= threshold));
  }`,
  fragment: "precision highp float;",
};

// Rust validates the same specialized entry points that the runtime sends to the host.
export const spatialShaders = [spatialWgsl(), spatialWgsl(masked), spatialWgsl(dissolve)];
