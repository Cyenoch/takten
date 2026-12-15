import {
  hasArrayUniforms,
  MAX_SHADER_PARAMS,
  shaderParamSize,
  uniformSlots,
  type GlobalShaderParamsDef,
  type ScalarUniformType,
  type ShaderDef,
} from "@takten/render";

import { globalParamUniformName } from "./globalUbo";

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

/** Maximum packed floats supported by `ShadedSpritePipe` (`16` vec4 slots = 64 floats). */
export const MAX_BATCHED_SHADER_PARAMS = 64;

/** Number of `vec4` entries in the packed parameter uniform array (at least 4 so WGSL always gets an array). */
export function paramVectorCount(def?: Pick<ShaderDef, "uniforms">): number {
  if (!def) return MAX_SHADER_PARAMS / 4;
  return Math.max(MAX_SHADER_PARAMS / 4, Math.ceil(shaderParamSize(def) / 4));
}

/**
 * Distinct UBO/uniform field name per `vec4` array length so Pixi's `UniformGroup` signature
 * (which hashes field names and types, ignoring `size`) never collides across short and long shaders.
 */
export function paramUniformName(def?: Pick<ShaderDef, "uniforms">): string {
  return `uParams_${paramVectorCount(def)}`;
}

/** True when a sprite shader fits in `ShadedSprite`'s per-instance `aParams0..3` vertex attributes. */
export function usesParamAttributes(def: Pick<ShaderDef, "uniforms">): boolean {
  return !hasArrayUniforms(def) && shaderParamSize(def) <= MAX_SHADER_PARAMS;
}

/** True when a sprite shader can be batched by `ShadedSpritePipe` (attribute fast path or UBO/storage buffer). */
export function isBatchedSpriteShader(def: Pick<ShaderDef, "uniforms">): boolean {
  return shaderParamSize(def) <= MAX_BATCHED_SHADER_PARAMS;
}

/**
 * GLSL accessors for a custom shader's uniforms backed by `vec4` parameter arrays.
 *
 * - `inline = true` (`ShadedSprite` fast path): reads `flat in vec4 uParams[N]`.
 * - `instancedVectors > 0` (`ShadedSprite` large/array path): reads `uInstanceParams[vInstanceIndex * N + ...]`.
 * - Otherwise (`MeshNode` / `PostRenderer`): reads `uParams_N` inside the `std140` UBO block.
 */
export function declareCustomParams(
  def: ShaderDef,
  inline = false,
  instancedVectors?: number,
): string {
  const slots = uniformSlots(def.uniforms, def.name);
  const paramName =
    instancedVectors !== undefined ? "uInstanceParams" : inline ? "uParams" : paramUniformName(def);
  const scalarVec = (vecIndex: number) =>
    instancedVectors !== undefined
      ? `vInstanceIndex * ${instancedVectors} + ${vecIndex}`
      : `${vecIndex}`;
  const lines: string[] = [];
  const arrayInits: string[] = [];

  for (const slot of slots) {
    if (!slot.isArray) {
      const at = (i: number) =>
        `${paramName}[${scalarVec((slot.offset + i) >> 2)}][${(slot.offset + i) & 3}]`;
      const value = Array.from({ length: slot.size }, (_, i) => at(i)).join(", ");
      lines.push(`#define ${slot.name} ${slot.elementType}(${value})`);
      continue;
    }
    const glslType = GLSL_TYPE[slot.elementType];
    const elemSize = ELEM_SIZE[slot.elementType];
    lines.push(`${glslType} ${slot.name}[${slot.length}];`);
    const comp = (k: number) => {
      const idx = k === 0 ? "_tb" : `(_tb + ${k})`;
      const vec = instancedVectors !== undefined ? `_tp + ((${idx}) >> 2)` : `(${idx}) >> 2`;
      return `${paramName}[${vec}][(${idx}) & 3]`;
    };
    const expr =
      elemSize === 1
        ? comp(0)
        : `${glslType}(${Array.from({ length: elemSize }, (_, k) => comp(k)).join(", ")})`;
    arrayInits.push(
      `  for (int _ti = 0; _ti < ${slot.length}; _ti++) { int _tb = ${slot.offset} + _ti * ${elemSize}; ${slot.name}[_ti] = ${expr}; }`,
    );
  }

  if (arrayInits.length > 0) {
    const baseDecl =
      instancedVectors !== undefined ? `  int _tp = vInstanceIndex * ${instancedVectors};\n` : "";
    lines.push(`void _taktenInitParams() {\n${baseDecl}${arrayInits.join("\n")}\n}`);
  }
  return lines.join("\n");
}

/** True when `globals` declares any array field requiring `_taktenInitGlobals()`. */
export function hasGlobalArrayUniforms(globals?: GlobalShaderParamsDef): boolean {
  if (!globals) return false;
  for (const slot of globals.layout.slots) {
    if (slot.isArray) return true;
  }
  return false;
}

/**
 * GLSL `std140` uniform block and accessors for a shader's shared `GlobalShaderParamsDef`.
 * Every field reads from `taktenGlobals.uGlobalParams_N` at its exact 16-byte-aligned `std140` offset.
 */
export function declareGlobalParams(globals?: GlobalShaderParamsDef): string {
  if (!globals) return "";
  const fieldName = globalParamUniformName(globals);
  const lines: string[] = [
    `layout(std140) uniform taktenGlobals {\n  vec4 ${fieldName}[${globals.layout.vectorCount}];\n};`,
  ];
  const arrayInits: string[] = [];

  for (const slot of globals.layout.slots) {
    const vecBase = slot.floatOffset >> 2;
    if (!slot.isArray) {
      const laneBase = slot.floatOffset & 3;
      const elemSize = ELEM_SIZE[slot.elementType];
      const args = Array.from(
        { length: elemSize },
        (_, i) => `${fieldName}[${vecBase}][${laneBase + i}]`,
      ).join(", ");
      lines.push(`#define ${slot.name} ${slot.elementType}(${args})`);
      continue;
    }
    const glslType = GLSL_TYPE[slot.elementType];
    const elemSize = ELEM_SIZE[slot.elementType];
    lines.push(`${glslType} ${slot.name}[${slot.length}];`);
    const expr =
      elemSize === 1
        ? `${fieldName}[${vecBase} + _gi].x`
        : `${glslType}(${Array.from(
            { length: elemSize },
            (_, k) => `${fieldName}[${vecBase} + _gi][${k}]`,
          ).join(", ")})`;
    arrayInits.push(
      `  for (int _gi = 0; _gi < ${slot.length}; _gi++) { ${slot.name}[_gi] = ${expr}; }`,
    );
  }

  if (arrayInits.length > 0) {
    lines.push(`void _taktenInitGlobals() {\n${arrayInits.join("\n")}\n}`);
  }
  return lines.join("\n");
}
