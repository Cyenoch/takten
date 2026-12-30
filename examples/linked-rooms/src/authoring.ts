import { authoring as camera } from "@takten/camera/authoring";
import { scatterObjects } from "@takten/procgen/authoring";
import { DEFAULT_LAYERS } from "@takten/render";
import { ComponentRegistry, defineAuthoring } from "@takten/scene";
import { authoring as scene } from "@takten/scene/authoring";
import { authoring as shapes } from "@takten/shapes/authoring";
import placement from "../place.json";
import { mapObjectsKindWithBindings } from "@takten/tilemap/authoring";
import { authoring as transform } from "@takten/transform/authoring";
import { Runner, Plate, Gate, Chest } from "./components";
export const registry: ComponentRegistry = new ComponentRegistry({
  names: { layer: DEFAULT_LAYERS.defs.map((l) => l.name) },
}).use(
  scene,
  transform,
  camera,
  shapes,
  defineAuthoring({
    validateResolved(entities, _, report) {
      for (const [id, { components }] of entities) {
        const target = components.Plate?.target;
        if (typeof target !== "string") continue;
        const gate = entities.get(target)?.components;
        if (!gate?.Gate || !gate.Primitive2D)
          report(id, "Plate", "target", 'Plate.target "' + target + '" needs Gate and Primitive2D');
      }
    },
    components: [
      [Runner],
      [Plate],
      [Gate, { fields: { open: { state: true } } }],
      [Chest, { fields: { collected: { state: true } } }],
    ],
  }),
);
export const dataKinds = [mapObjectsKindWithBindings(placement.commands[0]!.input)];
export const commands = [scatterObjects];
