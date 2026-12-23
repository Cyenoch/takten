import { animationKinds, authoring as animation } from "@takten/animation/authoring";
import { authoring as camera } from "@takten/camera/authoring";
import { authoring as path, pathKind } from "@takten/path/authoring";
import { authoring as physics } from "@takten/physics2d/authoring";
import { DEFAULT_LAYERS } from "@takten/render";
import { ComponentRegistry } from "@takten/scene";
import { authoring as shapes } from "@takten/shapes/authoring";
import { authoring as sprite } from "@takten/sprite/authoring";
import { authoring as transform } from "@takten/transform/authoring";

export const registry: ComponentRegistry = new ComponentRegistry({
  names: { layer: DEFAULT_LAYERS.defs.map(({ name }) => name), physics: ["world"] },
}).use(transform, camera, shapes, sprite, physics, path, animation);
export const dataKinds = [pathKind, ...animationKinds({ registry })];
