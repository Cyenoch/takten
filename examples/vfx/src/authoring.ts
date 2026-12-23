import {
  animationCommands,
  animationKinds,
  authoring as animation,
} from "@takten/animation/authoring";
import { authoring as camera } from "@takten/camera/authoring";
import { authoring as graphics } from "@takten/graphics3d/authoring";
import { ComponentRegistry, defineAuthoring } from "@takten/scene";
import { authoring as sprite } from "@takten/sprite/authoring";
import { authoring as transform } from "@takten/transform/authoring";

import { names } from "./layers";
import { Guardian } from "./rules";

export const registry = new ComponentRegistry({ names }).use(
  transform,
  sprite,
  camera,
  graphics,
  animation,
  defineAuthoring({
    components: [[Guardian, { fields: { radius: { min: 0.1, max: 2 } } }]],
  }),
);

export const dataKinds = animationKinds({
  registry,
  events: [],
  vfx: {
    "assets/shield.vfx.json": {
      shaders: { shield: "spatial" },
      parameters: { layers: "vec4", radius: "number" },
      events: { impact: { direction: "vec3", strength: "number" } },
    },
  },
});
export const commands = animationCommands;

export { vfxSubjects } from "./subjects";
