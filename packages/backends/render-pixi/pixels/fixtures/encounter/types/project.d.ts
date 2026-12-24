/** Workspace typecheck only. The project build generates the concrete module. */
declare module "@project/shaders.gen" {
  export const ARC_SPATIAL_SHADER: import("@takten/render").SpatialShader<{}>;
  export const LENS_SHADER: import("@takten/render").SpatialShader<{
    collapse: "float";
    energy: "float";
  }>;
  export const SHIELD_SHADER: import("@takten/render").SpatialShader &
    import("@takten/animation/vfx").VfxShader;
}
