import { defineLayers } from "@takten/render";

export const layers = defineLayers("arena", { name: "ui", space: "screen" });
export const names = { layer: layers.defs.map((layer) => layer.name) };
