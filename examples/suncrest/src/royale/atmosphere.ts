import type { AssetsApi } from "@takten/assets";
import type {
  AnyDataComponentDef,
  ComponentInit,
  ComponentSchema,
  EntityId,
  World,
} from "@takten/ecs";
import { Environment3D, Fog3D, Light3D, Sky3D } from "@takten/graphics3d";
import { detCos, detSin, v2 } from "@takten/math";
import { Bloom, ColorAdjust, Quality, Tonemap } from "@takten/render";
import { addTransform3D, Transform3D } from "@takten/transform";

export const HIGHLANDS_ATMOSPHERE = {
  skyTexture: "sky-highlands.png" as const,
  skyIntensity: 1.15,
  environmentIntensity: 0.88,
  environmentExposure: 1.04,
  bloom: {
    threshold: 1.32,
    knee: 0.35,
    intensity: 0.28,
    spread: 0.62,
    tint: 0xfff2dc,
  },
  colorAdjust: {
    tonemap: Tonemap.AgX,
    exposure: 0.04,
    contrast: 1.08,
    saturation: 1.08,
  },
  sun: {
    color: 0xffe7c2,
    intensity: 2.35,
    shadowBias: -0.0003,
    shadowNormalBias: 0.035,
    groundShadowSize: 40,
    diveShadowSize: 110,
    shadowNear: 0.1,
    groundShadowFar: 120,
    diveShadowFar: 220,
    offset: { x: 14.5, y: 40.6, z: 25.3 },
  },
  hemisphere: {
    color: 0xb9dcff,
    groundColor: 0x6b5d4c,
    intensity: 0.65,
  },
  fog: {
    mode: "combined" as const,
    color: 0xc9d8e2,
    density: 0.0036,
    start: 34,
    baseY: -4,
    falloff: 0.045,
  },
} as const;

export interface AtmosphereLights {
  readonly sun?: EntityId;
  readonly hemisphere?: EntityId;
}

export interface AtmosphereOptions {
  readonly assets: AssetsApi;
  readonly skyYaw?: number;
}

export interface AtmosphereUpdate {
  readonly focusX: number;
  readonly focusY: number;
  readonly focusZ: number;
  readonly clearance?: number;
  readonly shadowStrength?: number;
  readonly fogStart?: number;
  readonly fogDensity?: number;
}

export interface AtmosphereRig {
  readonly skyTexture: number;
  readonly sun: EntityId;
  readonly hemisphere: EntityId;
  update(sample: AtmosphereUpdate): void;
  dispose(): void;
}

function setOrAdd<S extends ComponentSchema>(
  world: World,
  entity: EntityId,
  component: AnyDataComponentDef<S>,
  values: ComponentInit<S>,
) {
  if (world.has(entity, component)) world.set(entity, component, values);
  else world.add(entity, component, values);
}

function sunEulerYXZ(yaw: number, pitch: number) {
  const cy = detCos(yaw * 0.5);
  const sy = detSin(yaw * 0.5);
  const cp = detCos(pitch * 0.5);
  const sp = detSin(pitch * 0.5);
  return {
    qx: cy * sp,
    qy: sy * cp,
    qz: -sy * sp,
    qw: cy * cp,
  };
}

/**
 * Installs sunlit temperate highlands skybox/IBL, linear HDR Bloom + AgX ColorAdjust,
 * combined height/distance fog, and calibrated sun/hemisphere lighting on a 3D camera.
 */
export function installAtmosphere(
  world: World,
  camera: EntityId,
  lights: AtmosphereLights,
  options: AtmosphereOptions,
): AtmosphereRig {
  const skyTexture = options.assets.asset("texture", HIGHLANDS_ATMOSPHERE.skyTexture);

  setOrAdd(world, camera, Sky3D, {
    image: skyTexture,
    intensity: HIGHLANDS_ATMOSPHERE.skyIntensity,
    yaw: options.skyYaw ?? 0,
  });
  setOrAdd(world, camera, Environment3D, {
    image: skyTexture,
    intensity: HIGHLANDS_ATMOSPHERE.environmentIntensity,
    exposure: HIGHLANDS_ATMOSPHERE.environmentExposure,
    toneMapping: "neutral",
    shadows: true,
  });
  setOrAdd(world, camera, Fog3D, {
    mode: HIGHLANDS_ATMOSPHERE.fog.mode,
    color: HIGHLANDS_ATMOSPHERE.fog.color,
    density: HIGHLANDS_ATMOSPHERE.fog.density,
    start: HIGHLANDS_ATMOSPHERE.fog.start,
    baseY: HIGHLANDS_ATMOSPHERE.fog.baseY,
    falloff: HIGHLANDS_ATMOSPHERE.fog.falloff,
  });
  setOrAdd(world, camera, Bloom, {
    enabled: true,
    order: 20,
    minQuality: Quality.Low,
    threshold: HIGHLANDS_ATMOSPHERE.bloom.threshold,
    knee: HIGHLANDS_ATMOSPHERE.bloom.knee,
    intensity: HIGHLANDS_ATMOSPHERE.bloom.intensity,
    spread: HIGHLANDS_ATMOSPHERE.bloom.spread,
    tint: HIGHLANDS_ATMOSPHERE.bloom.tint,
  });
  setOrAdd(world, camera, ColorAdjust, {
    enabled: true,
    order: 30,
    minQuality: Quality.Low,
    tonemap: HIGHLANDS_ATMOSPHERE.colorAdjust.tonemap,
    exposure: HIGHLANDS_ATMOSPHERE.colorAdjust.exposure,
    contrast: HIGHLANDS_ATMOSPHERE.colorAdjust.contrast,
    saturation: HIGHLANDS_ATMOSPHERE.colorAdjust.saturation,
  });

  const spawned: EntityId[] = [];
  let sun = lights.sun;
  if (!sun) {
    sun = world.spawn();
    addTransform3D(world, sun, {
      ...HIGHLANDS_ATMOSPHERE.sun.offset,
      ...sunEulerYXZ(0.52, -0.95),
    });
    spawned.push(sun);
  }
  setOrAdd(world, sun, Light3D, {
    kind: "directional",
    color: HIGHLANDS_ATMOSPHERE.sun.color,
    intensity: HIGHLANDS_ATMOSPHERE.sun.intensity,
    castShadow: true,
    shadowBias: HIGHLANDS_ATMOSPHERE.sun.shadowBias,
    shadowNormalBias: HIGHLANDS_ATMOSPHERE.sun.shadowNormalBias,
    shadowSize: HIGHLANDS_ATMOSPHERE.sun.groundShadowSize,
    shadowNear: HIGHLANDS_ATMOSPHERE.sun.shadowNear,
    shadowFar: HIGHLANDS_ATMOSPHERE.sun.groundShadowFar,
  });

  let hemisphere = lights.hemisphere;
  if (!hemisphere) {
    hemisphere = world.spawn();
    addTransform3D(world, hemisphere, {});
    spawned.push(hemisphere);
  }
  setOrAdd(world, hemisphere, Light3D, {
    kind: "hemisphere",
    color: HIGHLANDS_ATMOSPHERE.hemisphere.color,
    groundColor: HIGHLANDS_ATMOSPHERE.hemisphere.groundColor,
    intensity: HIGHLANDS_ATMOSPHERE.hemisphere.intensity,
  });

  function update({
    focusX,
    focusY,
    focusZ,
    clearance = 0,
    shadowStrength = 1,
    fogStart,
    fogDensity,
  }: AtmosphereUpdate) {
    const diveMix = v2.clamp((clearance - 12) / 140, 0, 1);
    const shadowSize =
      HIGHLANDS_ATMOSPHERE.sun.groundShadowSize +
      (HIGHLANDS_ATMOSPHERE.sun.diveShadowSize - HIGHLANDS_ATMOSPHERE.sun.groundShadowSize) *
        diveMix;
    const shadowFar =
      HIGHLANDS_ATMOSPHERE.sun.groundShadowFar +
      (HIGHLANDS_ATMOSPHERE.sun.diveShadowFar - HIGHLANDS_ATMOSPHERE.sun.groundShadowFar) * diveMix;
    const offsetScale = 1 + diveMix * 0.75;
    if (world.isAlive(sun!)) {
      world.set(sun!, Transform3D, {
        x: focusX + HIGHLANDS_ATMOSPHERE.sun.offset.x * offsetScale,
        y: focusY + HIGHLANDS_ATMOSPHERE.sun.offset.y * offsetScale,
        z: focusZ + HIGHLANDS_ATMOSPHERE.sun.offset.z * offsetScale,
      });
      world.set(sun!, Light3D, {
        castShadow: shadowStrength > 0,
        shadowSize,
        shadowFar,
        shadowNear: HIGHLANDS_ATMOSPHERE.sun.shadowNear,
        shadowBias: HIGHLANDS_ATMOSPHERE.sun.shadowBias,
        shadowNormalBias: HIGHLANDS_ATMOSPHERE.sun.shadowNormalBias,
      });
    }
    if (world.isAlive(camera) && world.has(camera, Fog3D)) {
      world.set(camera, Fog3D, {
        mode: HIGHLANDS_ATMOSPHERE.fog.mode,
        color: HIGHLANDS_ATMOSPHERE.fog.color,
        baseY: HIGHLANDS_ATMOSPHERE.fog.baseY,
        falloff: HIGHLANDS_ATMOSPHERE.fog.falloff,
        start: fogStart ?? HIGHLANDS_ATMOSPHERE.fog.start,
        density: fogDensity ?? HIGHLANDS_ATMOSPHERE.fog.density,
      });
    }
  }

  function dispose() {
    if (world.disposed) return;
    for (const id of spawned) world.destroyImmediate(id);
    spawned.length = 0;
  }

  return { skyTexture, sun, hemisphere, update, dispose };
}
