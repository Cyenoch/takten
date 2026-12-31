import { Matrix3, Vector4, type RenderTarget, type Texture } from "three";
import { scatteringShader, skyInputs } from "./skyScattering";

export const passInputs = {
  ...skyInputs,
  harmonics: ["sky"],
  harmonics8: ["sky"],
} as const;

export type EnvironmentPass = keyof typeof passInputs;

export class EnvironmentUniforms {
  readonly coeff = new Vector4();
  readonly solar = new Vector4();
  readonly air = new Vector4();
  readonly rays = new Matrix3();
  trans?: Texture;
  multi?: Texture;
  sky?: Texture;
}

export interface EnvironmentPipeline {
  readonly uniforms: EnvironmentUniforms;
  draw(pass: EnvironmentPass, target: RenderTarget, slice?: number): void;
  dispose(): void;
}

/**
 * Project one equirectangular panorama to nine cosine-convolved L2 coefficients.
 * The y,z,x order matches SphericalHarmonics3. Fold 4π, the two basis factors and
 * the cosine kernel into the projection, as in the offline probe baker. Divide by
 * 2π so even the largest coefficient of a bright constant image fits in fp16.
 */
export function environmentShader(pass: EnvironmentPass, language: "glsl" | "wgsl") {
  if (pass !== "harmonics" && pass !== "harmonics8") return scatteringShader(pass, language);
  const gl = language === "glsl";
  const scalar = gl ? "float" : "let";
  const vec2 = gl ? "vec2" : "vec2f";
  const vec3 = gl ? "vec3" : "vec3f";
  const vec4 = gl ? "vec4" : "vec4f";
  const body = `
  ${gl ? "int k = int" : "let k = i32"}(uv.x * 9.0);
  ${gl ? "vec3 sum" : "var sum"} = ${vec3}(0.0);
  // Equal-area bands give each sample the same solid angle, including near the poles.
  for (${gl ? "int" : "var"} i = 0; i < 32; i++) {
    ${scalar} y = (${gl ? "float" : "f32"}(i) + 0.5) / 16.0 - 1.0;
    ${scalar} radius = sqrt(1.0 - y * y);
    ${scalar} v = asin(y) * 0.318309886 + 0.5;
    for (${gl ? "int" : "var"} j = 0; j < 64; j++) {
      ${scalar} u = (${gl ? "float" : "f32"}(j) + 0.5) / 64.0;
      ${scalar} phi = (u - 0.5) * 6.283185307;
      ${scalar} x = radius * cos(phi);
      ${scalar} z = radius * sin(phi);
      ${gl ? "float basis" : "var basis"} = 0.5;
      if (k == 1) { basis = y; }
      if (k == 2) { basis = z; }
      if (k == 3) { basis = x; }
      if (k == 4) { basis = 1.875 * x * y; }
      if (k == 5) { basis = 1.875 * y * z; }
      if (k == 6) { basis = 0.15625 * (3.0 * z * z - 1.0); }
      if (k == 7) { basis = 1.875 * x * z; }
      if (k == 8) { basis = 0.46875 * (x * x - y * y); }
      sum += ${gl ? "textureLod(sky, " : "textureSampleLevel(sky, skySampler, "}${vec2}(u, v), 0.0).rgb * basis;
    }
  }
  sum *= 1.0 / 2048.0;
  ${pass === "harmonics8" ? `sum = (sum * 127.0 + ${vec3}(128.0)) / 255.0;` : ""}
  return ${vec4}(sum, 1.0);`;
  if (gl)
    return `precision highp float;
precision highp int;
uniform highp sampler2D sky;
varying vec2 vUv;
vec4 tkProject(vec2 uv) {${body}
}
void main() { gl_FragColor = tkProject(vUv); }`;
  return `fn tkProject(uv:vec2f, sky:texture_2d<f32>, skySampler:sampler) -> vec4f {${body}
}`;
}
