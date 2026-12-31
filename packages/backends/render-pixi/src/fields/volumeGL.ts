import { ShaderMaterial, type DepthTexture, type Matrix4 } from "three";
import { spatialDepthGLSL } from "../three/depth";
import { surfaceSettings } from "../three/programs";
import type { VolumeProgram } from "./volumeView";

const fragmentShader = `precision highp float;
precision highp sampler3D;
${spatialDepthGLSL}
uniform highp sampler2D opaqueDepth;
uniform highp sampler3D grid;
uniform mat4 inverseProjection;
uniform mat4 viewToVolume;
uniform vec3 extent, fire, smoke, ambient, sun, toSun;
uniform vec4 coeff;
uniform float g;

vec3 unproject(vec2 ndc, float depth) {
  vec4 p = inverseProjection * vec4(ndc, tkDepthNdc(depth), 1.0);
  return (viewToVolume * vec4(p.xyz / p.w, 1.0)).xyz;
}

void main() {
  vec2 pixel = gl_FragCoord.xy;
  vec2 size = vec2(textureSize(opaqueDepth, 0));
  vec2 ndc = 2.0 * pixel / size - 1.0;
  vec3 start = unproject(ndc, 1.0 - tkDepthClear);
  vec3 solid = unproject(ndc, texelFetch(opaqueDepth, ivec2(pixel), 0).r);
  vec3 ray = solid - start;
  float enter = 0.0, leave = 1.0;
  for (int axis = 0; axis < 3; axis++) {
    float offset = -start[axis];
    float delta = ray[axis];
    if (abs(delta) < 1e-7) {
      if (offset > 0.0 || offset + extent[axis] < 0.0) discard;
    } else {
      float a = offset / delta;
      float b = (offset + extent[axis]) / delta;
      enter = max(enter, min(a, b));
      leave = min(leave, max(a, b));
    }
  }
  if (leave <= enter) discard;
  vec3 stepRay = ray * ((leave - enter) / coeff.w);
  float ds = length(stepRay);
  if (ds == 0.0) discard;
  float cosine = clamp(dot(stepRay / ds, toSun), -1.0, 1.0);
  float phase = (1.0 - g*g) / (12.56637061436 * pow(1.0 + g*g - 2.0*g*cosine, 1.5));
  vec3 scatter = smoke * (ambient + sun * phase) * coeff.z;
  // IGN uses the top-left pixel center on both backends.
  vec2 screen = vec2(pixel.x, size.y - pixel.y);
  float jitter = fract(52.9829189 * fract(dot(screen, vec2(0.06711056, 0.00583715))));
  vec3 stride = stepRay / extent;
  vec3 location = (start + ray * enter + stepRay * jitter) / extent;
  vec3 rgb = vec3(0.0);
  float transmission = 1.0;
  for (int i = 0; i < int(coeff.w); i++) {
    vec4 cell = textureLod(grid, location, 0.0);
    float sigma = max(0.0, cell.b * coeff.y);
    float tau = sigma * ds;
    float attenuation = exp(-tau);
    float integral = tau < 1e-3 ? ds * (1.0 - 0.5 * tau + tau * tau / 6.0)
                                : (1.0 - attenuation) / sigma;
    vec3 source = fire * cell.g * cell.g * coeff.x + scatter * sigma;
    rgb += transmission * source * integral;
    transmission *= attenuation;
    location += stride;
  }
  gl_FragColor = vec4(min(rgb, vec3(65504.0)), 1.0 - transmission);
}`;

export const volumeGL: VolumeProgram = (resource, inputs) => {
  const uniforms = {
    grid: { value: resource },
    opaqueDepth: { value: null as DepthTexture | null },
    viewToVolume: { value: inputs.viewToVolume },
    inverseProjection: { value: null as Matrix4 | null },
    extent: { value: inputs.extent },
    coeff: { value: inputs.coeff },
    fire: { value: inputs.fire },
    smoke: { value: inputs.smoke },
    ambient: { value: inputs.ambient },
    sun: { value: inputs.sun },
    toSun: { value: inputs.toSun },
    g: { value: inputs.anisotropy },
  };
  const material = new ShaderMaterial({
    ...surfaceSettings,
    depthTest: false,
    uniforms,
    vertexShader: "void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }",
    fragmentShader,
  });
  return {
    material,
    bind(depth, camera) {
      uniforms.opaqueDepth.value = depth;
      uniforms.inverseProjection.value = camera.projectionMatrixInverse;
    },
  };
};
