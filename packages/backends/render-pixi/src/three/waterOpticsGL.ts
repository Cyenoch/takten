import { spatialDepthGLSL } from "./depth";
import { gerstnerShader, rippleGradient, waterFields } from "./waterFields";
import { nearestGL, reflectionGeometryGL, traceRayGL } from "./reflectionTrace";
import { causticVisibility } from "./waterShadows";

declare const ENGINE_SPATIAL_SSR: boolean | undefined;
const traceWater = typeof ENGINE_SPATIAL_SSR === "undefined" || ENGINE_SPATIAL_SSR;

export const waterVertexGL = `precision highp float;
uniform mat4 tkWaves;
uniform vec4 tkPhases;
uniform mat3 tkBasis;
varying vec3 tkPosition, tkWorld, tkNormal;
varying float tkJacobian;
${gerstnerShader("glsl")}
void main() {
  vec3 base = (modelMatrix * vec4(position, 1.0)).xyz;
  vec2 point = (base * tkBasis).xz;
  mat3 wave = tkGerstner(point, tkWaves, tkPhases);
  tkWorld = base + tkBasis * wave[0];
  tkNormal = wave[1];
  tkJacobian = wave[2].x;
  tkPosition = (viewMatrix * vec4(tkWorld, 1.0)).xyz;
  gl_Position = projectionMatrix * vec4(tkPosition, 1.0);
}`;

export const waterOpticsGL = `
varying float tkJacobian;
uniform highp sampler2D tkOpaque, tkDepth, tkMap, tkSecond;
uniform highp usampler2D tkOdd, tkEven;
uniform highp sampler2D tkRipples;
uniform vec4 tkDomain;
uniform vec4 tkTrace;
uniform mat4 tkInverse;
uniform mat3 tkBasis;
uniform vec4 tkOptics, tkDetail, tkFoamParams;
uniform vec3 tkAbsorption, tkScatter, tkSun, tkRadiance;
${spatialDepthGLSL}
${waterFields("glsl")}
${rippleGradient("glsl")}
${causticVisibility("glsl")}
${nearestGL}
${
  traceWater
    ? `
uniform mat4 tkProject;
uniform highp sampler2D tkSurface;
${reflectionGeometryGL}
${traceRayGL}`
    : ""
}

vec3 tkWaterView(vec2 uv, float raw) {
  vec4 p = tkInverse * vec4(uv * 2.0 - 1.0, tkDepthNdc(raw), 1.0);
  return p.xyz / max(p.w, 1e-7);
}

// Each Kawase step reaches 0.75 source texels plus its bilinear footprint.
// Their geometric sum plus the final bilinear sample fits in 2.75 mip texels.
bool tkBlocked(vec2 uv, ivec2 size, float surface, float lod) {
  int mip = int(ceil(lod));
  int level = mip == 0 ? 0 : min(mip + 1, int(tkTrace.w));
  ivec2 count = max(size >> level, ivec2(1));
  vec2 radius = mip == 0 ? 0.5 / vec2(size) : 2.75 / vec2(textureSize(tkOpaque, mip));
  // A resolved edge texel can contain foreground color even if its depth sample missed.
  radius += tkDetail.z / vec2(size);
  ivec2 lo = max(ivec2(floor((uv - radius) * vec2(count))), ivec2(0));
  ivec2 hi = min(ivec2(floor((uv + radius) * vec2(count))), count - 1);
  for (int y = lo.y; y <= hi.y; ++y) {
    for (int x = lo.x; x <= hi.x; ++x) {
      if (tkDepthInFront(tkNearest(ivec2(x,y), level), surface)) return true;
    }
  }
  return false;
}

void main() {
  ivec2 size = textureSize(tkDepth, 0);
  vec2 screen = gl_FragCoord.xy / vec2(size);
  float time = tkOptics.z;
  vec2 coords = (tkWorld * tkBasis).xz;
  vec3 wake = tkWake(coords, tkDomain);
  vec2 detail = (texture2D(tkMap, coords * 0.43 + vec2(0.031, -0.017) * time).rg * 2.0 - 1.0) * tkDetail.x;
  detail += (texture2D(tkSecond, coords * 1.27 + vec2(-0.023, 0.041) * time).rg * 2.0 - 1.0) * tkDetail.y;
  detail += wake.xy;
  vec3 normal = normalize(mat3(viewMatrix) * tkBasis * (tkNormal + vec3(detail.x, 0.0, detail.y)));
  vec3 incident = isOrthographic ? vec3(0.0, 0.0, -1.0) : normalize(tkPosition);
  float raw = texelFetch(tkDepth, ivec2(gl_FragCoord.xy), 0).r;
  float gap = raw == tkDepthClear ? 1.0 : max(0.0, tkPosition.z - tkWaterView(screen, raw).z);
  vec2 shift = normal.xy * tkOptics.x;
  vec2 uv = screen + shift * min(gap, 1.0);
  if (any(lessThan(uv, vec2(0.0))) || any(greaterThanEqual(uv, vec2(1.0))) ||
      tkBlocked(uv, size, gl_FragCoord.z, 0.0)) uv = screen;
  else {
    // At grazing angles a distant wall can be behind this fragment in view depth
    // while still being on the camera side of the receiver plane.
    float candidate = texelFetch(tkDepth, ivec2(uv * vec2(size)), 0).r;
    vec3 up = mat3(viewMatrix) * tkBasis[1];
    float height = dot(tkWaterView(uv, candidate) - tkPosition, up);
    if (candidate != tkDepthClear && height * dot(-tkPosition, up) > 0.0) uv = screen;
    else raw = candidate;
  }
  bool hasBed = raw != tkDepthClear;
  vec3 point = tkWaterView(uv, raw);
  float depth = hasBed ? max(0.0, tkPosition.z - point.z) : 1e6;
  float lod = hasBed ? min(tkOptics.w, tkOptics.y * depth) : 0.0;
  // A coarse cell can cover a nearby silhouette outside the desired blur.
  // Select the broadest uncontaminated level instead of snapping to clear water.
  while (lod > 0.0 && tkBlocked(uv, size, gl_FragCoord.z, lod)) lod = ceil(lod) - 1.0;
  vec3 bed = textureLod(tkOpaque, uv, lod).rgb;
  vec3 world = cameraPosition + (vec4(point, 0.0) * viewMatrix).xyz;
  vec3 n = cross(dFdx(world), dFdy(world));
  n /= max(length(n), 1e-8);
  float facing = max(0.0, dot(tkSun, n));
  float altitude = dot(tkSun, tkBasis[1]);
  if (hasBed && altitude > 0.0 && tkFoamParams.z > 0.0 && any(greaterThan(tkRadiance, vec3(0.0)))) {
    float travel = max(0.0, dot(tkWorld - world, tkBasis[1])) / max(altitude, 0.01);
    vec2 projected = ((world + travel * tkSun) * tkBasis).xz;
    float light = tkCaustic(projected, time) * tkFoamParams.z * exp(-depth * tkFoamParams.w);
    float visible = tkSunlight(world, n, -point.z, 2.0 * tkDepthClear - 1.0);
    bed += bed * tkRadiance * (light * facing * altitude * visible);
  }
  vec3 through = hasBed ? exp(-depth * tkAbsorption) : vec3(0.0);
  vec3 body = mix(tkScatter, bed, through);
  float crest = 1.0 - smoothstep(0.2, 0.55, tkJacobian);
  float foam = tkFoam(coords, time, depth, tkFoamParams, max(crest, wake.z));
  float cosine = clamp(abs(dot(incident, normal)), 0.0, 1.0);
  float fresnel = 0.02 + 0.98 * pow(1.0 - cosine, 5.0);
  vec3 ray = reflect(incident, normal);
  vec2 bend = (normal - mat3(viewMatrix) * tkBasis[1]).xy * tkOptics.x;
  vec4 reflection = tkIncoming(tkWorld, ray, vec2(-bend.x, bend.y));
  vec3 reflected = reflection.rgb;
  ${
    traceWater
      ? `if (reflection.a == 0.0 && tkTrace.x > tkEnvironment.z && -tkPosition.z < tkTrace.y) {
    vec4 hit = tkTraceRay(screen, gl_FragCoord.z, tkPosition, ray, cosine, tkEnvironment.z);
    reflected = hit.rgb + reflected * (1.0 - hit.a);
  }`
      : ""
  }
  vec3 color = mix(body * tkTint, reflected, fresnel);
  gl_FragColor = vec4(mix(color, vec3(0.92, 0.97, 1.0), foam), 1.0);
}`;
