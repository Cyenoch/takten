// A seed carries its style rank in the high half and two exact pixel offsets in
// the low half. The largest supported jump sequence sums to 127 on each axis.
export const outlineWGSL = /* wgsl */ `
@group(2) @binding(14) var outlineField: texture_2d<u32>;
@group(2) @binding(15) var outlineDepth: texture_depth_2d;

fn tkOutlineOffset(seed: u32) -> vec2i {
  return vec2i(i32(seed & 255u), i32((seed >> 8u) & 255u)) - 127;
}

fn tkNearestOutline(pixel: vec2i, jump: i32) -> u32 {
  let size = vec2i(textureDimensions(outlineField));
  var best = 0u;
  var distance2 = 32768;
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let shift = vec2i(x, y) * jump;
      let neighbor = pixel + shift;
      if any(neighbor < vec2i(0)) || any(neighbor >= size) { continue; }
      let seed = textureLoad(outlineField, neighbor, 0).r;
      if seed == 0u { continue; }
      let delta = tkOutlineOffset(seed) + shift;
      let d2 = dot(delta, delta);
      let rank = seed >> 16u;
      if d2 < distance2 || (d2 == distance2 && rank > (best >> 16u)) {
        distance2 = d2;
        best = (rank << 16u) | (u32(delta.y + 127) << 8u) | u32(delta.x + 127);
      }
    }
  }
  return best;
}

@fragment fn outlineFloodFragment(input: SpatialScreen) -> @location(0) u32 {
  return tkNearestOutline(vec2i(input.clip.xy), i32(input.associated));
}

fn tkOutline(uv: vec2f, mapped: vec4f, palette: u32) -> vec4f {
  if palette == 0u { return mapped; }
  let pixel = vec2i(uv * camera.frame);
  let seed = tkNearestOutline(pixel, 1);
  if seed == 0u || (seed & 65535u) == 0x7f7fu { return mapped; }
  let delta = tkOutlineOffset(seed);
  let style = palette + ((seed >> 16u) - 1u) * 2u;
  let line = tkRow(style);
  let coverage = saturate(line.w + 1.0 - length(vec2f(delta)));
  if coverage == 0.0 { return mapped; }
  let source = pixel + delta;
  let nearest = max(textureLoad(opaqueDepth, source, 0), textureLoad(opaqueDepth, pixel, 0));
  let hidden = textureLoad(outlineDepth, source, 0) < nearest;
  let opacity = tkRow(style + 1u).xy;
  let alpha = coverage * select(opacity.x, opacity.y, hidden);
  return vec4f(line.rgb, 1.0) * alpha + mapped * (1.0 - alpha);
}
`;
