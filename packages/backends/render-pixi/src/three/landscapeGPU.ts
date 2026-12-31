import { detailVisibleWGSL, foliageOffsetWGSL } from "@takten/graphics3d";
import type { Texture } from "three";
import type { Node, NodeMaterial } from "three/webgpu";
import {
  attribute,
  Discard,
  Fn,
  float,
  modelWorldMatrix,
  modelWorldMatrixInverse,
  positionGeometry,
  positionLocal,
  screenCoordinate,
  texture,
  textureMatrix,
  uniform,
  uv,
  vec2,
  vec3,
  vec4,
  wgslFn,
} from "three/tsl";
import type { LandscapeInputs } from "./landscape";

const offset = wgslFn<Record<string, Node>>(foliageOffsetWGSL);
const visible = wgslFn<Record<string, Node>>(detailVisibleWGSL);

export function installLandscapeGPU(
  material: NodeMaterial & { map?: Texture | null },
  inputs: LandscapeInputs,
) {
  const { foliage, detail, caster } = inputs;
  if (foliage) {
    const { motion, mask, eye, origin, field, heights, wind } = foliage;
    const base = material.map;
    const local = (material.positionNode ?? positionLocal) as Node<"vec3">;
    // Three applies its skin and instance transforms before evaluating positionNode.
    material.positionNode = Fn((builder) => {
      const world = modelWorldMatrix.mul(vec4(local, 1)).xyz.toVar();
      const st = world.xz.sub(uniform(origin)).div(48).toVar();
      const inside = st.greaterThan(0).all().and(st.lessThan(1).all());
      const sample = texture(field, st).level(float(0)).rg.mul(255).sub(128).div(127);
      const push = inside.select(sample, vec2(0));
      const atlas = base
        ? textureMatrix(base).mul(vec3(uv(base.channel), 1)).xy
        : builder.geometry?.hasAttribute("uv")
          ? uv()
          : vec2(0);
      const localY = heights
        ? attribute("_takten_foliage", "float").add(float(motion.x))
        : positionGeometry.y;
      const delta = offset({
        world,
        localY,
        uv: atlas,
        wind: uniform(wind),
        motion: uniform(motion),
        mask: uniform(mask),
        push,
        eye: uniform(eye),
      }) as Node<"vec3">;
      return local.add(modelWorldMatrixInverse.mul(vec4(delta, 0)).xyz);
    })();
  }
  const coverage = (sample: NonNullable<LandscapeInputs["detail"]>) => {
    const data = uniform(sample);
    return visible({
      pixel: screenCoordinate.xy.add(data.yz),
      coverage: data.x,
    }) as Node<"bool">;
  };
  const keep = detail && coverage(detail);
  const inShadow = caster ? coverage(caster) : keep;
  if (inShadow) {
    const shadow = material.maskShadowNode as Node<"bool"> | null;
    material.maskShadowNode = shadow ? shadow.and(inShadow) : inShadow;
  }
  if (keep) {
    const mask = material.maskNode as Node<"bool"> | null;
    material.maskNode = mask ? mask.and(keep) : keep;
    if (material.fragmentNode) {
      const fragment = material.fragmentNode;
      material.fragmentNode = Fn(() => {
        Discard(keep.not());
        return fragment;
      })();
    }
  }
}
