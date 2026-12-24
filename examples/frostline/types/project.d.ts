/** Workspace declaration. Takten generates the project module from the shader. */
declare module "@project/shaders.gen" {
  export const CRUST_SHADER: import("@takten/render").SpatialShader<{ readonly span: "float" }>;
}
