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
  RectAreaLight,
  Sphere,
  SpotLight,
  Vector3,
} from "three";
import { CascadedShadow, snapShadowCenter, type CascadeSettings } from "./cascades";
import { casterFrustum, receiverFrustum } from "./casters";
import type { SpatialDevice } from "./device";
import type { LightingView } from "./lightingView";
import {
  ShadowLayout,
  shadowExtent,
  shadowSample,
  type ShadowProjection,
  type ShadowTile,
} from "./shadowAtlas";
import type { Range } from "./visibility";

type Description = ReadonlyCursor<typeof Light3D.schema>;
export type SpatialLight =
  HemisphereLight | AmbientLight | DirectionalLight | PointLight | SpotLight | RectAreaLight;

interface DirectionalShadowState extends CascadeSettings {
  readonly single: DirectionalLight["shadow"];
  readonly rawPosition: Vector3;
  readonly forward: Vector3;
  cascades: number;
}

const directionalShadowStates = new WeakMap<DirectionalLight, DirectionalShadowState>();

/** A model preparation pass supplies a fitted light directly, without an ECS component. */
function directionalState(light: DirectionalLight) {
  let state = directionalShadowStates.get(light);
  if (!state) {
    casterFrustum(light);
    state = {
      single: light.shadow,
      rawPosition: light.position.clone(),
      forward: light.position.clone().sub(light.target.position).normalize(),
      cascades: 1,
      splitLambda: 0,
      blend: 0,
      margin: 0,
    };
    directionalShadowStates.set(light, state);
  }
  return state;
}

const _look = new Matrix4();
const _target = new Vector3();
const panelRight = new Vector3();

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

interface RankedLight {
  readonly priority: number;
  readonly domain: number;
  readonly entity: number;
  readonly score: number;
}

function byPriority(a: RankedLight, b: RankedLight) {
  return b.priority - a.priority || b.score - a.score || a.domain - b.domain || a.entity - b.entity;
}

interface LocalLight extends RankedLight {
  readonly light: PointLight | SpotLight;
  readonly castShadow: boolean;
  readonly occlusion: Description["occlusion"];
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

interface RankedSun {
  light: DirectionalLight;
  priority: number;
  domain: number;
  entity: number;
}

function chooseSun(
  current: RankedSun | undefined,
  light: DirectionalLight,
  priority: number,
  domain: number,
  entity: number,
) {
  if (
    !current ||
    priority > current.priority ||
    (priority === current.priority &&
      (domain < current.domain || (domain === current.domain && entity < current.entity)))
  )
    return { light, priority, domain, entity };
  return current;
}

export class ViewLights {
  private readonly volume = new LightFrustum();
  private readonly emitter = new Vector3();
  private readonly axis = new Vector3();
  private readonly ranked: LocalLight[] = [];
  private readonly panels: (RankedLight & { light: RectAreaLight })[] = [];
  readonly admitted: (PointLight | SpotLight)[] = [];
  readonly projections: ShadowProjection[] = [];
  readonly layout = new ShadowLayout();
  private readonly directional: (RankedSun & { view: ShadowView; count: number; reach: number })[] =
    [];
  pcss = false;
  private diagnostic?: SpatialLightingCapture;
  readonly cascades = new Map<Matrix4, CascadedShadow>();
  sun?: RankedSun;
  primary?: RankedSun;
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
    this.projections.length = this.directional.length = 0;
    this.pcss = false;
    this.diagnostic = diagnostic;
    this.ranked.length = this.panels.length = this.culled = 0;
    this.hasLocal = false;
    this.cascades.clear();
    this.sun = this.primary = undefined;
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
    const active = light.visible && light.intensity > 0;
    if (active) this.sun = chooseSun(this.sun, light, priority, domain, entity);
    light.castShadow =
      enabled && active && (view.quality !== "low" || lowShadow) && view.strength > 0;
    if (!light.castShadow) return false;
    const state = directionalState(light);
    const limit = spatialLightLimits[view.quality].cascades;
    const count = Math.min(state.cascades || limit, limit);
    const reach = Math.min(view.range?.shadowDistance ?? view.camera.far, state.single.camera.far);
    if (count > 1 && reach <= view.camera.near) {
      light.castShadow = false;
      return false;
    }
    this.directional.push({ light, priority, domain, entity, view, count, reach });
    return true;
  }

  private placeDirectional(reserve: number) {
    this.directional.sort(
      (a, b) => b.priority - a.priority || a.domain - b.domain || a.entity - b.entity,
    );
    for (const source of this.directional) {
      const { light, view, count, reach, priority, domain, entity } = source;
      const size = view.quality === "high" && count === 1 ? 2048 : 1024;
      const tiles = this.layout.allocate(size, count, reserve);
      light.castShadow = !!tiles;
      this.diagnostic?.light(light, {
        kind: "directional",
        domain,
        entity,
        priority,
        intensity: light.intensity,
        decision: "admitted",
        shadow: tiles ? "mapped" : "budget",
      });
      if (!tiles) continue;
      this.fitDirectional(light, view, count, reach, tiles[0]!);
      this.place(light, domain, entity, tiles, view.quality);
      this.primary = chooseSun(this.primary, light, priority, domain, entity);
    }
  }

  private fitDirectional(
    light: DirectionalLight,
    view: ShadowView,
    count: number,
    reach: number,
    tile: ShadowTile,
  ) {
    const state = directionalShadowStates.get(light)!;
    if (count !== light.shadow.getViewportCount()) {
      // Retire Three's cached analytic light node when the shadow graph changes.
      light.dispose();
      light.shadow = count === 1 ? state.single : new CascadedShadow(count);
    }
    const shadow = light.shadow;
    const { fade } = shadowSample(light);
    fade.set(view.range?.shadowFadeStart ?? 0, view.range?.shadowDistance ?? 0);
    if (!shadow.shadowNode) view.setupDirectionalShadow?.(light, fade);
    shadow.intensity = view.strength;
    shadow.mapSize.setScalar(tile.size);
    shadow.radius = view.quality === "high" ? 2 : view.quality === "medium" ? 1.5 : 1;
    if (shadow instanceof CascadedShadow) {
      shadow.camera.near = state.single.camera.near;
      shadow.bias = state.single.bias;
      shadow.normalBias = state.single.normalBias;
      shadow.direction.copy(state.forward).normalize();
      shadow.fit(view.camera, reach, state, tile.guard);
      this.cascades.set(shadow.matrix, shadow);
    } else {
      const direction = snapDirectionalShadow(light, state, shadowExtent(tile));
      const projection = shadow.camera;
      const texel = (projection.right - projection.left) / shadowExtent(tile);
      const guard = Math.abs(shadow.normalBias) + (tile.guard + 2) * texel;
      casterFrustum(light).extrude(
        receiverFrustum(view.camera),
        direction,
        false,
        guard + Math.abs(shadow.bias) * (projection.far - projection.near),
      );
    }
  }

  private place(
    light: ShadowProjection["light"],
    domain: number,
    entity: number,
    tiles: ShadowTile[],
    quality: QualityTier,
  ) {
    const { shadow } = light;
    shadow.autoUpdate = shadow.needsUpdate = false;
    const sample = shadowSample(light);
    const soft = quality === "high" && sample.mode === "pcss" && sample.radius > 0;
    this.pcss ||= soft;
    // The hardware's linear comparison already adds half a texel on each side.
    sample.filter.set(Math.max(0.5, shadow.radius - 0.5), soft ? this.layout.guard : 0);
    for (const [index, tile] of tiles.entries()) sample.bounds[index]!.copy(tile.bounds);
    this.projections.push({ light, domain, entity, tiles });
  }

  addArea(
    light: RectAreaLight,
    camera: OrthographicCamera | PerspectiveCamera,
    frustum: Frustum,
    domain: number,
    entity: number,
    priority: number,
  ) {
    const { position, intensity, width, height, quaternion } = light;
    let decision: SpatialLightDiagnostic["decision"];
    if (!light.visible) decision = "layer";
    else if (intensity <= 0) decision = "disabled";
    else if (!(light.up.lengthSq() > 0)) decision = "invalid-direction";
    else {
      // Project both half edges onto each clipping plane. A long thin panel can
      // straddle the view even when its centre lies well outside it.
      const right = this.axis.set(width / 2, 0, 0).applyQuaternion(quaternion);
      const up = this.emitter.set(0, height / 2, 0).applyQuaternion(quaternion);
      const outside = frustum.planes.some(
        (plane) =>
          plane.distanceToPoint(position) <
          -Math.abs(plane.normal.dot(right)) - Math.abs(plane.normal.dot(up)),
      );
      if (!outside) {
        const score =
          (intensity * width * height) /
          Math.max(1e-6, position.distanceToSquared(camera.position));
        this.panels.push({ light, domain, entity, priority, score });
        return;
      }
      this.culled++;
      decision = "frustum";
    }
    light.visible = false;
    this.diagnostic?.light(light, {
      kind: "rectArea",
      domain,
      entity,
      priority,
      intensity,
      decision,
    });
  }

  private admitAreas(limit: number) {
    this.panels.sort(byPriority);
    for (let i = 0; i < this.panels.length; i++) {
      const { light, domain, entity, priority } = this.panels[i]!;
      light.visible = i < limit;
      this.diagnostic?.light(light, {
        kind: "rectArea",
        domain,
        entity,
        priority,
        intensity: light.intensity,
        decision: light.visible ? "admitted" : "budget",
        shadow: "off",
      });
    }
    return Math.min(limit, this.panels.length);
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
    maxTextureSize = 4096,
  ) {
    const limits = spatialLightLimits[quality];
    const mandatory = requiredShadowLimits[quality];
    const capacity = mode === "auto" ? limits.lights : clusteredLightLimits[quality];
    this.diagnostic?.limits(capacity, shadows && strength ? mandatory.localShadows : 0);
    this.ranked.sort(
      (a, b) =>
        Number(b.occlusion === "required") - Number(a.occlusion === "required") || byPriority(a, b),
    );
    this.layout.begin(quality, maxTextureSize);
    // Keep room for the complete set of faces of each mandatory local light.
    let reserve = 0;
    if (shadows && strength) {
      for (let i = 0; i < mandatory.localShadows; i++) {
        const source = this.ranked[i];
        if (source?.occlusion !== "required") break;
        reserve += source.light instanceof PointLight ? 6 : 1;
      }
    }
    this.placeDirectional(reserve);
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
      const faces = light instanceof PointLight ? 6 : 1;
      if (required) reserve = Math.max(0, reserve - faces);
      const tiles = shadow === "mapped" ? this.layout.allocate(size, faces, reserve) : undefined;
      if (shadow === "mapped" && !tiles) shadow = "budget";
      if (required && shadows && shadow !== "mapped") {
        light.visible = false;
        recordLocal(this.diagnostic, source, "occlusion", shadow);
        continue;
      }
      this.admitted.push(light);
      recordLocal(this.diagnostic, source, "admitted", shadow);
      if (!tiles) continue;
      light.castShadow = true;
      light.shadow.intensity = required ? 1 : strength;
      light.shadow.mapSize.setScalar(tiles[0]!.size);
      // Bound the PCF footprint at the far plane. A unit of perspective
      // depth bias moves a receiver most at that plane, along a corner ray.
      const { distance } = light;
      const slope = light instanceof SpotLight ? Math.tan(Math.max(1e-6, light.angle)) : 1;
      const texel = (2 * distance * slope) / shadowExtent(tiles[0]!);
      const depth =
        (Math.abs(light.shadow.bias) * distance * (distance - light.shadow.camera.near)) /
        light.shadow.camera.near;
      casterFrustum(light).extrude(
        frustum,
        light.position,
        true,
        Math.abs(light.shadow.normalBias) +
          (this.layout.guard + 2) * texel * 2 +
          depth * Math.hypot(1, slope, slope),
      );
      shadowSample(light).depth[0]!.w = required ? 0 : 1;
      this.place(light, source.domain, source.entity, tiles, quality);
      casters++;
    }
    const areaLights = this.admitAreas(limits.areaLights);
    const omitted = this.ranked.length - this.admitted.length + this.panels.length - areaLights;
    return { casters, areaLights, omitted };
  }

  clear() {
    this.reset();
  }
}

interface ShadowView {
  quality: QualityTier;
  strength: number;
  camera: PerspectiveCamera | OrthographicCamera;
  range: View3D["range"];
  setupDirectionalShadow: SpatialDevice["setupDirectionalShadow"];
}

function snapDirectionalShadow(
  light: DirectionalLight,
  state: DirectionalShadowState,
  extent: number,
) {
  const { camera } = light.shadow;
  const texelSize = (camera.right - camera.left) / extent;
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
    case "rectArea":
      return new RectAreaLight();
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
  if (data.castShadow && "shadow" in light) {
    if (
      !(Number.isFinite(data.lightSize) && data.lightSize >= 0) ||
      (light instanceof DirectionalLight && data.lightSize >= Math.PI / 2)
    )
      throw new Error(
        `[render-pixi] entity ${entity} Light3D.lightSize must be finite and nonnegative, and below π/2 for a directional light`,
      );
    const sample = shadowSample(light);
    sample.mode = data.shadowMode;
    sample.radius = light instanceof DirectionalLight ? Math.tan(data.lightSize) : data.lightSize;
  }
  light.color.setHex(data.color);
  light.intensity = data.intensity;
  light.position.set(pose.m03, pose.m13, pose.m23);
  if (light instanceof RectAreaLight) {
    if (!(data.width > 0 && Number.isFinite(data.width)))
      throw new Error(`[render-pixi] entity ${entity} Light3D.width must be finite and positive`);
    if (!(data.height > 0 && Number.isFinite(data.height)))
      throw new Error(`[render-pixi] entity ${entity} Light3D.height must be finite and positive`);
    light.width = data.width;
    light.height = data.height;
    // Orthonormalize the sampled −Z and up axes independently of the dimensions.
    // A degenerate basis leaves a zero up vector until the next valid pose.
    const back = _target
      .set(Math.fround(pose.m02), Math.fround(pose.m12), Math.fround(pose.m22))
      .normalize();
    light.up.set(Math.fround(pose.m01), Math.fround(pose.m11), Math.fround(pose.m21));
    panelRight.crossVectors(light.up, back).normalize();
    light.up.crossVectors(back, panelRight);
    if (light.up.lengthSq() > 0)
      light.quaternion.setFromRotationMatrix(_look.makeBasis(panelRight, light.up, back));
  }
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
    const state = directionalState(light);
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
