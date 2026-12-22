import { authoring as camera } from "@takten/camera/authoring";
import { authoring as graphics } from "@takten/graphics3d/authoring";
import { ComponentRegistry, defineAuthoring } from "@takten/scene";
import { authoring as transform } from "@takten/transform/authoring";

import { names } from "./layers";
import { Hunt, stones } from "./rules";

export const registry = new ComponentRegistry({ names }).use(
  transform,
  camera,
  graphics,
  defineAuthoring({
    components: [[Hunt, { fields: { gold: { min: 1, max: stones.length } } }]],
  }),
);
