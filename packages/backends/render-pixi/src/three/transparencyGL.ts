import {
  AddEquation,
  CustomBlending,
  NormalBlending,
  OneFactor,
  OneMinusSrcAlphaFactor,
  ShaderMaterial,
  Mesh,
  Line,
  Points,
  Sprite,
  type Material,
  type Texture,
  type WebGLRenderer,
  type WebGLRenderTarget,
} from "three";
import { FullScreenQuad } from "three/addons/postprocessing/Pass.js";
import { indexedBlending } from "../gpuCaps";
import { lightingView } from "./lightingView";
import type { RenderSplit } from "./transparency";

/** Extend the final shaded output, after fog, alpha masks and particle depth fading. */
export function installWeightedGL(material: Material) {
  const straight = material.blending === NormalBlending && !material.premultipliedAlpha;
  const compile = material.onBeforeCompile;
  const key = material.customProgramCacheKey() + "/wboit/" + straight;
  material.customProgramCacheKey = () => key;
  material.depthWrite = false;
  material.blending = CustomBlending;
  material.blendEquation = material.blendEquationAlpha = AddEquation;
  material.blendSrc = material.blendSrcAlpha = OneFactor;
  material.blendDst = material.blendDstAlpha = OneMinusSrcAlphaFactor;
  material.onBeforeCompile = function (shader, renderer) {
    compile.call(this, shader, renderer);
    if (shader.defines?.TK_SURFACE_PASS) return;
    shader.vertexShader =
      "varying highp float tkWeightedZ;\n" +
      shader.vertexShader.replace(
        "#include <project_vertex>",
        "#include <project_vertex>\n tkWeightedZ = mvPosition.z;",
      );
    shader.fragmentShader =
      `precision highp float;
      varying highp float tkWeightedZ;
      layout(location = 1) out highp vec4 tkReveal;
    ` +
      shader.fragmentShader.replace(
        /\}\s*$/u,
        `
      float tkOitAlpha = clamp(gl_FragColor.a, 0., 1.);
      vec3 tkPma = max(gl_FragColor.rgb, vec3(0.))${straight ? " * tkOitAlpha" : ""};
      float tkZ = min(abs(tkWeightedZ), 1000.);
      float tkNear = tkZ / 5.;
      float tkFar = tkZ / 200.;
      float tkFar2 = tkFar * tkFar;
      float tkDenom = 1e-5 + tkNear * tkNear + tkFar2 * tkFar2 * tkFar2;
      float tkWeight = clamp(10. * tkOitAlpha / tkDenom, 1e-2, 3e3);
      float tkPeak = max(1., max(tkPma.r, max(tkPma.g, tkPma.b)));
      gl_FragColor = vec4(tkPma, tkOitAlpha) * (min(tkWeight, 3000. / tkPeak) / 128.);
      tkReveal = vec4(tkOitAlpha, 0., 0., 0.);
    }`,
      );
  };
}

const zero = new Float32Array(4);
const one = new Float32Array([1, 1, 1, 1]);

function createResolve() {
  const uniforms = {
    accum: { value: null as Texture | null },
    reveal: { value: null as Texture | null },
  };
  const material = new ShaderMaterial({
    uniforms,
    transparent: true,
    premultipliedAlpha: true,
    depthWrite: false,
    depthTest: false,
    toneMapped: false,
    vertexShader: "void main() { gl_Position = vec4(position.xy, 0., 1.); }",
    fragmentShader: `precision highp float;
      uniform highp sampler2D accum, reveal;
      void main() {
        ivec2 pixel = ivec2(gl_FragCoord.xy);
        float coverage = 1. - texelFetch(reveal, pixel, 0).r;
        if (coverage < 1e-4) discard;
        vec4 sum = texelFetch(accum, pixel, 0);
        gl_FragColor = vec4(sum.rgb * (coverage / max(sum.a, 1e-7)), coverage);
      }`,
  });
  const quad = new FullScreenQuad(material);
  return {
    draw(renderer: WebGLRenderer, target: WebGLRenderTarget) {
      uniforms.accum.value = target.texture;
      uniforms.reveal.value = target.textures[1]!;
      quad.render(renderer);
      uniforms.accum.value = uniforms.reveal.value = null;
    },
    dispose() {
      material.dispose();
      quad.dispose();
    },
  };
}

/** Keep the full hierarchy, lights and layer-one shadow casters in the first submission. */
export function splitGL(current: () => WebGLRenderer) {
  let resolve: ReturnType<typeof createResolve> | undefined;
  const opaque = new Set<Material>();
  const transparent = new Set<Material>();
  const shadowOnly = new Map<Mesh | Line | Points | Sprite, number>();
  const render: RenderSplit<WebGLRenderTarget> = (scene, camera, linear, afterOpaque, weighted) => {
    const renderer = current();
    const { autoClear, shadowMap } = renderer;
    const { autoUpdate } = shadowMap;
    const { background } = scene;
    const session = lightingView(scene)?.session;
    const reveal = (material: Material) => material.visible && material.transparent;
    const restoreLayers = () => {
      for (const [mesh, mask] of shadowOnly) mesh.layers.mask = mask;
      shadowOnly.clear();
    };
    try {
      scene.traverseVisible((object) => {
        if (!(
          object instanceof Mesh ||
          object instanceof Line ||
          object instanceof Points ||
          object instanceof Sprite
        ))
          return;
        if (!object.layers.test(camera.layers)) return;
        const materials = Array.isArray(object.material) ? object.material : [object.material];
        for (const material of materials) {
          if (!material.visible) continue;
          if (material.transparent) transparent.add(material);
          else opaque.add(material);
        }
        if (materials.every((m) => !m.visible || m.transparent)) {
          shadowOnly.set(object, object.layers.mask);
          object.layers.set(1);
        } else if (materials.some(reveal)) {
          for (const material of materials) if (reveal(material)) material.visible = false;
        }
      });
      // The weighted pass borrows the single-sample depth-stencil texture. Resolve
      // both aspects, including the current frame's clear, only after opaque draws.
      const { resolveDepthBuffer, resolveStencilBuffer } = linear;
      try {
        linear.resolveDepthBuffer = !!weighted && linear.samples > 0;
        linear.resolveStencilBuffer = linear.resolveDepthBuffer && linear.stencilBuffer;
        renderer.render(scene, camera);
      } finally {
        linear.resolveDepthBuffer = resolveDepthBuffer;
        linear.resolveStencilBuffer = resolveStencilBuffer;
      }
      restoreLayers();
      shadowMap.autoUpdate = false;
      afterOpaque();
      scene.background = null;
      renderer.autoClear = false;
      for (const material of opaque) material.visible = false;
      if (weighted) {
        const start = session?.timestampSlot();
        const gl = renderer.getContext() as WebGL2RenderingContext;
        const indexed = indexedBlending(gl)!;
        for (const material of transparent) material.visible = weighted.materials.has(material);
        renderer.setRenderTarget(weighted.target);
        gl.clearBufferfv(gl.COLOR, 0, zero);
        gl.clearBufferfv(gl.COLOR, 1, one);
        // Keep normal-over semantics for fog. All variants share the same base state,
        // so material switches preserve the indexed attachment equations.
        const first = weighted.materials.values().next().value!;
        renderer.state.setMaterial(first, false, 0);
        indexed.blendFunciOES(0, gl.ONE, gl.ONE);
        indexed.blendFunciOES(1, gl.ZERO, gl.ONE_MINUS_SRC_COLOR);
        try {
          renderer.render(scene, camera);
        } finally {
          indexed.blendFunciOES(0, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
          indexed.blendFunciOES(1, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        }
        renderer.setRenderTarget(linear);
        (resolve ??= createResolve()).draw(renderer, weighted.target);
        session?.recordStage("transparentWboit", start);
      }
      let ordered = false;
      for (const material of transparent) {
        material.visible = !weighted?.materials.has(material);
        ordered ||= material.visible;
      }
      if (ordered) {
        const start = session?.timestampSlot();
        renderer.setRenderTarget(linear);
        renderer.render(scene, camera);
        session?.recordStage("transparent", start);
      }
      return linear.samples ? Number(!!weighted) + Number(ordered) : 0;
    } finally {
      restoreLayers();
      for (const material of opaque) material.visible = true;
      for (const material of transparent) material.visible = true;
      opaque.clear();
      transparent.clear();
      renderer.autoClear = autoClear;
      shadowMap.autoUpdate = autoUpdate;
      scene.background = background;
      renderer.setRenderTarget(linear);
    }
  };
  return {
    render,
    dispose() {
      resolve?.dispose();
      resolve = undefined;
    },
  };
}
