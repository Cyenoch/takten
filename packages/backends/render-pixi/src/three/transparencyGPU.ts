import {
  CustomBlending,
  NormalBlending,
  OneFactor,
  OneMinusSrcColorFactor,
  ZeroFactor,
  type RenderTarget,
} from "three";
import { BlendMode, NodeMaterial, QuadMesh, type Node, type WebGPURenderer } from "three/webgpu";
import { float, mrt, output, positionView, screenCoordinate, textureLoad, vec4 } from "three/tsl";
import { lightingView } from "./lightingView";
import type { RenderSplit } from "./transparency";

/** Match the two attachment equations in Three's OITPassNode, with Takten's PMA input. */
function accumulation(color: Node<"vec4">) {
  const alpha = color.a.clamp();
  const rgb = color.rgb.max(0);
  const z = positionView.z.abs().min(1000);
  const near = z.div(5);
  const far = z.div(200);
  const far2 = far.mul(far);
  const denominator = near.mul(near).add(far2.mul(far2).mul(far2)).add(1e-5);
  const weight = alpha.mul(10).div(denominator).clamp(1e-2, 3000);
  // Rescale both sums equally, leaving more than 2,000 full-weight layers of FP16 headroom.
  const peak = rgb.r.max(rgb.g).max(rgb.b).max(1);
  const scale = weight.min(float(3000).div(peak)).div(128);
  return mrt({ accum: vec4(rgb, alpha).mul(scale), reveal: alpha });
}

export function installWeightedGPU(material: NodeMaterial) {
  material.depthWrite = false;
  if (material.blending === NormalBlending) material.premultipliedAlpha = true;
  // r188 routes a custom fragmentNode around the default material MRT merge.
  if (material.fragmentNode) {
    const source = material.fragmentNode as Node<"vec4">;
    const pma = material.premultipliedAlpha ? vec4(source.rgb.mul(source.a), source.a) : source;
    material.fragmentNode = accumulation(pma);
    material.premultipliedAlpha = false;
  }
}

function weightedPass() {
  const additive = new BlendMode(CustomBlending);
  additive.blendSrc = additive.blendDst = OneFactor;
  const multiply = new BlendMode(CustomBlending);
  multiply.blendSrc = ZeroFactor;
  multiply.blendDst = OneMinusSrcColorFactor;
  const attachments = accumulation(output)
    .setBlendMode("accum", additive)
    .setBlendMode("reveal", multiply)
    .setClearColor("accum", 0, 0)
    .setClearColor("reveal", 0xffffff, 1);
  const sum = textureLoad(undefined, screenCoordinate);
  const reveal = textureLoad(undefined, screenCoordinate);
  const material = new NodeMaterial();
  material.depthTest = material.depthWrite = false;
  material.transparent = true;
  material.premultipliedAlpha = true;
  material.fragmentNode = vec4(sum.rgb.div(sum.a.max(1e-7)), reveal.r.oneMinus());
  const quad = new QuadMesh(material);
  return { attachments, sum, reveal, quad, dispose: () => material.dispose() };
}

export function splitGPU(renderer: WebGPURenderer) {
  let pass: ReturnType<typeof weightedPass> | undefined;
  const render: RenderSplit<RenderTarget> = (
    scene,
    camera,
    linear,
    afterOpaque,
    weighted,
    renderOpaque,
  ) => {
    const { autoClear, autoClearDepth, autoClearStencil, opaque, transparent } = renderer;
    const previous = renderer.getRenderObjectFunction();
    const previousMrt = renderer.getMRT();
    const session = lightingView(scene)?.session;
    try {
      renderer.transparent = false;
      if (renderOpaque) renderOpaque();
      else renderer.render(scene, camera);
      renderer.transparent = true;
      afterOpaque();
      renderer.opaque = false;
      let ordered = !weighted;
      if (weighted) {
        const start = session?.timestampSlot();
        pass ??= weightedPass();
        renderer.autoClear = true;
        renderer.autoClearDepth = false;
        renderer.autoClearStencil = false;
        renderer.setRenderTarget(weighted.target);
        renderer.setMRT(pass.attachments);
        renderer.setRenderObjectFunction((...args) => {
          if (weighted.materials.has(args[4])) {
            if (previous) previous(...args);
            else renderer.renderObject(...args);
          } else ordered = true;
        });
        renderer.render(scene, camera);
        renderer.setRenderObjectFunction(previous);
        renderer.setMRT(previousMrt);
        renderer.setRenderTarget(linear);
        renderer.autoClear = false;
        pass.sum.value = weighted.target.texture;
        pass.reveal.value = weighted.target.textures[1]!;
        pass.quad.render(renderer);
        session?.recordStage("transparentWboit", start);
        renderer.setRenderObjectFunction((...args) => {
          if (weighted.materials.has(args[4])) return;
          if (previous) previous(...args);
          else renderer.renderObject(...args);
        });
      }
      if (ordered) {
        renderer.autoClear = false;
        renderer.setRenderTarget(linear);
        const start = session?.timestampSlot();
        renderer.render(scene, camera);
        session?.recordStage("transparent", start);
      }
      // Weighted MSAA resolves both attachments and the composited linear pass.
      return linear.samples ? (weighted ? 3 : 0) + Number(ordered) + Number(!!renderOpaque) : 0;
    } finally {
      renderer.setRenderObjectFunction(previous);
      renderer.setMRT(previousMrt);
      renderer.setRenderTarget(linear);
      renderer.autoClearDepth = autoClearDepth;
      renderer.autoClearStencil = autoClearStencil;
      renderer.autoClear = autoClear;
      renderer.opaque = opaque;
      renderer.transparent = transparent;
    }
  };
  return {
    render,
    dispose() {
      pass?.dispose();
      pass = undefined;
    },
  };
}
