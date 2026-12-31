import {
  NoBlending,
  ShaderMaterial,
  type Texture,
  type WebGLRenderer,
  type WebGLRenderTarget,
} from "three";
import { FullScreenQuad } from "three/addons/postprocessing/Pass.js";
import { rippleKernel } from "./rippleKernel";
import { RippleStep, type RipplePass } from "./ripples";

export function ripplesGL(renderer: WebGLRenderer): RipplePass<WebGLRenderTarget> {
  const step = new RippleStep();
  const image = { value: null as Texture | null };
  const [a, b, c, d] = step.impulses;
  const material = new ShaderMaterial({
    name: "WaterRipples",
    uniforms: {
      image,
      params: { value: step.params },
      shift: { value: step.shift },
      a: { value: a },
      b: { value: b },
      c: { value: c },
      d: { value: d },
    },
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
    blending: NoBlending,
    vertexShader: "void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }",
    fragmentShader: rippleKernel("glsl"),
  });
  const quad = new FullScreenQuad(material);
  return {
    step,
    init: (target) => renderer.initRenderTarget(target),
    draw(source, destination) {
      image.value = source;
      renderer.setRenderTarget(destination);
      quad.render(renderer);
    },
    dispose() {
      material.dispose();
      quad.dispose();
    },
  };
}
