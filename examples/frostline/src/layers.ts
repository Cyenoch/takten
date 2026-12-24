import { defineLayers } from "@takten/render";

export const layers = defineLayers("world", "foreground", "ranger", "studio", {
  name: "ui",
  space: "screen",
});
export const foregroundLayer = layers.index("foreground");
export const rangerLayer = layers.index("ranger");
export const studioLayer = layers.index("studio");
export const fieldMask = (1 << layers.index("world")) | (1 << rangerLayer);
