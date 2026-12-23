import { DEFAULT_BUSES } from "@takten/audio";
import { defineComponent, enumField, u32 } from "@takten/ecs";

import { DEFAULT_LAYERS } from "@takten/render";

export const names = {
  bus: DEFAULT_BUSES,
  layer: DEFAULT_LAYERS.defs.map((layer) => layer.name),
  navigation: ["patrol"],
  physics3d: ["harbor", "patrol"],
};
export const harbor = "scenes/harbor.scene";

export const ramp = { width: 3, depth: 3.8, rise: 0.8 };

export const Delivery = defineComponent("Delivery", {
  phase: enumField(["loading", "boarding", "riding", "aiming", "lit"]),
  elapsed: u32(),
  boarding: u32(),
});
