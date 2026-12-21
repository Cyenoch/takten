import {
  BlendMode,
  hasArrayUniforms,
  uniformSlots,
  type ScalarUniformType,
  type ShaderDef,
} from "@takten/render";

import {
  SHADER_FLAG_ADDITIVE,
  SHADER_FLAG_BLEND_MULTIPLY,
  SHADER_FLAG_BLEND_SCREEN,
  SHADER_FLAG_CUSTOM_GLSL,
} from "./batch";

const GLSL_TYPE: Record<ScalarUniformType, "float" | "vec2" | "vec3" | "vec4"> = {
  float: "float",
  vec2: "vec2",
  vec3: "vec3",
  vec4: "vec4",
};

const ELEM_SIZE: Record<ScalarUniformType, number> = {
  float: 1,
  vec2: 2,
  vec3: 3,
  vec4: 4,
};

const WRAP_GLSL = `
vec2 _taktenWrapped(vec2 p) {
  vec2 uv = mix(p, fract(p), vec2(equal(uWrap.xy, vec2(1.0))));
  vec2 mirrored = 1.0 - abs(p - 2.0 * floor(p * 0.5) - 1.0);
  return mix(uv, mirrored, vec2(equal(uWrap.xy, vec2(2.0))));
}`;

function declareCustomParamsGlsl(def: ShaderDef): string {
  const slots = uniformSlots(def.uniforms, def.name);
  const lines: string[] = [];
  const arrayInits: string[] = [];

  for (const slot of slots) {
    if (!slot.isArray) {
      const at = (i: number) => `uParams[${(slot.offset + i) >> 2}][${(slot.offset + i) & 3}]`;
      const value = Array.from({ length: slot.size }, (_, i) => at(i)).join(", ");
      lines.push(`#define ${slot.name} ${slot.elementType}(${value})`);
      continue;
    }
    const glslType = GLSL_TYPE[slot.elementType];
    const elemSize = ELEM_SIZE[slot.elementType];
    lines.push(`${glslType} ${slot.name}[${slot.length}];`);
    if (elemSize === 4 && (slot.offset & 3) === 0) {
      const baseVec = slot.offset >> 2;
      arrayInits.push(
        `  for (int _ti = 0; _ti < ${slot.length}; _ti++) { ${slot.name}[_ti] = uParams[${baseVec} + _ti]; }`,
      );
    } else {
      const comp = (k: number) => {
        const idx = k === 0 ? "_tb" : `(_tb + ${k})`;
        return `uParams[(${idx}) >> 2][(${idx}) & 3]`;
      };
      const expr =
        elemSize === 1
          ? comp(0)
          : `${glslType}(${Array.from({ length: elemSize }, (_, k) => comp(k)).join(", ")})`;
      arrayInits.push(
        `  for (int _ti = 0; _ti < ${slot.length}; _ti++) { int _tb = ${slot.offset} + _ti * ${elemSize}; ${slot.name}[_ti] = ${expr}; }`,
      );
    }
  }

  if (arrayInits.length > 0) {
    lines.push(`void _taktenInitParams() {\n${arrayInits.join("\n")}\n}`);
  }
  return lines.join("\n");
}

/** Maps a Takten `BlendMode` to `libtakten_native` custom GLSL shader flags. */
export function customShaderFlagsForBlend(blend: number): number {
  switch (blend) {
    case BlendMode.Add:
      return SHADER_FLAG_CUSTOM_GLSL | SHADER_FLAG_ADDITIVE;
    case BlendMode.Multiply:
      return SHADER_FLAG_CUSTOM_GLSL | SHADER_FLAG_BLEND_MULTIPLY;
    case BlendMode.Screen:
      return SHADER_FLAG_CUSTOM_GLSL | SHADER_FLAG_BLEND_SCREEN;
    default:
      return SHADER_FLAG_CUSTOM_GLSL;
  }
}

/**
 * Wraps a Takten `ShaderDef` (or built-in material pass when `def` is omitted) into a
 * Vulkan-dialect GLSL 450 fragment shader compiled natively by `wgpu` / `naga`.
 *
 * Matches the `@takten/render` contract: `source(uv)`, `map(uv)`, `uSize`, `uTime`,
 * `screenUv`, `custom`, `uFlash`, `uWrap`, `uTrimBounds`, and packed `uParams[64]`.
 */
export function buildCustomFragmentGlsl(def?: ShaderDef): string {
  const needsInit = def !== undefined && hasArrayUniforms(def);
  const customBlock = def
    ? `${declareCustomParamsGlsl(def)}\n${def.fragment}`
    : "vec4 effect(vec2 uv) { return source(uv); }";

  return `#version 450
layout(location = 0) in vec2 vUv;
layout(location = 1) in vec4 vColor;
layout(location = 2) in vec2 screenUv;
layout(location = 3) in vec4 custom;
layout(location = 0) out vec4 finalColor;

layout(set = 1, binding = 0) uniform texture2D uTexture;
layout(set = 1, binding = 1) uniform sampler uTextureSampler;

layout(set = 2, binding = 0, std140) uniform CustomValues {
  vec4 uTexRect;
  vec4 uTexClamp;
  vec4 uMapRect;
  vec4 uMapClamp;
  vec4 uTrimBounds;
  vec4 uSourceRect;
  vec4 uFlash;
  vec4 uMeta;
  vec4 uWrap;
  vec4 uParams[64];
};

layout(set = 3, binding = 0) uniform texture2D uMap;
layout(set = 3, binding = 1) uniform sampler uMapSampler;

#define uSize uMeta.xy
#define uTime uMeta.z
${WRAP_GLSL}

vec4 source(vec2 p) {
  vec2 mapped = uSourceRect.xy + p * uSourceRect.zw;
  vec2 w = _taktenWrapped(mapped);
  if (uWrap.z > 0.5) {
    w = clamp(w, uTrimBounds.xy, uTrimBounds.zw);
  } else if (any(lessThan(w, uTrimBounds.xy)) || any(greaterThan(w, uTrimBounds.zw))) {
    return vec4(0.0);
  }
  vec2 trimSpan = max(uTrimBounds.zw - uTrimBounds.xy, vec2(1e-6));
  vec2 localUv = (w - uTrimBounds.xy) / trimSpan;
  vec2 uv = uTexRect.xy + localUv * uTexRect.zw;
  return texture(sampler2D(uTexture, uTextureSampler), clamp(uv, uTexClamp.xy, uTexClamp.zw));
}

vec4 map(vec2 uv) {
  vec2 at = uMapRect.xy + uv * uMapRect.zw;
  return texture(sampler2D(uMap, uMapSampler), clamp(at, uMapClamp.xy, uMapClamp.zw));
}

${customBlock}

void main() {
  ${needsInit ? "_taktenInitParams();\n  " : ""}vec4 c = effect(vUv) * vColor;
  c.rgb = mix(c.rgb, uFlash.rgb * c.a, uFlash.a);
  finalColor = c;
}
`;
}
