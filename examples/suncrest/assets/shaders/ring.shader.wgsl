// @spatial opaque
// @uniform closing: f32
// @uniform danger: f32
// @uniform circumference: f32

fn hexEdge(p: vec2<f32>) -> f32 {
  let s = vec2<f32>(1.0, 1.7320508);
  let h = s * 0.5;
  let a = p - s * floor(p / s + 0.5);
  let b = (p - h) - s * floor((p - h) / s + 0.5);
  let g = select(b, a, dot(a, a) < dot(b, b));
  let d = max(abs(g.x), dot(abs(g), vec2<f32>(0.5, 0.8660254)));
  return abs(0.5 - d);
}

fn effect(uv: vec2<f32>) -> vec4<f32> {
  let t = uTime * (1.0 + closing * 0.85);
  let x = uv.x * circumference;
  let y = uv.y * 224.0;
  let lift = y * 0.54 - t * 2.6;

  // Confine high-frequency hex/lattice detail to the lower 15-35m band to eliminate far-horizon sky moire
  let highFade = 1.0 - smoothstep(0.05, 0.21, uv.y);
  let seamFade = 1.0 - smoothstep(0.14, 0.42, uv.y);

  // Hexagonal honeycomb plasma grid + diagonal energy lattice
  let hex = (1.0 - smoothstep(0.015, 0.11, hexEdge(vec2<f32>(x * 0.42, y * 0.42 - t * 1.4)))) * highFade;
  let diagonal = abs(sin(x * 0.68 + lift) * sin(x * 0.68 - lift));
  let lattice = (1.0 - smoothstep(0.0, 0.13, diagonal)) * highFade;

  // Vertical plasma columns + traveling wave interference
  let col = 0.5 + 0.5 * sin(x * 0.34 + t * 0.9);
  let col2 = col * col;
  let columns = col2 * col2 * seamFade;
  let wave = sin(x * 1.55 + sin(x * 3.1 + lift * 0.35) + t * 1.25) * highFade;
  let scan = smoothstep(0.80, 1.0, sin(lift * 2.1 + wave * 0.65)) * highFade;

  // Fresnel grazing rim
  let grazing = clamp(1.0 - abs(dot(viewNormal, viewDirection)), 0.0, 1.0);
  let fresnel = grazing * sqrt(grazing) * seamFade;

  // HDR emissive ground-intersection seam (> 1.32 radiance triggers Pixi Bloom)
  let seamPulse = 0.88 + 0.18 * sin(x * 0.45 - t * 3.8);
  let core = exp(-depthGap * 5.6);
  let rimBand = 1.0 - smoothstep(0.0, 2.4, depthGap);
  let halo = 1.0 - smoothstep(0.0, 5.6, depthGap);
  let seam = (core * 2.8 + rimBand * 1.05 + halo * 0.30) * seamPulse;

  let upperHaze = clamp((0.12 + 0.08 * danger + 0.08 * closing) * seamFade, 0.0, 0.22);
  let detailBody = 0.06 * wave + 0.24 * hex + 0.14 * lattice + 0.16 * scan + 0.10 * columns + 0.22 * fresnel;
  let alpha = min(0.95, upperHaze + detailBody + min(0.92, seam * 0.72)) * seamFade;

  let deepWall = mix(vec3<f32>(0.26, 0.14, 0.92), vec3<f32>(0.94, 0.14, 0.34), danger);
  let energyAccent = mix(vec3<f32>(0.24, 0.94, 1.18), vec3<f32>(1.18, 0.56, 0.18), closing);
  let seamHot = mix(vec3<f32>(0.95, 1.55, 1.85), vec3<f32>(1.85, 1.25, 0.58), closing);

  let wallMix = clamp(0.22 + 0.18 * wave + 0.36 * hex + 0.22 * lattice + 0.24 * fresnel, 0.0, 1.0);
  let wallColor = mix(deepWall, energyAccent, wallMix);
  let hdrGlow = (hex * 0.58 + scan * 0.75) * energyAccent + seam * seamHot * 1.25;
  let color = wallColor + hdrGlow;
  return vec4<f32>(color * alpha, alpha);
}
