import { behaviorTreeKind, authoring as ai } from "@takten/ai/authoring";
import {
  animationCommands,
  animationKinds,
  authoring as animation,
} from "@takten/animation/authoring";
import { authoring as audio } from "@takten/audio/authoring";
import { authoring as camera } from "@takten/camera/authoring";
import { authoring as light2d } from "@takten/light2d/authoring";
import { authoring as navigation } from "@takten/navigation/authoring";
import { authoring as particles, particleKind } from "@takten/particles/authoring";
import { authoring as physics2d } from "@takten/physics2d/authoring";
import { authoring as render } from "@takten/render/authoring";
import { ComponentRegistry, defineAuthoring } from "@takten/scene";
import { authoring as sprite } from "@takten/sprite/authoring";
import {
  authoring as tilemap,
  tilemapCommands,
  tilemapKind,
  tilesetKind,
} from "@takten/tilemap/authoring";
import { authoring as transform } from "@takten/transform/authoring";
import { curveKind, gradientKind } from "@takten/tween/authoring";

import {
  Beat,
  Dark,
  Foe,
  FoeKind,
  Gate,
  Hero,
  Lamp,
  Rig,
  Slash,
  StrikeHits,
  Vital,
} from "./components";
import { brains } from "./foes";
import { names } from "./setup";

const game = defineAuthoring({
  components: [
    [Hero, {}],
    [Vital, { fields: { light: { min: 0, max: 1, step: 0.05 } } }],
    [Foe, { fields: { kind: { enum: FoeKind } } }],
    [Beat, {}],
    [Lamp, { fields: { lit: { state: true }, glow: { state: true }, energy: { state: true } } }],
    [Dark, {}],
    [Gate, {}],
    [Rig, {}],
    [Slash, {}],
  ],
});

/** The components that scenes may use. Only the tools load this file. */
export const registry: ComponentRegistry = new ComponentRegistry({ names }).use(
  transform,
  render,
  sprite,
  camera,
  light2d,
  audio,
  particles,
  physics2d,
  navigation,
  tilemap,
  animation,
  ai,
  game,
);

export const animationEvents = [StrikeHits];
export const dataKinds = [
  ...animationKinds({ registry, events: animationEvents }),
  behaviorTreeKind(brains),
  particleKind,
  curveKind,
  gradientKind,
  tilesetKind,
  tilemapKind,
];
export const commands = [...animationCommands, ...tilemapCommands];
