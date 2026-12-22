import { defineLayers } from "@takten/render";

export const layers = defineLayers("meadow", "portrait", { name: "ui", space: "screen" });
export const names = { layer: layers.defs.map((layer) => layer.name) };
