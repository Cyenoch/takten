import type { EntityId, ReadonlyCursor } from "@takten/ecs";
import type { Light3D } from "@takten/graphics3d";
import type { Affine3D } from "@takten/math";
import type { QualityTier } from "@takten/render";
import {
  HemisphereLight,
  AmbientLight,
  DirectionalLight,
  Matrix4,
  PointLight,
  SpotLight,
  Vector3,
} from "three";

type Description = ReadonlyCursor<typeof Light3D.schema>;
export type SpatialLight =
  HemisphereLight | AmbientLight | DirectionalLight | PointLight | SpotLight;

interface DirectionalShadowState {
  readonly rawPosition: Vector3;
  readonly forward: Vector3;
  shadowSize: number;
}

const directionalShadowStates = new WeakMap<DirectionalLight, DirectionalShadowState>();
const _look = new Matrix4();
const _target = new Vector3();
const _right = new Vector3();
const _up = new Vector3();

function snapDirectionalShadow(light: DirectionalLight, mapSize: number): void {
  const state = directionalShadowStates.get(light);
  if (!state || !(state.shadowSize > 0) || !(mapSize > 0)) return;
  const texelSize = state.shadowSize / mapSize;
  _target.copy(state.rawPosition).sub(state.forward);
  _look.lookAt(state.rawPosition, _target, light.shadow.camera.up);
  const m = _look.elements;
  _right.set(m[0]!, m[1]!, m[2]!);
  _up.set(m[4]!, m[5]!, m[6]!);
  const u = state.rawPosition.dot(_right);
  const v = state.rawPosition.dot(_up);
  const du = Math.round(u / texelSize) * texelSize - u;
  const dv = Math.round(v / texelSize) * texelSize - v;
  light.position.copy(state.rawPosition).addScaledVector(_right, du).addScaledVector(_up, dv);
  light.target.position.copy(light.position).sub(state.forward);
  light.updateMatrixWorld();
  light.target.updateMatrixWorld();
}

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
    let state = directionalShadowStates.get(light);
    if (!state) {
      state = { rawPosition: new Vector3(), forward: new Vector3(), shadowSize: data.shadowSize };
      directionalShadowStates.set(light, state);
    }
    state.rawPosition.set(pose.m03, pose.m13, pose.m23);
    state.forward.set(pose.m02, pose.m12, pose.m22);
    state.shadowSize = data.shadowSize;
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
    light.shadow.radius = quality === "high" ? 2 : quality === "medium" ? 1.5 : 1;
    snapDirectionalShadow(light, size);
  }
  return light.castShadow;
}
