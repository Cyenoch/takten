/** Decode the selected atlas frame before linear filtering. Source images are top down. */
export const decalPageWGSL = /* wgsl */ `
fn tkDecalPixel(at: u32, index: vec2i) -> vec4f {
  let page = rows[at];
  let size = rows[at + 1u];
  let p = clamp(index, vec2i(0), vec2i(size.xy) - 1) - vec2i(rows[at + 2u].xy);
  if any(p < vec2i(0)) || any(p >= vec2i(size.zw)) { return vec4f(0.0); }
  let sample = textureLoad(baseMap, vec2i(page.zw) + p, 0);
  var rgb = sample.rgb;
  if (page.y & 2u) != 0u { rgb = saturate(rgb / max(sample.a, 1e-6)); }
  if (page.y & 1u) == 0u {
    rgb = select(pow((rgb + 0.055) / 1.055, vec3f(2.4)), rgb / 12.92, rgb <= vec3f(0.04045));
  }
  return vec4f(rgb, sample.a);
}

@fragment fn decalPageFragment(input: SpatialScreen) -> @location(0) vec4f {
  let at = input.associated;
  let uv = select(input.uv, vec2f(input.uv.x, 1.0 - input.uv.y), (rows[at].y & 4u) != 0u);
  let p = uv * vec2f(rows[at + 1u].xy) - 0.5;
  let lo = vec2i(floor(p));
  let w = fract(p);
  let a = mix(tkDecalPixel(at, lo), tkDecalPixel(at, lo + vec2i(1,0)), w.x);
  let b = mix(tkDecalPixel(at, lo + vec2i(0,1)), tkDecalPixel(at, lo + vec2i(1,1)), w.x);
  return mix(a, b, w.y);
}
`;

export const decalProjectionWGSL = /* wgsl */ `
@group(1) @binding(13) var decalPages: texture_2d_array<f32>;

fn tkProjectDecals(range: vec2u, world: vec3f, dx: vec3f, dy: vec3f, face: vec3f,
                   base: ptr<function, vec3f>, normal: ptr<function, vec3f>) {
  for (var index = 0u; index < range.y; index++) {
    let mark = rows[range.x + index];
    let at = mark.x;
    let box = mat4x4f(tkRow(at), tkRow(at + 1u), tkRow(at + 2u), tkRow(at + 3u));
    let p = (box * vec4f(world, 1.0)).xyz;
    let axis = tkRow(at + 4u);
    let params = tkRow(at + 6u);
    if any(abs(p.xy) > vec2f(0.5)) || p.z > params.z || p.z < -1.0 - params.z || dot(axis.xyz, face) < axis.w { continue; }
    let du = (box * vec4f(dx, 0.0)).xy;
    let dv = (box * vec4f(dy, 0.0)).xy;
    let uv = p.xy + 0.5;
    let paint = textureSampleGrad(decalPages, sceneSampler, uv, mark.y, du, dv) * tkRow(at + 5u);
    if paint.a < params.x { continue; }
    let src = paint.rgb * paint.a;
    let dst = *base;
    switch u32(params.y) {
      case 0u: { *base = src + dst * (1.0 - paint.a); }
      case 1u: { *base = src + dst; }
      case 2u: { *base = src * dst + dst * (1.0 - paint.a); }
      case 3u: { *base = src + dst - src * dst; }
      case 4u: { *base = dst * (1.0 - paint.a); }
      default: { *base = max(dst - src, vec3f(0.0)); }
    }
    if mark.z != 0u {
      let tangent = tkRow(at + 7u).xyz;
      let basis = mat3x3f(tangent, cross(axis.xyz, tangent), axis.xyz);
      let n = textureSampleGrad(decalPages, sceneSampler, uv, mark.z - 1u, du, dv).xyz * 2.0 - 1.0;
      *normal = tkUnit(mix(*normal, basis * n, paint.a));
    }
  }
}
`;
