/** Signed coverage. Equal thresholds give each sample to exactly one of the two meshes. */
export const detailVisibleWGSL = `
fn tkDetailVisible(pixel: vec2f, coverage: f32) -> bool {
  if (coverage == 0.0) { return true; }
  let p = vec2u(floor(pixel));
  let i = (p.x ^ p.y) & 7u;
  let j = p.y & 7u;
  let rank = ((i & 1u) << 5u) | ((j & 1u) << 4u) | ((i & 2u) << 2u) |
    ((j & 2u) << 1u) | ((i & 4u) >> 1u) | ((j & 4u) >> 2u);
  let fine = (f32(rank) + 0.5) < abs(coverage) * 64.0;
  return fine == (coverage > 0.0);
}`;

/** Rigid patches keep the original atlas UV. The bend vector and the return value are world-space. */
export const foliageOffsetWGSL = `
fn tkFoliageOffset(world: vec3f, localY: f32, uv: vec2f, wind: vec4f, motion: vec4f,
                   mask: vec4f, push: vec2f, eye: vec3f) -> vec3f {
  if (mask.x >= 0.0 && all(abs(uv - mask.xy) <= vec2f(0.000031))) { return vec3f(0.0); }
  let h = max(localY - motion.x, 0.0);
  let weight = min(h * motion.y, 1.0);
  if (weight <= 0.0) { return vec3f(0.0); }
  let phase = dot(world.xz, vec2f(0.53, 0.37)) - wind.w * 1.71;
  let flutter = dot(world, vec3f(2.37, 1.43, -1.81)) - wind.w * 3.67;
  let gust = clamp(wind.z * 0.25, 0.0, 1.0) * (0.56 + 0.31 * sin(phase) + 0.13 * sin(flutter));
  let force = wind.xy * (motion.z * gust) + push * motion.w;
  let lean = force * (weight * weight);
  let dxz = lean * min(1.0, 0.94 * h * inverseSqrt(max(dot(lean, lean), 1e-12)));
  let drop = h - sqrt(max(h * h - dot(dxz, dxz), 0.0));
  var fade = 0.0;
  if (mask.w > mask.z) { fade = smoothstep(mask.z, mask.w, distance(world, eye)); }
  return vec3f(dxz.x, -mix(drop, min(h, 1.0 / motion.y), fade), dxz.y);
}`;
