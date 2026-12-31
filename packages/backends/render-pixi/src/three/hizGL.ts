import {
  GLSL3,
  NoBlending,
  RedIntegerFormat,
  RGIntegerFormat,
  ShaderMaterial,
  UnsignedIntType,
  type Texture,
  type WebGLRenderer,
  type WebGLRenderTarget,
} from "three";
import { FullScreenQuad } from "three/addons/postprocessing/Pass.js";
import type { DepthReducer } from "./hiz";

// R32UI and RG32UI are renderable in core WebGL2, even on half-float-only HDR devices.
export function depthReducerGL(renderer: WebGLRenderer): DepthReducer<WebGLRenderTarget> {
  const uniforms = {
    image: { value: null as Texture | null },
    lod: { value: 0 },
    maximum: { value: false },
  };
  const pass = (integer: boolean) =>
    new ShaderMaterial({
      name: integer ? "HiZ" : "HiZDepth",
      glslVersion: GLSL3,
      uniforms,
      depthWrite: false,
      depthTest: false,
      toneMapped: false,
      blending: NoBlending,
      vertexShader: "void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }",
      fragmentShader: `precision highp float;
precision highp int;
uniform highp ${integer ? "usampler2D" : "sampler2D"} image;
layout(location = 0) out highp uvec2 result;
uniform int lod;
uniform bool maximum;
void main() {
  ivec2 size = textureSize(image, lod);
  ivec2 base = ivec2(gl_FragCoord.xy) * 2;
  ivec2 span = min(size, 2 + (size & 1));
  vec2 depth = maximum ? vec2(0.0, 1.0) : vec2(1.0, 0.0);
  for (int y = 0; y < span.y; ++y) {
    for (int x = 0; x < span.x; ++x) {
      vec2 tap = ${
        integer
          ? "uintBitsToFloat(texelFetch(image, base + ivec2(x, y), lod).rg)"
          : "texelFetch(image, base + ivec2(x, y), lod).rr"
      };
      depth = maximum ? vec2(max(depth.r, tap.r), min(depth.g, tap.g))
                      : vec2(min(depth.r, tap.r), max(depth.g, tap.g));
    }
  }
  result = floatBitsToUint(depth);
}`,
    });
  const first = pass(false);
  const rest = pass(true);
  const quad = new FullScreenQuad(first);
  return {
    type: UnsignedIntType,
    reduce(source, lod, target, level, maximum) {
      uniforms.maximum.value = maximum;
      uniforms.image.value = source;
      uniforms.lod.value = lod;
      target.viewport.set(
        0,
        0,
        Math.max(1, target.width >> level),
        Math.max(1, target.height >> level),
      );
      renderer.setRenderTarget(target, 0, level);
      quad.material =
        source.format === RedIntegerFormat || source.format === RGIntegerFormat ? rest : first;
      quad.render(renderer);
    },
    dispose() {
      first.dispose();
      rest.dispose();
      quad.dispose();
    },
  };
}
