import { DEFAULT_MAX_ENTITIES, type App } from "@takten/core";
import type { Physics2DBackend, Physics2DDevice } from "@takten/physics2d";
import { Platform, WasmError, type DownloadError } from "@takten/platform";
import { Effect } from "effect";

import { Box2DPhysics2D } from "./device";
import { Image } from "./image";
import { IMPORTS, Native } from "./native";

/** For the copies of static ground, which is no entity. */
const GROUND_BYTES = 256 << 10;
/** The most that an entity took in dense piles of 8-vertex polygons after packing: ~1.45 KB. */
const BYTES_PER_ENTITY = 1792;

/** Follows from the options alone, like the layout of the Arena. */
export const defaultBox2dBytes = (maxEntities = DEFAULT_MAX_ENTITIES): number =>
  GROUND_BYTES + maxEntities * BYTES_PER_ENTITY;

export function makeSyncBox2dBackend(
  register: NonNullable<Physics2DBackend["register"]>,
  make: (app: App) => Physics2DDevice,
): Physics2DBackend {
  return {
    name: "box2d",
    capabilities: { deterministic: true, rollback: true },
    staticGround: true,
    register,
    create: (app) => Effect.sync(() => make(app)),
  };
}

export function makePlatformBox2dBackend(
  wasm: string | WebAssembly.Module,
  imageBytes?: number,
): Physics2DBackend<DownloadError | WasmError, Platform> {
  let image: ReturnType<typeof Image.define>;
  return {
    name: "box2d",
    capabilities: { deterministic: true, rollback: true },
    staticGround: true,
    register(b) {
      image = Image.define(imageBytes ?? defaultBox2dBytes(b.options.maxEntities));
      b.resource(image.bytes, image.restored);
    },
    create: (app: App) =>
      Effect.gen(function* () {
        let instance: WebAssembly.Instance;
        if (typeof wasm === "string") {
          const platform = yield* Platform;
          instance = yield* platform.loadWasm(wasm, IMPORTS);
        } else if (wasm instanceof WebAssembly.Module) {
          instance = yield* Effect.tryPromise({
            try: () => WebAssembly.instantiate(wasm, IMPORTS),
            catch: (cause) =>
              new WasmError({
                path: "box2d.wasm",
                detail: `[physics2d-box2d] cannot instantiate precompiled box2d.wasm: ${String(cause)}`,
                cause,
              }),
          });
        } else {
          return yield* new WasmError({
            path: "box2d.wasm",
            detail:
              "[physics2d-box2d] expected a WASM asset path string or precompiled WebAssembly.Module",
          });
        }
        const native = new Native(instance, app.world.maxEntities + 1);
        return new Box2DPhysics2D(app, native, new Image(app.world, image, native));
      }),
  };
}
