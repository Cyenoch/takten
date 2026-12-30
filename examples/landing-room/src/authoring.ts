import { authoring as camera } from "@takten/camera/authoring";
import { authoring as physics } from "@takten/physics2d/authoring";
import { DEFAULT_LAYERS } from "@takten/render";
import { ComponentRegistry, defineAuthoring } from "@takten/scene";
import { authoring as scene } from "@takten/scene/authoring";
import { authoring as shapes } from "@takten/shapes/authoring";
import { authoring as transform } from "@takten/transform/authoring";
import { Enemy, Jumper, Lift } from "./components";

const room = defineAuthoring({
  components: [
    [Enemy, {}],
    [Jumper, { fields: { jumps: { state: true } } }],
    [Lift, {}],
  ],
});
export const registry: ComponentRegistry = new ComponentRegistry({
  names: { layer: DEFAULT_LAYERS.defs.map(({ name }) => name), physics: ["world"] },
}).use(scene, transform, camera, shapes, physics, room);
