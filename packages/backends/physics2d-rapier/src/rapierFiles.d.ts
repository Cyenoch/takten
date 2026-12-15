declare module "@dimforge/rapier2d-deterministic/rapier_wasm2d_bg.js" {
  export * from "@dimforge/rapier2d-deterministic/rapier_wasm2d";
}

/** The build gives its path, for `platform.loadWasm`. */
declare module "@dimforge/rapier2d-deterministic/rapier_wasm2d_bg.wasm" {
  const path: string;
  export default path;
}
