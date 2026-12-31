import type { App } from "@takten/core";
import { isNullEntity, type ReadonlyCursor } from "@takten/ecs";
import {
  Environment3D,
  Fog3D,
  Sky3D,
  sampleWeatherSurface3D,
  particleLightIdentity,
  type ParticleLightBinding3D,
  type Light3D,
} from "@takten/graphics3d";
import { detCos, detSin } from "@takten/math";
import {
  clusteredLightLimits,
  LightClusters,
  type LightFrustum,
  projectionSpan3D,
  requiredShadowLimits,
  showsLayer,
  spatialLightLimits,
  worldOfCamera,
  type QualityTier,
  type SpatialLightDiagnostic,
  type SpatialLightingCapture,
  type View3D,
} from "@takten/render";

import type { SpatialLight, SpatialLighting } from "./spatialGpu";
import { LocalShadows } from "./spatialShadows";
import { Visibility, type VisibilityRange } from "./spatialVisibility";

interface NativeLamp extends SpatialLight {
  binding?: ParticleLightBinding3D;
  particleRow?: number;
  entity: number;
  domain: number;
  layer: number;
  priority: number;
  occlusion?: "optional" | "required";
  lowShadow?: boolean;
  bakedShadow?: number;
  bakedTexelSize?: number;
  bakedHeightUnit?: number;
  visibility?: VisibilityRange;
}

// Keep authored panels available for per-view diagnostics. The native command stream
// has five light kinds and assigns its last code to a spot.
export type Lamp = NativeLamp | (Omit<NativeLamp, "kind"> & { kind: "rectArea" });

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
  if (light.kind === "rectArea") {
    if (!(light.width > 0 && Number.isFinite(light.width)))
      invalid("width must be finite and positive");
    if (!(light.height > 0 && Number.isFinite(light.height)))
      invalid("height must be finite and positive");
  }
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
  if (
    light.occlusion === "required" &&
    (!light.castShadow || !(light.range > 0) || (light.kind !== "point" && light.kind !== "spot"))
  )
    invalid("occlusion requires a bounded shadow-casting point or spot");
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

interface Candidate {
  light: NativeLamp;
  x: number;
  y: number;
  depth: number;
  radius: number;
  score: number;
}

function report(
  capture: SpatialLightingCapture,
  light: Lamp,
  decision: SpatialLightDiagnostic["decision"],
  shadow?: SpatialLightDiagnostic["shadow"],
) {
  const { domain, entity, kind, priority, range, occlusion, intensity, binding, particleRow } =
    light;
  const identity = binding ? particleLightIdentity(binding, particleRow!, entity) : { entity };
  capture.light(light, {
    domain,
    ...identity,
    kind,
    priority,
    range,
    intensity,
    occlusion,
    decision,
    shadow,
  });
}

/** The view-space sphere of a finite spot encloses its spherical sector, including the apex. */
function candidate(
  view: View3D,
  light: NativeLamp,
  frustum: LightFrustum,
  halfX: number,
  halfY: number,
  capture?: SpatialLightingCapture,
): Candidate | undefined {
  const { pose: p, range = 0, visibility } = light;
  // Scale can cross zero during interpolation, including on a parent.
  if (light.kind === "spot" && p.m02 === 0 && p.m12 === 0 && p.m22 === 0) {
    if (capture) report(capture, light, "invalid-direction");
    return;
  }
  const m = view.pose;
  const dx = p.m03 - m.m03,
    dy = p.m13 - m.m13,
    dz = p.m23 - m.m23;
  const distance2 = dx * dx + dy * dy + dz * dz;
  if (!range)
    return {
      light,
      x: 0,
      y: 0,
      depth: 0,
      radius: 0,
      score: light.intensity / Math.max(1e-6, distance2),
    };
  const originX = dx * m.m00 + dy * m.m10 + dz * m.m20;
  const originY = dx * m.m01 + dy * m.m11 + dz * m.m21;
  const originDepth = -(dx * m.m02 + dy * m.m12 + dz * m.m22);
  let axisX = 0,
    axisY = 0,
    axisDepth = 0;
  let radius = range;
  let offset = 0;
  if (light.kind === "spot") {
    // A spotlight points along local -Z. View depth grows along camera -Z.
    axisX = -(p.m02 * m.m00 + p.m12 * m.m10 + p.m22 * m.m20);
    axisY = -(p.m02 * m.m01 + p.m12 * m.m11 + p.m22 * m.m21);
    axisDepth = p.m02 * m.m02 + p.m12 * m.m12 + p.m22 * m.m22;
    const angle = light.angle!;
    const cosine = detCos(angle);
    const wide = angle > Math.PI / 4;
    offset = wide ? range * cosine : range / (2 * cosine);
    radius = wide ? range * detSin(angle) : offset;
  }
  const x = originX + offset * axisX;
  const y = originY + offset * axisY;
  const depth = originDepth + offset * axisDepth;
  const perspective = view.projection.kind === "perspective";
  const scale = perspective ? depth : 1;
  // Only the coarse plane test needs rounding slack. Budget admission uses
  // the actual sphere or spherical sector, including frustum corners.
  const padded =
    radius + 32 * Number.EPSILON * (radius + Math.abs(x) + Math.abs(y) + Math.abs(depth));
  if (
    depth + padded < view.projection.near ||
    depth - padded > view.projection.far ||
    Math.abs(x) - halfX * scale > padded * (perspective ? Math.sqrt(1 + halfX ** 2) : 1) ||
    Math.abs(y) - halfY * scale > padded * (perspective ? Math.sqrt(1 + halfY ** 2) : 1) ||
    !frustum.intersects(
      originX,
      originY,
      originDepth,
      range,
      axisX,
      axisY,
      axisDepth,
      light.kind === "spot" ? light.angle : undefined,
    )
  ) {
    if (capture) report(capture, light, "frustum");
    return;
  }
  if (visibility) {
    const d = Math.sqrt(x * x + y * y + depth * depth);
    if ((visibility.far && d - radius > visibility.far) || d + radius < visibility.near) {
      if (capture) report(capture, light, "range");
      return;
    }
  }
  const projected = radius / Math.max(1e-6, scale);
  const coverage = Math.min(1, projected / halfX) * Math.min(1, projected / halfY);
  return {
    light,
    x,
    y,
    depth,
    radius,
    score: (coverage * light.intensity) / Math.max(1e-6, distance2),
  };
}

export function viewLighting(
  app: App,
  projection: Visibility,
  lamps: readonly Lamp[],
  tier: QualityTier,
  texture: (handle: number, input?: string) => number,
  cameraId: number,
  generation: number,
  clusters: LightClusters,
  frustum: LightFrustum,
  capture?: SpatialLightingCapture,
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
  const globals: NativeLamp[] = [];
  const locals: Candidate[] = [];
  const halfY = projectionSpan3D(view.projection, 1) * 0.5;
  const halfX = (halfY * view.viewport.width) / view.viewport.height;
  const lens = view.projection;
  frustum.begin(lens.kind === "orthographic", lens.near, lens.far, 1 / halfX, 1 / halfY);
  for (const light of lamps) {
    if (!showsLayer(view, light.layer) || light.intensity <= 0) {
      if (capture) report(capture, light, light.intensity <= 0 ? "disabled" : "layer");
      continue;
    }
    if (light.kind === "rectArea") {
      if (capture) report(capture, light, tier === "low" ? "budget" : "unsupported");
      continue;
    }
    if (light.kind !== "point" && light.kind !== "spot") {
      globals.push(light);
      continue;
    }
    const entry = candidate(view, light, frustum, halfX, halfY, capture);
    if (entry) locals.push(entry);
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
    const admitted = light.castShadow && light !== sun ? { ...light, castShadow: false } : light;
    lights.push(admitted);
    if (capture)
      report(
        capture,
        admitted,
        "admitted",
        light === sun ? "mapped" : light.bakedShadow && bakedShadow?.image ? "baked" : "off",
      );
  }
  locals.sort(
    (a, b) =>
      Number(b.light.occlusion === "required") - Number(a.light.occlusion === "required") ||
      b.light.priority - a.light.priority ||
      b.score - a.score ||
      a.light.domain - b.light.domain ||
      a.light.entity - b.light.entity,
  );
  const mode = environment?.localLights ?? "auto";
  if (capture) {
    capture.report.mode = mode;
    capture.report.exposure = environment?.exposure ?? 1;
  }
  const ordinary = spatialLightLimits[tier];
  const required = requiredShadowLimits[tier];
  const limit = mode === "auto" ? ordinary.lights : clusteredLightLimits[tier];
  const local = new LocalShadows(
    required.pointSize,
    cameraId,
    generation,
    environment?.shadowCache === false,
  );
  const mapped: Candidate[] = [];
  let count = 0;
  capture?.limits(limit, shadows ? required.localShadows : 0);
  for (const entry of locals) {
    const { light } = entry;
    if (count >= limit) {
      if (capture) report(capture, light, "budget");
      continue;
    }
    const mandatory = light.occlusion === "required";
    const budget = mandatory ? required : ordinary;
    const size = light.kind === "point" ? budget.pointSize : budget.spotSize;
    let status: SpatialLightDiagnostic["shadow"] = "off";
    if (light.castShadow) {
      if (!shadows) status = "disabled";
      else if (!light.range) status = "unbounded";
      else if (!size || mapped.length >= budget.localShadows) status = "budget";
      else {
        status = "mapped";
        mapped.push(entry);
      }
    }
    if (mandatory && environment?.shadows !== false && status !== "mapped") {
      if (capture) report(capture, light, "occlusion", status);
      continue;
    }
    if (capture) report(capture, light, "admitted", status);
    locals[count++] = entry;
    lights.push(light);
  }
  // Keep depth layer assignments independent of the brightness ranking.
  mapped.sort(
    (a, b) =>
      Number(a.light.kind === "spot") - Number(b.light.kind === "spot") ||
      a.light.domain - b.light.domain ||
      a.light.entity - b.light.entity,
  );
  for (const entry of mapped) local.add(view, entry.light, lights.indexOf(entry.light));
  let binned: LightClusters | undefined;
  if (mode === "clustered" && count > spatialLightLimits.high.lights) {
    clusters.begin(count, lens.kind === "orthographic", lens.near, lens.far, 1 / halfX, 1 / halfY);
    for (let i = 0; i < count; i++) {
      const { x, y, depth, radius } = locals[i]!;
      clusters.add(i, x, y, depth, radius);
    }
    if (!clusters.dense) binned = clusters;
  }
  if (capture && mode === "clustered") {
    if (binned) capture.clusters(binned, lights.slice(globals.length));
    else capture.report.directReason = count <= spatialLightLimits.high.lights ? "few" : "dense";
  }

  const shadowResolution = sun ? (tier === "high" ? 2048 : 1024) : 0;
  const lighting: SpatialLighting = {
    weather: sampleWeatherSurface3D(world, camera),
    lights,
    localShadows: local.faceCount ? local : undefined,
    clusters: binned,
    firstLocal: globals.length,
    bakedShadow,
    fog,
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
  return { lighting, shadow, local };
}
