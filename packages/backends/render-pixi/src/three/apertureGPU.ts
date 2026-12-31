import { EqualStencilFunc, NotEqualStencilFunc, type Material } from "three";
import { NodeMaterial, QuadMesh, type WebGPURenderer } from "three/webgpu";
import { Discard, Fn, positionLocal, screenUV, uniform, vec4 } from "three/tsl";
import { Apertures, apertureWriter, cutSample, type CoverageSample } from "./cutaway";

const writers = new WeakMap<Material, NodeMaterial>();

function writer(cut?: CoverageSample) {
  const shader = Object.assign(new NodeMaterial(), apertureWriter);
  shader.name = cut ? "Cutaway aperture" : "Reset apertures";
  if (!cut) {
    shader.vertexNode = vec4(positionLocal.xy, 0, 1);
    shader.fragmentNode = vec4(0);
    return shader;
  }
  const circle = uniform(cut.circle);
  const raster = uniform(cut.raster);
  const edge = uniform(cut.edge);
  const triangle = positionLocal.xy.mul(circle.w.add(1)).div(raster.xy);
  shader.vertexNode = vec4(circle.xy.add(triangle), 0, 1);
  shader.fragmentNode = Fn(() => {
    const ndc = screenUV.flipY().mul(2).sub(1);
    const distance = ndc.sub(circle.xy).mul(raster.xy).length().div(circle.w);
    const weight = distance.smoothstep(edge.x.max(0.000001).oneMinus(), 1).oneMinus();
    Discard(distance.greaterThanEqual(1).or(weight.mul(edge.y).lessThanEqual(0.5)));
    return vec4(0);
  })();
  return shader;
}

export class ApertureGPU extends Apertures {
  private readonly clear = writer();
  private readonly proxy = new QuadMesh(this.clear);

  bind(renderer: WebGPURenderer) {
    const previous = renderer.getRenderObjectFunction();
    const proxy = this.proxy;
    this.reset();
    renderer.setRenderObjectFunction((...args) => {
      const [object, scene, camera, geometry, material, group, lights, clipping] = args;
      const cut = cutSample.get(material);
      if (cut?.stencil && !scene.overrideMaterial && renderer.getRenderTarget()?.stencilBuffer) {
        this.apply(material, cut, (ref) => {
          let shader = ref ? writers.get(material) : this.clear;
          if (!shader) {
            const mask = writer(cut);
            material.addEventListener("dispose", () => mask.dispose());
            writers.set(material, mask);
            shader = mask;
          }
          shader.stencilRef = ref;
          renderer.renderObject(
            proxy,
            scene,
            camera,
            proxy.geometry,
            shader,
            null,
            lights,
            clipping,
          );
        });
        if (cut.stencil === "straddling") {
          material.stencilFunc = EqualStencilFunc;
          try {
            renderer.renderObject(
              object,
              scene,
              camera,
              geometry,
              material,
              group,
              lights,
              clipping,
              "cutaway-rear",
            );
          } finally {
            material.stencilFunc = NotEqualStencilFunc;
          }
        }
      }
      if (previous) previous(...args);
      else renderer.renderObject(...args);
    });
    return () => renderer.setRenderObjectFunction(previous);
  }

  dispose() {
    this.clear.dispose();
  }
}
