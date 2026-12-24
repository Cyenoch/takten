// @spatial opaque
// @uniform closing: f32
// @uniform danger: f32
// @uniform circumference: f32

fn effect(uv: vec2<f32>) -> vec4<f32> {
  let t = uTime * (1.0 + closing * 0.75);
  let x = uv.x * circumference;
  let y = uv.y * 224.0;
  let lift = y * 0.52 - t * 2.4;
  let diagonal = abs(sin(x * 0.75 + lift) * sin(x * 0.75 - lift));
  let lattice = 1.0 - smoothstep(0.0, 0.11, diagonal);
  let col = 0.5 + 0.5 * sin(x * 0.35 + t * 0.8);
  let col2 = col * col;
  let columns = col2 * col2;
  let wave = sin(x * 1.6 + sin(x * 3.2 + lift * 0.35) + t * 1.15);
  let scan = smoothstep(0.84, 1.0, sin(lift * 2.2 + wave * 0.6));
  let grazing = clamp(1.0 - abs(dot(viewNormal, viewDirection)), 0.0, 1.0);
  let fresnel = grazing * sqrt(grazing);
  // Crisp Apex-style contact seam wherever the 3D cylinder intersects terrain, stations, rocks, and trees
  let core = exp(-depthGap * 6.0);
  let rimBand = 1.0 - smoothstep(0.0, 2.3, depthGap);
  let halo = 1.0 - smoothstep(0.0, 5.2, depthGap);
  let seam = (core * 2.2 + rimBand * 0.85 + halo * 0.22) * (0.92 + 0.08 * wave);
  let fade = 1.0 - smoothstep(0.55, 1.0, uv.y);
  let body = 0.22 + 0.08 * wave + 0.20 * lattice + 0.16 * scan + 0.12 * columns + 0.28 * fresnel;
  let alpha = min(0.96, body + 0.10 * danger + 0.14 * closing + seam) * fade;
  let deepWall = mix(vec3<f32>(0.34, 0.10, 0.94), vec3<f32>(0.96, 0.14, 0.38), danger);
  let energyAccent = mix(vec3<f32>(0.18, 0.92, 1.0), vec3<f32>(1.0, 0.56, 0.14), closing);
  let seamHot = mix(vec3<f32>(0.68, 0.98, 1.0), vec3<f32>(1.0, 0.86, 0.48), closing);
  let wallMix = clamp(0.28 + 0.22 * wave + 0.38 * lattice + 0.25 * fresnel, 0.0, 1.0);
  let wallColor = mix(deepWall, energyAccent, wallMix);
  let color = wallColor + scan * energyAccent * 0.45 + seam * seamHot * 1.15;
  return vec4<f32>(color * alpha, alpha);
}
