import { ComponentRegistry, defineAuthoring } from "@takten/scene";
import { authoring as scene } from "@takten/scene/authoring";
import { authoring as transform } from "@takten/transform/authoring";
import { authoring as render } from "@takten/render/authoring";
import { authoring as sprite } from "@takten/sprite/authoring";
import { authoring as camera } from "@takten/camera/authoring";
import { authoring as physics2d } from "@takten/physics2d/authoring";
import { names, gameComponents } from "./game";
export const registry: ComponentRegistry = new ComponentRegistry({ names }).use(
  scene,
  transform,
  render,
  sprite,
  camera,
  physics2d,
  defineAuthoring({ components: gameComponents }),
);
