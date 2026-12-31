import {
  NoBlending,
  ShaderMaterial,
  type Texture,
  type WebGLRenderer,
  type WebGLRenderTarget,
} from "three";
import { FullScreenQuad } from "three/addons/postprocessing/Pass.js";
import { opaqueKernel, type OpaqueReducer } from "./pyramid";

export function opaqueFilterGL(renderer: WebGLRenderer): OpaqueReducer<WebGLRenderTarget> {
  const uniforms = { image: { value: null as Texture | null }, lod: { value: 0 } };
  const material = new ShaderMaterial({
    name: "OpaqueKawase",
    uniforms,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
    blending: NoBlending,
    vertexShader: "void main() { gl_Position = vec4(position.xy, 0., 1.); }",
    fragmentShader: `precision highp float;
      uniform highp sampler2D image;
      uniform float lod;
      vec4 filtered(vec2 p, vec2 delta) { ${opaqueKernel("glsl")} }
      void main() {
        ivec2 size = textureSize(image, int(lod));
        vec2 p = gl_FragCoord.xy / vec2(max(size / 2, ivec2(1)));
        gl_FragColor = filtered(p, 0.75 / vec2(size));
      }`,
  });
  const quad = new FullScreenQuad(material);
  return {
    draw(source, level, target, region) {
      uniforms.image.value = source;
      uniforms.lod.value = level;
      renderer.setRenderTarget(target);
      quad.render(renderer);
      renderer.copyTextureToTexture(target.texture, source, region, null, 0, level + 1);
      uniforms.image.value = null;
    },
    dispose() {
      material.dispose();
      quad.dispose();
    },
  };
}
