import { OrthographicCamera, Vector2 } from "three";
import type { Node, NodeBuilder, NodeMaterial } from "three/webgpu";
import {
  Fn,
  If,
  cameraWorldMatrix,
  equirectUV,
  float,
  mix,
  output,
  positionView,
  renderGroup,
  smoothstep,
  uniform,
  uniformTexture,
  vec3,
  vec4,
} from "three/tsl";
import type { CreateAtmosphereGPU } from "./atmosphere";
import { isAdditive } from "./blend";

export function panoramaUV(ray: Node<"vec3">) {
  const direction = ray.normalize();
  // Longitude is undefined at the poles. Use the same meridian as the sky triangle.
  const pole = direction.xz.dot(direction.xz).lessThan(1e-12);
  return equirectUV(pole.select(vec3(1, direction.y, 0), direction));
}

// Three evaluates scene fog after lighting and before premultiplication.
export const createAtmosphereGPU: CreateAtmosphereGPU = ({
  tkFog,
  tkFogColor,
  tkRange,
  tkClearColor,
  tkSky,
  tkSkyRotation,
  tkSkyScale,
  tkSkyMip,
}) => {
  const fog = uniform(tkFog.value).setGroup(renderGroup);
  const color = uniform(tkFogColor.value).setGroup(renderGroup);
  const range = uniform(tkRange.value).setGroup(renderGroup);
  const clear = uniform(tkClearColor.value).setGroup(renderGroup);
  const rotation = uniform(tkSkyRotation.value).setGroup(renderGroup);
  const sky = uniform(new Vector2()).setGroup(renderGroup);
  const panorama = uniformTexture();
  const empty = panorama.value;
  const node = Fn((builder) => {
    // r188 builds separate render contexts for each projection type.
    const ray =
      builder.camera instanceof OrthographicCamera ? vec3(0, 0, positionView.z) : positionView;
    const worldRay = cameraWorldMatrix.mul(vec4(ray, 0)).xyz.toVar();
    const distance = ray.length().toVar();
    const span = distance.sub(fog.y).toVar();
    const transmission = float(1).toVar();
    If(fog.x.greaterThan(0).and(span.greaterThan(0)), () => {
      const height = cameraWorldMatrix.mul(vec4(positionView, 1)).y;
      const rise = worldRay.y.mul(span).div(distance).toVar();
      const slope = fog.w.mul(rise).abs().toVar();
      // The horizontal limit also covers distance fog with zero falloff.
      const ratio = slope
        .lessThan(0.0001)
        .select(slope.mul(0.5).oneMinus(), slope.negate().exp().oneMinus().div(slope.max(0.0001)));
      const base = height.min(height.sub(rise)).sub(fog.z);
      const depth = fog.x.log().add(span.log()).add(ratio.log()).sub(fog.w.mul(base));
      transmission.assign(depth.min(4).exp().negate().exp());
    });
    const material = builder.material!;
    const additive = isAdditive(material);
    if (!additive) {
      // r188's observer detects material nodes but overlooks the scene's texture node.
      // Shared-only refreshes update uniforms, leaving a replaced panorama bound on static meshes.
      const { observer } = builder as NodeBuilder & {
        observer: ReturnType<NodeMaterial["setupObserver"]>;
      };
      observer.hasNode = true;
    }
    const coverage = material.userData.tkAssociatedColor ? output.a : float(1);
    const rgb = (
      additive
        ? output.rgb.mul(transmission)
        : mix(color.rgb.mul(coverage), output.rgb, transmission)
    ).toVar();
    const depth = positionView.z.negate();
    If(range.y.greaterThan(range.x).and(depth.greaterThan(range.x)), () => {
      const horizon = smoothstep(range.x, range.y, depth);
      if (additive) rgb.mulAssign(horizon.oneMinus());
      else {
        const background = clear.rgb.toVar();
        If(sky.x.greaterThanEqual(0), () => {
          const uv = panoramaUV(rotation.mul(worldRay));
          background.assign(panorama.sample(uv).level(sky.y).rgb.mul(sky.x));
        });
        rgb.assign(mix(rgb, background.mul(coverage), horizon));
      }
    });
    return vec4(rgb, output.a);
  })();
  return () => {
    sky.value.set(tkSkyScale.value, tkSkyMip.value);
    panorama.value = tkSky.value ?? empty;
    return node;
  };
};
