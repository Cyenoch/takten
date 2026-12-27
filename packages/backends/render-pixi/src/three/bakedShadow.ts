import type { EntityId, ReadonlyCursor } from "@takten/ecs";
import type { Light3D } from "@takten/graphics3d";
import type { Affine3D } from "@takten/math";
import type { View3D } from "@takten/render";
import type { Texture as PixiTexture } from "pixi.js";
import { type Camera, DirectionalLight, type Texture, Vector3, Vector4 } from "three";
import type { SpatialDevice } from "./device";
import type { SpatialLight } from "./lights";

export interface BakedLight {
  readonly light: DirectionalLight;
  readonly projection: Vector4;
  handle: number;
  binding?: BakedShadow;
}

export function updateBake(
  previous: BakedLight | undefined,
  light: SpatialLight,
  data: ReadonlyCursor<typeof Light3D.schema>,
  pose: Affine3D,
  entity: EntityId,
) {
  // A disabled light may reuse the same compiled material when it is enabled again.
  if (previous) previous.handle = data.bakedShadow;
  if (!data.bakedShadow) return previous;
  const dx = pose.m02 / pose.m12;
  const dz = pose.m22 / pose.m12;
  if (
    !(light instanceof DirectionalLight) ||
    !(pose.m12 > 0 && Number.isFinite(pose.m12) && Number.isFinite(dx) && Number.isFinite(dz))
  )
    throw new Error(
      `[render-pixi] entity ${entity} Light3D.bakedShadow needs a directional light above the horizon`,
    );
  const size = data.bakedTexelSize;
  const unit = data.bakedHeightUnit;
  if (!(size > 0 && unit > 0 && Number.isFinite(size) && Number.isFinite(unit)))
    throw new Error(
      `[render-pixi] entity ${entity} Light3D.bakedTexelSize and bakedHeightUnit must be positive and finite`,
    );
  const field = previous ?? { light, projection: new Vector4(), handle: data.bakedShadow };
  // The common length cancels in L.xz / L.y. Use the authored pose before shadow snapping.
  field.projection.set(dx, dz, size, unit);
  return field;
}

export interface BakedShadow {
  readonly light: DirectionalLight;
  readonly projection: Vector4;
  readonly live: Vector3;
  texture: Texture;
  camera: Camera;
  slot?: number;
}

export function bindBake(
  field: BakedLight,
  camera: Camera,
  range: View3D["range"],
  image: PixiTexture,
  device: Pick<SpatialDevice, "sample">,
): BakedShadow {
  const { width, height, viewDimension, arrayLayerCount, format } = image.source;
  if (
    viewDimension !== "2d-array" ||
    format !== "rgba8unorm" ||
    width !== height ||
    width < 32 ||
    width > 2048 ||
    width % 32 ||
    arrayLayerCount < 1 ||
    arrayLayerCount > 256
  )
    throw new Error(
      `[render-pixi] Light3D.bakedShadow ${field.handle} requires square RGBA8 .layers.png pages of 32 to 2048 pixels in multiples of 32 and 1 to 256 layers`,
    );
  const { light, projection } = field;
  const texture = device.sample(image, "bakedShadow");
  const binding = (field.binding ??= { light, projection, texture, camera, live: new Vector3() });
  binding.slot = undefined;
  binding.texture = texture;
  binding.camera = camera;
  binding.live.set(
    range?.shadowFadeStart ?? 0,
    range?.shadowDistance ?? 0,
    light.castShadow ? light.shadow.intensity : 0,
  );
  return binding;
}
