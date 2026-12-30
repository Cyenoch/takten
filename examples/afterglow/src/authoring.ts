import { animationCommands, animationKinds } from "@takten/animation/authoring";
import { ComponentRegistry, defineAuthoring } from "@takten/scene";
import { Flight } from "./flight";
import { gate, layers } from "./gate";
export { particleEffects } from "./recipes";
export const registry = new ComponentRegistry({
  names: { layer: layers.defs.map((l) => l.name) },
}).use(
  defineAuthoring({
    components: [
      [Flight, { fields: { period: { min: 100 }, tick: { state: true }, laps: { state: true } } }],
    ],
  }),
);
export const dataKinds = animationKinds({
  registry,
  events: [],
  vfx: {
    "assets/gate.vfx.json": {
      shaders: {
        outline: "planar",
        hit: "planar",
        strike: "planar",
        dissolve: "planar",
        distortion: "planar",
      },
      parameters: {
        edge: "number",
        gain: "number",
        amount: "number",
        center: "vec2",
        load: "number",
        lightX: "number",
        gateX: "number",
        lightMask: "number",
        second: "boolean",
        split: "boolean",
        mirror: "boolean",
      },
      events: {},
    },
  },
});
export const commands = animationCommands;
export const vfxSubjects = { "gate.vfx.json": gate };
