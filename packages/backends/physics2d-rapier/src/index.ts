import type { Physics2DBackend } from "@takten/physics2d";
import type { DownloadError, Platform, WasmError } from "@takten/platform";

import type { RapierPhysics2DOptions } from "./backend";
import { makePlatformRapierBackend } from "./layer";

export type { RapierPhysics2DOptions };

/**
 * Rapier 0.21 as WebAssembly, in its deterministic build. Loads its WASM module from `Platform` when the App's layer is
 * built. Its whole state is in the Arena after every step, and the same file computes the same bits everywhere, so it
 * rolls back exactly.
 */
export function rapierPhysics2d(
  options?: RapierPhysics2DOptions,
): Physics2DBackend<DownloadError | WasmError, Platform> {
  return makePlatformRapierBackend(options?.imageBytes);
}
