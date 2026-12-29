import type { EntityId, ReadonlyCursor } from "@takten/ecs";
import { particleLightIdentity, type Light3D } from "@takten/graphics3d";
import type { Affine3D } from "@takten/math";
import {
  spatialLightLimits,
  LightFrustum,
  clusteredLightLimits,
  requiredShadowLimits,
  type SpatialLightDiagnostic,
  type SpatialLightingCapture,
  type QualityTier,
  type View3D,
} from "@takten/render";
import {
  type Frustum,
  HemisphereLight,
  AmbientLight,
  DirectionalLight,
  Matrix4,
  type OrthographicCamera,
  PerspectiveCamera,
  PointLight,
  Sphere,
  SpotLight,
  Vector2,
  Vector3,
  WebGPUCoordinateSystem,
} from "three";
import { CascadedShadow, snapShadowCenter, type CascadeSettings } from "./cascades";
import { casterFrustum, receiverFrustum } from "./casters";
import type { SpatialDevice } from "./device";
import type { LightingView } from "./lightingView";
import type { LocalProjection } from "./casterCache";
import type { Range } from "./visibility";

type Description = ReadonlyCursor<typeof Light3D.schema>;
export type SpatialLight =
  HemisphereLight | AmbientLight | DirectionalLight | PointLight | SpotLight;

interface DirectionalShadowState extends CascadeSettings {
  readonly single: DirectionalLight["shadow"];
  readonly rawPosition: Vector3;
  readonly forward: Vector3;
  readonly fade: Vector2;
  cascades: number;
}

const directionalShadowStates = new WeakMap<DirectionalLight, DirectionalShadowState>();
// Three binds the same matrix object to the receiving shader on both devices.
// Store its near plane, far plane and visibility outside the projection.
export const localShadowCoverage = new WeakMap<Matrix4, Vector3>();
const _look = new Matrix4();
const _target = new Vector3();

const localBounds = new Sphere();

/** Tight sphere of the range-limited spherical sector, as in Three's ClusteredLightsNode. */
export function localLightBounds(light: PointLight | SpotLight) {
  const { distance, position } = light;
  if (light instanceof PointLight) return localBounds.set(position, distance);
  const angle = Math.min(light.angle, Math.PI / 2);
  const cosine = Math.cos(angle);
  const wide = angle > Math.PI / 4;
  const offset = wide ? distance * cosine : distance / (2 * cosine);
  localBounds.center.subVectors(light.target.position, position).setLength(offset).add(position);
  localBounds.radius = wide ? distance * Math.sin(angle) : offset;
  return localBounds;
}

interface LocalLight {
  readonly light: PointLight | SpotLight;
  readonly priority: number;
  readonly castShadow: boolean;
  readonly occlusion: Description["occlusion"];
  readonly domain: number;
  readonly entity: number;
  readonly score: number;
  readonly frustum: Frustum;
}

function recordLocal(
  capture: SpatialLightingCapture | undefined,
  source: Pick<LocalLight, "light" | "domain" | "entity" | "priority" | "occlusion">,
  decision: SpatialLightDiagnostic["decision"],
  shadow?: SpatialLightDiagnostic["shadow"],
) {
  if (!capture) return;
  const { light, domain, entity, priority, occlusion } = source;
  capture.light(light, {
    kind: light instanceof SpotLight ? "spot" : "point",
    domain,
    ...(domain === 2
      ? particleLightIdentity(light.userData.binding, light.userData.row, entity)
      : { entity }),
    intensity: light.intensity,
    priority,
    occlusion,
    decision,
    shadow,
    range: light.distance,
  });
}

/** Rank local lights per view and retain maps used by any view in the current frame. */
export class ViewLights {
  private readonly volume = new LightFrustum();
  private readonly emitter = new Vector3();
  private readonly axis = new Vector3();
  private readonly ranked: LocalLight[] = [];
  readonly admitted: (PointLight | SpotLight)[] = [];
  readonly localShadows: LocalProjection[] = [];
  private readonly shadowed = new Set<DirectionalLight | PointLight | SpotLight>();
  private diagnostic?: SpatialLightingCapture;
  readonly cascades = new Map<Matrix4, CascadedShadow>();
  primary?: { light: DirectionalLight; priority: number; domain: number; entity: number };
  culled = 0;
  hasLocal = false;

  beginView(camera: OrthographicCamera | PerspectiveCamera, diagnostic?: SpatialLightingCapture) {
    this.reset(diagnostic);
    const p = camera.projectionMatrix.elements;
    const ortho = !(camera instanceof PerspectiveCamera);
    this.volume.begin(
      ortho,
      camera.near,
      camera.far,
      p[0],
      p[5],
      ortho ? p[12] : -p[8],
      ortho ? p[13] : -p[9],
    );
  }

  private reset(diagnostic?: SpatialLightingCapture) {
    this.admitted.length = 0;
    this.localShadows.length = 0;
    this.diagnostic = diagnostic;
    this.ranked.length = this.culled = 0;
    this.hasLocal = false;
    this.cascades.clear();
    this.primary = undefined;
  }

  addDirectional(
    light: DirectionalLight,
    enabled: boolean,
    lowShadow: boolean,
    view: ShadowView,
    priority: number,
    domain: number,
    entity: number,
  ) {
    light.castShadow =
      enabled && light.visible && (view.quality !== "low" || lowShadow) && view.strength > 0;
    if (!light.castShadow) return false;
    const state = directionalShadowStates.get(light)!;
    const limit = spatialLightLimits[view.quality].cascades;
    const count = Math.min(state.cascades || limit, limit);
    const reach = Math.min(view.range?.shadowDistance ?? view.camera.far, state.single.camera.far);
    if (count > 1 && reach <= view.camera.near) {
      light.castShadow = false;
      return false;
    }
    if (count !== light.shadow.getViewportCount()) {
      releaseShadow(light);
      light.shadow =
        count === 1 ? state.single : new CascadedShadow(count, !!view.setupDirectionalShadow);
    }
    const shadow = light.shadow;
    state.fade.set(view.range?.shadowFadeStart ?? 0, view.range?.shadowDistance ?? 0);
    if (!shadow.shadowNode && !shadow.filterNode) view.setupDirectionalShadow?.(light, state.fade);
    shadow.intensity = view.strength;
    // Four 1024 tiles cap high-tier fill at the previous single 2048 map.
    shadow.mapSize.setScalar(view.quality === "high" && count === 1 ? 2048 : 1024);
    shadow.radius = view.quality === "high" ? 2 : view.quality === "medium" ? 1.5 : 1;
    if (shadow instanceof CascadedShadow) {
      shadow.camera.near = state.single.camera.near;
      shadow.bias = state.single.bias;
      shadow.normalBias = state.single.normalBias;
      shadow.direction.copy(state.forward).normalize();
      shadow.fit(view.camera, reach, state);
      this.cascades.set(shadow.matrix, shadow);
    } else {
      const direction = snapDirectionalShadow(light, state);
      const projection = shadow.camera;
      const texel = (projection.right - projection.left) / shadow.mapSize.x;
      const guard = Math.abs(shadow.normalBias) + (shadow.radius + 2) * texel;
      this.restrict(
        light,
        receiverFrustum(view.camera),
        guard + Math.abs(shadow.bias) * (projection.far - projection.near),
        direction,
      );
    }
    this.shadowed.add(light);
    const first = this.primary;
    if (
      light.intensity > 0 &&
      (!first ||
        priority > first.priority ||
        (priority === first.priority &&
          (domain < first.domain || (domain === first.domain && entity < first.entity))))
    )
      this.primary = { light, priority, domain, entity };
    return true;
  }

  addLocal(
    light: PointLight | SpotLight,
    camera: OrthographicCamera | PerspectiveCamera,
    frustum: Frustum,
    domain: number,
    entity: number,
    priority: number,
    castShadow: boolean,
    range?: Range,
    occlusion: Description["occlusion"] = "optional",
    hidden: "layer" | "interior" = "layer",
  ) {
    this.hasLocal = true;
    light.castShadow = false;
    const collapsed = light instanceof SpotLight && light.target.position.equals(light.position);
    if (!light.visible || light.intensity <= 0 || collapsed) {
      if (this.diagnostic)
        recordLocal(
          this.diagnostic,
          { light, domain, entity, priority, occlusion },
          !light.visible ? hidden : collapsed ? "invalid-direction" : "disabled",
        );
      light.visible = false;
      return;
    }
    let coverage = 1;
    if (light.distance > 0) {
      // The shared range-sphere test uses the camera's actual clip distances.
      // Recovering the far plane from a projection matrix loses precision at large ratios.
      const { matrixWorldInverse } = camera;
      const origin = this.emitter.copy(light.position).applyMatrix4(matrixWorldInverse);
      const { x, y, z } = origin;
      const point = light instanceof PointLight;
      let intersects;
      if (point) {
        intersects = this.volume.intersects(x, y, -z, light.distance);
      } else {
        const axis = this.axis
          .subVectors(light.target.position, light.position)
          .transformDirection(matrixWorldInverse);
        intersects = this.volume.intersects(
          x,
          y,
          -z,
          light.distance,
          axis.x,
          axis.y,
          -axis.z,
          light.angle,
        );
      }
      const bounds = intersects ? localLightBounds(light) : undefined;
      if (
        !bounds ||
        (range?.far && bounds.distanceToPoint(camera.position) > range.far) ||
        (range?.near && bounds.center.distanceTo(camera.position) + bounds.radius < range.near)
      ) {
        if (this.diagnostic)
          recordLocal(
            this.diagnostic,
            { light, domain, entity, priority, occlusion },
            bounds ? "range" : "frustum",
          );
        light.visible = false;
        this.culled++;
        return;
      }
      // Approximate the projected fraction of the screen covered by this light.
      const projection = camera.projectionMatrix.elements;
      let projected = bounds.radius;
      if (camera instanceof PerspectiveCamera) {
        const center = point ? origin : bounds.center.applyMatrix4(matrixWorldInverse);
        projected /= Math.max(1e-6, -center.z);
      }
      coverage = Math.min(1, projected * projection[0]!) * Math.min(1, projected * projection[5]!);
    }
    const score =
      (coverage * light.intensity) /
      Math.max(1e-6, light.position.distanceToSquared(camera.position));
    this.ranked.push({ light, domain, entity, priority, castShadow, score, frustum, occlusion });
  }

  admitLocal(
    quality: QualityTier,
    strength: number,
    mode: LightingView["mode"] = "auto",
    shadows = true,
  ) {
    const limits = spatialLightLimits[quality];
    const mandatory = requiredShadowLimits[quality];
    const capacity = mode === "auto" ? limits.lights : clusteredLightLimits[quality];
    this.diagnostic?.limits(capacity, shadows && strength ? mandatory.localShadows : 0);
    this.ranked.sort(
      (a, b) =>
        Number(b.occlusion === "required") - Number(a.occlusion === "required") ||
        b.priority - a.priority ||
        b.score - a.score ||
        a.domain - b.domain ||
        a.entity - b.entity,
    );
    let casters = 0;
    for (const source of this.ranked) {
      const { light, castShadow, frustum, occlusion } = source;
      if (this.admitted.length === capacity) {
        light.visible = false;
        recordLocal(this.diagnostic, source, "budget");
        continue;
      }
      const required = occlusion === "required";
      const tier = required ? mandatory : limits;
      const size = light instanceof SpotLight ? tier.spotSize : tier.pointSize;
      let shadow: SpatialLightDiagnostic["shadow"] = "mapped";
      if (!castShadow) shadow = "off";
      else if (!shadows || !strength) shadow = "disabled";
      else if (!light.distance) shadow = "unbounded";
      else if (!size || casters >= tier.localShadows) shadow = "budget";
      if (required && shadows && shadow !== "mapped") {
        light.visible = false;
        recordLocal(this.diagnostic, source, "occlusion", shadow);
        continue;
      }
      this.admitted.push(light);
      recordLocal(this.diagnostic, source, "admitted", shadow);
      if (shadow !== "mapped") continue;
      light.castShadow = true;
      light.shadow.intensity = required ? 1 : strength;
      light.shadow.mapSize.setScalar(size);
      // Bound the PCF footprint at the far plane. A unit of perspective
      // depth bias moves a receiver most at that plane, along a corner ray.
      const { distance } = light;
      const slope = light instanceof SpotLight ? Math.tan(Math.max(1e-6, light.angle)) : 1;
      const texel = (2 * distance * slope) / size;
      const depth =
        (Math.abs(light.shadow.bias) * distance * (distance - light.shadow.camera.near)) /
        light.shadow.camera.near;
      this.restrict(
        light,
        frustum,
        Math.abs(light.shadow.normalBias) +
          (light.shadow.radius + 2) * texel * 2 +
          depth * Math.hypot(1, slope, slope),
      );
      const { matrix, camera } = light.shadow;
      let coverage = localShadowCoverage.get(matrix);
      if (!coverage) localShadowCoverage.set(matrix, (coverage = new Vector3()));
      coverage.set(camera.near, camera.far, required ? 0 : 1);
      this.shadowed.add(light);
      this.localShadows.push(source);
      casters++;
    }
    return { casters, omitted: this.ranked.length - this.admitted.length };
  }

  private restrict(
    light: DirectionalLight | PointLight | SpotLight,
    view: Frustum,
    padding: number,
    direction?: Vector3,
  ) {
    const bounds = casterFrustum(light);
    // Three can reuse a WebGPU map when a screenshot revisits the first
    // camera after another view. A shared map must cover both receivers.
    if (
      light instanceof DirectionalLight &&
      this.shadowed.has(light) &&
      light.shadow.camera.coordinateSystem === WebGPUCoordinateSystem
    ) {
      bounds.clearReceivers();
    } else {
      bounds.extrude(view, direction ?? light.position, !direction, padding);
    }
  }

  clear() {
    this.reset();
    this.shadowed.clear();
  }

  releaseUnused(light: SpatialLight) {
    if ("shadow" in light && !this.shadowed.has(light)) releaseShadow(light);
  }
}

interface ShadowView {
  quality: QualityTier;
  strength: number;
  camera: PerspectiveCamera | OrthographicCamera;
  range: View3D["range"];
  setupDirectionalShadow: SpatialDevice["setupDirectionalShadow"];
}

function releaseShadow(light: DirectionalLight | PointLight | SpotLight) {
  if (!light.shadow.map) return;
  // Three retains disabled maps. Dispose through the light to retire WebGPU's shadow node.
  light.dispose();
  light.shadow.map = null;
}

function snapDirectionalShadow(light: DirectionalLight, state: DirectionalShadowState) {
  const { camera, mapSize } = light.shadow;
  const texelSize = (camera.right - camera.left) / mapSize.x;
  _target.copy(state.rawPosition).sub(state.forward);
  _look.lookAt(state.rawPosition, _target, light.shadow.camera.up);
  snapShadowCenter(light.position.copy(state.rawPosition), _look, texelSize);
  light.target.position.copy(light.position).sub(state.forward);
  light.updateMatrixWorld();
  light.target.updateMatrixWorld();
  return _target.setFromMatrixColumn(_look, 2);
}

/** Register a dedicated WebGPU lighting node for managed spot cones. */
export class LocalSpotLight extends SpotLight {}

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
      return new LocalSpotLight();
  }
}

export function updateLight(
  light: SpatialLight,
  data: Description,
  pose: Affine3D,
  entity: EntityId,
): void {
  if (
    data.occlusion === "required" &&
    (!(light instanceof PointLight || light instanceof SpotLight) ||
      !data.castShadow ||
      !(data.range > 0))
  )
    throw new Error(
      `[render-pixi] entity ${entity} Light3D.occlusion requires a bounded shadow-casting point or spot light`,
    );
  light.color.setHex(data.color);
  light.intensity = data.intensity;
  light.position.set(pose.m03, pose.m13, pose.m23);
  if (light instanceof HemisphereLight) {
    light.groundColor.setHex(data.groundColor);
    light.position.set(pose.m01, pose.m11, pose.m21).normalize();
  }
  if (light instanceof SpotLight) {
    // A sampled scale can cross zero even when the two authored endpoints are valid.
    _target.set(Math.fround(pose.m02), Math.fround(pose.m12), Math.fround(pose.m22)).normalize();
    light.target.position.copy(light.position).sub(_target);
    light.target.updateMatrixWorld();
  } else if (light instanceof DirectionalLight) {
    light.target.position.copy(light.position).sub({ x: pose.m02, y: pose.m12, z: pose.m22 });
    light.target.updateMatrixWorld();
  }
  if (light instanceof PointLight || light instanceof SpotLight) {
    if (!(Number.isFinite(data.range) && data.range >= 0))
      throw new Error(
        `[render-pixi] entity ${entity} Light3D.range must be finite and nonnegative`,
      );
    light.distance = data.range;
    if (data.castShadow && data.range > 0) {
      if (!(data.shadowNear > 0 && data.shadowNear < data.range))
        throw new Error(`[render-pixi] entity ${entity} Light3D requires 0 < shadowNear < range`);
      light.shadow.bias = data.shadowBias;
      light.shadow.normalBias = data.shadowNormalBias;
      const camera = light.shadow.camera;
      camera.layers.enable(1);
      if (camera.near !== data.shadowNear || camera.far !== data.range) {
        camera.near = data.shadowNear;
        camera.far = data.range;
        camera.updateProjectionMatrix();
      }
    }
  }
  if (light instanceof SpotLight) {
    if (!(data.angle > 0 && data.angle < Math.PI / 2))
      throw new Error(`[render-pixi] entity ${entity} Light3D requires 0 < angle < π/2`);
    if (!(data.penumbra >= 0 && data.penumbra <= 1))
      throw new Error(`[render-pixi] entity ${entity} Light3D.penumbra must be within [0, 1]`);
    light.angle = data.angle;
    light.penumbra = data.penumbra;
  }
  if (light instanceof DirectionalLight && data.castShadow) {
    if (!(
      data.shadowNear > 0 &&
      data.shadowNear < data.shadowFar &&
      data.shadowSize > 0 &&
      Number.isFinite(data.shadowFar) &&
      Number.isFinite(data.shadowSize)
    )) {
      throw new Error(
        `[render-pixi] entity ${entity} Light3D requires shadowSize > 0 and 0 < shadowNear < shadowFar`,
      );
    }
    if (!(
      data.shadowCascades <= 4 &&
      data.shadowSplitLambda >= 0 &&
      data.shadowSplitLambda <= 1 &&
      data.shadowCascadeBlend >= 0 &&
      data.shadowCascadeBlend <= 1 &&
      data.shadowCasterMargin >= 0 &&
      Number.isFinite(data.shadowCasterMargin)
    )) {
      throw new Error(
        `[render-pixi] entity ${entity} Light3D requires shadowCascades in [0,4], shadowSplitLambda and shadowCascadeBlend in [0,1], and finite shadowCasterMargin >= 0`,
      );
    }
    let state = directionalShadowStates.get(light);
    if (!state) {
      casterFrustum(light);
      state = {
        single: light.shadow,
        rawPosition: new Vector3(),
        forward: new Vector3(),
        fade: new Vector2(),
        cascades: 0,
        splitLambda: 0,
        blend: 0,
        margin: 0,
      };
      directionalShadowStates.set(light, state);
    }
    state.rawPosition.set(pose.m03, pose.m13, pose.m23);
    state.forward.set(pose.m02, pose.m12, pose.m22);
    state.cascades = data.shadowCascades;
    state.splitLambda = data.shadowSplitLambda;
    state.blend = data.shadowCascadeBlend;
    state.margin = data.shadowCasterMargin;
    state.single.bias = data.shadowBias;
    state.single.normalBias = data.shadowNormalBias;
    const half = data.shadowSize / 2;
    const camera = state.single.camera;
    camera.layers.enable(1);
    if (camera.right !== half || camera.near !== data.shadowNear || camera.far !== data.shadowFar) {
      camera.left = camera.bottom = -half;
      camera.right = camera.top = half;
      camera.near = data.shadowNear;
      camera.far = data.shadowFar;
      camera.updateProjectionMatrix();
    }
  }
}
