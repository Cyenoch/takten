import { NoBlending, ShaderMaterial, type WebGLRenderer, type WebGLRenderTarget } from "three";
import { FullScreenQuad } from "three/addons/postprocessing/Pass.js";
import {
  EnvironmentUniforms,
  environmentShader,
  type EnvironmentPass,
  type EnvironmentPipeline,
} from "./environmentPass";

/** A 2D HDR color attachment alone does not exercise the driver's layered framebuffer path. */
export function supportsAerialVolumeGL(gl: WebGL2RenderingContext) {
  if (gl.getParameter(gl.MAX_3D_TEXTURE_SIZE) < 32) return false;
  const framebuffer = gl.createFramebuffer();
  const texture = gl.createTexture();
  const previous = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING);
  const binding = gl.getParameter(gl.TEXTURE_BINDING_3D);
  try {
    if (!framebuffer || !texture) return false;
    gl.bindTexture(gl.TEXTURE_3D, texture);
    gl.texStorage3D(gl.TEXTURE_3D, 1, gl.RGBA16F, 1, 1, 2);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, framebuffer);
    gl.framebufferTextureLayer(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, texture, 0, 1);
    return gl.checkFramebufferStatus(gl.DRAW_FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
  } finally {
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, previous);
    gl.bindTexture(gl.TEXTURE_3D, binding);
    gl.deleteFramebuffer(framebuffer);
    gl.deleteTexture(texture);
  }
}

export function environmentPassGL(renderer: WebGLRenderer): EnvironmentPipeline {
  const uniforms = new EnvironmentUniforms();
  const bindings = {
    coeff: { value: uniforms.coeff },
    solar: { value: uniforms.solar },
    air: { value: uniforms.air },
    rays: { value: uniforms.rays },
    trans: {
      get value() {
        return uniforms.trans;
      },
    },
    multi: {
      get value() {
        return uniforms.multi;
      },
    },
    sky: {
      get value() {
        return uniforms.sky;
      },
    },
  };
  const materials = new Map<EnvironmentPass, ShaderMaterial>();
  const quad = new FullScreenQuad();
  return {
    uniforms,
    draw(pass, target, slice) {
      let material = materials.get(pass);
      if (!material) {
        material = new ShaderMaterial({
          name: "Environment/" + pass,
          uniforms: bindings,
          vertexShader: `varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}`,
          fragmentShader: environmentShader(pass, "glsl"),
          depthWrite: false,
          depthTest: false,
          toneMapped: false,
          blending: NoBlending,
        });
        materials.set(pass, material);
      }
      quad.material = material;
      renderer.setRenderTarget(target as WebGLRenderTarget, slice);
      quad.render(renderer);
    },
    dispose() {
      for (const material of materials.values()) material.dispose();
      quad.dispose();
    },
  };
}
