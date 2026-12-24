/** Workspace declaration. Takten generates the project module from the shader. */
declare module "@project/shaders.gen" {
  export const CRUST_SHADER: import("@takten/render").SpatialShader<{ readonly span: "float" }>;
}

declare module "@project/documents" {
  export const names: Readonly<Record<string, import("@takten/scene/runtime").NameList>>;
}
