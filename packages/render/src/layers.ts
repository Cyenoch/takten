/**
 * `world` layers move with the camera and are drawn once per view.
 * `screen` layers use logical canvas pixels from the top-left corner and are drawn once, over every view.
 */
export type LayerSpace = "world" | "screen";

export interface LayerDef {
  readonly name: string;
  readonly space: LayerSpace;
  /**
   * What decides the order inside the layer. With `y`, whatever stands lower on the screen is drawn over what stands
   * higher, see `SortOrigin`; `zIndex` still counts first. Default `z`: only `zIndex`.
   */
  readonly sort?: "z" | "y";
  /**
   * A world layer that views with a `pixelSize` draw sharp, over the picture made of pixels: names and damage numbers
   * over pixel art. Such layers come after the other world layers.
   */
  readonly fullResolution?: boolean;
}

/** What `defineLayers` takes. Without `space` it is a world layer. */
export type LayerOptions = Omit<LayerDef, "space"> & Partial<Pick<LayerDef, "space">>;

/** Draw order, back to front. Plain data: simulation code can use it without a renderer. */
export interface Layers {
  readonly defs: readonly LayerDef[];
  /** The number components store in their `layer` field. */
  index(name: string): number;
}

/** A plain string is a world layer with that name. Screen layers must come last. */
export function defineLayers(...layers: readonly (string | LayerOptions)[]): Layers {
  const defs = layers.map((l): LayerDef => ({
    space: "world",
    ...(typeof l === "string" ? { name: l } : l),
  }));
  if (defs.length === 0 || defs.length > 256) {
    throw new Error(`[render] need 1 to 256 layers, got ${defs.length}`);
  }
  const indices = new Map<string, number>();
  defs.forEach((def, i) => {
    if (indices.has(def.name)) throw new Error(`[render] layer "${def.name}" is defined twice`);
    if (def.space === "world" && defs[i - 1]?.space === "screen") {
      throw new Error(`[render] world layer "${def.name}" comes after a screen layer`);
    }
    if (def.space === "world" && !def.fullResolution && defs[i - 1]?.fullResolution) {
      throw new Error(`[render] world layer "${def.name}" comes after a full-resolution layer`);
    }
    indices.set(def.name, i);
  });
  return {
    defs,
    index(name) {
      const i = indices.get(name);
      if (i === undefined) {
        throw new Error(`[render] no layer "${name}"; defined: ${[...indices.keys()].join(", ")}`);
      }
      return i;
    },
  };
}

export const DEFAULT_LAYERS: Layers = defineLayers("world", { name: "ui", space: "screen" });
