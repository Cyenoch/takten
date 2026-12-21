import type { Physics2DBackend } from "@takten/physics2d";
import type { DownloadError, Platform, WasmError } from "@takten/platform";

import box2dWasm from "../box2d.wasm";
import { makePlatformBox2dBackend } from "./layer";

export { backendOn } from "./backend";
export { IMPORTS } from "./native";

export interface Box2DPhysics2DOptions {
  /**
   * Room in the Arena for the state of physics. A snapshot contains only what is in use. Exceeding it throws. Default:
   * 256 KiB and 1.75 KiB per `maxEntities` of the App. A packed body takes ~0.5 KB, ~1.45 KB in a dense polygon pile, a
   * static collider ~0.4 KB, and a shape of static ground near a body ~0.3 KB.
   */
  readonly imageBytes?: number;
  /**
   * Override the Box2D WASM module source. Pass a logical path for `Platform.loadWasm` or a precompiled
   * `WebAssembly.Module` (e.g. from a static `.wasm` import on Cloudflare Workers / `workerd`). Defaults to
   * the package's `box2d.wasm` import.
   */
  readonly wasm?: string | WebAssembly.Module;
}

/**
 * Box2D 3.2 as WebAssembly. Loads its WASM module from `Platform` when the App's layer is built (or instantiates
 * a precompiled `WebAssembly.Module` directly without dynamic compilation). Its whole state is in the Arena after
 * every step, and the same file computes the same bits everywhere, so it rolls back exactly.
 */
export function box2dPhysics2d({ imageBytes, wasm }: Box2DPhysics2DOptions = {}): Physics2DBackend<
  DownloadError | WasmError,
  Platform
> {
  return makePlatformBox2dBackend(wasm ?? box2dWasm, imageBytes);
}
