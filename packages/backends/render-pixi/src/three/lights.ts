import type { EntityId, ReadonlyCursor } from "@takten/ecs";
import type { Light3D } from "@takten/graphics3d";
import type { Affine3D } from "@takten/math";
import type { QualityTier } from "@takten/render";
import { HemisphereLight, AmbientLight, DirectionalLight, PointLight, SpotLight } from "three";

type Description = ReadonlyCursor<typeof Light3D.schema>;
export type SpatialLight =
  HemisphereLight | AmbientLight | DirectionalLight | PointLight | SpotLight;

export function createLight(kind: Description["kind"]): SpatialLight {
  switch (kind) {
    case "hemisphere":
      return new HemisphereLight();
    case "ambient":
      return new AmbientLight();
    case "directional":
      return new DirectionalLight();
    case "point":
      return new PointLight();
    case "spot":
      return new SpotLight();
  }
}

export function updateLight(
  light: SpatialLight,
  data: Description,
  pose: Affine3D,
  entity: EntityId,
): void {
  light.color.setHex(data.color);
  light.intensity = data.intensity;
  light.position.set(pose.m03, pose.m13, pose.m23);
  if (light instanceof HemisphereLight) {
    light.groundColor.setHex(data.groundColor);
    light.position.set(pose.m01, pose.m11, pose.m21).normalize();
  }
  if (light instanceof DirectionalLight || light instanceof SpotLight) {
    light.target.position.copy(light.position).sub({ x: pose.m02, y: pose.m12, z: pose.m22 });
    light.target.updateMatrixWorld();
  }
  if (light instanceof PointLight || light instanceof SpotLight) light.distance = data.range;
  if (light instanceof SpotLight) {
    light.angle = data.angle;
    light.penumbra = data.penumbra;
  }
  if (light instanceof DirectionalLight && data.castShadow) {
    if (!(data.shadowNear > 0 && data.shadowNear < data.shadowFar && data.shadowSize > 0)) {
      throw new Error(
        `[render-pixi] entity ${entity} Light3D requires shadowSize > 0 and 0 < shadowNear < shadowFar`,
      );
    }
    light.shadow.bias = data.shadowBias;
    light.shadow.normalBias = data.shadowNormalBias;
    const half = data.shadowSize / 2;
    const camera = light.shadow.camera;
    camera.layers.enable(1);
    camera.left = camera.bottom = -half;
    camera.right = camera.top = half;
    camera.near = data.shadowNear;
    camera.far = data.shadowFar;
    camera.updateProjectionMatrix();
  }
}

export function setShadow(
  light: SpatialLight,
  enabled: boolean,
  quality: QualityTier,
  lowShadow = false,
  strength = 1,
): boolean {
  if (!(light instanceof DirectionalLight)) return false;
  light.castShadow = enabled && light.visible && (quality !== "low" || lowShadow) && strength > 0;
  light.shadow.intensity = strength;
  if (light.castShadow) {
    const size = quality === "high" ? 2048 : 1024;
    light.shadow.mapSize.set(size, size);
  }
  return light.castShadow;
}
