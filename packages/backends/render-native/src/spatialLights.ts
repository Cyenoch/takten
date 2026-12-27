import type { App } from "@takten/core";
import { isNullEntity, type ReadonlyCursor } from "@takten/ecs";
import { Environment3D, Fog3D, Sky3D, type Light3D } from "@takten/graphics3d";
import {
  ColorAdjust,
  postChain,
  showsLayer,
  spatialLightLimits,
  worldOfCamera,
  type QualityTier,
} from "@takten/render";

import type { SpatialLight, SpatialLighting } from "./spatialGpu";
import { Visibility, type VisibilityRange } from "./spatialVisibility";

export interface Lamp extends SpatialLight {
  entity: number;
  domain: number;
  layer: number;
  priority: number;
  lowShadow?: boolean;
  bakedShadow?: number;
  bakedTexelSize?: number;
  bakedHeightUnit?: number;
  visibility?: VisibilityRange;
}

function fitsUniform(value: number) {
  return Number.isFinite(Math.fround(value));
}

export function validateLight(
  entity: number,
  light: ReadonlyCursor<typeof Light3D.schema>,
  pose: SpatialLight["pose"],
) {
  const invalid = (field: string): never => {
    throw new Error(`[render-native] entity ${entity} Light3D.${field}`);
  };
  // World transforms use doubles. A finite world position can overflow a GPU uniform.
  if (!Object.values(pose).every(fitsUniform)) invalid("pose must fit in finite 32-bit floats");
  if (!Number.isFinite(light.intensity)) invalid("intensity must be finite");
  if (!(Number.isFinite(light.range) && light.range >= 0))
    invalid("range must be finite and nonnegative");
  if (
    !Number.isFinite(light.angle) ||
    (light.kind === "spot" && !(light.angle > 0 && light.angle < Math.PI / 2))
  )
    invalid("angle must be finite and within (0, π/2) for a spot");
  if (!(light.penumbra >= 0 && light.penumbra <= 1)) invalid("penumbra must be within [0, 1]");
  if (light.bakedShadow) {
    if (light.kind !== "directional" || !(Math.fround(pose.m12) > 0))
      invalid("bakedShadow requires a directional light above the horizon");
    if (!(light.bakedTexelSize > 0 && Number.isFinite(light.bakedTexelSize)))
      invalid("bakedTexelSize must be finite and positive");
    if (!(light.bakedHeightUnit > 0 && Number.isFinite(light.bakedHeightUnit)))
      invalid("bakedHeightUnit must be finite and positive");
  }
  if (!light.castShadow) return;
  if (!(Number.isFinite(light.shadowBias) && Number.isFinite(light.shadowNormalBias)))
    invalid("shadowBias and shadowNormalBias must be finite");
  if (light.kind === "point" || light.kind === "spot") {
    if (light.range > 0 && !(light.shadowNear > 0 && light.shadowNear < light.range))
      invalid("shadowNear must be positive and below range");
  }
  if (light.kind !== "directional") return;
  if (!(
    light.shadowSize > 0 &&
    Number.isFinite(light.shadowSize) &&
    fitsUniform(2 / light.shadowSize)
  ))
    invalid("shadowSize must define a finite positive frustum");
  const { m00, m01, m02, m03, m10, m11, m12, m13, m20, m21, m22, m23 } = pose;
  if (
    !fitsUniform(m00 * m03 + m10 * m13 + m20 * m23) ||
    !fitsUniform(m01 * m03 + m11 * m13 + m21 * m23) ||
    !fitsUniform(m02 * m03 + m12 * m13 + m22 * m23)
  )
    invalid("pose must define a finite shadow origin");
  if (!(
    light.shadowNear > 0 &&
    light.shadowNear < light.shadowFar &&
    Number.isFinite(light.shadowFar)
  ))
    invalid("shadowNear and shadowFar must be finite with 0 < shadowNear < shadowFar");
  if (light.shadowCascades > 4) invalid("shadowCascades must be within [0, 4]");
  if (!(light.shadowSplitLambda >= 0 && light.shadowSplitLambda <= 1))
    invalid("shadowSplitLambda must be within [0, 1]");
  if (!(light.shadowCascadeBlend >= 0 && light.shadowCascadeBlend <= 1))
    invalid("shadowCascadeBlend must be within [0, 1]");
  if (!(Number.isFinite(light.shadowCasterMargin) && light.shadowCasterMargin >= 0))
    invalid("shadowCasterMargin must be finite and nonnegative");
}

export function viewLighting(
  app: App,
  projection: Visibility,
  lamps: readonly Lamp[],
  tier: QualityTier,
  texture: (handle: number, input?: string) => number,
) {
  const { view } = projection;
  const camera = view.camera;
  const world = worldOfCamera(view, app.world);
  const live = !isNullEntity(camera) && world.isAlive(camera);
  const registry = world === app.world ? app.components : app.presentationComponents;
  const fog =
    live && registry.has(Fog3D.name) && world.has(camera, Fog3D)
      ? world.get(camera, Fog3D)
      : undefined;
  const sky =
    live && registry.has(Sky3D.name) && world.has(camera, Sky3D)
      ? world.get(camera, Sky3D)
      : undefined;
  const environment =
    live && registry.has(Environment3D.name) && world.has(camera, Environment3D)
      ? world.get(camera, Environment3D)
      : undefined;
  const lights: SpatialLight[] = [];
  const globals: Lamp[] = [];
  const locals: { light: Lamp; score: number }[] = [];
  for (const light of lamps) {
    if (!showsLayer(view, light.layer) || light.intensity <= 0) continue;
    if (light.kind !== "point" && light.kind !== "spot") {
      globals.push(light);
      continue;
    }
    const { pose: p, range = 0 } = light;
    let coverage = 1;
    if (range > 0) {
      if (
        !projection.visible(
          { x: p.m03, y: p.m13, z: p.m23, dx: range, dy: range, dz: range },
          light.visibility,
        )
      )
        continue;
      const diameter = 2 * projection.projectedError(range);
      coverage =
        Math.min(1, diameter / projection.width) * Math.min(1, diameter / projection.height);
    }
    const distance2 =
      (p.m03 - view.pose.m03) ** 2 + (p.m13 - view.pose.m13) ** 2 + (p.m23 - view.pose.m23) ** 2;
    locals.push({ light, score: (coverage * light.intensity) / Math.max(1e-6, distance2) });
  }
  globals.sort((a, b) => b.priority - a.priority || a.domain - b.domain || a.entity - b.entity);
  const shadows =
    environment?.shadows !== false &&
    (!view.range ||
      (view.range.shadowDistance > view.projection.near && view.range.shadowStrength > 0));
  const sun = shadows
    ? globals.find(
        (light) =>
          light.kind === "directional" && light.castShadow && (tier !== "low" || light.lowShadow),
      )
    : undefined;
  let bakedShadow: SpatialLighting["bakedShadow"];
  for (const light of globals) {
    if (light.bakedShadow && environment?.shadows !== false) {
      if (bakedShadow)
        throw new Error(
          `[render-native] camera ${camera} has multiple visible Light3D.bakedShadow sources (entities ${globals[bakedShadow.index]!.entity} and ${light.entity})`,
        );
      // Keep the sorted index even when another directional light owns the live map.
      bakedShadow = {
        index: lights.length,
        image: texture(light.bakedShadow, "Light3D.bakedShadow"),
        texelSize: light.bakedTexelSize!,
        heightUnit: light.bakedHeightUnit!,
      };
    }
    lights.push(light.castShadow && light !== sun ? { ...light, castShadow: false } : light);
  }
  locals.sort(
    (a, b) =>
      b.light.priority - a.light.priority ||
      b.score - a.score ||
      a.light.domain - b.light.domain ||
      a.light.entity - b.light.entity,
  );
  for (let i = 0; i < Math.min(locals.length, spatialLightLimits[tier].lights); i++)
    lights.push(locals[i]!.light);

  const shadowResolution = sun ? (tier === "high" ? 2048 : 1024) : 0;
  const grade =
    live && registry.has(ColorAdjust.name) && world.has(camera, ColorAdjust)
      ? postChain(world, camera, tier).find((pass) => pass.kind === "color")
      : undefined;
  const lighting: SpatialLighting = {
    lights,
    bakedShadow,
    fog,
    grade,
    sky: sky && { ...sky, image: texture(sky.image) },
    environment: environment && { ...environment, image: texture(environment.image) },
    shadowResolution,
  };
  // Snap the GPU origin to its nearest texel. Expand the culling volume by half a texel on both sides.
  const shadow =
    sun &&
    new Visibility(
      {
        ...view,
        pose: sun.pose,
        viewport: { x: 0, y: 0, width: shadowResolution, height: shadowResolution },
        projection: {
          kind: "orthographic",
          height: sun.shadowSize! * (1 + 1 / shadowResolution),
          near: sun.shadowNear!,
          far: sun.shadowFar!,
        },
      },
      shadowResolution,
      shadowResolution,
    );
  return { lighting, shadow };
}
