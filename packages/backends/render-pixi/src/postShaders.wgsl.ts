import {
  uniformSlots,
  type GlobalShaderParamsDef,
  type PostPass,
  type PostStage,
  type ShaderDef,
} from "@takten/render";

import { DISPLAY_READERS_WGSL, LUT_WGSL, TONE_WGSL } from "@takten/render/optics";
import { paramUniformName } from "./customUniforms";
import { globalParamUniformName } from "./globalUbo";
import type { StageColorSpace } from "./postShaders";

/**
 * The WGSL of `postShaders.ts`, effect by effect. Textures have no mipmaps, so everything samples level 0: unlike
 * `textureSample`, WGSL allows that inside branches, also in custom code.
 */

const TYPES = { float: "f32", vec2: "vec2<f32>", vec3: "vec3<f32>", vec4: "vec4<f32>" } as const;
const ELEM_SIZES = { float: 1, vec2: 2, vec3: 3, vec4: 4 } as const;

/** Uniforms of a shader definition as variables, and the statements that fill them from `<block>.uParams`. */
export function wgslParams(
  def: ShaderDef,
  vector: (i: number | string) => string,
): { declare: string; assign: string } {
  const slots = uniformSlots(def.uniforms);
  return {
    declare: slots
      .map(({ name, elementType, isArray, length }) =>
        isArray
          ? `var<private> ${name}: array<${TYPES[elementType]}, ${length}>;`
          : `var<private> ${name}: ${TYPES[elementType]};`,
      )
      .join("\n"),
    assign: slots
      .map(({ name, elementType, isArray, length, offset, size }) => {
        if (!isArray) {
          const at = (i: number) => `${vector((offset + i) >> 2)}[${(offset + i) & 3}]`;
          return `  ${name} = ${TYPES[elementType]}(${Array.from({ length: size }, (_, i) => at(i)).join(", ")});`;
        }
        const elemSize = ELEM_SIZES[elementType];
        const comp = (k: number) => {
          const idx = k === 0 ? "_b" : `(_b + ${k}u)`;
          return `${vector(`(${idx}) >> 2u`)}[(${idx}) & 3u]`;
        };
        const value =
          elemSize === 1
            ? comp(0)
            : `${TYPES[elementType]}(${Array.from({ length: elemSize }, (_, k) => comp(k)).join(", ")})`;
        return `  for (var _i = 0u; _i < ${length}u; _i++) { let _b = ${offset}u + _i * ${elemSize}u; ${name}[_i] = ${value}; }`;
      })
      .join("\n"),
  };
}

/** WGSL uniform block, private variables, and entry assignments for `GlobalShaderParamsDef`. */
export function wgslGlobalParams(
  globals: GlobalShaderParamsDef | undefined,
  group: number,
): { readonly block: string; readonly declare: string; readonly assign: string } {
  if (!globals) return { block: "", declare: "", assign: "" };
  const fieldName = globalParamUniformName(globals);
  const block = `struct TaktenGlobalsStruct {\n  ${fieldName}: array<vec4<f32>, ${globals.layout.vectorCount}>,\n};\n@group(${group}) @binding(0) var<uniform> taktenGlobals: TaktenGlobalsStruct;`;
  const declare = globals.layout.slots
    .map(({ name, elementType, isArray, length }) =>
      isArray
        ? `var<private> ${name}: array<${TYPES[elementType]}, ${length}>;`
        : `var<private> ${name}: ${TYPES[elementType]};`,
    )
    .join("\n");
  const assign = globals.layout.slots
    .map(({ name, elementType, isArray, length, floatOffset }) => {
      const vecBase = floatOffset >> 2;
      const elemSize = ELEM_SIZES[elementType];
      if (!isArray) {
        const laneBase = floatOffset & 3;
        const args = Array.from(
          { length: elemSize },
          (_, i) => `taktenGlobals.${fieldName}[${vecBase}u][${laneBase + i}u]`,
        ).join(", ");
        return `  ${name} = ${TYPES[elementType]}(${args});`;
      }
      const value =
        elemSize === 1
          ? `taktenGlobals.${fieldName}[${vecBase}u + _gi].x`
          : `${TYPES[elementType]}(${Array.from(
              { length: elemSize },
              (_, k) => `taktenGlobals.${fieldName}[${vecBase}u + _gi][${k}u]`,
            ).join(", ")})`;
      return `  for (var _gi = 0u; _gi < ${length}u; _gi++) { ${name}[_gi] = ${value}; }`;
    })
    .join("\n");
  return { block, declare, assign };
}

/** `map` of custom code, for a block with `uMapMatrix` and `uMapClamp`. */
export const wgslMap = (block: string): string => `
fn map(uv: vec2<f32>) -> vec4<f32> {
  let at = (${block}.uMapMatrix * vec3<f32>(uv, 1.0)).xy;
  return textureSampleLevel(uMap, uMapSampler, clamp(at, ${block}.uMapClamp.xy, ${block}.uMapClamp.zw), 0.0);
}`;

type Reader = NonNullable<PostStage["reader"]>["kind"];

const bloomReaderWgsl = (linear: boolean): string => `
fn read(uv: vec2<f32>) -> vec4<f32> {
  let c = source(uv);
  let bloom = textureSampleLevel(uBloom, uBloomSampler, uv, 0.0).rgb;
  let glow = bloom * passValues.uBloomTint * passValues.uBloomIntensity;
  ${
    linear
      ? "let rgb = c.rgb + glow;"
      : "let rgb = c.rgb + glow * (1.0 - clamp(c.rgb, vec3<f32>(0.0), vec3<f32>(1.0)) * 0.5);"
  }
  return vec4<f32>(rgb, min(max(c.a, max(glow.r, max(glow.g, glow.b))), 1.0));
}`;

const SPATIAL_SRGB = `
fn tkDecode(c: vec3f) -> vec3f {
  return select(pow((c + 0.055) / 1.055, vec3f(2.4)), c / 12.92, c <= vec3f(0.04045));
}
fn tkEncode(color: vec3f) -> vec3f {
  let c = saturate(color);
  return select(1.055 * pow(c, vec3f(1.0 / 2.4)) - 0.055, 12.92 * c, c <= vec3f(0.0031308));
}`;

const colorWgsl = (linear: boolean, spatial: boolean): string => `
${LUT_WGSL}
fn lut(c: vec3f) -> vec3f {
  let frame = passValues.uLutFrame;
  return tkLut(uLut, c, i32(passValues.uLutInfo.x), vec2i(frame.xy), vec2i(frame.zw), vec2i(passValues.uLutStep));
}
${spatial ? "" : TONE_WGSL}
fn color(rgb: vec3<f32>, uv: vec2<f32>) -> vec3<f32> {
  let grade = passValues.uGrade;
  var c = rgb * grade.x * passValues.uGradeTint;
  ${
    spatial
      ? ""
      : linear
        ? "c = tkTone(c, grade.w);"
        : "if (grade.w > 0.0) { c = pow(tkTone(pow(max(c, vec3f(0.0)), vec3f(2.2)), grade.w), vec3f(1.0 / 2.2)); }"
  }
  let pivot = ${spatial ? "0.21404114" : linear ? "0.21763764" : "0.5"};
  c = (c - pivot) * grade.y + pivot;
  c = max(mix(vec3f(dot(c, vec3f(0.2126, 0.7152, 0.0722))), c, grade.z), vec3f(0.0));
  if (passValues.uLutInfo.x > 0.0) {
    ${
      spatial
        ? "let graded = tkDecode(lut(tkEncode(c)));"
        : linear
          ? "let graded = pow(lut(pow(saturate(c), vec3f(1.0 / 2.2))), vec3f(2.2));"
          : "let graded = lut(c);"
    }
    c = mix(c, graded, passValues.uLutInfo.y);
  }
  return c;
}`;

const VIGNETTE_WGSL = `
fn vignette(c: vec3<f32>, uv: vec2<f32>) -> vec3<f32> {
  let d = length(uv - 0.5) / 0.70710678;
  let v = passValues.uVignette;
  if (passValues.uVignetteRadius >= 1.0) { return c; }
  return mix(c, v.rgb, smoothstep(passValues.uVignetteRadius, 1.0, d) * v.a);
}`;

/** The WGSL of `stageFragment`. */
export function stageWgsl(
  reader: PostPass["kind"] | undefined,
  colors: readonly PostStage["colors"][number]["kind"][],
  custom?: ShaderDef,
  colorSpace: StageColorSpace = "ldr",
): string {
  const linear = colorSpace !== "ldr";
  const spatial = colorSpace === "spatial-mid" || colorSpace === "spatial-out";
  const decodeInput = colorSpace === "hdr-in" || colorSpace === "hdr-io";
  const encodeOutput =
    colorSpace === "hdr-out" || colorSpace === "hdr-io" || colorSpace === "spatial-out";
  const paramField = paramUniformName(custom);
  const params =
    reader === "shader" && custom
      ? wgslParams(custom, (i) => `passValues.${paramField}[${i}]`)
      : undefined;
  const globals = reader === "shader" ? wgslGlobalParams(custom?.globals, 2) : undefined;
  const read =
    params && custom
      ? `
var<private> screenUv: vec2<f32>;
var<private> uSize: vec2<f32>;
var<private> uTime: f32;
${wgslMap("passValues")}
${params.declare}
${globals?.declare ?? ""}
${custom.wgsl}
fn read(uv: vec2<f32>) -> vec4<f32> {
  screenUv = uv;
  uSize = passValues.uSize;
  uTime = passValues.uTime;
${params.assign}
${globals?.assign ?? ""}
  return effect(uv);
}`
      : reader === "bloom"
        ? bloomReaderWgsl(linear)
        : reader
          ? DISPLAY_READERS_WGSL[reader as Exclude<Reader, "shader" | "bloom">]
          : "fn read(uv: vec2<f32>) -> vec4<f32> { return source(uv); }";
  const sourceFn = decodeInput
    ? `fn source(uv: vec2<f32>) -> vec4<f32> {
  let s = textureSampleLevel(uTexture, uTextureSampler, uv, 0.0);
  let a = max(s.a, 1e-4);
  return vec4<f32>(pow(max(s.rgb / a, vec3<f32>(0.0)), vec3<f32>(2.2)) * s.a, s.a);
}`
    : "fn source(uv: vec2<f32>) -> vec4<f32> { return textureSampleLevel(uTexture, uTextureSampler, uv, 0.0); }";
  const calls = colors.map((kind) => `  rgb = ${kind}(rgb, in.vUv);`).join("\n");
  const encodeLine =
    colorSpace === "spatial-out"
      ? "  rgb = tkEncode(rgb);\n"
      : encodeOutput
        ? "  rgb = pow(max(rgb, vec3<f32>(0.0)), vec3<f32>(1.0 / 2.2));\n"
        : "";
  const ditherBlock = `  if (passValues.uDither > 0.0) {
    let noise = fract(52.9829189 * fract(dot(in.position.xy, vec2<f32>(0.06711056, 0.00583715))));
    rgb = clamp(rgb + (noise - 0.5) * passValues.uDither, vec3<f32>(0.0), vec3<f32>(1.0));
  }`;
  const colorCode = colors
    .map((kind) => (kind === "color" ? colorWgsl(linear, spatial) : VIGNETTE_WGSL))
    .join("\n");
  return `
${globals?.block ?? ""}
${spatial ? SPATIAL_SRGB : ""}
${sourceFn}
${read}
${colorCode}
@fragment fn mainFragment(in: PassOut) -> @location(0) vec4<f32> {
  let c = read(in.vUv);
  var rgb = c.rgb / max(c.a, 1e-4);
${calls ? `${calls}\n` : ""}${encodeLine}${ditherBlock}
  ${calls || encodeOutput ? "return vec4<f32>(rgb * c.a, c.a);" : "if (passValues.uDither > 0.0) { return vec4<f32>(rgb * c.a, c.a); }\n  return c;"}
}`;
}

export const PIXEL_PICTURE_WGSL = `
@fragment fn mainFragment(in: PassOut) -> @location(0) vec4<f32> {
  let p = passValues.uOrigin + in.vUv.x * passValues.uRight + in.vUv.y * passValues.uDown;
  let border = floor(p + 0.5);
  let at = border + clamp((p - border) * passValues.uScale, vec2<f32>(-0.5), vec2<f32>(0.5));
  return textureSample(uTexture, uTextureSampler, at / vec2<f32>(textureDimensions(uTexture)));
}`;
