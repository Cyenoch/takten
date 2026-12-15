import type { BLEND_MODES, WebGLRenderer } from "pixi.js";

/** Indexed by `BlendMode`. */
export const BLENDS: readonly BLEND_MODES[] = [
  "normal",
  "add",
  "multiply",
  "screen",
  "erase",
  "subtract",
];

/** Multiplies by twice the source, so a light buffer of 0..1 can also brighten. Keeps the alpha of the picture. */
export const LIGHT_BLEND = "light" as BLEND_MODES;

/** Pixi only has these two as filters, which copy the screen for every use. The GPU can blend them directly. */
export function installBlendModes(renderer: WebGLRenderer): void {
  const { gl, state, runners } = renderer;
  const install = () => {
    const { blendModesMap } = state as unknown as { blendModesMap: Record<string, number[]> };
    blendModesMap["subtract"] = [
      gl.ONE,
      gl.ONE,
      gl.ZERO,
      gl.ONE,
      gl.FUNC_REVERSE_SUBTRACT,
      gl.FUNC_ADD,
    ];
    blendModesMap[LIGHT_BLEND] = [gl.DST_COLOR, gl.SRC_COLOR, gl.ZERO, gl.ONE];
  };
  install();
  // Pixi builds the map again when a lost context comes back.
  runners.contextChange.add({ contextChange: install });
}
