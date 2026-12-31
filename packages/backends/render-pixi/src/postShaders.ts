import { hasArrayUniforms, type PostPass, type PostStage, type ShaderDef } from "@takten/render";

import {
  declareCustomParams,
  declareGlobalParams,
  hasGlobalArrayUniforms,
  paramUniformName,
  paramVectorCount,
} from "./customUniforms";

/** Uniforms of a shader definition, as GLSL declarations and `#define`s. */
export function declareParams(def: ShaderDef, inline = false): string {
  return declareCustomParams(def, inline);
}

type Reader = NonNullable<PostStage["reader"]>["kind"];

const READER_UBO_FIELDS: Record<Exclude<Reader, "shader">, readonly string[]> = {
  pixelate: ["float uPixelSize;"],
  aberration: ["float uAberration;"],
  bloom: ["float uBloomIntensity;", "vec3 uBloomTint;"],
  crt: ["vec4 uCrt; // curvature, scan lines, line size, mask"],
};

const COLOR_UBO_FIELDS: Record<PostStage["colors"][number]["kind"], readonly string[]> = {
  color: [
    "vec4 uGrade; // exposure factor, contrast, saturation, tonemap",
    "vec3 uGradeTint;",
    "vec2 uLutInfo; // size (0: none), strength",
    "vec4 uLutFrame; // first texel and direction of each row",
    "vec2 uLutStep; // direction of each column",
  ],
  vignette: ["vec4 uVignette; // colour, strength", "float uVignetteRadius;"],
};

export type StageColorSpace =
  "ldr" | "hdr-in" | "hdr-mid" | "hdr-out" | "hdr-io" | "spatial-mid" | "spatial-out";

/** `vec4 read(vec2 uv)`: the picture after the effect. `source` clamps at the edges of the picture. */
const bloomReader = (linear: boolean): string => `
uniform sampler2D uBloom;
vec4 read(vec2 uv) {
  vec4 c = source(uv);
  vec3 glow = texture(uBloom, uv).rgb * uBloomTint * uBloomIntensity;
  ${
    linear
      ? "return vec4(c.rgb + glow, min(max(c.a, max(glow.r, max(glow.g, glow.b))), 1.0));"
      : "// Screen below white, additive above it.\n  return vec4(c.rgb + glow * (1.0 - clamp(c.rgb, 0.0, 1.0) * 0.5), min(max(c.a, max(glow.r, max(glow.g, glow.b))), 1.0));"
  }
}`;

const READERS: Record<Exclude<Reader, "shader" | "bloom">, string> = {
  pixelate: `
vec4 read(vec2 uv) {
  vec2 blocks = uSize / uPixelSize;
  return source((floor(uv * blocks) + 0.5) / blocks);
}`,
  aberration: `
vec4 read(vec2 uv) {
  vec2 offset = (uv - 0.5) * uAberration / (0.5 * length(uSize)) * vec2(uSize.y / uSize.x, 1.0);
  vec4 c = source(uv);
  return vec4(source(uv + offset).r, c.g, source(uv - offset).b, c.a);
}`,
  crt: `
vec4 read(vec2 uv) {
  vec2 p = uv * 2.0 - 1.0;
  p *= 1.0 + uCrt.x * p.yx * p.yx;
  if (max(abs(p.x), abs(p.y)) > 1.0) return vec4(0.0, 0.0, 0.0, 1.0);
  vec2 at = p * 0.5 + 0.5;
  vec4 c = source(at);
  float line = 0.5 + 0.5 * cos(at.y * uSize.y / uCrt.z * 6.2831853);
  float column = mod(floor(at.x * uSize.x), 3.0);
  vec3 mask = vec3(column == 0.0, column == 1.0, column == 2.0);
  c.rgb *= (1.0 - uCrt.y * line) * mix(vec3(1.0), 0.4 + 1.2 * mask, uCrt.w);
  return c;
}`,
};

/** `vec3 <kind>(vec3 c, vec2 uv)` on colours that are not premultiplied. */
export const TONE_GLSL = `// John Hable's curve; 2 makes its middle as bright as that of the others.
vec3 filmic(vec3 c) {
  c *= 2.0;
  return (c * (0.22 * c + 0.03) + 0.002) / (c * (0.22 * c + 0.3) + 0.06) - 1.0 / 30.0;
}
// AgX by Troy Sobotka, approximated by Benjamin Wrensch. Its 2.2 look precedes sRGB transfer.
vec3 agx(vec3 c) {
  c = mat3(0.842479062253094, 0.0423282422610123, 0.0423756549057051,
           0.0784335999999992, 0.878468636469772, 0.0784336,
           0.0792237451477643, 0.0791661274605434, 0.879142973793104) * c;
  c = clamp((log2(max(c, 1e-8)) + 12.47393) / 16.5, 0.0, 1.0);
  vec3 c2 = c * c;
  vec3 c4 = c2 * c2;
  c = 15.5 * c4 * c2 - 40.14 * c4 * c + 31.96 * c4 - 6.868 * c2 * c + 0.4298 * c2 + 0.1191 * c - 0.00232;
  return mat3(1.19687900512017, -0.0528968517574562, -0.0529716355144438,
              -0.0980208811401368, 1.15190312990417, -0.0980434501171241,
              -0.0990297440797205, -0.0989611768448433, 1.15107367264116) * c;
}
vec3 tkTone(vec3 rgb, float curve) {
  vec3 c = max(rgb, 0.0);
  if (curve == 1.0) return c * (1.0 + c / 16.0) / (1.0 + c);
  if (curve == 2.0) {
    vec3 x = c * 0.6;
    return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);
  }
  if (curve == 3.0) return max(filmic(c) / filmic(vec3(4.0)), 0.0);
  if (curve == 4.0) return pow(max(agx(c), 0.0), vec3(2.2));
  return c;
}`;

/** Dither encoded premultiplied RGB once. Keep exact black, white and coverage. */
export const DEBAND_GL = `vec4 tkDeband(vec4 c, vec2 p, float amount) {
  if (amount == 0.0) return c;
  vec2 seed = vec2(0.06711, 0.00584);
  float delta = fract(52.982 * fract(dot(p, seed))) - fract(52.982 * fract(dot(p.yx + vec2(37.0, 17.0), seed)));
  vec3 filtered = clamp(c.rgb + delta * (c.a * amount), 0.0, c.a);
  filtered = mix(filtered, vec3(0.0), lessThanEqual(c.rgb, vec3(0.0)));
  // A floating-point sRGB transfer can map white to just below one.
  return vec4(mix(filtered, vec3(c.a), greaterThanEqual(c.rgb, vec3(c.a * 0.999999))), c.a);
}`;

const SRGB = `
vec3 tkDecode(vec3 c) {
  return mix(pow((c + 0.055) / 1.055, vec3(2.4)), c / 12.92, lessThanEqual(c, vec3(0.04045)));
}
vec3 tkEncode(vec3 c) {
  c = clamp(c, 0.0, 1.0);
  return mix(1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, 12.92 * c, lessThanEqual(c, vec3(0.0031308)));
}`;

/** Independent of atlas rotation, page scale mode and mipmaps. */
const colorShader = (linear: boolean, spatial: boolean): string => `
uniform highp sampler2D uLut;
vec3 lut(vec3 c) {
  int n = int(uLutInfo.x);
  vec3 value = clamp(c, 0.0, 1.0) * float(n - 1);
  ivec3 lo = min(ivec3(value), ivec3(n - 2));
  vec3 blend = value - vec3(lo);
  ivec2 dx = ivec2(uLutFrame.zw);
  ivec2 dy = ivec2(uLutStep);
  ivec2 p = ivec2(uLutFrame.xy) + (lo.r + n * lo.b) * dx + lo.g * dy;
  ivec2 q = p + n * dx;
  vec3 row0 = mix(texelFetch(uLut, p, 0).rgb, texelFetch(uLut, p + dx, 0).rgb, blend.r);
  vec3 row1 = mix(texelFetch(uLut, p + dy, 0).rgb, texelFetch(uLut, p + dy + dx, 0).rgb, blend.r);
  vec3 row2 = mix(texelFetch(uLut, q, 0).rgb, texelFetch(uLut, q + dx, 0).rgb, blend.r);
  vec3 row3 = mix(texelFetch(uLut, q + dy, 0).rgb, texelFetch(uLut, q + dy + dx, 0).rgb, blend.r);
  return mix(mix(row0, row1, blend.g), mix(row2, row3, blend.g), blend.b);
}
${spatial ? "" : TONE_GLSL}
vec3 color(vec3 c, vec2 uv) {
  c *= uGrade.x * uGradeTint;
  ${
    spatial
      ? ""
      : linear
        ? "c = tkTone(c, uGrade.w);"
        : "if (uGrade.w > 0.0) c = tkEncode(tkTone(tkDecode(max(c, 0.0)), uGrade.w));"
  }
  const float pivot = ${linear ? "0.21404114" : "0.5"};
  c = (c - pivot) * uGrade.y + pivot;
  c = max(mix(vec3(dot(c, vec3(0.2126, 0.7152, 0.0722))), c, uGrade.z), 0.0);
  if (uLutInfo.x > 0.0) {
    vec3 graded = ${linear ? "tkDecode(lut(tkEncode(c)))" : "lut(c)"};
    c = mix(c, graded, uLutInfo.y);
  }
  return c;
}`;

const VIGNETTE_CODE = `
vec3 vignette(vec3 c, vec2 uv) {
  float d = length(uv - 0.5) / 0.70710678;
  if (uVignetteRadius >= 1.0) return c;
  return mix(c, uVignette.rgb, smoothstep(uVignetteRadius, 1.0, d) * uVignette.a);
}`;

/** Programs are shared by stages with the same effects and color-space mode. */
export const stageKey = (
  { reader, colors }: PostStage,
  colorSpace: StageColorSpace = "ldr",
): string => {
  const first = reader?.kind === "shader" ? `shader${reader.shader}` : reader?.kind;
  const base = [first ?? "", ...colors.map((c) => c.kind)].join("+");
  return colorSpace === "ldr" ? base : `${base}:${colorSpace}`;
};

/** One fragment shader for a whole stage. `custom` is the definition when the stage starts with a `PostShader`. */
export function stageFragment(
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
  const uboFields: string[] = ["vec2 uSize;", "float uTime;", "float uDither;"];
  if (colorSpace === "spatial-out") uboFields.push("vec2 uViewPixels;");
  if (reader === "shader" && custom) {
    uboFields.push(
      `vec4 ${paramUniformName(custom)}[${paramVectorCount(custom)}];`,
      "mat3 uMapMatrix;",
      "vec4 uMapClamp;",
    );
  } else if (reader) {
    uboFields.push(...READER_UBO_FIELDS[reader as Exclude<Reader, "shader">]);
  }
  for (const kind of colors) {
    uboFields.push(...COLOR_UBO_FIELDS[kind]);
  }

  const read =
    reader === "shader" && custom
      ? `
uniform sampler2D uMap;
vec4 map(vec2 uv) { return texture(uMap, clamp((uMapMatrix * vec3(uv, 1.0)).xy, uMapClamp.xy, uMapClamp.zw)); }
#define screenUv vUv
${declareGlobalParams(custom.globals)}
${declareParams(custom)}
${custom.fragment}
vec4 read(vec2 uv) { return effect(uv); }`
      : reader === "bloom"
        ? bloomReader(linear)
        : reader
          ? READERS[reader as Exclude<Reader, "shader" | "bloom">]
          : "vec4 read(vec2 uv) { return source(uv); }";
  const sourceFn = decodeInput
    ? `vec4 source(vec2 uv) {
  vec4 s = texture(uTexture, uv);
  float a = max(s.a, 1e-4);
  return vec4(tkDecode(max(s.rgb / a, 0.0)) * s.a, s.a);
}`
    : "vec4 source(vec2 uv) { return texture(uTexture, uv); }";
  const calls = colors.map((kind) => `  rgb = ${kind}(rgb, vUv);`).join("\n");
  // Preserve exact white alongside alpha when an AA pass samples the half-float output.
  const encodeLine =
    colorSpace === "spatial-out"
      ? "  rgb = mix(tkEncode(rgb), vec3(1.0), greaterThanEqual(rgb, vec3(1.0)));\n"
      : encodeOutput
        ? "  rgb = tkEncode(rgb);\n"
        : "";
  const ditherBlock = spatial
    ? ""
    : `  if (uDither > 0.0) {
    float noise = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
    rgb = clamp(rgb + (noise - 0.5) * uDither, 0.0, 1.0);
  }`;
  const initGlobals =
    reader === "shader" && custom && hasGlobalArrayUniforms(custom.globals)
      ? "  _taktenInitGlobals();\n"
      : "";
  const initParams =
    reader === "shader" && custom && hasArrayUniforms(custom) ? "  _taktenInitParams();\n" : "";
  const output =
    colorSpace === "spatial-out"
      ? "tkDeband(vec4(rgb * c.a, c.a), floor(vUv * uViewPixels) + 0.5, uDither)"
      : calls || encodeOutput
        ? "vec4(rgb * c.a, c.a)"
        : "uDither > 0.0 ? vec4(rgb * c.a, c.a) : c";
  const colorCode = colors
    .map((kind) => (kind === "color" ? colorShader(linear, spatial) : VIGNETTE_CODE))
    .join("\n");
  return `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
in vec2 vUv;
uniform sampler2D uTexture;
layout(std140) uniform passValues {
  ${uboFields.join("\n  ")}
};
out vec4 finalColor;
${decodeInput || encodeOutput || colors.includes("color") ? SRGB : ""}
${colorSpace === "spatial-out" ? DEBAND_GL : ""}
${sourceFn}
${read}
${colorCode}
void main() {
${initGlobals}${initParams}  vec4 c = read(vUv);
  vec3 rgb = c.rgb / max(c.a, 1e-4);
${calls ? `${calls}\n` : ""}${encodeLine}${ditherBlock}
  finalColor = ${output};
}`;
}

/** Keeps what is brighter than the threshold, with a soft start. */
export const BLOOM_PREFILTER_BODY = `${SRGB}
vec3 bright(vec2 uv) {
  vec4 s = texture(uTexture, uv);
  vec3 c;
  if (uInputMode > 1.5) {
    c = clamp(s.rgb, 0.0, 64.0);
  } else if (uInputMode > 0.5) {
    float a = max(s.a, 1e-4);
    c = min(tkDecode(max(s.rgb / a, 0.0)) * s.a, 64.0);
  } else {
    c = clamp(s.rgb, 0.0, 8.0);
  }
  float level = max(c.r, max(c.g, c.b));
  // Full colour above the threshold: subtracting it would leave next to nothing of a picture that ends at white.
  return c * smoothstep(uThreshold.x - uThreshold.y, uThreshold.x + uThreshold.y + 1e-4, level);
}
vec4 karis(vec3 sum) {
  vec3 mean = sum * 0.25;
  return vec4(mean, 1.0) / (1.0 + dot(mean, vec3(0.2126, 0.7152, 0.0722)));
}
void main() {
  // Split the center weight equally between the normalized Karis estimate
  // and the bilinear footprint. The latter preserves energy across subpixel motion.
  vec2 x = vec2(uTexel.x, 0.0);
  vec2 y = vec2(0.0, uTexel.y);
  vec3 center = bright(vUv);
  vec3 left = bright(vUv - x), right = bright(vUv + x);
  vec3 top = bright(vUv - y), bottom = bright(vUv + y);
  vec4 total = karis(center + left + top + bright(vUv - x - y))
             + karis(center + right + top + bright(vUv + x - y))
             + karis(center + left + bottom + bright(vUv - x + y))
             + karis(center + right + bottom + bright(vUv + x + y));
  vec4 d = vec4(uTexel, -uTexel) * 0.5;
  vec3 inner = bright(vUv + d.xy) + bright(vUv + d.zy) + bright(vUv + d.xw) + bright(vUv + d.zw);
  total += 4.0 * karis(inner);
  finalColor = vec4(mix(total.rgb / total.a, inner * 0.25, 0.5), 1.0);
}`;

export const BLOOM_PREFILTER = `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 vUv;
uniform sampler2D uTexture;
layout(std140) uniform passValues {
  vec2 uTexel;
  vec2 uThreshold; // threshold, knee
  float uInputMode; // 0: LDR (clamp 8), 1: premultiplied sRGB -> linear (clamp 64), 2: linear HDR (clamp 64)
};
out vec4 finalColor;
${BLOOM_PREFILTER_BODY}`;

export const BLOOM_DOWN_BODY = `void main() {
  vec2 x = vec2(2.0 * uTexel.x, 0.0);
  vec2 y = vec2(0.0, 2.0 * uTexel.y);
  vec4 d = vec4(uTexel, -uTexel);
  vec4 inner = texture(uTexture, vUv + d.xy) + texture(uTexture, vUv + d.zy)
             + texture(uTexture, vUv + d.xw) + texture(uTexture, vUv + d.zw);
  vec4 edges = texture(uTexture, vUv - x) + texture(uTexture, vUv + x)
             + texture(uTexture, vUv - y) + texture(uTexture, vUv + y);
  vec4 corners = texture(uTexture, vUv - x - y) + texture(uTexture, vUv + x - y)
               + texture(uTexture, vUv - x + y) + texture(uTexture, vUv + x + y);
  finalColor = (texture(uTexture, vUv) + inner) * 0.125 + edges * 0.0625 + corners * 0.03125;
}`;

export const BLOOM_DOWN = `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 vUv;
uniform sampler2D uTexture;
layout(std140) uniform passValues {
  vec2 uTexel;
};
out vec4 finalColor;
${BLOOM_DOWN_BODY}`;

export const BLOOM_UP_BODY = `void main() {
  vec2 o = uTexel;
  vec4 c = texture(uTexture, vUv) * 4.0;
  c += (texture(uTexture, vUv + vec2(o.x, 0.0)) + texture(uTexture, vUv - vec2(o.x, 0.0)) +
        texture(uTexture, vUv + vec2(0.0, o.y)) + texture(uTexture, vUv - vec2(0.0, o.y))) * 2.0;
  c += texture(uTexture, vUv + o) + texture(uTexture, vUv - o) +
       texture(uTexture, vUv + vec2(o.x, -o.y)) + texture(uTexture, vUv + vec2(-o.x, o.y));
  finalColor = c / 16.0 * uGain;
}`;

export const BLOOM_UP = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uTexture;
layout(std140) uniform passValues {
  vec2 uTexel;
  float uGain;
};
out vec4 finalColor;
${BLOOM_UP_BODY}`;
