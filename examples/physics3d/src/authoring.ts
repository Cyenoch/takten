import { spatialAuthoring as ai } from "@takten/ai/authoring";
import { spatialAuthoring as navigation } from "@takten/navigation/authoring";
import { authoring as audio } from "@takten/audio/authoring";
import { authoring as camera } from "@takten/camera/authoring";
import { authoring as graphics } from "@takten/graphics3d/authoring";
import { physics3dAuthoring } from "@takten/physics3d/authoring";
import { ComponentRegistry, defineAuthoring } from "@takten/scene";
import { authoring as transform } from "@takten/transform/authoring";

import type { MapRecipe3D } from "@takten/navigation/spatial";
import { Delivery, names, harbor } from "./harbor";
import { geometry } from "./geometry";

export const registry = new ComponentRegistry({
  names,
}).use(
  transform,
  ai,
  navigation,
  audio,
  camera,
  graphics,
  physics3dAuthoring(geometry),
  defineAuthoring({
    components: [
      [
        Delivery,
        {
          fields: {
            phase: { state: true },
            elapsed: { state: true },
            boarding: { state: true },
          },
        },
      ],
    ],
    internal: ["Flare"],
  }),
);

export const navigation3D: MapRecipe3D[] = [
  {
    name: "patrol",
    scene: harbor,
    profile: { radius: 0.12, height: 0.4, climb: 0.11, slope: 38, cellSize: 0.1, cellHeight: 0.05 },
    links: [
      {
        name: "lift",
        action: "ride",
        start: { point: [1.5, 0.7, 0], horizontal: 0.3, vertical: 0.2 },
        end: { point: [5.5, 4, 0], horizontal: 0.3, vertical: 0.2 },
      },
    ],
  },
];
