import { spatialAuthoring as ai } from "@takten/ai/authoring";
import {
  authoring as animation,
  animationCommands,
  animationKinds,
} from "@takten/animation/authoring";
import { OperatorAim } from "./models";
import { mix } from "./mix";
import { authoring as audio } from "@takten/audio/authoring";
import { authoring as camera } from "@takten/camera/authoring";
import { authoring as graphics } from "@takten/graphics3d/authoring";
import { spatialAuthoring as navigation } from "@takten/navigation/authoring";
import type { MapRecipe3D } from "@takten/navigation/spatial";
import { physics3dAuthoring } from "@takten/physics3d/authoring";
import { layers } from "./layers";
import { ComponentRegistry, defineAuthoring } from "@takten/scene";
import { authoring as sprite } from "@takten/sprite/authoring";
import { authoring as transform } from "@takten/transform/authoring";
import { valleyGeometryCatalog } from "./royale/valleyCatalog";
export const registry = new ComponentRegistry({
  names: {
    physics3d: ["cover", "fighter"],
    navigation: ["valley"],
    bus: mix,
    layer: layers.defs.map((layer) => layer.name),
  },
}).use(
  transform,
  sprite,
  physics3dAuthoring(valleyGeometryCatalog),
  audio,
  graphics,
  animation,
  camera,
  navigation,
  ai,
  defineAuthoring({
    components: [[OperatorAim, { domain: "presentation" }]],
  }),
);

export const dataKinds = animationKinds({ registry, events: [] });
export const commands = animationCommands;

export const navigation3D: MapRecipe3D[] = [
  {
    name: "valley",
    scene: "scenes/valley.scene",
    profile: {
      radius: 0.25,
      height: 1.64,
      climb: 0.54,
      slope: 35,
      cellSize: 0.5016,
      cellHeight: 0.18,
    },
  },
];
