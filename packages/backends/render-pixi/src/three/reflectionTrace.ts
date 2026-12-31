/** Both opaque and water receivers trace the same projected segment against the view's Hi-Z. */
export const reflectionGeometryGL = `
vec3 tkDecodeNormal(vec2 rg) {
  vec2 f = rg * 2.0 - 1.0;
  vec3 n = vec3(f, 1.0 - abs(f.x) - abs(f.y));
  n.xy -= mix(vec2(-1.0), vec2(1.0), step(vec2(0.0), f)) * max(-n.z, 0.0);
  return normalize(n);
}
vec3 tkView(vec2 uv, float raw) {
  vec4 p = tkInverse * vec4(uv * 2.0 - 1.0, tkDepthNdc(raw), 1.0);
  return p.xyz / p.w;
}`;

export const reflectionGeometryGPU = `
fn tkDecodeNormal(rg: vec2f) -> vec3f {
  let f = rg * 2.0 - 1.0;
  let z = 1.0 - abs(f.x) - abs(f.y);
  let xy = f - select(vec2f(-1.0), vec2f(1.0), f >= vec2f(0.0)) * max(-z, 0.0);
  return normalize(vec3f(xy, z));
}
fn tkView(uv: vec2f, raw: f32, inv: mat4x4f) -> vec3f {
  let p = inv * vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, raw, 1.0);
  return p.xyz / p.w;
}`;

export const nearestGL = `
float tkNearest(ivec2 cell, int level) {
  if (level == 0) return texelFetch(tkDepth, cell, 0).r;
  if ((level & 1) != 0) return uintBitsToFloat(texelFetch(tkOdd, cell, level - 1).r);
  return uintBitsToFloat(texelFetch(tkEven, cell, level - 2).r);
}`;

export const nearestGPU = `
fn tkNearest(cell: vec2i, level: i32, depthMap: texture_depth_2d,
    odd: texture_2d<f32>, even: texture_2d<f32>) -> f32 {
  if (level == 0) { return textureLoad(depthMap, cell, 0); }
  if ((level & 1) != 0) { return textureLoad(odd, cell, level - 1).r; }
  return textureLoad(even, cell, level - 2).r;
}`;

export const traceRayGL = `
vec4 tkTraceRay(vec2 uv, float depth, vec3 p, vec3 ray, float facing, float roughness) {
  ivec2 size = textureSize(tkDepth, 0);
  float extent = tkTrace.y;
  if (ray.z > 0.0) {
    float nearZ = tkView(vec2(0.5), 1.0 - tkDepthClear).z;
    extent = min(extent, (nearZ - p.z) / ray.z);
  }
  vec4 clip = tkProject * vec4(p + extent * ray, 1.0);
  vec3 end = clip.xyz / clip.w;
  end.xy = end.xy * 0.5 + 0.5;
#ifndef USE_REVERSED_DEPTH_BUFFER
  end.z = end.z * 0.5 + 0.5;
#endif
  // Raw depth varies linearly along a projected segment, even in perspective.
  vec3 start = vec3(uv, depth);
  vec3 delta = end - start;
  vec2 span = abs(delta.xy * vec2(size));
  float lengthPx = max(span.x, span.y);
  if (lengthPx < 1.5) return vec4(0.0);
  float t = 1.5 / lengthPx;
  int level = 0;
  float parentExit = 0.0;
  for (int iteration = 0; iteration < 32; ++iteration) {
    vec3 q = start + delta * t;
    if (t >= 1.0 || any(lessThan(q, vec3(0.0))) || any(greaterThanEqual(q, vec3(1.0)))) break;
    ivec2 count = max(size >> level, ivec2(1));
    ivec2 cell = ivec2(q.xy * vec2(count));
    vec2 boundary = (vec2(cell) + step(vec2(0.0), delta.xy)) / vec2(count);
    vec2 exitT = mix(vec2(1.0), abs(boundary - uv) / max(abs(delta.xy), vec2(1e-12)),
        greaterThan(abs(delta.xy), vec2(1e-12)));
    float next = clamp(min(exitT.x, exitT.y), t, 1.0);
    float nearest = tkNearest(cell, level);
    if (tkDepthInFront(q.z, nearest) && tkDepthInFront(depth + delta.z * next, nearest)) {
      // Stay at the finer level until the ray leaves the cell that forced refinement.
      if (next >= parentExit) level = min(level + 1, int(tkTrace.w));
    } else if (level > 0) {
      // The conservative bound is the earliest possible crossing in this cell.
      if (tkDepthInFront(q.z, nearest) && abs(delta.z) > 1e-10)
        t = clamp((nearest - depth) / delta.z, t, next);
      parentExit = next;
      --level;
      continue;
    } else if (nearest != tkDepthClear) {
      float at = abs(delta.z) > 1e-10 ? clamp((nearest - depth) / delta.z, t, next) : t;
      vec3 hit = start + delta * at;
      vec3 point = tkView(hit.xy, nearest);
      float gap = abs(point.z - tkView(hit.xy, hit.z).z);
      float alignment = -dot(ray, tkDecodeNormal(texelFetch(tkSurface, cell, 0).rg));
      if (gap <= tkTrace.z && alignment > 0.0) {
        vec2 border = min(min(hit.xy, 1.0 - hit.xy), min(uv, 1.0 - uv));
        float confidence = smoothstep(0.0, 0.08, min(border.x, border.y))
          * smoothstep(0.02, 0.16, min(facing, alignment))
          * (1.0 - smoothstep(0.75, 1.0, max(-p.z, distance(point, p)) / tkTrace.y))
          * (1.0 - smoothstep(0.5, 1.0, gap / tkTrace.z));
        float footprint = max(1.0, at * lengthPx * roughness * roughness);
        float lod = min(log2(footprint), roughness * tkTrace.w);
        vec3 incoming = textureLod(tkOpaque, hit.xy, lod).rgb;
        return vec4(incoming * confidence, confidence);
      }
    }
    // Nudge across the edge, without skipping any whole pixel at a finer level.
    t = next + 0.005 / lengthPx;
  }
  return vec4(0.0);
}`;

export const traceRayGPU = `
fn tkTraceRay(uv: vec2f, depth: f32, p: vec3f, ray: vec3f, facing: f32, roughness: f32,
    depthMap: texture_depth_2d, surfaces: texture_2d<f32>, odd: texture_2d<f32>, even: texture_2d<f32>,
    opaque: texture_2d<f32>, opaqueSampler: sampler, proj: mat4x4f, inv: mat4x4f,
    settings: vec4f, reversed: f32) -> vec4f {
  let size = textureDimensions(depthMap);
  let clear = 1.0 - reversed;
  var extent = settings.y;
  if (ray.z > 0.0) {
    let nearZ = tkView(vec2f(0.5), reversed, inv).z;
    extent = min(extent, (nearZ - p.z) / ray.z);
  }
  let clip = proj * vec4f(p + extent * ray, 1.0);
  let ndc = clip.xyz / clip.w;
  let end = vec3f(ndc.xy * vec2f(0.5, -0.5) + 0.5, ndc.z);
  let start = vec3f(uv, depth);
  let delta = end - start;
  let span = abs(delta.xy * vec2f(size));
  let lengthPx = max(span.x, span.y);
  if (lengthPx < 1.5) { return vec4f(0.0); }
  var t = 1.5 / lengthPx;
  var level = 0;
  var parentExit = 0.0;
  for (var iteration = 0; iteration < 32; iteration++) {
    let q = start + delta * t;
    if (t >= 1.0 || any(q < vec3f(0.0)) || any(q >= vec3f(1.0))) { break; }
    let count = max(size >> vec2u(u32(level)), vec2u(1));
    let cell = vec2i(q.xy * vec2f(count));
    let boundary = (vec2f(cell) + step(vec2f(0.0), delta.xy)) / vec2f(count);
    let exitT = select(vec2f(1.0), abs(boundary - uv) / max(abs(delta.xy), vec2f(1e-12)),
        abs(delta.xy) > vec2f(1e-12));
    let next = clamp(min(exitT.x, exitT.y), t, 1.0);
    let nearest = tkNearest(cell, level, depthMap, odd, even);
    let farEnd = depth + delta.z * next;
    let inFront = select((q.z < nearest), (q.z > nearest), reversed > 0.0);
    if (inFront && select((farEnd < nearest), (farEnd > nearest), reversed > 0.0)) {
      // Stay at the finer level until the ray leaves the cell that forced refinement.
      if (next >= parentExit) { level = min(level + 1, i32(settings.w)); }
    } else if (level > 0) {
      if (inFront && abs(delta.z) > 1e-10) { t = clamp((nearest - depth) / delta.z, t, next); }
      parentExit = next;
      level--;
      continue;
    } else if (nearest != clear) {
      var at = t;
      if (abs(delta.z) > 1e-10) { at = clamp((nearest - depth) / delta.z, t, next); }
      let hit = start + delta * at;
      let point = tkView(hit.xy, nearest, inv);
      let gap = abs(point.z - tkView(hit.xy, hit.z, inv).z);
      let alignment = -dot(ray, tkDecodeNormal(textureLoad(surfaces, cell, 0).rg));
      if (gap <= settings.z && alignment > 0.0) {
        let border = min(min(hit.xy, 1.0 - hit.xy), min(uv, 1.0 - uv));
        let confidence = smoothstep(0.0, 0.08, min(border.x, border.y))
          * smoothstep(0.02, 0.16, min(facing, alignment))
          * (1.0 - smoothstep(0.75, 1.0, max(-p.z, distance(point, p)) / settings.y))
          * (1.0 - smoothstep(0.5, 1.0, gap / settings.z));
        let footprint = max(1.0, at * lengthPx * roughness * roughness);
        let lod = min(log2(footprint), roughness * settings.w);
        let incoming = textureSampleLevel(opaque, opaqueSampler, hit.xy, lod).rgb;
        return vec4f(incoming * confidence, confidence);
      }
    }
    t = next + 0.005 / lengthPx;
  }
  return vec4f(0.0);
}`;
