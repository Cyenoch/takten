import { DEFAULT_MAX_ENTITIES, type App } from "@takten/core";
import type { Physics2DBackend, Physics2DDevice } from "@takten/physics2d";
import { Platform, type DownloadError, type WasmError } from "@takten/platform";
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
  wasmUrl: string,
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
        const platform = yield* Platform;
        const instance = yield* platform.loadWasm(wasmUrl, IMPORTS);
        const native = new Native(instance, app.world.maxEntities + 1);
        return new Box2DPhysics2D(app, native, new Image(app.world, image, native));
      }),
  };
}
