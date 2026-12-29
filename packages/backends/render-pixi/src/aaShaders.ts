import { FXAA_NOTICE } from "@takten/render/aa";
const DECLARATIONS = `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 vUv;
out vec4 finalColor;
uniform sampler2D uTexture;`;

const OUTPUT = `layout(std140) uniform passValues { float uDither; };
vec4 displayColor(vec4 color) {
  float noise = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
  vec3 rgb = color.rgb + (noise - 0.5) * uDither * color.a;
  return vec4(clamp(rgb, 0.0, color.a), color.a);
}`;

// FXAA 3.11 Quality preset 12. Follow whichever signal has more contrast,
// display luma or coverage, so both black and white silhouettes work on transparent targets.
export function fxaaFragment() {
  return `${DECLARATIONS}
/* ${FXAA_NOTICE} */
${OUTPUT}
vec2 contrastAt(vec2 uv) {
  vec4 c = textureLod(uTexture, uv, 0.0);
  return vec2(dot(c.rgb, vec3(0.299, 0.587, 0.114)), c.a);
}
vec2 endOfSpan(vec2 origin, vec2 stepUv, float midpoint, float threshold, int channel) {
  const float stride[4] = float[4](1.5, 2.0, 4.0, 12.0);
  float distancePx = 1.0;
  float difference = 0.0;
  for (int i = 0; i < 4; i++) {
    difference = contrastAt(origin + stepUv * distancePx)[channel] - midpoint;
    if (abs(difference) >= threshold) break;
    distancePx += stride[i];
  }
  return vec2(distancePx, difference);
}
vec4 antialias(vec2 uv) {
  vec2 pixel = 1.0 / vec2(textureSize(uTexture, 0));
  vec2 dx = vec2(pixel.x, 0.0);
  vec2 dy = vec2(0.0, pixel.y);
  vec4 center = textureLod(uTexture, uv, 0.0);
  vec2 middle = vec2(dot(center.rgb, vec3(0.299, 0.587, 0.114)), center.a);
  vec2 north = contrastAt(uv - dy);
  vec2 south = contrastAt(uv + dy);
  vec2 west = contrastAt(uv - dx);
  vec2 east = contrastAt(uv + dx);
  vec2 peak = max(middle, max(max(north, south), max(west, east)));
  vec2 span = peak - min(middle, min(min(north, south), min(west, east)));
  int channel = span.y > span.x ? 1 : 0;
  float contrast = span[channel];
  if (contrast < max(0.0312, 0.125 * peak[channel])) return center;

  float m = middle[channel];
  float n = north[channel];
  float s = south[channel];
  float w = west[channel];
  float e = east[channel];
  float nw = contrastAt(uv - dx - dy)[channel];
  float ne = contrastAt(uv + dx - dy)[channel];
  float sw = contrastAt(uv - dx + dy)[channel];
  float se = contrastAt(uv + dx + dy)[channel];
  float horizontal = 2.0 * abs(n + s - 2.0*m) + abs(ne + se - 2.0*e) + abs(nw + sw - 2.0*w);
  float vertical = 2.0 * abs(w + e - 2.0*m) + abs(nw + ne - 2.0*n) + abs(sw + se - 2.0*s);
  bool alongX = horizontal >= vertical;
  vec2 pair = alongX ? vec2(n, s) : vec2(w, e);
  bool negative = abs(pair.x - m) >= abs(pair.y - m);
  float neighbor = negative ? pair.x : pair.y;
  float midpoint = (m + neighbor) * 0.5;
  float threshold = abs(neighbor - m) * 0.25;
  vec2 normal = (alongX ? dy : dx) * (negative ? -1.0 : 1.0);
  vec2 tangent = alongX ? dx : dy;
  vec2 origin = uv + normal * 0.5;
  vec2 a = endOfSpan(origin, -tangent, midpoint, threshold, channel);
  vec2 b = endOfSpan(origin, tangent, midpoint, threshold, channel);
  vec2 closer = a.x < b.x ? a : b;
  bool crosses = (closer.y < 0.0) != (m < midpoint);
  float offset = crosses ? 0.5 - closer.x / (a.x + b.x) : 0.0;
  float average = (2.0 * (n + s + w + e) + nw + ne + sw + se) / 12.0;
  float subpixel = smoothstep(0.0, 1.0, abs(average - m) / contrast);
  return textureLod(uTexture, uv + normal * max(offset, 0.75 * subpixel * subpixel), 0.0);
}
void main() {
  finalColor = displayColor(antialias(vUv));
}`;
}

// Color and coverage edges. Every texel is written, including clear areas of reused attachments.
export function smaaEdgesFragment() {
  return `${DECLARATIONS}
float delta(vec4 c, vec2 uv) {
  vec4 d = abs(c - textureLod(uTexture, uv, 0.0));
  return max(max(d.r, d.g), max(d.b, d.a));
}
void main() {
  vec2 pixel = 1.0 / vec2(textureSize(uTexture, 0));
  vec2 dx = vec2(pixel.x, 0.0);
  vec2 dy = vec2(0.0, pixel.y);
  vec4 c = textureLod(uTexture, vUv, 0.0);
  vec2 diff = vec2(delta(c, vUv - dx), delta(c, vUv - dy));
  vec2 edges = step(vec2(0.1), diff);
  if (edges.x + edges.y > 0.0) {
    vec2 peak = max(diff, vec2(delta(c, vUv + dx), delta(c, vUv + dy)));
    peak = max(peak, vec2(delta(c, vUv - 2.0*dx), delta(c, vUv - 2.0*dy)));
    edges *= step(vec2(max(peak.x, peak.y)), 2.0 * diff);
  }
  finalColor = vec4(edges, 0.0, 1.0);
}`;
}

// SMAA 1x. Search in pixel units to keep the quarter-texel offsets exact on odd-sized views.
export function smaaWeightsFragment() {
  return `${DECLARATIONS}
uniform sampler2D uArea;
uniform sampler2D uSearch;
layout(std140) uniform passValues { float uHigh; };
vec2 edges(vec2 p) {
  return textureLod(uTexture, p / vec2(textureSize(uTexture, 0)), 0.0).rg;
}
vec2 area(vec2 p) {
  return textureLod(uArea, (p + 0.5) / vec2(160.0, 80.0), 0.0).rg;
}
// Normalize vertical searches to the horizontal convention (crossing, line).
vec2 along(vec2 p, vec2 axis) {
  vec2 e = edges(p);
  return axis.x > 0.0 ? e : e.gr;
}
float endOfLine(vec2 p, vec2 axis, float direction) {
  float distancePx = direction > 0.0 ? 1.25 : -0.25;
  vec2 e = vec2(0.0, 1.0);
  int limit = uHigh > 0.0 ? 16 : 8;
  for (int i = 0; i < limit; i++) {
    e = along(p + distancePx * axis - 0.125 * axis.yx, axis);
    distancePx += 2.0 * direction;
    if (e.g <= 0.8281 || e.r > 0.0) break;
  }
  vec2 bias = vec2(direction > 0.0 ? 33.5 : 0.5, 32.5);
  vec2 uv = (vec2(32.0, -32.0) * e + bias) / vec2(64.0, 16.0);
  float lengthPx = textureLod(uSearch, uv, 0.0).r * (255.0 / 127.0);
  return distancePx - direction * (3.25 - lengthPx);
}
vec2 lineWeights(vec2 p, vec2 axis) {
  vec2 ends = vec2(endOfLine(p, axis, -1.0), endOfLine(p, axis, 1.0));
  vec2 a = p + axis * ends.x;
  vec2 b = p + axis * (ends.y + 1.0);
  vec2 across = axis.yx;
  vec2 crossing = vec2(along(a - 0.25 * across, axis).r, along(b - 0.25 * across, axis).r);
  vec2 d = abs(round(ends));
  vec2 weights = area(16.0 * round(4.0 * crossing) + sqrt(d));
  if (uHigh > 0.0) {
    vec2 sides = step(d, d.yx);
    vec2 rounding = 0.75 * sides / (sides.x + sides.y);
    vec2 nearCorner = vec2(along(a + across, axis).r, along(b + across, axis).r);
    vec2 farCorner = vec2(along(a - 2.0 * across, axis).r, along(b - 2.0 * across, axis).r);
    weights *= clamp(1.0 - vec2(dot(rounding, nearCorner), dot(rounding, farCorner)), 0.0, 1.0);
  }
  return weights;
}
// A diagonal continues while each step crosses both edges of a stair.
vec3 endOfDiagonal(vec2 p, vec2 direction, bool flipped) {
  vec2 e = vec2(0.0);
  for (int i = 0; i < 8; i++) {
    p += direction;
    e = edges(p);
    if (flipped) e.r = edges(p + vec2(1.0, 0.0)).r;
    if (e.r + e.g < 1.8) return vec3(float(i), 0.0, round(e.g));
  }
  return vec3(7.0, 1.0, 1.0);
}
vec2 diagonalWeights(vec2 p, float west) {
  vec2 x = vec2(1.0, 0.0);
  vec2 y = vec2(0.0, 1.0);
  vec2 weights = vec2(0.0);
  vec3 a = vec3(0.0);
  if (west > 0.5) a = endOfDiagonal(p, y - x, false);
  vec3 b = endOfDiagonal(p, x - y, false);
  vec2 d = vec2(a.x + a.z, b.x);
  if (d.x + d.y > 2.0) {
    vec2 left = p + d.x * (y - x);
    vec2 right = p + d.y * (x - y);
    vec2 crossA = vec2(edges(left - x).g, edges(left).r);
    vec2 crossB = vec2(edges(right + x).g, edges(right + x - y).r);
    vec2 codes = round(vec2(dot(crossA, vec2(2.0, 1.0)), dot(crossB, vec2(2.0, 1.0))));
    weights += area(vec2(80.0, 0.0) + d + 20.0 * codes * (1.0 - vec2(a.y, b.y)));
  }
  a = endOfDiagonal(p, -x - y, true);
  b = vec3(0.0);
  if (edges(p + x).r > 0.5) b = endOfDiagonal(p, x + y, true);
  d = vec2(a.x, b.x + b.z);
  if (d.x + d.y > 2.0) {
    vec2 left = p - d.x * (x + y);
    vec2 right = p + d.y * (x + y);
    vec2 crossA = vec2(edges(left - x).g, edges(left - y).r);
    vec2 crossB = edges(right + x).gr;
    vec2 codes = round(vec2(dot(crossA, vec2(2.0, 1.0)), dot(crossB, vec2(2.0, 1.0))));
    weights += area(vec2(80.0, 0.0) + d + 20.0 * codes * (1.0 - vec2(a.y, b.y))).gr;
  }
  return weights;
}
void main() {
  vec2 p = floor(vUv * vec2(textureSize(uTexture, 0))) + 0.5;
  vec2 e = edges(p);
  vec4 weights = vec4(0.0);
  if (e.g > 0.5) {
    if (uHigh > 0.0) weights.rg = diagonalWeights(p, e.r);
    if (weights.r + weights.g == 0.0) weights.rg = lineWeights(p, vec2(1.0, 0.0));
    else e.r = 0.0;
  }
  if (e.r > 0.5) weights.ba = lineWeights(p, vec2(0.0, 1.0));
  finalColor = weights;
}`;
}

export function smaaBlendFragment() {
  return `${DECLARATIONS}
uniform sampler2D uWeights;
${OUTPUT}
void main() {
  vec2 pixel = 1.0 / vec2(textureSize(uTexture, 0));
  vec2 dx = vec2(pixel.x, 0.0);
  vec2 dy = vec2(0.0, pixel.y);
  vec4 w = textureLod(uWeights, vUv, 0.0);
  vec2 h = vec2(textureLod(uWeights, vUv + dx, 0.0).a, w.b);
  vec2 v = vec2(textureLod(uWeights, vUv + dy, 0.0).g, w.r);
  bool horizontal = max(h.x, h.y) > max(v.x, v.y);
  vec2 strength = horizontal ? h : v;
  vec2 axis = horizontal ? dx : dy;
  vec4 color;
  if (strength.x + strength.y < 0.00001) {
    color = textureLod(uTexture, vUv, 0.0);
  } else {
    vec4 a = textureLod(uTexture, vUv + axis * strength.x, 0.0);
    vec4 b = textureLod(uTexture, vUv - axis * strength.y, 0.0);
    color = mix(a, b, strength.y / (strength.x + strength.y));
  }
  finalColor = displayColor(color);
}`;
}
