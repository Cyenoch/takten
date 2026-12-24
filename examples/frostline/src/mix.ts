import { defineBuses } from "@takten/audio";

export const mix = defineBuses({
  room: { parent: "sfx" },
  weapons: {
    parent: "room",
    effects: [{ type: "compressor", threshold: -18, ratio: 3.5, attack: 0.004, release: 0.14 }],
  },
  feedback: { parent: "sfx" },
  movement: { parent: "room" },
  muffledWeapons: { parent: "weapons", effects: [{ type: "lowpass", frequency: 1450 }] },
  muffledSteps: { parent: "movement", effects: [{ type: "lowpass", frequency: 940 }] },
  storm: { parent: "sfx" },
  gear: { parent: "sfx" },
});
