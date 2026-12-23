// @spatial opaque
// @uniform collapse: f32
// @uniform energy: f32

fn effect(uv: vec2<f32>) -> vec4<f32> {
  let radial = vec2<f32>(viewNormal.x, -viewNormal.y);
  let r = length(radial);
  let ring = 1.0 - smoothstep(0.01, 0.12, abs(r - 0.91));
  let falloff = 1.0 - smoothstep(0.38, 1.0, r);
  let weight = mix(ring, falloff, collapse) * energy;
  let scale = vec2<f32>(uSize.y / uSize.x, 1.0);
  let twist = vec2<f32>(-radial.y, radial.x) * collapse * 0.05;
  let scene = source(screenUv + (twist - radial * 0.1) * scale * weight);
  let glow = mix(vec3<f32>(0.21, 0.94, 1.0), vec3<f32>(0.58, 0.26, 1.0), collapse);
  let horizon = collapse * (1.0 - smoothstep(0.01, 0.12, abs(r - 0.46)));
  let color = scene.rgb * (1.0 - collapse * falloff * 0.93) + glow * (ring * 0.65 + horizon);
  return vec4<f32>(color * weight, weight);
}
