import { authoring as ai, behaviorTreeKind } from "@takten/ai/authoring";
import { animationKinds, authoring as animation } from "@takten/animation/authoring";
import { authoring as audio } from "@takten/audio/authoring";
import { authoring as camera } from "@takten/camera/authoring";
import { authoring as lights } from "@takten/light2d/authoring";
import { authoring as navigation } from "@takten/navigation/authoring";
import { authoring as particles, particleKind } from "@takten/particles/authoring";
import { authoring as physics } from "@takten/physics2d/authoring";
import { authoring as render } from "@takten/render/authoring";
import { ComponentRegistry, defineAuthoring } from "@takten/scene";
import { authoring as sprite } from "@takten/sprite/authoring";
import { authoring as transform } from "@takten/transform/authoring";
import { hunt } from "./hunt";
import { names } from "./setup";
import { Altar, Attack, Ember, Enemy, Flame, Gate, Keeper, Species, Warning } from "./state";

const game = defineAuthoring({
  components: [
    [
      Keeper,
      {
        fields: {
          health: { min: 1, max: 5 },
          safe: { state: true },
          dash: { state: true },
          dashWait: { state: true },
          pulseWait: { state: true },
          faceX: { state: true },
          faceY: { state: true },
        },
      },
    ],
    [
      Enemy,
      {
        fields: {
          kind: { enum: Species },
          health: { min: 1 },
          attack: { enum: Attack, state: true },
          left: { state: true },
        },
      },
    ],
    [Altar, { fields: { lit: { state: true } } }],
    [Ember, {}],
    [Gate, {}],
    [Flame, {}],
    [Warning, {}],
  ],
});
export const registry: ComponentRegistry = new ComponentRegistry({ names }).use(
  transform,
  render,
  sprite,
  camera,
  lights,
  audio,
  particles,
  physics,
  navigation,
  ai,
  animation,
  game,
);
export const dataKinds = [
  ...animationKinds({ registry, events: [] }),
  behaviorTreeKind([hunt]),
  particleKind,
];
