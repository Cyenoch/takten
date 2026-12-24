import { defineLayers } from "@takten/render";

export const layers = defineLayers("world", {
  name: "ui",
  space: "screen",
});
export const fieldMask = 1 << layers.index("world");
