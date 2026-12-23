import * as raw from "@dimforge/rapier3d-deterministic/rapier_wasm3d_bg.js";
import { rapier3dIdentity } from "./identity";

let bound = false;

export function bindRapier(exports: WebAssembly.Exports) {
  if (bound) throw new Error("Rapier already bound in this worker");
  // Mini-game hosts instantiate WASM in their own realm, with a distinct Memory constructor.
  const { memory } = exports;
  if (!memory || !("buffer" in memory)) throw new Error("missing Rapier memory");
  raw.__wbg_set_wasm(exports);
  if (raw.version() !== rapier3dIdentity.version) throw new Error("unexpected Rapier module");
  bound = true;
  return memory;
}
