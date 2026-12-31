import { NoBlending } from "three";
import { NodeMaterial, QuadMesh, type Node, type WebGPURenderer } from "three/webgpu";
import { Fn, screenUV, uniform, uniformTexture, wgslFn } from "three/tsl";
import {
  EnvironmentUniforms,
  environmentShader,
  passInputs,
  type EnvironmentPass,
  type EnvironmentPipeline,
} from "./environmentPass";

export function environmentPassGPU(renderer: WebGPURenderer): EnvironmentPipeline {
  const uniforms = new EnvironmentUniforms();
  const maps = { trans: uniformTexture(), multi: uniformTexture(), sky: uniformTexture() };
  const props = {
    uv: screenUV,
    coeff: uniform(uniforms.coeff),
    solar: uniform(uniforms.solar),
    rays: uniform(uniforms.rays),
    air: uniform(uniforms.air),
  };
  function create(pass: EnvironmentPass) {
    const material = new NodeMaterial();
    material.name = "Environment/" + pass;
    material.depthTest = material.depthWrite = material.toneMapped = false;
    material.blending = NoBlending;
    const fragment = wgslFn<Record<string, Node>>(environmentShader(pass, "wgsl"));
    material.fragmentNode = Fn((builder) => {
      const args: Record<string, Node> = { ...props };
      for (const name of passInputs[pass]) {
        builder.addSamplerNode(maps[name]);
        args[name] = args[name + "Sampler"] = maps[name];
      }
      return fragment(args) as Node<"vec4">;
    })();
    return material;
  }
  const materials = new Map<EnvironmentPass, NodeMaterial>();
  const transmittance = create("transmittance");
  materials.set("transmittance", transmittance);
  const quad = new QuadMesh(transmittance);
  return {
    uniforms,
    draw(pass, target, slice) {
      for (const name of passInputs[pass]) maps[name].value = uniforms[name]!;
      let material = materials.get(pass);
      if (!material) materials.set(pass, (material = create(pass)));
      quad.material = material;
      renderer.setRenderTarget(target, slice);
      quad.render(renderer);
    },
    dispose() {
      for (const material of materials.values()) material.dispose();
      quad.dispose();
    },
  };
}
