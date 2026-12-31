import { NoBlending, type RenderTarget } from "three";
import { NodeMaterial, QuadMesh, type Node, type WebGPURenderer } from "three/webgpu";
import { Fn, screenCoordinate, uniform, uniformTexture, wgslFn } from "three/tsl";
import { opaqueKernel, type OpaqueReducer } from "./pyramid";

export function opaqueFilterGPU(renderer: WebGPURenderer): OpaqueReducer<RenderTarget> {
  const image = uniformTexture();
  const lod = uniform(0);
  const filter = wgslFn<Record<string, Node>>(`
    fn tkFiltered(image: texture_2d<f32>, s: sampler, pixel: vec2f, lod: f32) -> vec4f {
      let size = textureDimensions(image, i32(lod));
      let p = pixel / vec2f(max(size / 2u, vec2u(1u)));
      let delta = vec2f(0.75) / vec2f(size);
      ${opaqueKernel("wgsl")}
    }`);
  const material = new NodeMaterial();
  material.name = "OpaqueKawase";
  material.depthWrite = material.depthTest = false;
  material.blending = NoBlending;
  material.fragmentNode = Fn((builder) => {
    builder.addSamplerNode(image);
    return filter({ image, s: image, pixel: screenCoordinate, lod }) as Node<"vec4">;
  })();
  const quad = new QuadMesh(material);
  return {
    draw(source, level, target, region) {
      image.value = source;
      lod.value = level;
      renderer.setRenderTarget(target);
      quad.render(renderer);
      renderer.copyTextureToTexture(target.texture, source, region, null, 0, level + 1);
    },
    dispose: () => material.dispose(),
  };
}
