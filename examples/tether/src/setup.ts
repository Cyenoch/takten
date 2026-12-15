import { defineLayers } from "@takten/render";

export const SEATS = 2;

/** From back to front. Weights swing over posts on the ground, so ropes are above the floor and below both bodies. */
export const layers = defineLayers("floor", "ropes", "bodies", "effects", {
  name: "ui",
  space: "screen",
});

export const physicsLayers = ["arena", "player"] as const;

/** Orange and blue stay apart for colour-blind players. 0xRRGGBB. */
export const SEAT_COLORS = [0xff9f45, 0x4fb3ff] as const;
/** While a puck cannot be hurt, in turns with its own colour. */
export const DIM_SEAT_COLORS = [0x6b4d36, 0x2d5475] as const;
