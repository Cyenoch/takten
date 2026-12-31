import {
  BLOOM_DOWN_FN_WGSL,
  BLOOM_PREFILTER_FN_WGSL,
  BLOOM_UP_FN_WGSL,
  DOF_WGSL,
  TONE_WGSL,
} from "@takten/render/optics";
import { NoBlending, type RenderTarget, type Texture } from "three";
import { NodeMaterial, QuadMesh, UniformNode, type Node, type WebGPURenderer } from "three/webgpu";
import { float, Fn, screenCoordinate, screenUV, uniform, uniformTexture, wgslFn } from "three/tsl";
import { sceneParameters, OpticsUniforms, type SceneEntry, type OpticsPipeline } from "./optics";
import { exposureGPU } from "./exposureGPU";
import { resolveBlend } from "./reflections";

const combineShader = `fn tkCombine(uv: vec2f, image: texture_2d<f32>, imageSampler: sampler,
                 bloom: texture_2d<f32>, bloomSampler: sampler, tint: vec3f, mapping: vec2f, ev: texture_2d<f32>, automatic: f32) -> vec4f {
  let scene = textureSampleLevel(image, imageSampler, uv, 0.0);
  let glow = textureSampleLevel(bloom, bloomSampler, uv, 0.0).rgb * tint;
  let a = saturate(max(scene.a, max(glow.r, max(glow.g, glow.b))));
  var rgb = scene.rgb + glow;
  if (automatic > 0.0) { rgb *= exp2(textureLoad(ev, vec2u(0), 0).r); }
  if (mapping.y > 0.0) { rgb = tkTone(rgb * (mapping.x / max(a, 1e-6)), mapping.y) * a; }
  return vec4f(rgb, a);
}
${TONE_WGSL}`;

export function opticsGPU(
  renderer: WebGPURenderer,
  device: GPUDevice,
): OpticsPipeline<RenderTarget> {
  const uniforms = new OpticsUniforms();
  const image = uniformTexture();
  const depthMap = uniformTexture();
  const glow = uniformTexture();
  const gain = uniform(1);
  const ev = uniformTexture();
  const automatic = uniform(0);
  let createMeter: ReturnType<typeof exposureGPU> | undefined;
  const pass = (name: string, fragment: Node) => {
    const material = new NodeMaterial();
    material.name = name;
    material.fragmentNode = fragment;
    material.depthWrite = material.depthTest = false;
    material.blending = NoBlending;
    return material;
  };
  const programs = new Map<SceneEntry["shader"], ReturnType<typeof program>>();
  function program(shader: SceneEntry["shader"]) {
    const params = sceneParameters(shader);
    const map = uniformTexture();
    const mapStraight = uniform(0);
    const time = uniform(0);
    const inputs: Record<string, Node> = {
      screenUv: screenUV,
      uSize: uniform(params.size),
      uTime: time,
    };
    const reads = shader.post!.reads;
    if (reads.includes("color")) inputs.tkColor = inputs.tkColorSampler = image;
    if (reads.includes("depth")) inputs.tkSceneDepth = depthMap;
    if (reads.includes("inverseViewProjection")) inputs.tkInverse = uniform(params.inverse);
    if (shader.requiresMap) {
      inputs.tkMap = inputs.tkMapSampler = map;
      inputs.tkMapStraight = mapStraight;
    }
    const scalars = [];
    for (const slot of params.slots) {
      const { value } = slot;
      if (typeof value === "number") {
        const node = uniform(value);
        inputs[slot.name] = node;
        scalars.push({ node, offset: slot.offset });
      } else inputs[slot.name] = new UniformNode(value);
    }
    const effect = wgslFn<Record<string, Node>>(shader.wgsl!);
    const material = pass(
      shader.sourceFile ?? shader.name,
      Fn((builder) => {
        if (inputs.tkColor) builder.addSamplerNode(image);
        if (inputs.tkMap) builder.addSamplerNode(map);
        return effect(inputs) as Node<"vec4">;
      })(),
    );
    return { material, params, map, mapStraight, time, scalars };
  }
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
    ev,
    automatic,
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
    scene(entry, camera, source, depth, target) {
      let custom = programs.get(entry.shader);
      if (!custom) programs.set(entry.shader, (custom = program(entry.shader)));
      custom.params.update(camera, target, entry.values);
      for (const { node, offset } of custom.scalars) node.value = entry.values[offset]!;
      if (depth) depthMap.value = depth;
      if (entry.map) custom.map.value = entry.map;
      custom.mapStraight.value = Number(!!entry.associateMap);
      custom.time.value = entry.time;
      draw(custom.material, source, target);
    },
    meter: () => (createMeter ??= exposureGPU(renderer, device))(),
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
    combine(source, bloom, target, exposure) {
      automatic.value = Number(!!exposure);
      ev.value = exposure ?? source;
      glow.value = bloom;
      draw(output, source, target);
    },
    dispose() {
      for (const material of [focus, prefilter, down, up, output]) material.dispose();
      for (const { material } of programs.values()) material.dispose();
    },
  };
}
