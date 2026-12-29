import type { DepthTexture } from "three";
import { NodeMaterial } from "three/webgpu";
import { screenUV, textureLoad, vec4 } from "three/tsl";

export function createShadowPreview(depth: DepthTexture, ratio: number, reversed: boolean) {
  const material = new NodeMaterial();
  const raw = textureLoad(depth, screenUV.mul(depth.image.width!)).r;
  const z = reversed ? raw : raw.oneMinus();
  const value = z.div(z.mul(1 - ratio).add(ratio));
  material.fragmentNode = vec4(value, 0, 0, 1);
  return material;
}
