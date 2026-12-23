import { authoring as camera } from "@takten/camera/authoring";
import { authoring as graphics } from "@takten/graphics3d/authoring";
import { physics3dAuthoring } from "@takten/physics3d/authoring";
import { ComponentRegistry, defineAuthoring } from "@takten/scene";
import { authoring as transform } from "@takten/transform/authoring";

import { Delivery, geometry, names } from "./harbor";

export const registry = new ComponentRegistry({
  names,
}).use(
  transform,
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
            vertical: { state: true },
            boarding: { state: true },
            yaw: { state: true },
          },
        },
      ],
    ],
    internal: ["Flare"],
  }),
);
