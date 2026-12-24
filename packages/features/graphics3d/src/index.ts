import { camera3D } from "@takten/camera";
import { FRAME_ORDER, type Plugin } from "@takten/core";
import { Render } from "@takten/render";
import { transform3D } from "@takten/transform";

import {
  Billboard3D,
  Environment3D,
  Light3D,
  Model3D,
  ModelAnimation3D,
  Primitive3D,
  Surface3D,
} from "./components";
import { ModelClock3D, presentationClocks, simulationClocks } from "./playback";

export * from "./components";
export * from "./pose";
export * from "./surface";
export * from "./particles";
export { sampleModelAnimation3D, type ModelSample3D } from "./playback";

/** Register spatial data before the renderer. Presentation storage keeps it out of game snapshots. */
export function graphics3D({
  storage = "simulation",
}: { storage?: "simulation" | "presentation" } = {}): Plugin {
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
      b.presentationFrame(
        "graphics3D.playback",
        presentationClocks(storage),
        FRAME_ORDER.views - 1,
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
}

export const defaultResidency: ResidencyPolicy = {
  maxDormantActors: 64,
  maxDormantBytes: 8 * 1024 * 1024,
  idleFrames: 120,
  maxLoads: 2,
  uploadBytesPerFrame: 2 * 1024 * 1024,
};
