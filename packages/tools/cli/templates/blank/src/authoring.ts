import { DEFAULT_LAYERS } from "@takten/render";
import { ComponentRegistry, defineAuthoring } from "@takten/scene";
import { authoring as scene } from "@takten/scene/authoring";
import { authoring as sprite } from "@takten/sprite/authoring";
import { authoring as transform } from "@takten/transform/authoring";

import { Player } from "./components";

const game = defineAuthoring({ components: [[Player, {}]] });

/** The components that scenes may use. Only the tools load this file. */
export const registry: ComponentRegistry = new ComponentRegistry({
  names: { layer: DEFAULT_LAYERS.defs.map((layer) => layer.name) },
}).use(scene, transform, sprite, game);
