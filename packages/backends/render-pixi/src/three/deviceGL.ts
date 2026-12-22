import { ExternalSource, Texture, type WebGLRenderer as PixiRenderer } from "pixi.js";
import {
  NoBlending,
  PMREMGenerator,
  ShaderMaterial,
  WebGLRenderer,
  WebGLRenderTarget,
  type WebGLCubeRenderTarget,
  type Texture as ThreeTexture,
} from "three";
import { FullScreenQuad } from "three/addons/postprocessing/Pass.js";
import { WebGLContextLost, type RendererOptions } from "../device";
import { gpuCaps } from "../gpuCaps";
import { spatialDevice, type SpatialDevice } from "./device";

function attachment(gl: WebGL2RenderingContext): WebGLTexture {
  const texture: WebGLTexture | null = gl.getFramebufferAttachmentParameter(
    gl.FRAMEBUFFER,
    gl.COLOR_ATTACHMENT0,
    gl.FRAMEBUFFER_ATTACHMENT_OBJECT_NAME,
  );
  if (!texture || !gl.isTexture(texture)) {
    if (gl.isContextLost())
      throw new WebGLContextLost("WebGL2 context lost during attachment transfer");
    throw new Error("[render-pixi] missing resolved WebGL2 color attachment");
  }
  return texture;
}

function resetUnpack(gl: WebGL2RenderingContext) {
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.BROWSER_DEFAULT_WEBGL);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
}

// Loss can occur between the program count and any individual reflection query.
// Three dereferences null entries and Pixi caches the resulting empty uniform layout
// across restoration. Abort before either consumes an incomplete program.
function guardProgramQueries(gl: WebGL2RenderingContext) {
  const queries = ["getProgramParameter", "getActiveUniform", "getActiveAttrib"] as const;
  const restore = queries.map((key) => {
    const original = gl[key];
    const own = Object.getOwnPropertyDescriptor(gl, key);
    const query = (program: WebGLProgram, index: number) => {
      const value = original.call(gl, program, index);
      // KHR_parallel_shader_compile also polls getProgramParameter outside the frame.
      if (
        (key !== "getProgramParameter" ||
          index === gl.LINK_STATUS ||
          index === gl.ACTIVE_ATTRIBUTES ||
          index === gl.ACTIVE_UNIFORMS ||
          index === gl.ACTIVE_UNIFORM_BLOCKS) &&
        gl.isContextLost()
      )
        throw new WebGLContextLost(`WebGL2 context lost during ${key}`);
      return value;
    };
    gl[key] = query;
    return () => {
      if (gl[key] !== query) return;
      if (own) Object.defineProperty(gl, key, own);
      else Reflect.deleteProperty(gl, key);
    };
  });
  return () => {
    for (const reset of restore) reset();
  };
}

export function openSpatialGL(
  pixi: PixiRenderer,
  platform: RendererOptions["platform"],
  context: WebGL2RenderingContext,
  antialias: boolean,
): SpatialDevice {
  const canvas = platform.getCanvas();
  function open() {
    resetUnpack(context);
    const renderer = new WebGLRenderer({ canvas, context, antialias, premultipliedAlpha: true });
    renderer.debug.onShaderError = (gl, program, vertex, fragment) => {
      if (gl.isContextLost()) throw new WebGLContextLost("WebGL2 context lost during shader link");
      const messages = [
        gl.getProgramInfoLog(program),
        gl.getShaderInfoLog(vertex),
        gl.getShaderInfoLog(fragment),
      ].filter(Boolean);
      // Stop before Three tries to bind an unlinked program on the shared context.
      throw new Error("WebGL2 shader link failed: " + messages.join("\n"));
    };
    renderer.resetState();
    return renderer;
  }
  let current: WebGLRenderer | undefined = open();
  function renderer() {
    if (!current) throw new Error("[render-pixi] WebGL2 context lost");
    return current;
  }
  const uniforms = {
    source: { value: null as ThreeTexture | null },
    decode: { value: false },
    dataMap: { value: false },
    filmic: { value: false },
    toneMappingExposure: { value: 1 },
  };
  const material = new ShaderMaterial({
    uniforms,
    blending: NoBlending,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
    vertexShader: `
varying vec2 vUV;
void main() {
  vUV = vec2(uv.x, 1.0 - uv.y);
  gl_Position = vec4(position.xy, 0.0, 1.0);
}`,
    fragmentShader: `precision highp float;
#include <tonemapping_pars_fragment>
varying vec2 vUV;
uniform sampler2D source;
uniform bool decode;
uniform bool dataMap;
uniform bool filmic;
void main() {
  vec4 c = texture2D(source, vUV);
  if (c.a <= 0.0) {
    gl_FragColor = vec4(0.0);
    return;
  }
  c.rgb /= c.a;
  if (decode) {
    gl_FragColor = dataMap ? c : sRGBTransferEOTF(c);
  } else {
    c.rgb = filmic ? ACESFilmicToneMapping(c.rgb) : LinearToneMapping(c.rgb);
    gl_FragColor = vec4(sRGBTransferOETF(c).rgb * c.a, c.a);
  }
}`,
  });
  const quad = new FullScreenQuad(material);
  // r188's in-place restore leaves old GL disposal listeners on live geometries.
  // Retire that generation before the context becomes usable again.
  function lost(event: Event) {
    event.preventDefault();
    device.restore();
    current?.dispose();
    current = undefined;
  }
  function restored() {
    current = open();
  }
  const device = spatialDevice<WebGLRenderTarget, WebGLCubeRenderTarget>({
    // On mini-game hosts the context can recover before the restore notification arrives.
    get available() {
      return current !== undefined && !context.isContextLost();
    },
    get renderer() {
      return renderer();
    },
    pixi,
    Target: WebGLRenderTarget,
    createFilter: () => new PMREMGenerator(renderer()),
    caps: () => gpuCaps(pixi, platform.name),
    samples: antialias ? 4 : 0,
    beginFrame() {},
    enter() {
      renderer().resetState();
    },
    leave() {
      if (!current) return;
      current.setRenderTarget(null);
      // Pixi's render-target reset assumes that the context already clears to transparent black.
      context.clearColor(0, 0, 0, 0);
      resetUnpack(context);
      pixi.resetState();
    },
    bind: (target) => renderer().setRenderTarget(target),
    publish({ width, height }) {
      const source = new ExternalSource({
        resource: attachment(context),
        renderer: pixi,
        width,
        height,
      });
      const texture = new Texture({ source });
      return { texture, update() {}, dispose: () => texture.destroy(true) };
    },
    borrow(texture) {
      pixi.renderTarget.bind({ target: texture, clear: false });
      try {
        return attachment(context);
      } finally {
        pixi.renderTarget.finishRenderPass();
      }
    },
    decode(source, data) {
      uniforms.source.value = source;
      uniforms.decode.value = true;
      uniforms.dataMap.value = data;
      quad.render(renderer());
    },
    encode(source, options) {
      uniforms.source.value = source;
      uniforms.decode.value = false;
      uniforms.filmic.value = options.filmic;
      uniforms.toneMappingExposure.value = options.exposure;
      quad.render(renderer());
    },
    dispose() {
      restoreQueries();
      canvas.removeEventListener("webglcontextlost", lost);
      canvas.removeEventListener("webglcontextrestored", restored);
      quad.dispose();
      material.dispose();
      current?.dispose();
      current = undefined;
      if (pixi.gl && !context.isContextLost()) pixi.resetState();
    },
  });
  const restoreQueries = guardProgramQueries(context);
  canvas.addEventListener("webglcontextlost", lost);
  canvas.addEventListener("webglcontextrestored", restored);
  return device;
}
