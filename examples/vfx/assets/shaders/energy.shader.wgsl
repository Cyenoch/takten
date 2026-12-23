// @material
// @uniform intensity: f32
// @uniform progress: f32
// @uniform flow: f32

// Use the same local UVs on a sprite, a particle, a strip or a moving surface.
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let p = fract(uv) - vec2<f32>(0.5);
  let radius = length(p);
  let angle = atan2(p.y, select(p.x, 0.00001, abs(p.x) < 0.00001));
  let phase = angle * 3.0 - (uTime + progress) * 4.0;
  let offset = vec2<f32>(sin(phase), cos(phase)) * radius * flow;
  let texel = map(fract(uv + offset));
  let gradient = mix(vec3<f32>(1.0), vec3<f32>(0.2, 0.8, 1.0), saturate(radius * flow));
  let dissolve = smoothstep(0.0, 0.15, 1.0 - progress - flow * radius);
  let energy = intensity * (1.0 - saturate(progress)) * dissolve;
  return vec4<f32>(texel.rgb * gradient * energy, texel.a * saturate(energy));
}
