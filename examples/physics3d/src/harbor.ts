import { defineComponent, enumField, f32, u32 } from "@takten/ecs";
import { geometryCatalog3D } from "@takten/physics3d";

import { DEFAULT_LAYERS } from "@takten/render";

export const names = {
  layer: DEFAULT_LAYERS.defs.map((layer) => layer.name),
  physics3d: ["harbor"],
};
export const harbor = "scenes/harbor.scene";

export const ramp = { width: 3, depth: 3.8, rise: 0.8 };
export const geometry = geometryCatalog3D([
  {
    name: "gangway",
    kind: "heightfield",
    rows: 1,
    columns: 1,
    width: ramp.width,
    depth: ramp.depth,
    heights: [0, 0, ramp.rise, ramp.rise],
  },
]);

export const Delivery = defineComponent("Delivery", {
  phase: enumField(["loading", "boarding", "riding", "aiming", "lit"]),
  elapsed: u32(),
  vertical: f32(),
  boarding: u32(),
  yaw: f32(0.45),
});
