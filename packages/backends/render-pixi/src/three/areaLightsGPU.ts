import {
  PhysicalLightingModel,
  type LightsNode,
  type Node,
  type NodeBuilder,
  type TextureNode,
} from "three/webgpu";
import {
  LTC_Evaluate,
  LTC_Uv,
  clearcoatNormalView,
  clearcoatRoughness,
  diffuseContribution,
  float,
  mat3,
  normalView,
  orthonormalBasis,
  positionView,
  positionViewDirection,
  roughness,
  specularColorBlended,
  specularF90,
  vec3,
} from "three/tsl";

type AreaInput = Parameters<LightsNode["setupDirectRectAreaLight"]>[2];

/** Supply a defined tangent to Three's LTC integrator even on front-facing orthographic planes. */
export function directAreaLight(builder: NodeBuilder, data: AreaInput) {
  const { lightingModel, reflectedLight } = builder.context as {
    lightingModel: unknown;
    reflectedLight: { directDiffuse: Node<"vec3">; directSpecular: Node<"vec3"> };
  };
  if (!(lightingModel instanceof PhysicalLightingModel)) return false;
  const center = data.lightPosition as Node<"vec3">;
  const x = data.halfWidth as Node<"vec3">;
  const y = data.halfHeight as Node<"vec3">;
  const color = data.lightColor as Node<"vec3">;
  const rectangle = {
    p0: center.add(x).sub(y),
    p1: center.sub(x).sub(y),
    p2: center.sub(x).add(y),
    p3: center.add(x).add(y),
    P: positionView,
  };
  function integrate(N: Node<"vec3">, mInv: Node<"mat3">) {
    const V = positionViewDirection;
    const tangent = V.sub(N.mul(V.dot(N)));
    const fallback = orthonormalBasis(N).mul(vec3(1, 0, 0));
    const axis = tangent.dot(tangent).lessThan(1e-12).select(fallback, V);
    return LTC_Evaluate({ ...rectangle, N, V: axis, mInv }) as Node<"vec3">;
  }
  function specular(N: Node<"vec3">, alpha: Node<"float">, f0: Node<"vec3">, f90: Node<"float">) {
    // The lookup still sees the true view angle. Only the tangent construction needs a fallback.
    const uv = LTC_Uv({ N, V: positionViewDirection, roughness: alpha });
    const fit = (data.ltc_1 as TextureNode).sample(uv).level(float(0)).toVar();
    const weight = (data.ltc_2 as TextureNode).sample(uv).level(float(0)).toVar();
    const transform = mat3(vec3(fit.x, 0, fit.y), vec3(0, 1, 0), vec3(fit.z, 0, fit.w));
    const fresnel = f0.mul(weight.x).add(f90.sub(f0).mul(weight.y));
    return color.mul(fresnel).mul(integrate(N, transform));
  }
  reflectedLight.directSpecular.addAssign(
    specular(normalView, roughness, specularColorBlended.rgb, specularF90),
  );
  reflectedLight.directDiffuse.addAssign(
    color.mul(diffuseContribution).mul(integrate(normalView, mat3(1, 0, 0, 0, 1, 0, 0, 0, 1))),
  );
  if (lightingModel.clearcoatSpecularDirect) {
    (lightingModel.clearcoatSpecularDirect as Node<"vec3">).addAssign(
      specular(clearcoatNormalView, clearcoatRoughness, vec3(0.04), float(1)),
    );
  }
  return true;
}
