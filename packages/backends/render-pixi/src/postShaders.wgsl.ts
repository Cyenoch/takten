import {
  uniformSlots,
  type GlobalShaderParamsDef,
  type PostPass,
  type PostStage,
  type ShaderDef,
} from "@takten/render";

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

const READERS: Record<Exclude<Reader, "shader" | "bloom">, string> = {
  pixelate: `
fn read(uv: vec2<f32>) -> vec4<f32> {
  let blocks = passValues.uSize / passValues.uPixelSize;
  return source((floor(uv * blocks) + 0.5) / blocks);
}`,
  aberration: `
fn read(uv: vec2<f32>) -> vec4<f32> {
  let size = passValues.uSize;
  let offset = (uv - 0.5) * passValues.uAberration / (0.5 * length(size)) * vec2<f32>(size.y / size.x, 1.0);
  let c = source(uv);
  return vec4<f32>(source(uv + offset).r, c.g, source(uv - offset).b, c.a);
}`,
  crt: `
fn read(uv: vec2<f32>) -> vec4<f32> {
  let crt = passValues.uCrt;
  var p = uv * 2.0 - 1.0;
  p = p * (1.0 + crt.x * p.yx * p.yx);
  if (max(abs(p.x), abs(p.y)) > 1.0) { return vec4<f32>(0.0, 0.0, 0.0, 1.0); }
  let at = p * 0.5 + 0.5;
  let c = source(at);
  let line = 0.5 + 0.5 * cos(at.y * passValues.uSize.y / crt.z * 6.2831853);
  let column = floor(at.x * passValues.uSize.x) % 3.0;
  let mask = vec3<f32>(f32(column == 0.0), f32(column == 1.0), f32(column == 2.0));
  return vec4<f32>(c.rgb * (1.0 - crt.y * line) * mix(vec3<f32>(1.0), 0.4 + 1.2 * mask, crt.w), c.a);
}`,
};

const colorWgsl = (linear: boolean): string => `
fn lutAt(uv: vec2<f32>) -> vec3<f32> {
  return textureSampleLevel(uLut, uLutSampler, passValues.uLutFrame.xy + uv * passValues.uLutFrame.zw, 0.0).rgb;
}
fn lut(c: vec3<f32>) -> vec3<f32> {
  let n = passValues.uLutInfo.x;
  let p = clamp(c, vec3<f32>(0.0), vec3<f32>(1.0)) * (n - 1.0);
  let slice = min(floor(p.b), n - 2.0);
  let uv = (p.rg + 0.5) / vec2<f32>(n * n, n);
  let low = lutAt(uv + vec2<f32>(slice / n, 0.0));
  let high = lutAt(uv + vec2<f32>((slice + 1.0) / n, 0.0));
  return mix(low, high, p.b - slice);
}
fn filmic(x: vec3<f32>) -> vec3<f32> {
  let c = x * 2.0;
  return (c * (0.22 * c + 0.03) + 0.002) / (c * (0.22 * c + 0.3) + 0.06) - 1.0 / 30.0;
}
fn agx(x: vec3<f32>) -> vec3<f32> {
  var c = mat3x3<f32>(0.842479062253094, 0.0423282422610123, 0.0423756549057051,
                      0.0784335999999992, 0.878468636469772, 0.0784336,
                      0.0792237451477643, 0.0791661274605434, 0.879142973793104) * x;
  c = clamp((log2(max(c, vec3<f32>(1e-8))) + 12.47393) / 16.5, vec3<f32>(0.0), vec3<f32>(1.0));
  let c2 = c * c;
  let c4 = c2 * c2;
  c = 15.5 * c4 * c2 - 40.14 * c4 * c + 31.96 * c4 - 6.868 * c2 * c + 0.4298 * c2 + 0.1191 * c - 0.00232;
  return mat3x3<f32>(1.19687900512017, -0.0528968517574562, -0.0529716355144438,
                     -0.0980208811401368, 1.15190312990417, -0.0980434501171241,
                     -0.0990297440797205, -0.0989611768448433, 1.15107367264116) * c;
}
fn linearSrgb(c: vec3<f32>) -> vec3<f32> { return pow(max(c, vec3<f32>(0.0)), vec3<f32>(2.2)); }
fn encodedSrgb(c: vec3<f32>) -> vec3<f32> { return pow(max(c, vec3<f32>(0.0)), vec3<f32>(1.0 / 2.2)); }
fn color(rgb: vec3<f32>, uv: vec2<f32>) -> vec3<f32> {
  let grade = passValues.uGrade;
  var c = rgb * grade.x * passValues.uGradeTint;
  ${
    linear
      ? `if (grade.w == 1.0) {
    c = c * (1.0 + c / 16.0) / (1.0 + c);
  } else if (grade.w == 2.0) {
    c *= 0.6;
    c = clamp((c * (2.51 * c + 0.03)) / (c * (2.43 * c + 0.59) + 0.14), vec3<f32>(0.0), vec3<f32>(1.0));
  } else if (grade.w == 3.0) {
    c = max(filmic(c) / filmic(vec3<f32>(4.0)), vec3<f32>(0.0));
  } else if (grade.w == 4.0) {
    c = linearSrgb(agx(c));
  }`
      : `if (grade.w == 1.0) {
    c = linearSrgb(c);
    c = encodedSrgb(c * (1.0 + c / 16.0) / (1.0 + c));
  } else if (grade.w == 2.0) {
    c = linearSrgb(c) * 0.6;
    c = encodedSrgb(clamp((c * (2.51 * c + 0.03)) / (c * (2.43 * c + 0.59) + 0.14), vec3<f32>(0.0), vec3<f32>(1.0)));
  } else if (grade.w == 3.0) {
    c = encodedSrgb(max(filmic(linearSrgb(c)) / filmic(vec3<f32>(4.0)), vec3<f32>(0.0)));
  } else if (grade.w == 4.0) {
    c = max(agx(linearSrgb(c)), vec3<f32>(0.0));
  }`
  }
  c = ${linear ? "(c - 0.21763764) * grade.y + 0.21763764" : "(c - 0.5) * grade.y + 0.5"};
  c = max(mix(vec3<f32>(dot(c, vec3<f32>(0.2126, 0.7152, 0.0722))), c, grade.z), vec3<f32>(0.0));
  ${
    linear
      ? `if (passValues.uLutInfo.x > 0.0) {
    let encoded = encodedSrgb(clamp(c, vec3<f32>(0.0), vec3<f32>(1.0)));
    let graded = linearSrgb(lut(encoded));
    c = mix(c, graded, passValues.uLutInfo.y);
  }`
      : `if (passValues.uLutInfo.x > 0.0) { c = mix(c, lut(c), passValues.uLutInfo.y); }`
  }
  return c;
}`;

const VIGNETTE_WGSL = `
fn vignette(c: vec3<f32>, uv: vec2<f32>) -> vec3<f32> {
  let d = length(uv - 0.5) / 0.70710678;
  let v = passValues.uVignette;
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
  const decodeInput = colorSpace === "hdr-in" || colorSpace === "hdr-io";
  const encodeOutput = colorSpace === "hdr-out" || colorSpace === "hdr-io";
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
          ? READERS[reader as Exclude<Reader, "shader" | "bloom">]
          : "fn read(uv: vec2<f32>) -> vec4<f32> { return source(uv); }";
  const sourceFn = decodeInput
    ? `fn source(uv: vec2<f32>) -> vec4<f32> {
  let s = textureSampleLevel(uTexture, uTextureSampler, uv, 0.0);
  let a = max(s.a, 1e-4);
  return vec4<f32>(pow(max(s.rgb / a, vec3<f32>(0.0)), vec3<f32>(2.2)) * s.a, s.a);
}`
    : "fn source(uv: vec2<f32>) -> vec4<f32> { return textureSampleLevel(uTexture, uTextureSampler, uv, 0.0); }";
  const calls = colors.map((kind) => `  rgb = ${kind}(rgb, in.vUv);`).join("\n");
  const encodeLine = encodeOutput
    ? "  rgb = pow(max(rgb, vec3<f32>(0.0)), vec3<f32>(1.0 / 2.2));\n"
    : "";
  const ditherBlock = `  if (passValues.uDither > 0.0) {
    let noise = fract(52.9829189 * fract(dot(in.position.xy, vec2<f32>(0.06711056, 0.00583715))));
    rgb = clamp(rgb + (noise - 0.5) * passValues.uDither, vec3<f32>(0.0), vec3<f32>(1.0));
  }`;
  const colorCode = colors
    .map((kind) => (kind === "color" ? colorWgsl(linear) : VIGNETTE_WGSL))
    .join("\n");
  return `
${globals?.block ?? ""}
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

const TAP = `
fn tap(uv: vec2<f32>) -> vec4<f32> { return textureSampleLevel(uTexture, uTextureSampler, uv, 0.0); }`;

export const BLOOM_PREFILTER_WGSL = `${TAP}
fn bright(uv: vec2<f32>) -> vec3<f32> {
  let s = tap(uv);
  var c: vec3<f32>;
  if (passValues.uInputMode > 1.5) {
    c = min(s.rgb, vec3<f32>(64.0));
  } else if (passValues.uInputMode > 0.5) {
    let a = max(s.a, 1e-4);
    c = min(pow(max(s.rgb / a, vec3<f32>(0.0)), vec3<f32>(2.2)) * s.a, vec3<f32>(64.0));
  } else {
    c = min(s.rgb, vec3<f32>(8.0));
  }
  let level = max(c.r, max(c.g, c.b));
  let t = passValues.uThreshold;
  return c * smoothstep(t.x - t.y, t.x + t.y + 1e-4, level);
}
@fragment fn mainFragment(in: PassOut) -> @location(0) vec4<f32> {
  let o = vec4<f32>(passValues.uTexel, -passValues.uTexel) * 0.5;
  let sum = bright(in.vUv + o.xy) + bright(in.vUv + o.zy) + bright(in.vUv + o.xw) + bright(in.vUv + o.zw);
  return vec4<f32>(sum * 0.25, 1.0);
}`;

export const BLOOM_DOWN_WGSL = `${TAP}
@fragment fn mainFragment(in: PassOut) -> @location(0) vec4<f32> {
  let o = passValues.uTexel * 0.5;
  var c = tap(in.vUv) * 4.0;
  c += tap(in.vUv + vec2<f32>(-o.x, -o.y)) + tap(in.vUv + vec2<f32>(o.x, -o.y));
  c += tap(in.vUv + vec2<f32>(-o.x, o.y)) + tap(in.vUv + vec2<f32>(o.x, o.y));
  return c / 8.0;
}`;

export const BLOOM_UP_WGSL = `${TAP}
@fragment fn mainFragment(in: PassOut) -> @location(0) vec4<f32> {
  let o = passValues.uTexel;
  var c = tap(in.vUv) * 4.0;
  c += (tap(in.vUv + vec2<f32>(o.x, 0.0)) + tap(in.vUv - vec2<f32>(o.x, 0.0)) +
        tap(in.vUv + vec2<f32>(0.0, o.y)) + tap(in.vUv - vec2<f32>(0.0, o.y))) * 2.0;
  c += tap(in.vUv + o) + tap(in.vUv - o) +
       tap(in.vUv + vec2<f32>(o.x, -o.y)) + tap(in.vUv + vec2<f32>(-o.x, o.y));
  return c / 16.0 * passValues.uGain;
}`;

export const PIXEL_PICTURE_WGSL = `
@fragment fn mainFragment(in: PassOut) -> @location(0) vec4<f32> {
  let p = passValues.uOrigin + in.vUv.x * passValues.uRight + in.vUv.y * passValues.uDown;
  let border = floor(p + 0.5);
  let at = border + clamp((p - border) * passValues.uScale, vec2<f32>(-0.5), vec2<f32>(0.5));
  return textureSample(uTexture, uTextureSampler, at / vec2<f32>(textureDimensions(uTexture)));
}`;
