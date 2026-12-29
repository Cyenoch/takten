import {
  BLOOM_DOWN_FN_WGSL,
  BLOOM_PREFILTER_FN_WGSL,
  BLOOM_UP_FN_WGSL,
  DOF_WGSL,
  TONE_WGSL,
} from "@takten/render/optics";
import { NoBlending, type RenderTarget, type Texture } from "three";
import { NodeMaterial, QuadMesh, type Node, type WebGPURenderer } from "three/webgpu";
import { float, Fn, screenCoordinate, screenUV, uniform, uniformTexture, wgslFn } from "three/tsl";
import { OpticsUniforms, type OpticsPipeline } from "./optics";
import { resolveBlend } from "./reflections";

const combineShader = `fn tkCombine(uv: vec2f, image: texture_2d<f32>, imageSampler: sampler,
                 bloom: texture_2d<f32>, bloomSampler: sampler, tint: vec3f, mapping: vec2f) -> vec4f {
  let scene = textureSampleLevel(image, imageSampler, uv, 0.0);
  let glow = textureSampleLevel(bloom, bloomSampler, uv, 0.0).rgb * tint;
  let a = saturate(max(scene.a, max(glow.r, max(glow.g, glow.b))));
  var rgb = scene.rgb + glow;
  if (mapping.y > 0.0) { rgb = tkTone(rgb * (mapping.x / max(a, 1e-6)), mapping.y) * a; }
  return vec4f(rgb, a);
}
${TONE_WGSL}`;

export function opticsGPU(renderer: WebGPURenderer): OpticsPipeline<RenderTarget> {
  const uniforms = new OpticsUniforms();
  const image = uniformTexture();
  const depthMap = uniformTexture();
  const glow = uniformTexture();
  const gain = uniform(1);
  const pass = (name: string, fragment: Node) => {
    const material = new NodeMaterial();
    material.name = name;
    material.fragmentNode = fragment;
    material.depthWrite = material.depthTest = false;
    material.blending = NoBlending;
    return material;
  };
  const focus = pass(
    "DepthOfField",
    wgslFn<Record<string, Node>>(DOF_WGSL)({
      pixel: screenCoordinate,
      source: image,
      depth: depthMap,
      lens: uniform(uniforms.lens),
      clip: uniform(uniforms.clip),
    }),
  );
  function filtered(name: string, source: string, inputs: Record<string, Node>) {
    const sample = wgslFn<Record<string, Node>>(source);
    return pass(
      name,
      Fn((builder) => {
        builder.addSamplerNode(image);
        if (inputs.bloom) builder.addSamplerNode(glow);
        return sample({ uv: screenUV, image, imageSampler: image, ...inputs }) as Node<"vec4">;
      })(),
    );
  }
  const prefilter = filtered("BloomPrefilter", BLOOM_PREFILTER_FN_WGSL, {
    threshold: uniform(uniforms.threshold),
    texel: uniform(uniforms.texel),
    inputMode: float(2),
  });
  const down = filtered("BloomDown", BLOOM_DOWN_FN_WGSL, {});
  const up = Object.assign(filtered("BloomUp", BLOOM_UP_FN_WGSL, { gain }), resolveBlend);
  const output = filtered("CameraColor", combineShader, {
    bloom: glow,
    bloomSampler: glow,
    tint: uniform(uniforms.glow),
    mapping: uniform(uniforms.tone),
  });
  const quad = new QuadMesh(focus);
  function draw(material: NodeMaterial, source: Texture, target: RenderTarget) {
    image.value = source;
    quad.material = material;
    renderer.setRenderTarget(target);
    quad.render(renderer);
  }
  return {
    uniforms,
    focus(source, depth, target) {
      depthMap.value = depth;
      draw(focus, source, target);
    },
    prefilter(source, target) {
      draw(prefilter, source, target);
    },
    down(source, target) {
      draw(down, source, target);
    },
    up(source, target) {
      gain.value = uniforms.gain;
      const { autoClear } = renderer;
      try {
        renderer.autoClear = false;
        draw(up, source, target);
      } finally {
        renderer.autoClear = autoClear;
      }
    },
    combine(source, bloom, target) {
      glow.value = bloom;
      draw(output, source, target);
    },
    dispose() {
      for (const material of [focus, prefilter, down, up, output]) material.dispose();
    },
  };
}
