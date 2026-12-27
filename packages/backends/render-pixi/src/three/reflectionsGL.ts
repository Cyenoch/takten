import {
  GLSL3,
  RedIntegerFormat,
  UnsignedIntType,
  NoBlending,
  ShaderMaterial,
  type Texture,
  type WebGLRenderer,
  type WebGLRenderTarget,
} from "three";
import { FullScreenQuad } from "three/addons/postprocessing/Pass.js";
import { spatialDepthGLSL } from "./depth";
import { ReflectionUniforms, resolveBlend, type ReflectionPipeline } from "./reflections";

export function reflectionsGL(renderer: WebGLRenderer): ReflectionPipeline<WebGLRenderTarget> {
  const reduceDepth = (integer: boolean) => `precision highp float;
precision highp int;
uniform highp ${integer ? "usampler2D" : "sampler2D"} tkSource;
layout(location = 0) out highp uint tkResult;
uniform int tkLevel;
uniform bool tkReversed;
void main() {
  ivec2 size = textureSize(tkSource, tkLevel);
  ivec2 base = ivec2(gl_FragCoord.xy) * 2;
  ivec2 span = min(size, 2 + (size & 1));
  float nearest = tkReversed ? 0.0 : 1.0;
  for (int y = 0; y < span.y; ++y) {
    for (int x = 0; x < span.x; ++x) {
      float d = ${integer ? "uintBitsToFloat" : "float"}(texelFetch(tkSource, base + ivec2(x, y), tkLevel).r);
      nearest = tkReversed ? max(nearest, d) : min(nearest, d);
    }
  }
  tkResult = floatBitsToUint(nearest);
}`;

  const surface = `precision highp float;
precision highp int;
uniform highp sampler2D tkDepth, tkSurface;
uniform mat4 tkInverse;
uniform vec4 tkTrace;
${spatialDepthGLSL}

float tkMetal(float packedFactor) {
  return float(int(round(packedFactor * 255.0)) & 127) / 127.0;
}
vec3 tkNormal(vec2 rg) {
  vec2 f = rg * 2.0 - 1.0;
  vec3 n = vec3(f, 1.0 - abs(f.x) - abs(f.y));
  n.xy -= mix(vec2(-1.0), vec2(1.0), step(vec2(0.0), f)) * max(-n.z, 0.0);
  return normalize(n);
}
vec3 tkView(vec2 uv, float raw) {
  vec4 p = tkInverse * vec4(uv * 2.0 - 1.0, tkDepthNdc(raw), 1.0);
  return p.xyz / p.w;
}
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

float tkNearest(ivec2 cell, int level) {
  if (level == 0) return texelFetch(tkDepth, cell, 0).r;
  if ((level & 1) != 0) return uintBitsToFloat(texelFetch(tkOdd, cell, level - 1).r);
  return uintBitsToFloat(texelFetch(tkEven, cell, level - 2).r);
}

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
  vec3 n = tkNormal(factors.rg);
  vec3 incident = tkProject[3][3] == 0.0 ? normalize(p) : vec3(0.0, 0.0, -1.0);
  float facing = -dot(incident, n);
  if (facing <= 0.0) return vec4(0.0);
  vec3 ray = reflect(incident, n);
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
      float alignment = -dot(ray, tkNormal(texelFetch(tkSurface, cell, 0).rg));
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
  vec3 n = tkNormal(factors.rg);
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
        * smoothstep(0.85, 1.0, dot(n, tkNormal(other.rg)))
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
    tkSource: image(),
    tkLevel: { value: 0 },
    tkReversed: { value: false },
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
  // R32UI is color-renderable in core WebGL2, including half-float-only HDR devices.
  const first = pass("HiZDepth", reduceDepth(false));
  const reduce = pass("HiZ", reduceDepth(true));
  first.glslVersion = reduce.glslVersion = GLSL3;
  const march = pass("SSRTrace", trace);
  const add = Object.assign(pass("SSRResolve", resolve), resolveBlend);
  const quad = new FullScreenQuad(reduce);
  return {
    type: UnsignedIntType,
    uniforms,
    reduce(source, lod, target, level, reversed) {
      bindings.tkReversed.value = reversed;
      bindings.tkSource.value = source;
      bindings.tkLevel.value = lod;
      target.viewport.set(
        0,
        0,
        Math.max(1, target.width >> level),
        Math.max(1, target.height >> level),
      );
      renderer.setRenderTarget(target, 0, level);
      quad.material = source.format === RedIntegerFormat ? reduce : first;
      quad.render(renderer);
    },
    trace({ depth, trace }, surface, color) {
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
      first.dispose();
      reduce.dispose();
      march.dispose();
      add.dispose();
      quad.dispose();
    },
  };
}
