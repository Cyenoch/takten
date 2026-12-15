import { defineComponent, defineTag, eid, f32, fixedArray, i32, u32, u8 } from "@takten/ecs";
import { Transform2D } from "@takten/transform";

import { ComponentRegistry, defineAuthoring, definePreset, parseDocument } from "../index";

export const Health = defineComponent("Health", { max: i32(10) });
export const Sprite = defineComponent("Sprite", { texture: u32(0), blend: u8(0) });
export const Follow = defineComponent("Follow", { target: eid(), speed: f32(1) });
export const Path = defineComponent("Path", { xs: fixedArray(f32(0), 4) });
export const Solid = defineTag("Solid");

export const authoring = defineAuthoring({
  components: [
    [Health, { fields: { max: { min: 1 } } }],
    [
      Sprite,
      {
        fields: {
          texture: { asset: "texture", inSteps: false },
          blend: { enum: { normal: 0, add: 1 } },
        },
      },
    ],
    [Follow],
    [Path],
    [Solid],
  ],
  presets: [
    definePreset({
      id: "test/lamp",
      category: "test",
      components: [
        [Transform2D, {}],
        [Solid, {}],
      ],
      children: {
        glow: [
          [Transform2D, { y: -8 }],
          [Sprite, { blend: "add", texture: "glow.png" }],
        ],
      },
    }),
  ],
});

export const transformAuthoring = defineAuthoring({ components: [[Transform2D]] });

export const registry = new ComponentRegistry().use(authoring, transformAuthoring);

/** `prefabs.gen.ts` is what `generatePrefabTypes` returns for these. */
export const PREFABS: Readonly<Record<string, unknown>> = {
  "prefabs/slime.prefab": {
    root: "body",
    entities: {
      body: { Transform2D: { x: 12 }, Health: { max: 30 }, Sprite: { texture: "slime/body" } },
      eye: {
        parent: "body",
        Transform2D: { y: -6 },
        Follow: { target: "body" },
        Path: { xs: { a: 1, b: 2 } },
      },
      shell: { parent: "body", Solid: {} },
    },
  },
  "prefabs/enemies/nest.prefab": {
    root: "base",
    entities: {
      base: { Transform2D: {} },
      "slime-1": { parent: "base", prefab: "prefabs/slime" },
    },
  },
  "prefabs/wall.prefab": { root: "wall", entities: { wall: { Solid: {} } } },
};

export const prefabDocuments = new Map(
  Object.entries(PREFABS).map(([file, raw]) => [
    file,
    parseDocument(JSON.stringify(raw), file, registry),
  ]),
);
