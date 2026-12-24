import { defineBuses } from "@takten/audio";

export const mix = defineBuses({
  weapons: {
    parent: "sfx",
    effects: [{ type: "compressor", threshold: -18, ratio: 3.5, attack: 0.004, release: 0.14 }],
  },
  feedback: { parent: "sfx" },
  movement: { parent: "sfx" },
  gear: { parent: "sfx" },
});
