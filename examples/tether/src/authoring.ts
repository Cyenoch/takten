import { authoring as camera } from "@takten/camera/authoring";
import { authoring as physics2d } from "@takten/physics2d/authoring";
import { ComponentRegistry } from "@takten/scene";
import { authoring as shapes } from "@takten/shapes/authoring";
import { authoring as transform } from "@takten/transform/authoring";

import { layers, physicsLayers } from "./setup";

/** The components that scenes may use. Only the tools load this file. */
export const registry: ComponentRegistry = new ComponentRegistry({
  names: { layer: layers.defs.map((layer) => layer.name), physics: physicsLayers },
}).use(transform, shapes, physics2d, camera);
