import type { DepthTexture, Vector4 } from "three";
import { NodeMaterial } from "three/webgpu";
import { screenUV, textureLoad, uniform, vec4 } from "three/tsl";

export function createShadowPreview(
  depth: DepthTexture,
  ratio: number,
  reversed: boolean,
  bounds: Vector4,
) {
  const material = new NodeMaterial();
  const tile = uniform(bounds);
  const raw = textureLoad(depth, tile.xy.add(screenUV.mul(tile.zw))).r;
  const z = reversed ? raw : raw.oneMinus();
  const value = z.div(z.mul(1 - ratio).add(ratio));
  material.fragmentNode = vec4(value, 0, 0, 1);
  return material;
}
