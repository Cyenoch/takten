// Shared browser and native display filters. See aaNotices.ts.
const OUTPUT = `fn displayColor(color: vec4f, position: vec2f) -> vec4f {
  let noise = fract(52.9829189 * fract(dot(position, vec2f(0.06711056, 0.00583715))));
  let rgb = color.rgb + (noise - 0.5) * passValues.uDither * color.a;
  return vec4f(clamp(rgb, vec3f(0.0), vec3f(color.a)), color.a);
}`;

declare const ENGINE_FXAA: boolean | undefined;
declare const ENGINE_SMAA: boolean | undefined;

export const FXAA_WGSL =
  typeof ENGINE_FXAA === "undefined" || ENGINE_FXAA
    ? `${OUTPUT}
fn contrastAt(uv: vec2f) -> vec2f {
  let c = textureSampleLevel(uTexture, uTextureSampler, uv, 0.0);
  return vec2f(dot(c.rgb, vec3f(0.299, 0.587, 0.114)), c.a);
}
fn endOfSpan(origin: vec2f, stepUv: vec2f, midpoint: f32, threshold: f32, channel: i32) -> vec2f {
  let stride = vec4f(1.5, 2.0, 4.0, 12.0);
  var distancePx = 1.0;
  var difference = 0.0;
  for (var i = 0; i < 4; i++) {
    difference = contrastAt(origin + stepUv * distancePx)[channel] - midpoint;
    if (abs(difference) >= threshold) { break; }
    distancePx += stride[i];
  }
  return vec2f(distancePx, difference);
}
fn antialias(uv: vec2f) -> vec4f {
  let pixel = 1.0 / vec2f(textureDimensions(uTexture));
  let dx = vec2f(pixel.x, 0.0);
  let dy = vec2f(0.0, pixel.y);
  let center = textureSampleLevel(uTexture, uTextureSampler, uv, 0.0);
  let middle = vec2f(dot(center.rgb, vec3f(0.299, 0.587, 0.114)), center.a);
  let north = contrastAt(uv - dy);
  let south = contrastAt(uv + dy);
  let west = contrastAt(uv - dx);
  let east = contrastAt(uv + dx);
  let peak = max(middle, max(max(north, south), max(west, east)));
  let span = peak - min(middle, min(min(north, south), min(west, east)));
  let channel = select(0, 1, span.y > span.x);
  let contrast = span[channel];
  if (contrast < max(0.0312, 0.125 * peak[channel])) { return center; }

  let m = middle[channel];
  let n = north[channel];
  let s = south[channel];
  let w = west[channel];
  let e = east[channel];
  let nw = contrastAt(uv - dx - dy)[channel];
  let ne = contrastAt(uv + dx - dy)[channel];
  let sw = contrastAt(uv - dx + dy)[channel];
  let se = contrastAt(uv + dx + dy)[channel];
  let horizontal = 2.0 * abs(n + s - 2.0*m) + abs(ne + se - 2.0*e) + abs(nw + sw - 2.0*w);
  let vertical = 2.0 * abs(w + e - 2.0*m) + abs(nw + ne - 2.0*n) + abs(sw + se - 2.0*s);
  let alongX = horizontal >= vertical;
  let pair = select(vec2f(w, e), vec2f(n, s), alongX);
  let negative = abs(pair.x - m) >= abs(pair.y - m);
  let neighbor = select(pair.y, pair.x, negative);
  let midpoint = (m + neighbor) * 0.5;
  let threshold = abs(neighbor - m) * 0.25;
  let normal = select(dx, dy, alongX) * select(1.0, -1.0, negative);
  let tangent = select(dy, dx, alongX);
  let origin = uv + normal * 0.5;
  let a = endOfSpan(origin, -tangent, midpoint, threshold, channel);
  let b = endOfSpan(origin, tangent, midpoint, threshold, channel);
  let closer = select(b, a, a.x < b.x);
  let crosses = (closer.y < 0.0) != (m < midpoint);
  let offset = select(0.0, 0.5 - closer.x / (a.x + b.x), crosses);
  let average = (2.0 * (n + s + w + e) + nw + ne + sw + se) / 12.0;
  let subpixel = smoothstep(0.0, 1.0, abs(average - m) / contrast);
  let finalUv = uv + normal * max(offset, 0.75 * subpixel * subpixel);
  return textureSampleLevel(uTexture, uTextureSampler, finalUv, 0.0);
}
@fragment fn mainFragment(in: PassOut) -> @location(0) vec4f {
  return displayColor(antialias(in.vUv), in.position.xy);
}`
    : "";

export const SMAA_EDGES_WGSL =
  typeof ENGINE_SMAA === "undefined" || ENGINE_SMAA
    ? `
fn delta(c: vec4f, uv: vec2f) -> f32 {
  let d = abs(c - textureSampleLevel(uTexture, uTextureSampler, uv, 0.0));
  return max(max(d.r, d.g), max(d.b, d.a));
}
@fragment fn mainFragment(in: PassOut) -> @location(0) vec4f {
  let pixel = 1.0 / vec2f(textureDimensions(uTexture));
  let dx = vec2f(pixel.x, 0.0);
  let dy = vec2f(0.0, pixel.y);
  let c = textureSampleLevel(uTexture, uTextureSampler, in.vUv, 0.0);
  let diff = vec2f(delta(c, in.vUv - dx), delta(c, in.vUv - dy));
  var edges = step(vec2f(0.1), diff);
  if (edges.x + edges.y > 0.0) {
    var peak = max(diff, vec2f(delta(c, in.vUv + dx), delta(c, in.vUv + dy)));
    peak = max(peak, vec2f(delta(c, in.vUv - 2.0*dx), delta(c, in.vUv - 2.0*dy)));
    edges *= step(vec2f(max(peak.x, peak.y)), 2.0 * diff);
  }
  return vec4f(edges, 0.0, 1.0);
}`
    : "";

export const SMAA_WEIGHTS_WGSL =
  typeof ENGINE_SMAA === "undefined" || ENGINE_SMAA
    ? `
fn edges(p: vec2f) -> vec2f {
  return textureSampleLevel(uTexture, uTextureSampler, p / vec2f(textureDimensions(uTexture)), 0.0).rg;
}
fn area(p: vec2f) -> vec2f {
  return textureSampleLevel(uArea, uAreaSampler, (p + 0.5) / vec2f(160.0, 80.0), 0.0).rg;
}
fn along(p: vec2f, axis: vec2f) -> vec2f {
  let e = edges(p);
  return select(e.gr, e, axis.x > 0.0);
}
fn endOfLine(p: vec2f, axis: vec2f, direction: f32) -> f32 {
  var distancePx = select(-0.25, 1.25, direction > 0.0);
  var e = vec2f(0.0, 1.0);
  let limit = select(8, 16, passValues.uHigh > 0.0);
  for (var i = 0; i < limit; i++) {
    e = along(p + distancePx * axis - 0.125 * axis.yx, axis);
    distancePx += 2.0 * direction;
    if (e.g <= 0.8281 || e.r > 0.0) { break; }
  }
  let bias = vec2f(select(0.5, 33.5, direction > 0.0), 32.5);
  let uv = (vec2f(32.0, -32.0) * e + bias) / vec2f(64.0, 16.0);
  let lengthPx = textureSampleLevel(uSearch, uSearchSampler, uv, 0.0).r * (255.0 / 127.0);
  return distancePx - direction * (3.25 - lengthPx);
}
fn lineWeights(p: vec2f, axis: vec2f) -> vec2f {
  let ends = vec2f(endOfLine(p, axis, -1.0), endOfLine(p, axis, 1.0));
  let a = p + axis * ends.x;
  let b = p + axis * (ends.y + 1.0);
  let across = axis.yx;
  let crossing = vec2f(along(a - 0.25 * across, axis).r, along(b - 0.25 * across, axis).r);
  let d = abs(round(ends));
  var weights = area(16.0 * round(4.0 * crossing) + sqrt(d));
  if (passValues.uHigh > 0.0) {
    let sides = step(d, d.yx);
    let rounding = 0.75 * sides / (sides.x + sides.y);
    let nearCorner = vec2f(along(a + across, axis).r, along(b + across, axis).r);
    let farCorner = vec2f(along(a - 2.0 * across, axis).r, along(b - 2.0 * across, axis).r);
    weights *= clamp(1.0 - vec2f(dot(rounding, nearCorner), dot(rounding, farCorner)), vec2f(0.0), vec2f(1.0));
  }
  return weights;
}
fn endOfDiagonal(origin: vec2f, direction: vec2f, flipped: bool) -> vec3f {
  var p = origin;
  for (var i = 0; i < 8; i++) {
    p += direction;
    var e = edges(p);
    if (flipped) { e.r = edges(p + vec2f(1.0, 0.0)).r; }
    if (e.r + e.g < 1.8) { return vec3f(f32(i), 0.0, round(e.g)); }
  }
  return vec3f(7.0, 1.0, 1.0);
}
fn diagonalWeights(p: vec2f, west: f32) -> vec2f {
  let x = vec2f(1.0, 0.0);
  let y = vec2f(0.0, 1.0);
  var weights = vec2f(0.0);
  var a = vec3f(0.0);
  if (west > 0.5) { a = endOfDiagonal(p, y - x, false); }
  var b = endOfDiagonal(p, x - y, false);
  var d = vec2f(a.x + a.z, b.x);
  if (d.x + d.y > 2.0) {
    let left = p + d.x * (y - x);
    let right = p + d.y * (x - y);
    let crossA = vec2f(edges(left - x).g, edges(left).r);
    let crossB = vec2f(edges(right + x).g, edges(right + x - y).r);
    let codes = round(vec2f(dot(crossA, vec2f(2.0, 1.0)), dot(crossB, vec2f(2.0, 1.0))));
    weights += area(vec2f(80.0, 0.0) + d + 20.0 * codes * (1.0 - vec2f(a.y, b.y)));
  }
  a = endOfDiagonal(p, -x - y, true);
  b = vec3f(0.0);
  if (edges(p + x).r > 0.5) { b = endOfDiagonal(p, x + y, true); }
  d = vec2f(a.x, b.x + b.z);
  if (d.x + d.y > 2.0) {
    let left = p - d.x * (x + y);
    let right = p + d.y * (x + y);
    let crossA = vec2f(edges(left - x).g, edges(left - y).r);
    let crossB = edges(right + x).gr;
    let codes = round(vec2f(dot(crossA, vec2f(2.0, 1.0)), dot(crossB, vec2f(2.0, 1.0))));
    weights += area(vec2f(80.0, 0.0) + d + 20.0 * codes * (1.0 - vec2f(a.y, b.y))).gr;
  }
  return weights;
}
@fragment fn mainFragment(in: PassOut) -> @location(0) vec4f {
  let p = floor(in.vUv * vec2f(textureDimensions(uTexture))) + 0.5;
  let e = edges(p);
  var north = vec2f(0.0);
  var west = vec2f(0.0);
  if (e.g > 0.5) {
    if (passValues.uHigh > 0.0) { north = diagonalWeights(p, e.r); }
    if (north.x + north.y > 0.0) { return vec4f(north, west); }
    north = lineWeights(p, vec2f(1.0, 0.0));
  }
  if (e.r > 0.5) { west = lineWeights(p, vec2f(0.0, 1.0)); }
  return vec4f(north, west);
}`
    : "";

export const SMAA_BLEND_WGSL =
  typeof ENGINE_SMAA === "undefined" || ENGINE_SMAA
    ? `${OUTPUT}
@fragment fn mainFragment(in: PassOut) -> @location(0) vec4f {
  let pixel = 1.0 / vec2f(textureDimensions(uTexture));
  let dx = vec2f(pixel.x, 0.0);
  let dy = vec2f(0.0, pixel.y);
  let w = textureSampleLevel(uWeights, uWeightsSampler, in.vUv, 0.0);
  let h = vec2f(textureSampleLevel(uWeights, uWeightsSampler, in.vUv + dx, 0.0).a, w.b);
  let v = vec2f(textureSampleLevel(uWeights, uWeightsSampler, in.vUv + dy, 0.0).g, w.r);
  let horizontal = max(h.x, h.y) > max(v.x, v.y);
  let strength = select(v, h, horizontal);
  let axis = select(dy, dx, horizontal);
  var color: vec4f;
  if (strength.x + strength.y < 0.00001) {
    color = textureSampleLevel(uTexture, uTextureSampler, in.vUv, 0.0);
  } else {
    let a = textureSampleLevel(uTexture, uTextureSampler, in.vUv + axis * strength.x, 0.0);
    let b = textureSampleLevel(uTexture, uTextureSampler, in.vUv - axis * strength.y, 0.0);
    color = mix(a, b, strength.y / (strength.x + strength.y));
  }
  return displayColor(color, in.position.xy);
}`
    : "";
