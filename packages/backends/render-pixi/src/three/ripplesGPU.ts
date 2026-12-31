import { NoBlending, type RenderTarget } from "three";
import { NodeMaterial, QuadMesh, type Node, type WebGPURenderer } from "three/webgpu";
import { screenCoordinate, uniform, uniformTexture, wgslFn } from "three/tsl";
import { rippleKernel } from "./rippleKernel";
import { RippleStep, type RipplePass } from "./ripples";

export function ripplesGPU(renderer: WebGPURenderer): RipplePass<RenderTarget> {
  const step = new RippleStep();
  const image = uniformTexture().setSampler(false);
  const material = new NodeMaterial();
  material.name = "WaterRipples";
  material.depthWrite = material.depthTest = false;
  material.blending = NoBlending;
  material.fragmentNode = wgslFn<Record<string, Node>>(rippleKernel("wgsl"))({
    pixel: screenCoordinate,
    image,
    params: uniform(step.params),
    shift: uniform(step.shift),
    a: uniform(step.impulses[0]!),
    b: uniform(step.impulses[1]!),
    c: uniform(step.impulses[2]!),
    d: uniform(step.impulses[3]!),
  });
  const quad = new QuadMesh(material);
  return {
    step,
    init: (target) => renderer.initRenderTarget(target),
    draw(source, destination) {
      image.value = source;
      renderer.setRenderTarget(destination);
      quad.render(renderer);
    },
    dispose: () => material.dispose(),
  };
}
