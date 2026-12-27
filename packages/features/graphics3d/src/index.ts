import { camera3D } from "@takten/camera";
import { FRAME_ORDER, type App, type Plugin } from "@takten/core";
import type { Heightfield3D } from "@takten/math";
import { Render, registerSpatialPointSampler3D } from "@takten/render";
import { transform3D } from "@takten/transform";

import {
  Cutaway3D,
  Decal3D,
  SurfaceOverride3D,
  Terrain3D,
  VisibilityRange3D,
  Interior3D,
  Opening3D,
  Fog3D,
  Sky3D,
  Billboard3D,
  Environment3D,
  Light3D,
  Model3D,
  ModelAnimation3D,
  Primitive3D,
  Surface3D,
} from "./components";
import { ModelClock3D, presentationClocks, simulationClocks } from "./playback";
import { graphics3DPointSampler } from "./pose";

export * from "./components";
export * from "./pose";
export * from "./surface";
export { SpatialMaterials } from "./spatialMaterials";
export * from "./particles";
export { CutawayFoci } from "./cutaway";
export { sampleModelAnimation3D, type ModelSample3D } from "./playback";

const fields = new WeakMap<App, Readonly<Record<string, Heightfield3D>>>();
export function terrainSource(app: App, name: string) {
  const source = fields.get(app)?.[name];
  if (!source) throw new Error("[graphics3D] unknown Terrain3D.source " + name);
  return source;
}

/** Register spatial data before the renderer. Presentation storage keeps it out of game snapshots. */
export function graphics3D({
  storage = "simulation",
  terrain,
}: {
  storage?: "simulation" | "presentation";
  terrain?: Readonly<Record<string, Heightfield3D>>;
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
        Billboard3D,
        Model3D,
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
      if (terrain)
        b.startup((app) => {
          fields.set(app, terrain);
        });
      b.presentationComponent(Terrain3D, VisibilityRange3D, Interior3D, Opening3D, Fog3D, Sky3D);
      b.startup((app) => {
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
