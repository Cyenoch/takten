import { hasArrayUniforms, type ShaderDef, type QualityTier } from "@takten/render";

import { hasGlobalArrayUniforms } from "./customUniforms";
import { WRAP_CODE, customCode, meshSampling } from "./meshNode";

export const LIGHT_VERTEX = `#version 300 es
in vec2 aPosition;
in vec4 aCentre;
in vec4 aColor;
in vec4 aCone;
in vec4 aShadow;
in float aDistance;
uniform mat3 uProjectionMatrix;
uniform mat3 uWorldTransformMatrix;
uniform mat3 uTransformMatrix;
out vec2 vOffset;
flat out vec4 vCentre;
flat out vec4 vColor;
flat out vec4 vCone;
flat out vec4 vShadow;
flat out float vDistance;
void main() {
  vOffset = (aPosition * 2.0 - 1.0) * aCentre.z;
  vCentre = aCentre;
  vColor = aColor;
  vCone = aCone;
  vShadow = aShadow;
  vDistance = aDistance;
  mat3 mvp = uProjectionMatrix * uWorldTransformMatrix * uTransformMatrix;
  gl_Position = vec4((mvp * vec3(aCentre.xy + vOffset, 1.0)).xy, 0.0, 1.0);
}`;

/** Samples along the shadow map: to find the occluder, and to blur its edge. Without any the edge is hard. */
export const TAPS = {
  low: { search: 0, blur: 0 },
  medium: { search: 4, blur: 6 },
  high: { search: 8, blur: 16 },
} as const;

/** `normals`: also reads the normal buffer. */
export const lightFragment = (tier: QualityTier, normals: boolean): string => `#version 300 es
precision highp float;
precision highp sampler2D;
#define SEARCH ${TAPS[tier].search}
#define BLUR ${TAPS[tier].blur}
#define NORMALS ${normals ? 1 : 0}
const float TAU = 6.283185307;
in vec2 vOffset;
flat in vec4 vCentre;
flat in vec4 vColor;
flat in vec4 vCone;
flat in vec4 vShadow;
flat in float vDistance;
uniform sampler2D uShadowMap;
uniform sampler2D uCookie;
uniform sampler2D uNormals;
layout(std140) uniform lightValues {
  vec4 uCookieFrame;
  float uCookieOn;
  float uMix;
  vec2 uBufferSize;
};
out vec4 finalColor;

float blockerAt(float bin) {
  float bins = float(textureSize(uShadowMap, 0).x);
  // Angles go round; parallel rays end at the edge.
  float i = vShadow.x > 0.5 ? clamp(bin, 0.0, bins - 1.0) : mod(bin, bins);
  return texelFetch(uShadowMap, ivec2(int(i), int(vShadow.y)), 0).r;
}

/** 1 where the ray reaches this depth, filtered between two bins. */
float reaches(float x, float depth) {
  float i = floor(x - 0.5);
  return mix(step(depth, blockerAt(i)), step(depth, blockerAt(i + 1.0)), x - 0.5 - i);
}

float visibility(float dist) {
  if (vShadow.y < 0.0) return 1.0;
  float bins = float(textureSize(uShadowMap, 0).x);
  float range = vCentre.z;
  bool sun = vShadow.x > 0.5;
  float span = sun ? 2.0 * range + vDistance : range;
  float away = sun ? dot(vOffset, vCone.xy) + range + vDistance : dist;
  float x = sun
    ? (dot(vOffset, vec2(-vCone.y, vCone.x)) / range * 0.5 + 0.5) * bins
    : atan(vOffset.y, vOffset.x) / TAU * bins;
  // Half a unit, so that an edge does not shade itself.
  float depth = (away - 0.5) / span;
#if BLUR > 0
  float softness = vShadow.z;
  if (softness > 0.0) {
    // World units across the light to bins, at this distance.
    float toBins = sun ? bins / (2.0 * range) : bins / (TAU * max(dist, 1.0));
    float reach = min(sun ? softness * away : softness * 4.0, 0.06 * bins / toBins) * toBins;
    float sum = 0.0;
    float found = 0.0;
    for (int i = 0; i < SEARCH; i++) {
      float at = (float(i) + 0.5) / float(SEARCH) * 2.0 - 1.0;
      float blocker = blockerAt(floor(x + at * reach));
      float hit = step(blocker, depth);
      sum += blocker * hit;
      found += hit;
    }
    if (found > 0.0) {
      float blocker = sum / found * span;
      float width = sun ? softness * (away - blocker) : softness * (away - blocker) / max(blocker, 1.0);
      float blur = clamp(width * toBins, 0.5, max(reach, 0.5));
      float light = 0.0;
      float total = 0.0;
      for (int i = 0; i < BLUR; i++) {
        float at = (float(i) + 0.5) / float(BLUR) * 2.0 - 1.0;
        float weight = 1.0 - 0.7 * at * at;
        light += weight * reaches(x + at * blur, depth);
        total += weight;
      }
      return light / total;
    }
  }
#endif
  return reaches(x, depth);
}

void main() {
  bool sun = vShadow.x > 0.5;
  float range = vCentre.z;
  float dist = length(vOffset);
  float strength = 1.0;
  if (!sun) {
    if (dist >= range) discard;
    float t = dist / range;
    strength = pow(max(1.0 - t * t, 1e-6), vColor.w);
    strength *= smoothstep(vCone.z, vCone.w, dot(vOffset, vCone.xy) / max(dist, 1e-3));
  }
  vec3 color = vColor.rgb;
  if (uCookieOn > 0.5) {
    vec2 local = vec2(dot(vOffset, vCone.xy), dot(vOffset, vec2(-vCone.y, vCone.x)));
    vec4 cookie = texture(uCookie, uCookieFrame.xy + (local / range * 0.5 + 0.5) * uCookieFrame.zw);
    // Premultiplied already.
    color *= cookie.rgb;
  }
  strength *= mix(1.0, visibility(dist), vShadow.w);
#if NORMALS
  vec4 surface = texture(uNormals, gl_FragCoord.xy / uBufferSize);
  // Blue is 0 where nothing has a normal map, and 0.5 to 1 is how shiny it is.
  if (surface.b > 0.25) {
    vec2 slope = surface.rg * 2.0 - 1.0;
    vec3 normal = normalize(vec3(slope, sqrt(max(1.0 - dot(slope, slope), 0.04))));
    vec3 toLight = sun
      ? normalize(vec3(-vCone.xy * (1.0 - vCentre.w), max(vCentre.w, 0.01)))
      : normalize(vec3(-vOffset, max(vCentre.w, 0.01)));
    float shine = pow(max(dot(normal, normalize(toLight + vec3(0.0, 0.0, 1.0))), 0.0), 32.0);
    // A flat surface gets the same light as one without a normal map, and slopes more or less than that.
    strength *= max(1.0 + dot(normal, toLight) - toLight.z, 0.0) + shine * (surface.b * 2.0 - 1.0);
  }
#endif
  finalColor = uMix > 0.5
    ? vec4(color * 0.5 * clamp(strength, 0.0, 1.0), clamp(strength, 0.0, 1.0))
    : vec4(color * 0.5 * strength, 0.0);
}`;

/**
 * Multiplies the picture with the light buffer. Light above 1 is held below the limit here, see `LightExposure2D`: once
 * it is in the picture, bright parts are white and their drawing is lost. The noise hides steps of an 8-bit buffer in
 * dark gradients.
 */
export const COMPOSITE_FRAGMENT = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uLight;
layout(std140) uniform passValues {
  float uDither;
  float uLimit;
};
out vec4 finalColor;
void main() {
  float noise = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
  vec3 light = texture(uLight, vUv).rgb;
  float peak = max(light.r, max(light.g, light.b)) * 2.0;
  if (peak > 1.0) {
    float room = max(uLimit - 1.0, 1e-3);
    light *= (1.0 + room * (1.0 - exp((1.0 - peak) / room))) / peak;
  }
  finalColor = vec4(light + (noise - 0.5) * uDither, 1.0);
}`;

export const COPY_FRAGMENT = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uTexture;
out vec4 finalColor;
void main() {
  finalColor = texture(uTexture, vUv);
}`;

/**
 * What the normal buffer holds: the slope in the world in red and green, and "has a normal map" and how shiny it is in
 * blue. `slope` is read from the map, `right` and `down` are where the axes of the picture point in the world.
 */
export const SURFACE_CODE = `
const vec4 FLAT = vec4(0.5, 0.5, 0.0, 1.0);
vec4 surface(vec4 map, vec2 right, vec2 down, float strength, float specular) {
  vec2 slope = (map.rg * 2.0 - 1.0) * vec2(1.0, -1.0) * strength;
  vec2 world = right * slope.x + down * slope.y;
  world /= max(1.0, length(world) / 0.98);
  return vec4(world * 0.5 + 0.5, 0.5 + 0.5 * clamp(specular, 0.0, 1.0), 1.0);
}`;

export const SURFACE_VERTEX = `#version 300 es
in vec2 aPosition; // in the world
in vec4 aUv; // of the picture and of the normal map
in vec4 aSurface; // 1 with a normal map, strength, specular, alpha
in vec4 aAxes; // Right and down for a sprite, zero for a mesh.
uniform mat3 uProjectionMatrix;
uniform mat3 uWorldTransformMatrix;
out vec2 vWorld;
out vec2 screenUv;
out vec4 vUv;
flat out vec4 vSurface;
flat out vec4 vAxes;
void main() {
  vWorld = aPosition;
  vUv = aUv;
  vSurface = aSurface;
  vAxes = aAxes.xy == vec2(0.0) || aAxes.zw == vec2(0.0)
    ? vec4(0.0) : vec4(normalize(aAxes.xy), normalize(aAxes.zw));
  mat3 mvp = uProjectionMatrix * uWorldTransformMatrix;
  gl_Position = vec4((mvp * vec3(aPosition, 1.0)).xy, 0.0, 1.0);
  screenUv = vec2(gl_Position.x, gl_Position.y * sign(uProjectionMatrix[1][1])) * 0.5 + 0.5;
}`;

/** Where a place is in the two images, for uvs that count pictures. */
const repeating = (material: boolean) => `
layout(std140) uniform repeated {
  ${material ? "" : "mat3 uTextureMatrix; vec4 uTextureLimits;"}
  mat3 uNormalMatrix;
  vec4 uNormalLimits;
  ${material ? "" : "vec2 uWrap;"}
};
${material ? "" : WRAP_CODE}
vec2 within(mat3 region, vec4 limits, vec2 uv) {
  return clamp((region * vec3(uv, 1.0)).xy, limits.xy, limits.zw);
}`;

/**
 * Sprites supply their axes directly. Meshes derive them from the UVs on each triangle so they
 * follow bent skins. With `repeats`, the UVs count pictures and every second one can be mirrored.
 */
export const surfaceFragment = (repeats: boolean, def?: ShaderDef): string => `#version 300 es
precision highp float;
in vec2 vWorld;
in vec4 vUv;
flat in vec4 vSurface;
flat in vec4 vAxes;
${def ? meshSampling(def) : "uniform sampler2D uTexture;"}
uniform sampler2D uNormalMap;
out vec4 finalColor;
${SURFACE_CODE}
${repeats ? repeating(!!def) : ""}
${def ? "const vec4 custom = vec4(0.0);" + customCode(def) : ""}
vec2 unit(vec2 v) { return v / max(length(v), 1e-9); }
void main() {
  vec2 worldX = dFdx(vWorld);
  vec2 worldY = dFdy(vWorld);
  vec2 uvX = dFdx(vUv.xy);
  vec2 uvY = dFdy(vUv.xy);
  vec2 right = vAxes.xy;
  vec2 down = vAxes.zw;
  if (vAxes == vec4(0.0)) {
    float side = sign(uvX.x * uvY.y - uvY.x * uvX.y);
    right = unit(worldX * uvY.y - worldY * uvX.y) * side;
    down = unit(worldY * uvX.x - worldX * uvY.x) * side;
  }
  ${
    repeats
      ? `vec2 uv = wrapped(vUv.xy);
  vec2 mirrored = vec2(equal(uWrap, vec2(2.0))) * step(1.0, mod(vUv.xy, 2.0));
  right *= 1.0 - 2.0 * mirrored.x;
  down *= 1.0 - 2.0 * mirrored.y;
  vec4 map = texture(uNormalMap, within(uNormalMatrix, uNormalLimits, uv));
  ${def && hasGlobalArrayUniforms(def.globals) ? "_taktenInitGlobals();" : ""}
  ${def && hasArrayUniforms(def) ? "_taktenInitParams();" : ""}
  float alpha = ${def ? "effect(vUv.xy)" : "texture(uTexture, within(uTextureMatrix, uTextureLimits, uv))"}.a * vSurface.w;`
      : `vec4 map = texture(uNormalMap, vUv.zw);
  float alpha = texture(uTexture, vUv.xy).a * vSurface.w;`
  }
  finalColor = (vSurface.x < 0.5 ? FLAT : surface(map, right, down, vSurface.y, vSurface.z)) * alpha;
}`;
