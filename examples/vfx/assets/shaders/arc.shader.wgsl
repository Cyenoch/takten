// @material
fn arcNoise(x: f32, t: f32) -> f32 {
  let cell = floor(x);
  return mix(sin(cell * 47.0 + t), sin((cell + 1.0) * 47.0 + t), fract(x));
}

fn effect(uv: vec2<f32>) -> vec4<f32> {
  let t = floor(uTime * 18.0) * 1.7;
  let bend = arcNoise(uv.x * 9.0, t) * 0.24 + arcNoise(uv.x * 34.0, t + 0.5) * 0.074;
  let d = abs(uv.y - 0.5 - bend * sin(uv.x * 3.14159));
  let halo = 1.0 - smoothstep(0.0, 0.19, d);
  let core = 1.0 - smoothstep(0.01, 0.044, d);
  return vec4<f32>(vec3<f32>(0.12, 0.45, 1.0) * halo + vec3<f32>(0.82, 1.0, 1.0) * core, saturate(halo * 0.65 + core));
}
