import type { UniformData } from "pixi.js";

/** Parts of the WGSL of every shader, see `programs`. */

/** Group 0, which Pixi binds for every mesh and batch; the fields in Pixi's order. */
export const GLOBALS = `
struct GlobalUniforms {
  uProjectionMatrix: mat3x3<f32>,
  uWorldTransformMatrix: mat3x3<f32>,
  uWorldColorAlpha: vec4<f32>,
  uResolution: vec2<f32>,
};
@group(0) @binding(0) var<uniform> globalUniforms: GlobalUniforms;`;

/** Group 1 of a mesh, which Pixi binds when the WGSL declares it. Own resources go into group 2 then. */
export const LOCALS = `
struct LocalUniforms {
  uTransformMatrix: mat3x3<f32>,
  uColor: vec4<f32>,
  uRound: f32,
};
@group(1) @binding(0) var<uniform> localUniforms: LocalUniforms;`;

/** The upper left 2 by 2 of a mat3, as GLSL's `mat2(m)`. */
export const MAT2_OF =
  "fn mat2Of(m: mat3x3<f32>) -> mat2x2<f32> { return mat2x2<f32>(m[0].xy, m[1].xy); }";

/** The WGSL of `WRAP_CODE`; `wrap` is its `uWrap`. */
export const WRAP_WGSL = `
fn wrapped(p: vec2<f32>, wrap: vec2<f32>) -> vec2<f32> {
  let uv = select(p, fract(p), wrap == vec2<f32>(1.0));
  let mirrored = 1.0 - abs(p - 2.0 * floor(p / 2.0) - 1.0);
  return select(uv, mirrored, wrap == vec2<f32>(2.0));
}`;

/** WGSL declarations of a uniform group: its struct, in the order of the group, and the variable. */
export function uniformBlock(
  name: string,
  uniforms: Readonly<Record<string, UniformData>>,
  group: number,
  binding: number,
): string {
  const fields = Object.entries(uniforms).map(([field, { type, size }]) => {
    const one = String(type);
    return `  ${field}: ${size !== undefined && size > 1 ? `array<${one}, ${size}>` : one},`;
  });
  const struct = `${name[0]?.toUpperCase()}${name.slice(1)}Struct`;
  return `struct ${struct} {\n${fields.join("\n")}\n};\n@group(${group}) @binding(${binding}) var<uniform> ${name}: ${struct};`;
}

/** Shared WGSL rounded-box SDF distance helper. */
export const SD_ROUNDED_BOX_WGSL = `
fn sdRoundedBox(p: vec2<f32>, b: vec2<f32>, r: vec4<f32>) -> f32 {
  let qBox = abs(p) - b;
  let dRect = min(max(qBox.x, qBox.y), 0.0) + length(max(qBox, vec2<f32>(0.0)));
  var dCorner: f32 = -1e9;
  var hasCorner: bool = false;
  if (r.x > 0.0 && p.x < -b.x + r.x && p.y < -b.y + r.x) {
    let u = vec2<f32>(-b.x + r.x - p.x, -b.y + r.x - p.y);
    dCorner = max(dCorner, length(u) - r.x);
    hasCorner = true;
  }
  if (r.y > 0.0 && p.x > b.x - r.y && p.y < -b.y + r.y) {
    let u = vec2<f32>(p.x - (b.x - r.y), -b.y + r.y - p.y);
    dCorner = max(dCorner, length(u) - r.y);
    hasCorner = true;
  }
  if (r.z > 0.0 && p.x > b.x - r.z && p.y > b.y - r.z) {
    let u = vec2<f32>(p.x - (b.x - r.z), p.y - (b.y - r.z));
    dCorner = max(dCorner, length(u) - r.z);
    hasCorner = true;
  }
  if (r.w > 0.0 && p.x < -b.x + r.w && p.y > b.y - r.w) {
    let u = vec2<f32>(-b.x + r.w - p.x, p.y - (b.y - r.w));
    dCorner = max(dCorner, length(u) - r.w);
    hasCorner = true;
  }
  return select(dRect, max(dRect, dCorner), hasCorner);
}`;

/** Shared WGSL rounded-box clip distance + edge-fade helpers for `UiSdfPipe` and `UiTextPipe`. */
export const UI_CLIP_WGSL = `${SD_ROUNDED_BOX_WGSL}

fn clipFadeEdgesCov(fadeDist: vec4<f32>, clipFade: vec4<f32>) -> f32 {
  let cov = max(
    clamp(fadeDist / max(clipFade, vec4<f32>(1e-6)), vec4<f32>(0.0), vec4<f32>(1.0)),
    step(clipFade, vec4<f32>(1e-6))
  );
  return cov.x * cov.y * cov.z * cov.w;
}

fn clipFadeCov(clipPos: vec2<f32>, clipHalf: vec2<f32>, clipFade: vec4<f32>) -> f32 {
  let d = vec4<f32>(
    clipHalf.y + clipPos.y,
    clipHalf.x - clipPos.x,
    clipHalf.y - clipPos.y,
    clipHalf.x + clipPos.x
  );
  return clipFadeEdgesCov(d, clipFade);
}

fn outerClipFadesCov(groupPos: vec2<f32>, outerFades: array<vec4<f32>, 9>) -> f32 {
  var cov = 1.0;
  let n = i32(outerFades[0].x + 0.5);
  for (var i = 0; i < 4; i++) {
    if (i >= n) { break; }
    let ob = outerFades[1 + i * 2];
    let ow = outerFades[2 + i * 2];
    let od = vec4<f32>(groupPos.y - ob.x, ob.y - groupPos.x, ob.z - groupPos.y, groupPos.x - ob.w);
    cov *= clipFadeEdgesCov(od, ow);
  }
  return cov;
}`;

/** WGSL declarations of textures, each with its sampler, from `binding` on. */
export const textureBlock = (names: readonly string[], group: number, binding: number): string =>
  names
    .map(
      (name, i) =>
        `@group(${group}) @binding(${binding + 2 * i}) var ${name}: texture_2d<f32>;\n` +
        `@group(${group}) @binding(${binding + 2 * i + 1}) var ${name}Sampler: sampler;`,
    )
    .join("\n");
