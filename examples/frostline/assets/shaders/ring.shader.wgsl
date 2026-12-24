// @spatial opaque
// @uniform closing: f32
// @uniform danger: f32
// @uniform circumference: f32

fn effect(uv: vec2<f32>) -> vec4<f32> {
  let t = uTime * (1.0 + closing * 0.65);
  let x = uv.x * circumference;
  let y = uv.y * 224.0;
  let lift = y * 0.54 - t * 2.3;
  let diagonal = abs(sin(x + lift) * sin(x - lift));
  let lattice = 1.0 - smoothstep(0.0, 0.085, diagonal);
  let wave = sin(x * 2.0 + sin(x * 4.0 + lift * 0.4) + t);
  let scan = smoothstep(0.91, 1.0, sin(lift * 2.4 + wave * 0.5));
  let grazing = 1.0 - abs(dot(viewNormal, viewDirection));
  let core = exp(-depthGap * 8.0);
  let bloom = 1.0 - smoothstep(0.0, 1.4, depthGap);
  let seam = (core * 1.8 + bloom * 0.52) * (0.94 + 0.06 * wave);
  let fade = 1.0 - smoothstep(0.45, 1.0, uv.y);
  let intensity = 0.16 + 0.07 * wave + 0.13 * lattice + 0.12 * scan + 0.16 * grazing * grazing;
  let alpha = min(0.95, intensity + 0.08 * danger + 0.1 * closing + seam) * fade;
  let violet = mix(vec3<f32>(0.28, 0.08, 0.89), vec3<f32>(0.92, 0.09, 0.43), danger);
  let ice = mix(vec3<f32>(0.12, 0.88, 1.0), vec3<f32>(1.0, 0.62, 0.21), closing);
  let color = mix(violet, ice, 0.3 + 0.25 * wave + 0.32 * lattice) + seam * (ice + vec3<f32>(0.6));
  return vec4<f32>(color * alpha, alpha);
}
