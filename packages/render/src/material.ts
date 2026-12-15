import { defineComponent, f32, fixedArray, u32, u8 } from "@takten/ecs";

/** Length of the inline `params` field on `Material` and `PostShader` components. */
export const MAX_SHADER_PARAMS = 16;

export const BlendMode = {
  Normal: 0,
  Add: 1,
  Multiply: 2,
  Screen: 3,
  /** Cuts a hole into everything drawn before it in the same picture. */
  Erase: 4,
  Subtract: 5,
} as const;

/** Changes how the entity's `Sprite` is drawn. Sprites without one, or with only a blend mode, are batched. */
export const Material = defineComponent("Material", {
  /** A `BlendMode`. */
  blend: u8(BlendMode.Normal),
  /** Handle from `shaderHandle` or `assets.asset("shader", path)`; 0 is the normal sprite shader. */
  shader: u32(0),
  /** Texture handle read by the shader's `map(uv)`: noise, a mask, or a render target. */
  map: u32(0),
  /** Uniform values, see `setUniforms`. */
  params: fixedArray(f32(0), MAX_SHADER_PARAMS),
});
