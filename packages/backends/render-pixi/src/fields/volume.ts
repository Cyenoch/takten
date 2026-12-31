import { NodeMaterial, type Node } from "three/webgpu";
import {
  cameraProjectionMatrixInverse,
  float,
  getViewPosition,
  interleavedGradientNoise,
  positionLocal,
  screenCoordinate,
  screenUV,
  texture,
  texture3D,
  uniform,
  vec4,
  wgslFn,
} from "three/tsl";
import { fallbackDepthTexture } from "../three/depth";
import { surfaceSettings } from "../three/programs";
import type { VolumeProgram } from "./volumeView";

// The segment starts on the current pixel's near plane and ends at the opaque depth.
// Clip in segment coordinates to handle perspective and orthographic views alike.
const march = `fn volumeRay(
  grid: texture_3d<f32>, gridSampler: sampler, start: vec3f, solid: vec3f,
  extent: vec3f, coeff: vec4f, fire: vec3f, smoke: vec3f,
  ambient: vec3f, sun: vec3f, toSun: vec3f, g: f32, jitter: f32
) -> vec4f {
  let ray = solid - start;
  var enter = 0.0;
  var leave = 1.0;
  for (var axis = 0u; axis < 3u; axis++) {
    let offset = -start[axis];
    let delta = ray[axis];
    if (abs(delta) < 1e-7) {
      if (offset > 0.0 || offset + extent[axis] < 0.0) { return vec4f(0.0); }
    } else {
      let a = offset / delta;
      let b = (offset + extent[axis]) / delta;
      enter = max(enter, min(a,b));
      leave = min(leave, max(a,b));
    }
  }
  if (leave <= enter) { return vec4f(0.0); }
  let step = ray * ((leave - enter) / coeff.w);
  let distance = length(step);
  if (distance == 0.0) { return vec4f(0.0); }
  let cosine = clamp(dot(step / distance, toSun), -1.0, 1.0);
  let phase = (1.0 - g*g) / (12.56637061436 * pow(1.0 + g*g - 2.0*g*cosine, 1.5));
  let scatter = smoke * (ambient + sun * phase) * coeff.z;
  let stride = step / extent;
  var location = (start + ray * enter + step * jitter) / extent;
  var rgb = vec3f(0.0);
  var transmission = 1.0;
  for (var i = 0u; i < u32(coeff.w); i++) {
    let cell = textureSampleLevel(grid, gridSampler, location, 0.0);
    let sigma = max(0.0, cell.b * coeff.y);
    let tau = sigma * distance;
    let attenuation = exp(-tau);
    // Integrate a constant source over this step. Avoid cancellation near zero.
    let integral = select((1.0 - attenuation) / max(sigma, 1e-20),
      distance * (1.0 - 0.5 * tau + tau * tau / 6.0), tau < 1e-3);
    let source = fire * cell.g * cell.g * coeff.x + scatter * sigma;
    rgb += transmission * source * integral;
    transmission *= attenuation;
    location += stride;
  }
  return vec4f(min(rgb, vec3f(65504.0)), 1.0 - transmission);
}`;

export const volumeGPU: VolumeProgram = (resource, inputs) => {
  const material = new NodeMaterial();
  material.setValues({ ...surfaceSettings, depthTest: false });
  const grid = texture3D(resource);
  const depth = texture(fallbackDepthTexture(material), screenUV);
  // WebGPU spatial cameras use reversed depth.
  const near = getViewPosition(screenUV, float(1), cameraProjectionMatrixInverse);
  const solid = getViewPosition(screenUV, depth, cameraProjectionMatrixInverse);
  const viewToVolume = uniform(inputs.viewToVolume);
  material.vertexNode = vec4(positionLocal.xy, 0, 1);
  material.fragmentNode = wgslFn<Record<string, Node>>(march)({
    grid,
    gridSampler: grid,
    start: viewToVolume.mul(vec4(near, 1)).xyz,
    solid: viewToVolume.mul(vec4(solid, 1)).xyz,
    extent: uniform(inputs.extent),
    coeff: uniform(inputs.coeff),
    fire: uniform(inputs.fire),
    smoke: uniform(inputs.smoke),
    ambient: uniform(inputs.ambient),
    sun: uniform(inputs.sun),
    toSun: uniform(inputs.toSun),
    g: uniform(inputs.anisotropy),
    jitter: interleavedGradientNoise(screenCoordinate.xy),
  });
  return {
    material,
    bind(capture) {
      depth.value = capture;
    },
  };
};
