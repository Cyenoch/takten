import { hasArrayUniforms, uniformSlots, type ShaderDef } from "@takten/render";
import { Matrix } from "pixi.js";

import { hasGlobalArrayUniforms, usesParamAttributes } from "./customUniforms";
import type { InstanceLayout } from "./instances";
import { customCode } from "./meshNode";
import { programs, type Programs } from "./programs";

/** Shaders of `ShadedSprite`: what `meshNode.ts` reads from uniforms comes with every sprite here. */

/** 16 KB `std140` UBO capacity in `vec4` entries, guaranteed across all WebGL2 devices. */
export const UBO_INSTANCE_VECTORS = 1024;

/** How many `vec4`s of parameters a shader reads. */
export function paramVectors({ uniforms }: ShaderDef): number {
  const last = uniformSlots(uniforms).at(-1);
  return last ? Math.ceil((last.offset + last.size) / 4) : 0;
}

const each = (count: number, line: (i: number) => string): string =>
  Array.from({ length: count }, (_, i) => line(i)).join("\n");

/** What `ShadedSprites` writes into the per-instance vertex buffer for every sprite, in this order. */
export const shadedLayout = (def: ShaderDef): InstanceLayout => ({
  aMatrix: 4,
  aMove: 2,
  aSize: 2,
  aColor: "unorm8x4",
  aFlash: "unorm8x4",
  aUvMatrix: 4,
  aUvMove: 2,
  aUvLimits: 4,
  aTrimUv: 4,
  aTrimBounds: 4,
  aTime: 1,
  ...(usesParamAttributes(def)
    ? Object.fromEntries(
        Array.from({ length: paramVectors(def) }, (_, i) => [`aParams${i}`, 4 as const]),
      )
    : {}),
});

export const shadedUniforms = () => ({
  uMapMatrix: { value: new Matrix(), type: "mat3x3<f32>" as const },
  uMapClamp: { value: new Float32Array(4), type: "vec4<f32>" as const },
});

export const shadedBaseUniforms = () => ({
  uBaseInstance: { value: 0, type: "i32" as const },
});

export const shadedInstanceParamsUniforms = () => ({
  uInstanceParams: {
    value: new Float32Array(UBO_INSTANCE_VECTORS * 4),
    type: "vec4<f32>" as const,
    size: UBO_INSTANCE_VECTORS,
  },
});

const vertex = (def: ShaderDef): string => {
  const attrMode = usesParamAttributes(def);
  const params = attrMode ? paramVectors(def) : 0;
  return `#version 300 es
in vec2 aPosition;
in vec4 aMatrix;
in vec2 aMove;
in vec2 aSize;
in vec4 aColor;
in vec4 aFlash;
in vec4 aUvMatrix;
in vec2 aUvMove;
in vec4 aUvLimits;
in vec4 aTrimUv;
in vec4 aTrimBounds;
in float aTime;
${attrMode ? each(params, (i) => `in vec4 aParams${i};`) : "uniform int uBaseInstance;"}
uniform mat3 uProjectionMatrix;
uniform mat3 uWorldTransformMatrix;
uniform vec4 uWorldColorAlpha;
out vec2 vUv;
out vec2 screenUv;
flat out vec2 uSize;
flat out float uTime;
flat out vec4 vColor;
flat out vec4 vFlash;
flat out vec4 vUvMatrix;
flat out vec2 vUvMove;
flat out vec4 vUvLimits;
flat out vec4 vTrimBounds;
${attrMode ? (params > 0 ? `flat out vec4 uParams[${params}];` : "") : "flat out int vInstanceIndex;"}
void main() {
  vUv = aPosition * aTrimUv.zw + aTrimUv.xy;
  uSize = aSize;
  uTime = aTime;
  vColor = vec4(aColor.rgb * aColor.a, aColor.a) * uWorldColorAlpha;
  vFlash = aFlash;
  vUvMatrix = aUvMatrix;
  vUvMove = aUvMove;
  vUvLimits = aUvLimits;
  vTrimBounds = aTrimBounds;
${attrMode ? each(params, (i) => `  uParams[${i}] = aParams${i};`) : "  vInstanceIndex = uBaseInstance + gl_InstanceID;"}
  vec2 p = mat2(aMatrix.xy, aMatrix.zw) * aPosition + aMove;
  p = (uProjectionMatrix * uWorldTransformMatrix * vec3(p, 1.0)).xy;
  screenUv = vec2(p.x, p.y * sign(uProjectionMatrix[1][1])) * 0.5 + 0.5;
  gl_Position = vec4(p, 0.0, 1.0);
}`;
};

export const shadedFragment = (def: ShaderDef): string => {
  const attrMode = usesParamAttributes(def);
  const params = paramVectors(def);
  const paramDecl = attrMode
    ? params > 0
      ? `flat in vec4 uParams[${params}];`
      : ""
    : `flat in int vInstanceIndex;\nlayout(std140) uniform shadedInstanceParams {\n  vec4 uInstanceParams[${UBO_INSTANCE_VECTORS}];\n};`;
  const initCall = `${hasGlobalArrayUniforms(def.globals) ? "_taktenInitGlobals();\n  " : ""}${!attrMode && hasArrayUniforms(def) ? "_taktenInitParams();\n  " : ""}`;
  return `#version 300 es
precision highp float;
in vec2 vUv;
flat in vec4 vColor;
flat in vec4 vFlash;
flat in vec4 vUvMatrix;
flat in vec2 vUvMove;
flat in vec4 vUvLimits;
flat in vec4 vTrimBounds;
uniform sampler2D uTexture;
layout(std140) uniform shadedValues {
  mat3 uMapMatrix;
  vec4 uMapClamp;
};
out vec4 finalColor;
vec4 source(vec2 p) {
  if (any(lessThan(p, vTrimBounds.xy)) || any(greaterThan(p, vTrimBounds.zw))) {
    return vec4(0.0);
  }
  vec2 uv = mat2(vUvMatrix.xy, vUvMatrix.zw) * p + vUvMove;
  return texture(uTexture, clamp(uv, vUvLimits.xy, vUvLimits.zw));
}
const vec4 custom = vec4(0.0);
flat in vec2 uSize;
flat in float uTime;
${paramDecl}
${customCode(def, attrMode, attrMode ? undefined : params)}
void main() {
  ${initCall}finalColor = effect(vUv) * vColor;
  finalColor.rgb = mix(finalColor.rgb, vFlash.rgb * finalColor.a, vFlash.a);
}`;
};

export const shadedPrograms = (def: ShaderDef): Programs =>
  programs(`sprites-${def.name}`, { vertex: vertex(def), fragment: shadedFragment(def) }, (code) =>
    code.shadedWgsl(def, paramVectors(def), shadedUniforms()),
  );
