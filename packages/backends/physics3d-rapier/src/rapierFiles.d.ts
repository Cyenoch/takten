declare module "@dimforge/rapier3d-deterministic/rapier_wasm3d_bg.js" {
  export * from "@dimforge/rapier3d-deterministic/rapier_wasm3d";
  export function __wbg_set_wasm(exports: WebAssembly.Exports): void;
}
declare module "@dimforge/rapier3d-deterministic/rapier_wasm3d_bg.wasm" {
  const path: string;
  export default path;
}
