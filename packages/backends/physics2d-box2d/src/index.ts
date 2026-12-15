import type { Physics2DBackend } from "@takten/physics2d";
import type { DownloadError, Platform, WasmError } from "@takten/platform";

import box2dWasm from "../box2d.wasm";
import { makePlatformBox2dBackend } from "./layer";

export interface Box2DPhysics2DOptions {
  /**
   * Room in the Arena for the state of physics. A snapshot contains only what is in use. Exceeding it throws. Default:
   * 256 KiB and 1.75 KiB per `maxEntities` of the App. A packed body takes ~0.5 KB, ~1.45 KB in a dense polygon pile, a
   * static collider ~0.4 KB, and a shape of static ground near a body ~0.3 KB.
   */
  readonly imageBytes?: number;
}

/**
 * Box2D 3.2 as WebAssembly. Loads its WASM module from `Platform` when the App's layer is built. Its whole state is in the
 * Arena after every step, and the same file computes the same bits everywhere, so it rolls back exactly.
 */
export function box2dPhysics2d({ imageBytes }: Box2DPhysics2DOptions = {}): Physics2DBackend<
  DownloadError | WasmError,
  Platform
> {
  return makePlatformBox2dBackend(box2dWasm, imageBytes);
}
