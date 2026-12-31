import type { GpuCaps } from "@takten/render";
import {
  AddEquation,
  CustomBlending,
  NormalBlending,
  OneFactor,
  OneMinusSrcAlphaFactor,
  HalfFloatType,
  RedFormat,
  UnsignedByteType,
  type RenderTarget,
  type Camera,
  type Scene,
  type Material,
} from "three";
import { destinationMode } from "./blend";
import { bytesOf } from "./measure";
import type { TargetFactory } from "./hiz";

export function supportsWboit(caps: GpuCaps | undefined, hdr: boolean | undefined) {
  return !!hdr && !!caps?.halfFloatTargets && caps.drawBuffersIndexed;
}

/** Takten normal blends already emit premultiplied color, including straight source maps. */
export function weightedMaterial(material: Material) {
  if (!material.transparent || material.userData.ordered || destinationMode.has(material))
    return false;
  if ("transmission" in material && Number(material.transmission) > 0) return false;
  return (
    material.blending === NormalBlending ||
    (material.blending === CustomBlending &&
      material.blendEquation === AddEquation &&
      material.blendEquationAlpha === AddEquation &&
      material.blendSrc === OneFactor &&
      material.blendSrcAlpha === OneFactor &&
      material.blendDst === OneMinusSrcAlphaFactor &&
      material.blendDstAlpha === OneMinusSrcAlphaFactor)
  );
}

export interface WeightedView<T extends RenderTarget> {
  target: T;
  materials: ReadonlySet<Material>;
}

/** Return the number of MSAA resolves beyond the final linear color resolve. */
export type RenderSplit<T extends RenderTarget> = (
  scene: Scene,
  camera: Camera,
  linear: T,
  afterOpaque: () => void,
  weighted?: WeightedView<T>,
  renderOpaque?: () => void,
) => number;

export function weightedTarget<T extends RenderTarget>(
  Target: TargetFactory<T>,
  linear: T,
  webGPU: boolean,
) {
  // WebGL resolves the opaque depth into linear.depthTexture. WebGPU keeps it multisampled.
  const target = new Target(linear.width, linear.height, {
    count: 2,
    type: HalfFloatType,
    depthTexture: linear.depthTexture,
    stencilBuffer: linear.stencilBuffer,
    samples: webGPU ? linear.samples : 0,
    resolveDepthBuffer: false,
  });
  target.texture.name = "accum";
  const reveal = target.textures[1]!;
  reveal.name = "reveal";
  reveal.format = RedFormat;
  reveal.type = UnsignedByteType;
  const colorBytes = bytesOf(target.texture) + bytesOf(reveal);
  return { target, bytes: colorBytes * (1 + target.samples), colorBytes };
}
