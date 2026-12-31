import { camera3D } from "@takten/camera";
import { FRAME_ORDER, type App, type Plugin } from "@takten/core";
import { Render, registerSpatialPointSampler3D, type SurfaceProgram } from "@takten/render";
import { transform3D } from "@takten/transform";

import {
  Cutaway3D,
  Decal3D,
  Ink3D,
  Silhouette3D,
  WeatherSurface3D,
  Outline3D,
  SurfaceOverride3D,
  Terrain3D,
  TerrainSurface3D,
  VisibilityRange3D,
  Interior3D,
  Opening3D,
  Fog3D,
  Sky3D,
  ReflectionProbe3D,
  Billboard3D,
  Environment3D,
  Light3D,
  Model3D,
  ModelAnimation3D,
  Primitive3D,
  PlanarReflection3D,
  Water3D,
  WaterDisturber3D,
  Surface3D,
} from "./components";
import { ModelClock3D, presentationClocks, simulationClocks } from "./playback";
import { graphics3DPointSampler } from "./pose";
import { LightProbeVolume3D, registerLightProbes } from "./probes";
import { Foliage3D, FoliageBender3D } from "./foliage";
import { registerTerrainMaterial3D } from "./terrainSurface";
import type { TerrainField } from "./terrain";
import { registerVertexAnimations } from "./vertexAnimation";

export * from "./components";
export * from "./foliage";
export * from "./visibility";
export * from "./landscapeShaders";
export { prepareTerrainMaterial3D } from "./terrainSurface";
export {
  compareDecals3D,
  linearColorChannels3D,
  writeDecal3D,
  type DecalProjection3D,
} from "./decals";
export * from "./pose";
export * from "./support";
export * from "./buildingGeometry";
export * from "./buildingOpenings";
export * from "./buildings";
export * from "./terrainAttachments";
export {
  LightProbeVolume3D,
  LightProbeView3D,
  lightProbeLimits,
  probeReference,
  probeWorld3D,
  type LightProbePlacement3D,
  beginLightProbeLoad,
  replaceLightProbeSource,
  tryLightProbeSource,
} from "./probes";
export * from "./probesData";
export {
  encodeVertexAnimation3D,
  readVertexAnimation3D,
  tryVertexAnimation3D,
  type VertexAnimation3D,
  type VertexAnimationClip3D,
  type VertexAnimationPart3D,
} from "./vertexAnimation";
export { IndoorSky3D } from "./indoor";
export { volumeInverse } from "./volumeFrustum";
export * from "./surface";
export { decalPose3D } from "./decalPose";
export {
  readTerrain,
  terrainDensity,
  terrainPlacements,
  terrainShape,
  type TerrainField,
} from "./terrain";
export { SpatialMaterials } from "./spatialMaterials";
export * from "./particles";
export * from "./particleBudget";
export * from "./weather";
export * from "./weatherSurface";
export * from "./shore";
export { waterWaves3D } from "./waves";
export * from "./precipitation";
export * from "./weatherTracks";
export { CutawayFoci } from "./cutaway";
export { OutlineSelection3D, type OutlineStyle3D } from "./outlines";
export { modelClipTime, sampleModelAnimation3D, type ModelSample3D } from "./playback";

const fields = new WeakMap<App, Map<string, TerrainField>>();
/** Look up an optional survey before a scene has supplied its terrain. */
export function tryTerrainSource(app: App, name: string): TerrainField | undefined {
  return fields.get(app)?.get(name);
}

export function terrainSource(app: App, name: string) {
  const source = tryTerrainSource(app, name);
  if (!source) throw new Error("[graphics3D] unknown Terrain3D.source " + name);
  return source;
}

/** Publish an immutable terrain revision for this app, or remove it with undefined. */
export function replaceTerrainSource(
  app: App,
  name: string,
  field: TerrainField | undefined,
): void {
  const sources = fields.get(app);
  if (!sources) throw new Error("[graphics3D] register graphics3D before replacing " + name);
  if (field === undefined) sources.delete(name);
  else sources.set(name, field);
}

/** Register spatial data before the renderer. Presentation storage keeps it out of game snapshots. */
export function graphics3D({
  storage = "simulation",
  terrain,
  terrainMaterial,
  probes,
  vertexAnimations,
}: {
  storage?: "simulation" | "presentation";
  terrain?: Readonly<Record<string, TerrainField>>;
  /** Managed opaque surface shared by TerrainSurface3D placements. */
  terrainMaterial?: SurfaceProgram;
  /** Named baked volumes in local metres. Components supply the displayed placement. */
  probes?: Readonly<Record<string, Uint8Array>>;
  /** Baked clips keyed by logical model path. Ranged placements opt in with minimumDistance. */
  vertexAnimations?: Readonly<Record<string, Uint8Array>>;
} = {}): Plugin {
  return {
    name: "graphics3D",
    requires: ["transform", "assets", "sprite", "camera"],
    build(b) {
      if (b.hasService(Render)) {
        throw new Error("[graphics3D] register graphics3D before the render plugin");
      }
      b.use(transform3D({ storage })).use(camera3D({ storage }));
      const components = [
        Primitive3D,
        PlanarReflection3D,
        Water3D,
        WaterDisturber3D,
        Billboard3D,
        Model3D,
        Outline3D,
        Silhouette3D,
        Ink3D,
        WeatherSurface3D,
        Surface3D,
        Cutaway3D,
        Decal3D,
        SurfaceOverride3D,
        Light3D,
        Environment3D,
        ModelAnimation3D,
        ModelClock3D,
      ];
      if (storage === "simulation") {
        b.component(...components);
        b.system("last", "graphics3D.playback", simulationClocks);
      } else {
        b.presentationComponent(...components);
      }
      b.presentationComponent(
        Foliage3D,
        FoliageBender3D,
        TerrainSurface3D,
        Terrain3D,
        VisibilityRange3D,
        Interior3D,
        Opening3D,
        LightProbeVolume3D,
        Fog3D,
        Sky3D,
        ReflectionProbe3D,
      );
      b.startup((app) => {
        fields.set(app, new Map(Object.entries(terrain ?? {})));
        if (terrainMaterial) registerTerrainMaterial3D(app, terrainMaterial);
        registerLightProbes(app, probes);
        registerVertexAnimations(app, vertexAnimations);
        registerSpatialPointSampler3D(app.world, graphics3DPointSampler);
        if (app.hasPresentation) {
          registerSpatialPointSampler3D(app.presentation, graphics3DPointSampler);
        }
      });
      b.presentationFrame(
        "graphics3D.playback",
        presentationClocks(storage),
        FRAME_ORDER.modelPlayback,
      );
    },
  };
}

/** Presentation-only limits shared by all Worlds and cameras on a device. */
export interface ResidencyPolicy {
  readonly maxDormantActors: number;
  readonly maxDormantBytes: number;
  readonly idleFrames: number;
  readonly maxLoads: number;
  readonly uploadBytesPerFrame: number;
  readonly maxSourceBytes: number;
  readonly maxDeviceBytes: number;
  readonly maxStagingBytes: number;
}

export const defaultResidency: ResidencyPolicy = {
  maxDormantActors: 64,
  maxDormantBytes: 8 * 1024 * 1024,
  idleFrames: 120,
  maxLoads: 2,
  uploadBytesPerFrame: 2 * 1024 * 1024,
  maxSourceBytes: 256 * 1024 * 1024,
  maxDeviceBytes: 384 * 1024 * 1024,
  maxStagingBytes: 128 * 1024 * 1024,
};
