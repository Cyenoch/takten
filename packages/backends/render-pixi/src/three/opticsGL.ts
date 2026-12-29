import { lensDisk } from "@takten/render/optics";
import {
  NoBlending,
  ShaderMaterial,
  type Texture,
  type WebGLRenderer,
  type WebGLRenderTarget,
} from "three";
import { FullScreenQuad } from "three/addons/postprocessing/Pass.js";
import { BLOOM_DOWN_BODY, BLOOM_PREFILTER_BODY, BLOOM_UP_BODY, TONE_GLSL } from "../postShaders";
import { OpticsUniforms, type OpticsPipeline } from "./optics";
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

const combine = `uniform highp sampler2D tkBloom;
uniform vec3 tkGlow;
uniform vec2 tkMapping;
${TONE_GLSL}
void main() {
  vec4 scene = texture(uTexture, vUv);
  vec3 glow = texture(tkBloom, vUv).rgb * tkGlow;
  float a = clamp(max(scene.a, max(glow.r, max(glow.g, glow.b))), 0.0, 1.0);
  vec3 rgb = scene.rgb + glow;
  if (tkMapping.y > 0.0) rgb = tkTone(rgb * (tkMapping.x / max(a, 1e-6)), tkMapping.y) * a;
  gl_FragColor = vec4(rgb, a);
}`;

export function opticsGL(renderer: WebGLRenderer): OpticsPipeline<WebGLRenderTarget> {
  const uniforms = new OpticsUniforms();
  const bindings = {
    uTexture: { value: null as Texture | null },
    tkDepth: { value: null as Texture | null },
    tkBloom: { value: null as Texture | null },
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
  const focus = pass("DepthOfField", lens);
  const prefilter = pass("BloomPrefilter", BLOOM_PREFILTER_BODY);
  const down = pass("BloomDown", BLOOM_DOWN_BODY);
  const up = Object.assign(pass("BloomUp", BLOOM_UP_BODY), resolveBlend);
  const output = pass("CameraColor", combine);
  const quad = new FullScreenQuad(focus);
  function draw(material: ShaderMaterial, source: Texture, target: WebGLRenderTarget) {
    bindings.uTexture.value = source;
    quad.material = material;
    renderer.setRenderTarget(target);
    quad.render(renderer);
  }
  return {
    uniforms,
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
    combine(source, bloom, target) {
      bindings.tkBloom.value = bloom;
      draw(output, source, target);
    },
    dispose() {
      for (const material of [focus, prefilter, down, up, output]) material.dispose();
      quad.dispose();
    },
  };
}
