// @spatial opaque
// @uniform span: f32

// The relief map covers the whole valley. Keep the smaller facets locked
// to the ground as the camera turns. Only a few catch the light.
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let ground = (uv - vec2<f32>(0.5)) * span;
  let grain = ground * 16.0;
  let cell = floor(grain);
  let seed = fract(cell.xyx * vec3<f32>(0.1031, 0.103, 0.0973));
  let h = seed + vec3<f32>(dot(seed, seed.yzx + vec3<f32>(33.33)));
  let random = fract((h.x + h.y) * h.z);
  let p = abs(fract(grain) - vec2<f32>(0.5));
  let facet = 1.0 - smoothstep(0.25, 0.5, max(p.x, p.y));
  let shine = smoothstep(0.935, 1.0, random);
  let light = mix(vec3<f32>(0.036, 0.081, 0.15), vec3<f32>(0.81, 0.91, 1.0), shine);
  let opacity = facet * (0.085 * (1.0 - random) + 0.19 * shine);
  return vec4<f32>(light * opacity, opacity);
}
