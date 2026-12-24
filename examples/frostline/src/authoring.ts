import { spatialAuthoring as ai } from "@takten/ai/authoring";
import {
  authoring as animation,
  animationCommands,
  animationKinds,
} from "@takten/animation/authoring";
import { Cover3D, OperatorAim } from "./models";
import { mix } from "./mix";
import { authoring as audio } from "@takten/audio/authoring";
import { authoring as camera } from "@takten/camera/authoring";
import { authoring as graphics } from "@takten/graphics3d/authoring";
import { spatialAuthoring as navigation } from "@takten/navigation/authoring";
import type { MapRecipe3D } from "@takten/navigation/spatial";
import { authoring as physics } from "@takten/physics3d/authoring";
import { layers } from "./layers";
import { ComponentRegistry, defineAuthoring } from "@takten/scene";
import { authoring as sprite } from "@takten/sprite/authoring";
import { authoring as transform } from "@takten/transform/authoring";
import { AcousticFloor, entrants, relay, Round, Soldier, Supply, Tactics } from "./state";

export const registry = new ComponentRegistry({
  names: {
    physics3d: ["cover", "fighter"],
    navigation: ["relay"],
    bus: mix,
    layer: layers.defs.map((layer) => layer.name),
  },
}).use(
  transform,
  sprite,
  physics,
  audio,
  graphics,
  animation,
  camera,
  navigation,
  ai,
  defineAuthoring({
    components: [
      [OperatorAim, { domain: "presentation" }],
      [Cover3D, { domain: "presentation" }],
      [AcousticFloor, {}],
      [Round, {}],
      [Soldier, { fields: { slot: { min: 0, max: entrants - 1 } } }],
      [Tactics, {}],
      [Supply, {}],
    ],
  }),
);

export const dataKinds = animationKinds({ registry, events: [] });
export const commands = animationCommands;

export const navigation3D: MapRecipe3D[] = [
  {
    name: "valley",
    scene: "scenes/valley.scene",
    profile: {
      radius: 0.47,
      height: 1.64,
      climb: 0.32,
      slope: 35,
      cellSize: 0.52,
      cellHeight: 0.16,
    },
  },
  {
    name: "relay",
    scene: relay,
    profile: {
      radius: 0.47,
      height: 1.64,
      climb: 0.16,
      slope: 35,
      cellSize: 0.4,
      cellHeight: 0.08,
    },
  },
];
