declare module "@project/documents" {
  export const collisionInputs: Readonly<Record<string, string>>;
}
/** Workspace declaration. Takten generates the project module from the shader. */
declare module "@project/shaders.gen" {
  export const CRUST_SHADER: import("@takten/render").SpatialShader<{ readonly span: "float" }>;
}

declare module "@project/documents" {
  export const documents: Readonly<Record<string, import("@takten/scene/runtime").SceneData>>;
  export const names: Readonly<Record<string, import("@takten/scene/runtime").NameList>>;
  export const navigation3D: Readonly<
    Record<string, import("@takten/navigation/spatial").NavigationAsset3D>
  >;
}
