import { lensDisk } from "@takten/render/optics";
import {
  HalfFloatType,
  LinearMipmapLinearFilter,
  RGBAFormat,
  Vector4,
  NoBlending,
  ShaderMaterial,
  type Texture,
  type WebGLRenderer,
  WebGLRenderTarget,
} from "three";
import { FullScreenQuad } from "three/addons/postprocessing/Pass.js";
import { BLOOM_DOWN_BODY, BLOOM_PREFILTER_BODY, BLOOM_UP_BODY, TONE_GLSL } from "../postShaders";
import { spatialDepthGLSL } from "./depth";
import { sceneParameters, OpticsUniforms, type SceneEntry, type OpticsPipeline } from "./optics";
import { bytesOf } from "./measure";
import { resolveBlend } from "./reflections";

const lens = `uniform highp sampler2D tkDepth;
uniform vec4 tkLens;
uniform vec2 tkClip;
void main() {
  const vec2 disk[${lensDisk.length}] = vec2[](${lensDisk.map(([x, y]) => `vec2(${x}, ${y})`).join(", ")});
  ivec2 last = textureSize(uTexture, 0) - 1;
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec4 base = texelFetch(uTexture, p, 0);
  vec2 z = 1.0 / (tkLens.w > 0.5 ? tkClip.yx : tkClip);
  float limit = min(tkLens.z, float(max(last.x, last.y)));
  float center = clamp(tkLens.y * (1.0 - tkLens.x * mix(z.x, z.y, texelFetch(tkDepth, p, 0).r)), -limit, limit);
  vec4 background = base;
  float weight = 1.0;
  vec4 foreground = vec4(0.0);
  float coverage = 0.0;
  for (int i = 0; i < ${lensDisk.length}; i++) {
    float reach = i < 4 ? min(limit, max(4.0, abs(center))) : limit;
    vec2 at = disk[i] * reach;
    vec2 delta = sign(at) * floor(abs(at) + 0.5);
    float distancePx = length(delta);
    if (distancePx < 0.5 || distancePx > limit) continue;
    ivec2 q = clamp(p + ivec2(delta), ivec2(0), last);
    float radius = clamp(tkLens.y * (1.0 - tkLens.x * mix(z.x, z.y, texelFetch(tkDepth, q, 0).r)), -limit, limit);
    float backRadius = center < 0.0 && radius >= 0.0 ? -center : min(center, radius);
    float back = clamp(backRadius - distancePx + 0.5, 0.0, 1.0);
    float front = clamp(-radius - distancePx + 0.5, 0.0, 1.0);
    if (back + front > 0.0) {
      vec4 sampleColor = texelFetch(uTexture, q, 0);
      background += sampleColor * back;
      weight += back;
      foreground += sampleColor * front;
      coverage += front;
    }
  }
  vec4 behind = background / weight;
  float opacity = coverage / ${lensDisk.length}.0;
  gl_FragColor = center < 0.0
    ? (background + foreground) / (weight + coverage)
    : mix(behind, (foreground + base) / (coverage + 1.0), opacity);
}`;

const logLuma = `void main() {
  vec4 c = texture(uTexture, vUv);
  float y = dot(c.rgb, vec3(0.2126, 0.7152, 0.0722)) / max(c.a, 1e-6);
  vec2 r = vUv - 0.5;
  float weight = c.a * (1.0 - dot(r, r));
  gl_FragColor = vec4(log2(clamp(y, 1e-4, 65504.0)) * weight, weight, 0.0, 1.0);
}`;

const adapt = `uniform sampler2D tkPrevious;
uniform vec4 tkAdapt;
uniform float tkSeconds;
void main() {
  vec2 stats = textureLod(uTexture, vec2(0.5), 6.0).rg;
  // Empty coverage supplies no luminance sample. Hold the history or start neutral.
  float ev = tkSeconds < 0.0 ? 0.0 : texelFetch(tkPrevious, ivec2(0), 0).r;
  if (stats.y > 0.0) {
    float wanted = clamp(log2(0.18) - stats.x / stats.y, tkAdapt.x, tkAdapt.y);
    float rate = wanted > ev ? tkAdapt.z : tkAdapt.w;
    ev = tkSeconds < 0.0 ? wanted : mix(ev, wanted, 1.0 - exp(-rate * tkSeconds));
  }
  ev = clamp(ev, tkAdapt.x, tkAdapt.y);
  gl_FragColor = vec4(ev, 0.0, 0.0, 1.0);
}`;

const combine = `uniform highp sampler2D tkBloom;
uniform sampler2D tkExposure;
uniform bool tkAuto;
uniform vec3 tkGlow;
uniform vec2 tkMapping;
${TONE_GLSL}
void main() {
  vec4 scene = texture(uTexture, vUv);
  vec3 glow = texture(tkBloom, vUv).rgb * tkGlow;
  float a = clamp(max(scene.a, max(glow.r, max(glow.g, glow.b))), 0.0, 1.0);
  vec3 rgb = scene.rgb + glow;
  if (tkAuto) rgb *= exp2(texelFetch(tkExposure, ivec2(0), 0).r);
  if (tkMapping.y > 0.0) rgb = tkTone(rgb * (tkMapping.x / max(a, 1e-6)), tkMapping.y) * a;
  gl_FragColor = vec4(rgb, a);
}`;

export function opticsGL(renderer: WebGLRenderer): OpticsPipeline<WebGLRenderTarget> {
  const uniforms = new OpticsUniforms();
  const bindings = {
    uTexture: { value: null as Texture | null },
    tkDepth: { value: null as Texture | null },
    tkBloom: { value: null as Texture | null },
    tkPrevious: { value: null as Texture | null },
    tkAdapt: { value: new Vector4() },
    tkSeconds: { value: 0 },
    tkExposure: { value: null as Texture | null },
    tkAuto: { value: false },
    tkLens: { value: uniforms.lens },
    tkClip: { value: uniforms.clip },
    tkMapping: { value: uniforms.tone },
    tkGlow: { value: uniforms.glow },
    uTexel: { value: uniforms.texel },
    uThreshold: { value: uniforms.threshold },
    uInputMode: { value: 2 },
    uGain: { value: 1 },
  };
  const pass = (name: string, body: string) =>
    new ShaderMaterial({
      name,
      uniforms: bindings,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
      blending: NoBlending,
      vertexShader: `varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}`,
      fragmentShader: `precision highp float;
precision highp int;
precision highp sampler2D;
varying vec2 vUv;
uniform sampler2D uTexture;
uniform vec2 uTexel;
uniform vec2 uThreshold;
uniform float uInputMode;
uniform float uGain;
#define finalColor gl_FragColor
${body}`,
    });
  const programs = new Map<SceneEntry["shader"], ReturnType<typeof program>>();
  function program(shader: SceneEntry["shader"]) {
    const params = sceneParameters(shader);
    const material = new ShaderMaterial({
      name: shader.sourceFile ?? shader.name,
      uniforms: {
        tkColor: { value: null },
        tkSceneDepth: { value: null },
        tkMap: { value: null },
        tkMapStraight: { value: 0 },
        tkInverse: { value: params.inverse },
        uTime: { value: 0 },
        uSize: { value: params.size },
      },
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
      blending: NoBlending,
      vertexShader: `varying vec2 screenUv;
void main() {
  screenUv = vec2(uv.x, 1.0 - uv.y);
  gl_Position = vec4(position.xy, 0.0, 1.0);
}`,
      fragmentShader: `precision highp float;
precision highp int;
precision highp sampler2D;
${spatialDepthGLSL}
${shader.fragment}
void main() { gl_FragColor = effect(screenUv); }`,
    });
    for (const slot of params.slots) material.uniforms[slot.name] = slot;
    return { material, params };
  }
  const focus = pass("DepthOfField", lens);
  const prefilter = pass("BloomPrefilter", BLOOM_PREFILTER_BODY);
  const down = pass("BloomDown", BLOOM_DOWN_BODY);
  const up = Object.assign(pass("BloomUp", BLOOM_UP_BODY), resolveBlend);
  const output = pass("CameraColor", combine);
  const measure = pass("LogLuminance", logLuma);
  const adaptation = pass("AdaptExposure", adapt);
  const quad = new FullScreenQuad(focus);
  function draw(material: ShaderMaterial, source: Texture, target: WebGLRenderTarget) {
    bindings.uTexture.value = source;
    quad.material = material;
    renderer.setRenderTarget(target);
    quad.render(renderer);
  }
  return {
    uniforms,
    scene(entry, camera, source, depth, target) {
      let custom = programs.get(entry.shader);
      if (!custom) programs.set(entry.shader, (custom = program(entry.shader)));
      const { material, params } = custom;
      params.update(camera, target, entry.values);
      material.uniforms.tkColor!.value = source;
      material.uniforms.tkSceneDepth!.value = depth;
      material.uniforms.tkMap!.value = entry.map;
      material.uniforms.tkMapStraight!.value = Number(!!entry.associateMap);
      material.uniforms.uTime!.value = entry.time;
      draw(material, source, target);
    },
    meter() {
      const luma = new WebGLRenderTarget(64, 64, {
        depthBuffer: false,
        format: RGBAFormat,
        type: HalfFloatType,
        generateMipmaps: true,
        minFilter: LinearMipmapLinearFilter,
      });
      let previous = new WebGLRenderTarget(1, 1, {
        depthBuffer: false,
        format: RGBAFormat,
        type: HalfFloatType,
      });
      let next = previous.clone();
      return {
        bytes: bytesOf(luma.texture) + 2 * bytesOf(previous.texture),
        update(source, settings, seconds, reset) {
          const { minEv, maxEv, speedUp, speedDown } = settings;
          bindings.tkAdapt.value.set(minEv, maxEv, speedUp, speedDown);
          bindings.tkSeconds.value = reset ? -1 : seconds;
          bindings.tkPrevious.value = reset ? source : previous.texture;
          draw(measure, source, luma);
          draw(adaptation, luma.texture, next);
          const last = previous;
          previous = next;
          next = last;
          return previous.texture;
        },
        dispose() {
          previous.dispose();
          next.dispose();
          luma.dispose();
        },
      };
    },
    focus(source, depth, target) {
      bindings.tkDepth.value = depth;
      draw(focus, source, target);
    },
    prefilter(source, target) {
      draw(prefilter, source, target);
    },
    down(source, target) {
      draw(down, source, target);
    },
    up(source, target) {
      bindings.uGain.value = uniforms.gain;
      const { autoClear } = renderer;
      try {
        renderer.autoClear = false;
        draw(up, source, target);
      } finally {
        renderer.autoClear = autoClear;
      }
    },
    combine(source, bloom, target, ev) {
      bindings.tkAuto.value = !!ev;
      bindings.tkExposure.value = ev ?? source;
      bindings.tkBloom.value = bloom;
      draw(output, source, target);
    },
    dispose() {
      for (const material of [focus, prefilter, down, up, output, measure, adaptation])
        material.dispose();
      for (const { material } of programs.values()) material.dispose();
      quad.dispose();
    },
  };
}
