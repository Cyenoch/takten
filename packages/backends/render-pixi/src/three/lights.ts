import type { EntityId, ReadonlyCursor } from "@takten/ecs";
import type { Light3D } from "@takten/graphics3d";
import type { Affine3D } from "@takten/math";
import { spatialLightLimits, type QualityTier, type View3D } from "@takten/render";
import {
  type Camera,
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
const _look = new Matrix4();
const _target = new Vector3();

const localBounds = new Sphere();

/** Tight sphere of the range-limited spherical sector, as in Three's ClusteredLightsNode. */
function localLightBounds(light: PointLight | SpotLight) {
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
  readonly domain: number;
  readonly entity: number;
  readonly score: number;
  readonly frustum: Frustum;
}

/** Rank local lights per view and retain maps used by any view in the current frame. */
export class ViewLights {
  private readonly ranked: LocalLight[] = [];
  private readonly shadowed = new Set<DirectionalLight | PointLight | SpotLight>();
  readonly cascades = new Map<Matrix4, CascadedShadow>();
  primary?: { light: DirectionalLight; priority: number; domain: number; entity: number };
  culled = 0;
  hasLocal = false;

  beginView() {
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
    camera: Camera,
    frustum: Frustum,
    domain: number,
    entity: number,
    priority: number,
    castShadow: boolean,
    range?: Range,
  ) {
    this.hasLocal = true;
    light.castShadow = false;
    if (!light.visible) return;
    let coverage = 1;
    if (light.distance > 0) {
      const bounds = localLightBounds(light);
      if (
        !frustum.intersectsSphere(bounds) ||
        (range?.far && bounds.distanceToPoint(camera.position) > range.far) ||
        (range?.near && bounds.center.distanceTo(camera.position) + bounds.radius < range.near)
      ) {
        light.visible = false;
        this.culled++;
        return;
      }
      // Approximate the projected fraction of the screen covered by this light.
      const projection = camera.projectionMatrix.elements;
      const depth =
        camera instanceof PerspectiveCamera
          ? -bounds.center.applyMatrix4(camera.matrixWorldInverse).z
          : 1;
      const radius = bounds.radius / Math.max(1e-6, depth);
      coverage = Math.min(1, radius * projection[0]!) * Math.min(1, radius * projection[5]!);
    }
    const score =
      (coverage * light.intensity) /
      Math.max(1e-6, light.position.distanceToSquared(camera.position));
    this.ranked.push({ light, domain, entity, priority, castShadow, score, frustum });
  }

  admitLocal(quality: QualityTier, strength: number) {
    const limits = spatialLightLimits[quality];
    this.ranked.sort(
      (a, b) =>
        b.priority - a.priority || b.score - a.score || a.domain - b.domain || a.entity - b.entity,
    );
    let casters = 0;
    for (const [index, { light, castShadow, frustum }] of this.ranked.entries()) {
      if (index >= limits.lights) {
        light.visible = false;
        continue;
      }
      const size = light instanceof SpotLight ? limits.spotSize : limits.pointSize;
      if (
        !castShadow ||
        !size ||
        !strength ||
        light.distance <= 0 ||
        casters >= limits.localShadows
      )
        continue;
      light.castShadow = true;
      light.shadow.intensity = strength;
      light.shadow.mapSize.setScalar(size);
      // Bound the PCF footprint at the far plane. A unit of perspective
      // depth bias moves a receiver most at that plane, along a corner ray.
      const { shadow, distance } = light;
      const slope = light instanceof SpotLight ? Math.tan(light.angle) : 1;
      const texel = (2 * distance * slope) / size;
      const depth =
        (Math.abs(shadow.bias) * distance * (distance - shadow.camera.near)) / shadow.camera.near;
      this.restrict(
        light,
        frustum,
        Math.abs(shadow.normalBias) +
          (shadow.radius + 2) * texel * 2 +
          depth * Math.hypot(1, slope, slope),
      );
      this.shadowed.add(light);
      casters++;
    }
    return { casters, omitted: Math.max(0, this.ranked.length - limits.lights) };
  }

  private restrict(
    light: DirectionalLight | PointLight | SpotLight,
    view: Frustum,
    padding: number,
    direction?: Vector3,
  ) {
    const bounds = casterFrustum(light.shadow);
    // Three can reuse a WebGPU map when a screenshot revisits the first
    // camera after another view. A shared map must cover both receivers.
    if (
      this.shadowed.has(light) &&
      light.shadow.camera.coordinateSystem === WebGPUCoordinateSystem
    ) {
      bounds.clearReceivers();
    } else {
      bounds.extrude(view, direction ?? light.position, !direction, padding);
    }
  }

  clear() {
    this.beginView();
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
  if (light instanceof PointLight || light instanceof SpotLight) {
    if (!(Number.isFinite(data.range) && data.range >= 0))
      throw new Error(
        `[render-pixi] entity ${entity} Light3D.range must be finite and nonnegative`,
      );
    light.distance = data.range;
    if (data.castShadow && data.range > 0) {
      if (!(data.shadowNear > 0 && data.shadowNear < data.range))
        throw new Error(`[render-pixi] entity ${entity} Light3D requires 0 < shadowNear < range`);
      if (light instanceof SpotLight && !(data.angle > 0 && data.angle < Math.PI / 2))
        throw new Error(
          `[render-pixi] entity ${entity} shadow-casting Light3D requires 0 < angle < π/2`,
        );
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
