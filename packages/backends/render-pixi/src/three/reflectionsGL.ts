import {
  NoBlending,
  ShaderMaterial,
  type Texture,
  type WebGLRenderer,
  type WebGLRenderTarget,
} from "three";
import { FullScreenQuad } from "three/addons/postprocessing/Pass.js";
import { spatialDepthGLSL } from "./depth";
import { ReflectionUniforms, resolveBlend, type ReflectionPipeline } from "./reflections";
import { nearestGL, reflectionGeometryGL, traceRayGL } from "./reflectionTrace";

export function reflectionsGL(renderer: WebGLRenderer): ReflectionPipeline<WebGLRenderTarget> {
  const surface = `precision highp float;
precision highp int;
uniform highp sampler2D tkDepth, tkSurface;
uniform mat4 tkInverse;
uniform vec4 tkTrace;
${spatialDepthGLSL}

float tkMetal(float packedFactor) {
  return float(int(round(packedFactor * 255.0)) & 127) / 127.0;
}
${reflectionGeometryGL}
// Align the same top-left sample of each 2x2 footprint on GL and GPU.
ivec2 tkOffset(ivec2 size) {
  return ivec2(0, 1 - (size.y & 1));
}
`;

  const trace =
    surface +
    `
uniform mat4 tkProject;
uniform highp usampler2D tkOdd, tkEven;
uniform highp sampler2D tkOpaque;

${nearestGL}
${traceRayGL}
vec4 tkReflection() {
  ivec2 size = textureSize(tkDepth, 0);
  ivec2 pixel = ivec2(gl_FragCoord.xy) * 2 + tkOffset(size);
  vec4 factors = texelFetch(tkSurface, pixel, 0);
  float depth = texelFetch(tkDepth, pixel, 0).r;
  float roughness = factors.b;
  if (roughness >= tkTrace.x || depth == tkDepthClear) return vec4(0.0);
  vec2 uv = (vec2(pixel) + 0.5) / vec2(size);
  vec3 p = tkView(uv, depth);
  if (-p.z >= tkTrace.y) return vec4(0.0);
  vec3 n = tkDecodeNormal(factors.rg);
  vec3 incident = tkProject[3][3] == 0.0 ? normalize(p) : vec3(0.0, 0.0, -1.0);
  float facing = -dot(incident, n);
  if (facing <= 0.0) return vec4(0.0);
  vec3 ray = reflect(incident, n);
  return tkTraceRay(uv, depth, p, ray, facing, roughness);
}
void main() {
  gl_FragColor = tkReflection();
}`;

  const resolve =
    surface +
    `
uniform highp sampler2D tkHits, tkOpaque;
uniform highp samplerCube tkSky;
uniform vec4 tkEnvironment;
uniform mat3 tkWorld;
void main() {
  ivec2 size = textureSize(tkDepth, 0);
  ivec2 pixel = ivec2(gl_FragCoord.xy);
  vec4 factors = texelFetch(tkSurface, pixel, 0);
  float depth = texelFetch(tkDepth, pixel, 0).r;
  if (factors.b >= tkTrace.x || depth == tkDepthClear) discard;
  vec3 p = tkView(gl_FragCoord.xy / vec2(size), depth);
  if (-p.z >= tkTrace.y) discard;
  vec3 n = tkDecodeNormal(factors.rg);
  vec2 samplePos = vec2(pixel - tkOffset(size)) * 0.5;
  ivec2 nearest = ivec2(floor(samplePos + 0.5));
  float blur = smoothstep(0.06, 0.25, factors.b);
  vec4 sum = vec4(0.0);
  float weights = 0.0;
  for (int y = -1; y <= 1; ++y) {
    for (int x = -1; x <= 1; ++x) {
      ivec2 tap = nearest + ivec2(x, y);
      vec2 offset = vec2(tap) - samplePos;
      vec2 linear = max(1.0 - abs(offset), vec2(0.0));
      float tent = max(1.0 - dot(offset, offset) / 2.25, 0.0);
      float weight = mix(linear.x * linear.y, tent, blur);
      if (weight == 0.0) continue;
      ivec2 cell = clamp(tap, ivec2(0), (size - 1) / 2);
      ivec2 source = cell * 2 + tkOffset(size);
      float raw = texelFetch(tkDepth, source, 0).r;
      if (raw == tkDepthClear) continue;
      vec4 other = texelFetch(tkSurface, source, 0);
      vec3 point = tkView((vec2(source) + 0.5) / vec2(size), raw);
      float gap = abs(dot(n, point - p));
      float material = abs(factors.b - other.b) + abs(tkMetal(factors.a) - tkMetal(other.a));
      float w = weight
        * smoothstep(0.85, 1.0, dot(n, tkDecodeNormal(other.rg)))
        * (1.0 - smoothstep(0.0, tkTrace.z, gap))
        * (1.0 - smoothstep(0.05, 0.35, material));
      sum += texelFetch(tkHits, cell, 0) * w;
      weights += w;
    }
  }
  if (sum.a <= 0.0) discard;
  vec4 hit = sum / max(weights, 0.001);
  vec3 incident = tkEnvironment.w == 0.0 ? normalize(p) : vec3(0.0, 0.0, -1.0);
  float facing = clamp(-dot(incident, n), 0.0, 1.0);
  float roughness = factors.b;
  float metal = tkMetal(factors.a);
  vec3 base = texelFetch(tkOpaque, pixel, 0).rgb;
  vec3 conductor = vec3(0.9);
  vec3 ibl = vec3(0.0);
  if (tkEnvironment.x > 0.0) {
    float lod = roughness * (2.0 - roughness) * tkEnvironment.y;
    vec3 dir = normalize(mix(reflect(incident, n), n, pow(roughness, 4.0)));
    ibl = textureLod(tkSky, tkWorld * dir, lod).rgb * tkEnvironment.x;
    // Only conductor lighting can be entirely specular. Bound the replacement
    // by the observed color to preserve diffuse detail and tinted metals.
    conductor = min(conductor, base / max(ibl, vec3(0.04)));
  }
  vec3 f0 = mix(vec3(0.04), conductor, metal);
  vec3 f90 = max(f0, vec3(1.0 - roughness));
  vec3 fresnel = mix(f0, f90, pow(1.0 - facing, 5.0)) * (1.0 - roughness * roughness);
  vec3 specular = min(ibl * fresnel, base * mix(fresnel, vec3(1.0), metal));
  float gloss = 1.0 - smoothstep(0.4, 1.0, roughness / tkTrace.x);
  vec3 correction = (hit.rgb * fresnel - specular * hit.a) * gloss;
  gl_FragColor = vec4(correction, 0.0);
}`;

  const uniforms = new ReflectionUniforms();
  const image = () => ({ value: null as Texture | null });
  const bindings = {
    tkDepth: image(),
    tkSurface: image(),
    tkProject: { value: uniforms.project },
    tkInverse: { value: uniforms.inverse },
    tkWorld: { value: uniforms.world },
    tkTrace: { value: uniforms.trace },
    tkEnvironment: { value: uniforms.environment },
    tkOdd: image(),
    tkEven: image(),
    tkOpaque: image(),
    tkSky: image(),
    tkHits: image(),
  };
  const pass = (name: string, fragmentShader: string) =>
    new ShaderMaterial({
      name,
      uniforms: bindings,
      depthWrite: false,
      depthTest: false,
      toneMapped: false,
      blending: NoBlending,
      vertexShader: "void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }",
      fragmentShader,
    });
  const march = pass("SSRTrace", trace);
  const add = Object.assign(pass("SSRResolve", resolve), resolveBlend);
  const quad = new FullScreenQuad(march);
  return {
    uniforms,
    trace(trace, depth, surface, color) {
      bindings.tkDepth.value = surface.depthTexture;
      bindings.tkSurface.value = surface.texture;
      bindings.tkOdd.value = depth.levels[0]!.target.texture;
      bindings.tkEven.value = depth.levels[1]?.target.texture ?? bindings.tkOdd.value;
      bindings.tkOpaque.value = color;
      renderer.setRenderTarget(trace);
      quad.material = march;
      quad.render(renderer);
    },
    resolve(target, surface, trace, color, sky) {
      bindings.tkOpaque.value = color;
      bindings.tkSky.value = sky;
      bindings.tkDepth.value = surface.depthTexture;
      bindings.tkSurface.value = surface.texture;
      bindings.tkHits.value = trace;
      const { autoClear } = renderer;
      try {
        renderer.autoClear = false;
        renderer.setRenderTarget(target);
        quad.material = add;
        quad.render(renderer);
      } finally {
        renderer.autoClear = autoClear;
      }
    },
    dispose() {
      march.dispose();
      add.dispose();
      quad.dispose();
    },
  };
}
