import { decodeVisibilityNormalGL } from "./visibilityGL";

// Roberts cross over the same four texels as inkGPU. Suppress the depth
// gradient along a smooth tangent plane before applying grazing compensation.
export const inkGL = `
${decodeVisibilityNormalGL}
uniform highp sampler2D tkInkSurface;
#ifndef TK_EDGE_SHADOW
uniform highp sampler2D tkEdgeDepth;
#endif
uniform highp mat4 tkInkInverse;
uniform highp vec4 tkInkColor;
uniform highp vec3 tkInkThresholds;
float tkInkFactor(vec2 uv) {
  ivec2 size = textureSize(tkInkSurface, 0);
  ivec2 p = ivec2(uv * vec2(size));
  vec3 point[4], normal[4];
  int sky = 0;
  for (int i=0; i<4; ++i) {
    ivec2 q = clamp(p + ivec2(i & 1, -(i >> 1)), ivec2(0), size - 1);
    float d = texelFetch(tkEdgeDepth, q, 0).r;
    if (d == tkDepthClear) { ++sky; continue; }
    vec2 ndc = (vec2(q) + 0.5) * 2.0 / vec2(size) - 1.0;
    vec4 v = tkInkInverse * vec4(ndc, tkDepthNdc(d), 1.0);
    point[i] = v.xyz / v.w;
    normal[i] = tkDecodeVisibilityNormal(texelFetch(tkInkSurface, q, 0).rg);
  }
  if (sky > 0) return sky == 4 ? 0.0 : 1.0;
  vec3 view = tkInkInverse[2].w == 0.0 ? vec3(0,0,1) : normalize(point[0]);
  float graze = 1.0 - clamp(abs(dot(normal[0],view)),0.0,1.0);
  float threshold = tkInkThresholds.x * (1.0 + tkInkThresholds.z * graze * graze * graze);
  vec2 grad = vec2(0.0);
  for (int i=0; i<2; ++i) {
    vec3 delta = point[i] - point[3-i];
    float jump = max(abs(dot(delta,normal[i])), abs(dot(delta,normal[3-i])));
    float z = max(1e-5, min(abs(point[i].z),abs(point[3-i].z)));
    vec2 pair = vec2(min(jump,abs(delta.z))/z, length(normal[i]-normal[3-i]));
    grad += pair * pair;
  }
  vec2 strength = sqrt(grad*0.5)/vec2(threshold,tkInkThresholds.y);
  return smoothstep(0.8,1.2,max(strength.x,strength.y));
}`;
