import type { VfxChange } from "./commands";

export const surfacePresets = ["outline", "dissolve", "distortion", "hit"] as const;
export type SurfacePreset = (typeof surfacePresets)[number];

const link = (node: string) => ({ node, port: "value" as const });
const uv = { op: "attribute", attribute: "uv" } as const;
const color = { op: "source", uv: link("uv") } as const;
const alpha = { op: "swizzle", vector: link("color"), channels: "w" } as const;

/** Insert ordinary editable nodes. Input defaults belong to this graph, overrides to each call. */
export function surfacePreset(
  id: string,
  preset: SurfacePreset,
): Extract<VfxChange, { kind: "graph" }> {
  const base = {
    kind: "graph",
    id,
    graph: "material",
    shader: "planar",
    output: link("result"),
  } as const;
  switch (preset) {
    case "outline":
      return {
        ...base,
        inputs: {
          pixels: { type: "number", min: 0, max: 8, default: 3 },
          ink: { type: "color", default: "#ffb54e" },
        },
        nodes: {
          uv,
          color,
          pixels: { op: "input", input: "pixels" },
          ink: { op: "input", input: "ink" },
          result: {
            op: "outline",
            uv: link("uv"),
            color: link("color"),
            pixels: link("pixels"),
            ink: link("ink"),
          },
        },
      };
    case "hit":
      return {
        ...base,
        inputs: { gain: { type: "number", default: 0.7, min: 0, max: 2 } },
        nodes: {
          uv,
          color,
          alpha,
          gain: { op: "input", input: "gain" },
          tint: { op: "constant", value: [1, 0.67, 0.35, 0] },
          weight: { op: "multiply", left: link("gain"), right: link("alpha") },
          flash: { op: "multiply", left: link("tint"), right: link("weight") },
          result: { op: "add", left: link("color"), right: link("flash") },
        },
      };
    case "dissolve":
      return {
        ...base,
        inputs: {
          edge: { type: "number", default: 0.2, min: 0, max: 1 },
          width: { type: "number", default: 0.08, min: 0, max: 1 },
        },
        nodes: {
          uv,
          color,
          alpha,
          packed: { op: "texture", uv: link("uv") },
          mask: { op: "swizzle", vector: link("packed"), channels: "w" },
          rgb: { op: "swizzle", vector: link("packed"), channels: "xyz" },
          zero: { op: "constant", value: 0 },
          emission: { op: "emissive", color: link("rgb"), alpha: link("zero") },
          glow: { op: "alpha", color: link("emission"), alpha: link("alpha") },
          lit: { op: "add", left: link("color"), right: link("glow") },
          edge: { op: "input", input: "edge" },
          width: { op: "input", input: "width" },
          cut: {
            op: "dissolve",
            value: link("mask"),
            threshold: link("edge"),
            width: link("width"),
          },
          result: { op: "alpha", color: link("lit"), alpha: link("cut") },
        },
      };
    case "distortion":
      return {
        ...base,
        inputs: {
          center: { type: "vec2", default: [0.5, 0.5] },
          amount: { type: "number", default: 0.12, min: -1, max: 1 },
        },
        nodes: {
          uv,
          center: { op: "input", input: "center" },
          amount: { op: "input", input: "amount" },
          delta: { op: "subtract", left: link("uv"), right: link("center") },
          squared: { op: "dot", left: link("delta"), right: link("delta") },
          range: { op: "constant", value: 0.06 },
          zero: { op: "constant", value: 0 },
          one: { op: "constant", value: 1 },
          outside: { op: "mask", value: link("squared"), low: link("zero"), high: link("range") },
          weight: { op: "subtract", left: link("one"), right: link("outside") },
          offset: { op: "multiply", left: link("delta"), right: link("amount") },
          result: {
            op: "refraction",
            uv: link("uv"),
            offset: link("offset"),
            mask: link("weight"),
          },
        },
      };
  }
}
