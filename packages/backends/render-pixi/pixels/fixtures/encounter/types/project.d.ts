/** Workspace typecheck only. The project build generates the concrete module. */
declare module "@project/shaders.gen" {
  export const ARC_SPATIAL_SHADER: import("@takten/render").SurfaceProgram<{}>;
  export const LENS_SHADER: import("@takten/render").SurfaceProgram<{
    collapse: "float";
    energy: "float";
  }>;
  export const SHIELD_SHADER: import("@takten/render").SurfaceProgram &
    import("@takten/animation/vfx").VfxShader;
}
