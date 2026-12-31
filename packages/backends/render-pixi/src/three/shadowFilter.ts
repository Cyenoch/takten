/** Both shaders work in local projection UVs until the final clamped lookup.
 * depth = (near, far, projected emitter radius, visibility outside the projection).
 * filter = (fixed PCF radius, maximum PCSS radius in texels or zero). */
export const shadowFilterGL = `precision highp float;
#ifdef USE_SHADOWMAP
uniform highp sampler2DShadow tkShadowAtlas;
#ifdef TK_PCSS
  uniform highp sampler2D tkShadowDepth;
#endif
uniform float tkShadowTexel;
#ifdef USE_REVERSED_DEPTH_BUFFER
  const float tkDirection = -1.0;
#else
  const float tkDirection = 1.0;
#endif

vec2 tkReceiverPlane(vec3 p) {
  vec3 dx = dFdx(p);
  vec3 dy = dFdy(p);
  float det = dx.x * dy.y - dx.y * dy.x;
  float scale = max(dot(dx.xy, dx.xy), dot(dy.xy, dy.xy));
  if (abs(det) <= max(1e-16, 1e-5 * scale)) return vec2(0.0);
  vec2 slope = vec2(dy.y * dx.z - dx.y * dy.z, dx.x * dy.z - dy.x * dx.z) / det;
  return clamp(slope, vec2(-32.0), vec2(32.0));
}

float tkLightDepth(float z, vec4 depth, bool perspective) {
  float t = tkDirection > 0.0 ? z : 1.0 - z;
  return perspective ? depth.x * depth.y / mix(depth.y, depth.x, t) : mix(depth.x, depth.y, t);
}

float tkAtlasPCF(vec3 p, vec2 slope, float bias, vec4 tile, vec4 depth, vec2 radii, bool perspective) {
  if (any(lessThan(p, vec3(0.0))) || any(greaterThan(p, vec3(1.0)))) return depth.w;
  float span = tile.z - tile.x + tkShadowTexel;
  vec2 center = tile.xy + p.xy * span - 0.5 * tkShadowTexel;
  // Account for f32 interpolation and subpixel rasterization of the depth plane.
  float rounding = 4.0e-7 + dot(abs(slope), vec2(tkShadowTexel / (64.0 * span)));
  float refZ = p.z + tkDirection * (bias - rounding);
  float phi = interleavedGradientNoise(gl_FragCoord.xy) * PI2;
  float radius = radii.x;
  int count = 5;
  #ifdef TK_PCSS
    if (radii.y > 0.0) {
      float receiver = tkLightDepth(p.z, depth, perspective);
      float extent = span / tkShadowTexel;
      float scale = depth.z * extent / (perspective ? max(receiver, 1e-4) : 1.0);
      float reach = max(0.0, receiver - depth.x) / (perspective ? max(depth.x, 1e-4) : 1.0);
      float search = clamp(scale * reach, 1.0, radii.y);
      float blockers = 0.0;
      float sum = 0.0;
      for (int i = 0; i < 8; i++) {
        vec2 uv = clamp(center + vogelDiskSample(i, 8, phi) * search * tkShadowTexel, tile.xy, tile.zw);
        ivec2 pixel = ivec2(uv / tkShadowTexel);
        vec2 tap = (vec2(pixel) + 0.5) * tkShadowTexel;
        float blocker = texelFetch(tkShadowDepth, pixel, 0).r;
        float reference = refZ + dot(tap - center, slope) / span;
        if ((reference - blocker) * tkDirection > 2e-7) {
          sum += tkLightDepth(blocker, depth, perspective);
          blockers += 1.0;
        }
      }
      if (blockers == 0.0) return 1.0;
      float average = sum / blockers;
      float penumbra = scale * abs(receiver - average) / (perspective ? max(average, 1e-4) : 1.0);
      radius = clamp(penumbra, 0.5, radii.y);
      count = 16;
    }
  #endif
  float visible = 0.0;
  for (int i = 0; i < count; i++) {
    vec2 uv = clamp(center + vogelDiskSample(i, count, phi) * radius * tkShadowTexel, tile.xy, tile.zw);
    // One linear comparison covers four texels. Evaluate the plane at the
    // nearest of their four depths to avoid acne on steeply tilted receivers.
    vec2 fraction = fract(uv / tkShadowTexel - 0.5);
    vec2 corner = step(vec2(0.0), -tkDirection * slope) - fraction;
    float reference = refZ + dot(uv - center + corner * tkShadowTexel, slope) / span;
    visible += texture(tkShadowAtlas, vec3(uv, reference));
  }
  return visible / float(count);
}
#endif
`;

// WGSL's textureLoad and textureSampleCompareLevel share one depth view and
// comparison sampler. Compute derivatives before divergent coverage branches.
export const shadowFilterGPU = `
fn tkShadowSample(
  atlas: texture_depth_2d, comparison: sampler_comparison,
  coord: vec3f, tile: vec4f, depth: vec4f, radii: vec2f,
  bias: f32, direction: f32, perspective: bool, covered: bool, pixel: vec2f
) -> f32 {
  let p = vec3f(coord.x, 1.0 - coord.y, coord.z);
  let dx = dpdx(p);
  let dy = dpdy(p);
  let det = dx.x * dy.y - dx.y * dy.x;
  let area = max(dot(dx.xy, dx.xy), dot(dy.xy, dy.xy));
  var slope = vec2f(0.0);
  if (abs(det) > max(1e-16, 1e-5 * area)) {
    slope = clamp(vec2f(dy.y * dx.z - dx.y * dy.z, dx.x * dy.z - dy.x * dx.z) / det,
                  vec2f(-32.0), vec2f(32.0));
  }
  if (!covered || any(p < vec3f(0.0)) || any(p > vec3f(1.0))) { return depth.w; }
  let texel = 1.0 / f32(textureDimensions(atlas).x);
  let span = tile.z - tile.x + texel;
  let center = tile.xy + p.xy * span - 0.5 * texel;
  let rounding = 4.0e-7 + dot(abs(slope), vec2f(texel / (64.0 * span)));
  let refZ = p.z + direction * (bias - rounding);
  let phi = 6.28318530718 * fract(52.9829189 * fract(dot(pixel, vec2f(0.06711056, 0.00583715))));
  var radius = radii.x;
  var count = 5;
  if (radii.y > 0.0) {
    let t = select(1.0 - p.z, p.z, direction > 0.0);
    let receiver = select(mix(depth.x, depth.y, t), depth.x * depth.y / mix(depth.y, depth.x, t), perspective);
    let scale = depth.z * (span / texel) / select(1.0, max(receiver, 1e-4), perspective);
    let reach = max(0.0, receiver - depth.x) / select(1.0, max(depth.x, 1e-4), perspective);
    let search = clamp(scale * reach, 1.0, radii.y);
    var blockers = 0.0;
    var sum = 0.0;
    for (var i = 0; i < 8; i++) {
      let angle = 2.39996323 * f32(i) + phi;
      let disk = vec2f(cos(angle), sin(angle)) * sqrt((f32(i) + 0.5) / 8.0);
      let uv = clamp(center + disk * search * texel, tile.xy, tile.zw);
      let index = vec2i(uv / texel);
      let tap = (vec2f(index) + 0.5) * texel;
      let blocker = textureLoad(atlas, index, 0);
      let reference = refZ + dot(tap - center, slope) / span;
      if ((reference - blocker) * direction > 2e-7) {
        let z = select(1.0 - blocker, blocker, direction > 0.0);
        sum += select(mix(depth.x, depth.y, z), depth.x * depth.y / mix(depth.y, depth.x, z), perspective);
        blockers += 1.0;
      }
    }
    if (blockers == 0.0) { return 1.0; }
    let average = sum / blockers;
    let penumbra = scale * abs(receiver - average) / select(1.0, max(average, 1e-4), perspective);
    radius = clamp(penumbra, 0.5, radii.y);
    count = 16;
  }
  var visible = 0.0;
  for (var i = 0; i < count; i++) {
    let angle = 2.39996323 * f32(i) + phi;
    let disk = vec2f(cos(angle), sin(angle)) * sqrt((f32(i) + 0.5) / f32(count));
    let uv = clamp(center + disk * radius * texel, tile.xy, tile.zw);
    let fraction = fract(uv / texel - 0.5);
    let corner = step(vec2f(0.0), -direction * slope) - fraction;
    let reference = refZ + dot(uv - center + corner * texel, slope) / span;
    visible += textureSampleCompareLevel(atlas, comparison, uv, reference);
  }
  return visible / f32(count);
}
`;
