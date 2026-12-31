import { FloatType, NoBlending, RGFormat, type RenderTarget } from "three";
import { NodeMaterial, QuadMesh, type Node, type WebGPURenderer } from "three/webgpu";
import { screenCoordinate, uniform, uniformTexture, wgslFn } from "three/tsl";
import type { DepthReducer } from "./hiz";

export function depthReducerGPU(renderer: WebGPURenderer): DepthReducer<RenderTarget> {
  const lod = uniform(0, "int");
  const maximum = uniform(false);
  const paired = uniform(false);
  const pass = (kind: "depth" | "multisampled" | "image", surface = false) => {
    const image = uniformTexture();
    const nearest = surface ? uniformTexture() : undefined;
    const msaa = kind === "multisampled";
    const type = msaa
      ? "texture_depth_multisampled_2d"
      : kind === "depth"
        ? "texture_depth_2d"
        : "texture_2d<f32>";
    const tap =
      kind === "image"
        ? "select(sample.rr, sample.rg, paired)"
        : surface
          ? "vec2f(front, sample)"
          : "vec2f(sample)";
    // An uncovered MSAA sample must keep the whole cell open. A single-sample
    // depth resolve is only suitable for effects that reconstruct one surface.
    const reduce = wgslFn<Record<string, Node>>(`
fn tkReduce(pixel: vec2f, image: ${type}, lod: i32, maximum: bool, paired: bool${surface ? ", nearest: texture_depth_2d" : ""}) -> vec4f {
  let size = vec2i(textureDimensions(image${msaa ? "" : ", lod"}));
  let base = vec2i(pixel) * 2;
  let span = min(size, vec2i(2) + (size & vec2i(1)));
  var depth = select(vec2f(1.0, 0.0), vec2f(0.0, 1.0), maximum);
  for (var y = 0; y < span.y; y++) {
    for (var x = 0; x < span.x; x++) {
      ${surface ? "let front = textureLoad(nearest, base + vec2i(x, y), 0);" : ""}
      ${msaa ? "for (var s = 0; s < i32(textureNumSamples(image)); s++) {" : ""}
      let sample = textureLoad(image, base + vec2i(x, y), ${msaa ? "s" : "lod"});
      let d = ${tap};
      depth = select(min(depth, d), max(depth, d), vec2<bool>(maximum, !maximum));
      ${msaa ? "}" : ""}
    }
  }
  return vec4f(depth, 0.0, 1.0);
}`);
    const material = new NodeMaterial();
    material.name = "HiZ " + kind + (surface ? " + surface" : "");
    material.depthWrite = material.depthTest = false;
    material.blending = NoBlending;
    material.fragmentNode = reduce({
      pixel: screenCoordinate,
      image,
      lod,
      maximum,
      paired,
      ...(nearest && { nearest }),
    });
    return { material, image, nearest };
  };
  const first = pass("depth");
  const multisampled = pass("multisampled");
  const dual = pass("depth", true);
  const dualMultisampled = pass("multisampled", true);
  const rest = pass("image");
  const quad = new QuadMesh(first.material);
  return {
    type: FloatType,
    reduce(source, sourceLevel, target, level, max, nearest) {
      lod.value = sourceLevel;
      maximum.value = max;
      paired.value = source.format === RGFormat;
      const msaa = (source.renderTarget?.samples ?? 0) > 1;
      let selected = rest;
      if (nearest) {
        selected = msaa ? dualMultisampled : dual;
        selected.nearest!.value = nearest;
      } else if ("isDepthTexture" in source) {
        selected = msaa ? multisampled : first;
      }
      selected.image.value = source;
      quad.material = selected.material;
      renderer.setRenderTarget(target, 0, level);
      quad.render(renderer);
    },
    dispose() {
      first.material.dispose();
      multisampled.material.dispose();
      dual.material.dispose();
      dualMultisampled.material.dispose();
      rest.material.dispose();
    },
  };
}
