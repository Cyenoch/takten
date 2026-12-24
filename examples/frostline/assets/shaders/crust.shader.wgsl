// @spatial pbr
// @uniform span: f32

fn hash21(p: vec2<f32>) -> f32 {
  let p3 = fract(p.xyx * vec3<f32>(0.1031, 0.103, 0.0973));
  let h = p3 + vec3<f32>(dot(p3, p3.yzx + vec3<f32>(33.33)));
  return fract((h.x + h.y) * h.z);
}

fn valueNoise(p: vec2<f32>) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (vec2<f32>(3.0) - 2.0 * f);
  let a = hash21(i);
  let b = hash21(i + vec2<f32>(1.0, 0.0));
  let c = hash21(i + vec2<f32>(0.0, 1.0));
  let d = hash21(i + vec2<f32>(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

// World-locked alpine snow crust: wind-scoured sastrugi drift ripples, fine snow
// micro-grain, and camera-angle ice-crystal glints over the valley floor.
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let ground = (uv - vec2<f32>(0.5)) * span;

  // Wind-scoured snowdrifts aligned with the prevailing diagonal blizzard.
  let windUv = vec2<f32>(
    ground.x * 0.82 + ground.y * 0.57,
    (-ground.x * 0.57 + ground.y * 0.82) * 3.2
  );
  let driftA = valueNoise(windUv * 0.42);
  let driftB = valueNoise(windUv * 0.42 + vec2<f32>(0.18, 0.06));
  let ridge = clamp((driftA - driftB) * 2.4, -1.0, 1.0);
  let fineDrift = valueNoise(windUv * 1.35) - 0.5;
  let contour = clamp(ridge * 0.72 + fineDrift * 0.35, -1.0, 1.0);

  // Fine powder crust micro-grain (tactile at player scale).
  let micro = valueNoise(ground * 4.8) - 0.5;

  // Sparse crystalline facets with view-angle specular glint as the camera turns.
  let grain = ground * 16.0;
  let cell = floor(grain);
  let r1 = hash21(cell);
  let r2 = hash21(cell + vec2<f32>(19.3, 47.1));
  let p = abs(fract(grain) - vec2<f32>(0.5));
  let facet = 1.0 - smoothstep(0.22, 0.48, max(p.x, p.y));

  // Local plane normal is +Z (rotated to +Y by flat quaternion). Tilt per crystal.
  let localN = normalize(vec3<f32>((r1 - 0.5) * 1.25, (r2 - 0.5) * 1.25, 0.82));
  let viewN = normalize(normalMatrix * localN);
  let spec = pow(max(0.0, dot(viewN, viewDirection)), 14.0);
  let sparkle = facet * smoothstep(0.86, 1.0, r1) * (0.28 + 0.92 * spec);

  // Combine cool blue drift troughs, sunlit snow crests, and crisp ice glints.
  let shadowMask = max(0.0, -contour) * 0.145 + max(0.0, -micro) * 0.055;
  let crestMask = max(0.0, contour) * 0.105 + max(0.0, micro) * 0.04;
  let glintMask = sparkle * 0.34;

  let troughColor = vec3<f32>(0.055, 0.135, 0.255);
  let crestColor = vec3<f32>(0.78, 0.89, 1.0);
  let glintColor = vec3<f32>(0.94, 0.98, 1.0);

  let alpha = clamp(shadowMask + crestMask + glintMask, 0.0, 0.5);
  let premul = troughColor * shadowMask + crestColor * crestMask + glintColor * glintMask;
  let base = map(uv);
  return vec4<f32>(base.rgb * (1.0 - alpha) + premul, base.a);
}
