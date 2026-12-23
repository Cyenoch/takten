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
import { Hunt, stones } from "./rules";

export const registry = new ComponentRegistry({ names }).use(
  transform,
  sprite,
  camera,
  graphics,
  animation,
  defineAuthoring({
    components: [[Hunt, { fields: { gold: { min: 1, max: stones.length } } }]],
  }),
);

export const dataKinds = animationKinds({ registry, events: [] });
export const commands = animationCommands;
