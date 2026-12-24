import { defineBuses } from "@takten/audio";

export const mix = defineBuses({
  weapons: { parent: "sfx" },
  feedback: { parent: "sfx" },
  movement: { parent: "sfx" },
  gear: { parent: "sfx" },
});
