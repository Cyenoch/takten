import { InstancedMesh, type MeshPhysicalNodeMaterial, type Node } from "three/webgpu";
import {
  EnvironmentBRDF,
  Fn,
  cameraProjectionMatrix,
  cameraViewMatrix,
  cameraWorldMatrix,
  diffuseColor,
  diffuseContribution,
  ior,
  materialAttenuationColor,
  materialThickness,
  modelScale,
  modelWorldMatrix,
  referenceAttribute,
  normalView,
  positionView,
  positionViewDirection,
  roughness,
  specularColorBlended,
  specularF90,
  texture,
  uniform,
  vec2,
  vec3,
  vec4,
} from "three/tsl";
import { transmissionInputs } from "./pyramid";

/** A physical backdrop mixes into diffuse lighting before specular and emission. */
export function installTransmissionGPU(material: MeshPhysicalNodeMaterial) {
  const { transmission, transmissionMap, attenuationDistance } = material;
  const scene = texture();
  const maxLod = uniform(0);
  transmissionInputs.set(material, (image, lod) => {
    scene.value = image;
    maxLod.value = lod;
  });
  material.transmission = 0;
  material.transparent = true;
  material.depthWrite = false;
  const ray = positionViewDirection.negate().refract(normalView, ior.reciprocal());
  const scale = Fn(({ object }) => {
    if (!(object instanceof InstancedMesh)) return modelScale;
    const instance = referenceAttribute("instanceMatrix", "mat4") as unknown as Node<"mat4">;
    const matrix = modelWorldMatrix.mul(instance);
    return vec3(
      matrix.mul(vec4(1, 0, 0, 0)).xyz.length(),
      matrix.mul(vec4(0, 1, 0, 0)).xyz.length(),
      matrix.mul(vec4(0, 0, 1, 0)).xyz.length(),
    );
  })().toVarying();
  const worldRay = cameraWorldMatrix.mul(vec4(ray, 0)).xyz.mul(scale).mul(materialThickness);
  const exit = positionView.add(cameraViewMatrix.mul(vec4(worldRay, 0)).xyz);
  const clip = cameraProjectionMatrix.mul(vec4(exit, 1));
  const uv = clip.xy.div(clip.w.max(1e-6)).mul(vec2(0.5, -0.5)).add(0.5);
  const blur = roughness.sub(0.045).div(0.955).clamp().mul(ior.mul(2).sub(2).clamp());
  const light = scene.sample(uv).level(maxLod.mul(blur));
  const invDistance = uniform(attenuationDistance > 0 ? 1 / attenuationDistance : 0);
  const absorption = vec3(materialAttenuationColor)
    .max(1e-8)
    .log()
    .mul(worldRay.length().mul(invDistance))
    .exp();
  // The r188 declaration erases the vec3 return type of EnvironmentBRDF.
  const fresnel = EnvironmentBRDF({
    dotNV: normalView.dot(positionViewDirection).clamp(),
    specularColor: specularColorBlended,
    specularF90,
    roughness,
  }) as unknown as Node<"vec3">;
  const factor = uniform(transmission);
  const amount = transmissionMap ? factor.mul(texture(transmissionMap).r) : factor;
  material.backdropAlphaNode = amount;
  material.backdropNode = Fn(() => {
    const transmittance = absorption.mul(diffuseContribution);
    // r188's volume model preserves a clear backdrop in proportion to the transmitted light.
    const through = light.a
      .oneMinus()
      .mul(transmittance.dot(vec3(1 / 3)))
      .mul(amount);
    diffuseColor.a.mulAssign(through.oneMinus());
    return fresnel.oneMinus().mul(light.rgb).mul(transmittance);
  })();
}
