// The pixels runner injects the selected project alongside its generated shaders.
declare module "fixture:encounter" {
  export const game: typeof import("./fixtures/encounter/src/main");
  export const rules: typeof import("./fixtures/encounter/src/rules");
  export const layers: typeof import("./fixtures/encounter/src/layers");
}
