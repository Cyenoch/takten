import { GLOBALS } from "./wgsl";

/** Pixi binds the textures of a batch in group 1, each with its sampler. */
const wgslTextures = (textures: number): string =>
  Array.from(
    { length: textures },
    (_, i) =>
      `@group(1) @binding(${2 * i}) var uTexture${i}: texture_2d<f32>;\n` +
      `@group(1) @binding(${2 * i + 1}) var uSampler${i}: sampler;`,
  ).join("\n");

/** A texture picked by a varying is outside uniform control flow, where only explicit gradients can be sampled. */
const wgslSample = (textures: number): string =>
  Array.from({ length: textures }, (_, i) => {
    const sample = `c = textureSampleGrad(uTexture${i}, uSampler${i}, in.uv, dx, dy);`;
    return i < textures - 1 ? `case ${i}u: { ${sample} }` : `default: { ${sample} }`;
  }).join("\n    ");

/**
 * WebGPU draws a batch with Pixi's two bind groups and nothing else, and its queued draws cannot see a uniform change
 * between them. So whether additive sprites are merged is part of the program there, see `uMergeAdditive` above.
 */
export const batchWgsl = (
  textures: number,
  flashing: boolean,
  merging: boolean,
): string => `${GLOBALS}
${wgslTextures(textures)}
struct BatchOut {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) color: vec4<f32>,
  @location(2) @interpolate(flat) texture: u32,
  ${flashing ? "@location(3) flash: vec3<f32>," : ""}
};
@vertex fn mainVertex(
  @location(0) aPosition: vec2<f32>,
  @location(1) aUV: vec2<f32>,
  @location(2) aColor: vec4<f32>,
  @location(3) aTags: vec4<u32>,
  ${flashing ? "@location(4) aFlash: vec4<f32>," : ""}
) -> BatchOut {
  var out: BatchOut;
  out.uv = aUV;
  out.texture = aTags.x;
  let color = vec4<f32>(aColor.rgb * aColor.a, aColor.a) * globalUniforms.uWorldColorAlpha;
  out.color = vec4<f32>(color.rgb, color.a * (1.0 - f32(aTags.z) * ${merging ? "1.0" : "0.0"}));
  ${flashing ? "out.color = vec4<f32>(out.color.rgb * (1.0 - aFlash.a), out.color.a);\n  out.flash = aFlash.rgb * aFlash.a * color.a;" : ""}
  var p = (globalUniforms.uProjectionMatrix * globalUniforms.uWorldTransformMatrix * vec3<f32>(aPosition, 1.0)).xy;
  let size = globalUniforms.uResolution;
  if (aTags.y == 1u) { p = floor((p * 0.5 + 0.5) * size + 0.5) / size * 2.0 - 1.0; }
  out.position = vec4<f32>(p, 0.0, 1.0);
  return out;
}
@fragment fn mainFragment(in: BatchOut) -> @location(0) vec4<f32> {
  let dx = dpdx(in.uv);
  let dy = dpdy(in.uv);
  var c: vec4<f32>;
  switch in.texture {
    ${wgslSample(textures)}
  }
  var o = c * in.color;
  ${flashing ? "o = vec4<f32>(o.rgb + in.flash * c.a, o.a);" : ""}
  return o;
}`;
