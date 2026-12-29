/** Linear pages store biased tangent XY, relief and perceptual roughness. */
export const terrainLibrary = `
@uniform terrainSettings: vec4f;

// PCG RXS-M-XS. Cast through signed integers to keep negative cell IDs distinct.
fn terrainSeed(cell: vec2f) -> u32 {
  let key = u32(i32(cell.x)) * 0x9e3779b9u + u32(i32(cell.y));
  let state = key * 747796405u + 2891336453u;
  let shift = (state >> 28u) + 4u;
  let bits = state >> shift;
  let word = (bits ^ state) * 277803737u;
  let high = word >> 22u;
  return high ^ word;
}

fn terrainTap(page: i32, p: vec2f, dx: vec2f, dy: vec2f, cell: vec2f) -> vec4f {
  let seed = terrainSeed(cell);
  let angle = f32(seed >> 24u) * 0.0245436926;
  let axis = vec2f(cos(angle), sin(angle));
  let turn = mat2x2f(axis, vec2f(-axis.y, axis.x));
  let upper = seed >> 12u;
  let offset = vec2f(f32(seed & 4095u), f32(upper & 4095u)) / 4096.0;
  let tap = layerGrad(page, turn * p + offset, turn * dx, turn * dy);
  let n = transpose(turn) * (tap.xy * 2.0 - vec2f(1.0));
  return vec4f(n, tap.z - 0.5, tap.w);
}

fn terrainPatch(page: i32, p: vec2f, dx: vec2f, dy: vec2f, weight: f32) -> vec4f {
  if (weight <= 0.0) { return vec4f(0.0); }
  let grid = vec2f(p.x - 0.577350269 * p.y, 1.154700538 * p.y);
  let cell = floor(grid);
  let f = fract(grid);
  let side = 1.0 - f.x - f.y;
  let bary = vec3f(abs(side), min(f, vec2f(1.0) - f.yx));
  let w = bary * bary;
  let a = terrainTap(page, p, dx, dy, cell + vec2f(step(side, 0.0)));
  let b = terrainTap(page, p, dx, dy, cell + vec2f(1.0, 0.0));
  let c = terrainTap(page, p, dx, dy, cell + vec2f(0.0, 1.0));
  let patchValue = a * w.x + b * w.y + c * w.z;
  // Preserve contrast for independent relief samples, average the finish linearly.
  return vec4f(patchValue.xyz / length(w), patchValue.w / (w.x + w.y + w.z));
}

fn terrainFinish(paint: vec3f) -> vec4f {
  let p = localPosition.xz / terrainSettings.x;
  let dx = dpdx(p);
  let dy = dpdy(p);
  let up = normalize(transpose(normalMatrix) * viewNormal);
  let slope = 1.0 - clamp(up.y, 0.0, 1.0);
  let raw = max(vec4f(0.0), terrainWeights(paint, localPosition.y, slope));
  let total = dot(raw, vec4f(1.0));
  let mask = select(vec4f(1.0, 0.0, 0.0, 0.0), raw / max(total, 0.000001), total > 0.000001);
  let a = terrainPatch(0, p, dx, dy, mask.x);
  let b = terrainPatch(1, p, dx, dy, mask.y);
  let c = terrainPatch(2, p, dx, dy, mask.z);
  let d = terrainPatch(3, p, dx, dy, mask.w);
  // A zero brush weight cannot expose material, even at a height maximum.
  let h = mask + mask * clamp(vec4f(a.z, b.z, c.z, d.z), vec4f(-0.5), vec4f(0.5));
  let peak = max(max(h.x, h.y), max(h.z, h.w));
  let blend = mask * max(h - vec4f(peak) + vec4f(terrainSettings.z), vec4f(0.0));
  let w = blend / dot(blend, vec4f(1.0));
  return a * w.x + b * w.y + c * w.z + d * w.w;
}

fn effect(uv: vec2f) -> vec4f {
  let paint = map(uv).rgb;
  let finish = terrainFinish(paint);
  let relief = clamp(finish.z, -0.5, 0.5) * terrainSettings.w;
  return vec4f(paint * (1.0 + relief), 1.0);
}

fn tangentNormal(uv: vec2f) -> vec3f {
  let finish = terrainFinish(map(uv).rgb);
  return normalize(vec3f(finish.xy * terrainSettings.y * terrainSettings.w, 1.0));
}

fn materialFactors(uv: vec2f) -> vec2f {
  return vec2f(clamp(terrainFinish(map(uv).rgb).w, 0.04, 1.0), 0.0);
}
`;
