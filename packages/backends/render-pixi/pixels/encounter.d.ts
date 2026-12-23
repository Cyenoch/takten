// The pixels runner injects the selected project alongside its generated shaders.
declare module "fixture:encounter" {
  export const game: typeof import("../../../../examples/vfx/src/main");
  export const rules: typeof import("../../../../examples/vfx/src/rules");
  export const layers: typeof import("../../../../examples/vfx/src/layers");
}
