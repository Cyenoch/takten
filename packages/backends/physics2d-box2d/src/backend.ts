import type { App } from "@takten/core";
import type { Physics2DBackend } from "@takten/physics2d";

import { Box2DPhysics2D } from "./device";
import { Image } from "./image";
import { defaultBox2dBytes, makeSyncBox2dBackend } from "./layer";
import { Native } from "./native";

/** `instance`: a new one of `box2d.wasm`, made with `IMPORTS`. */
export function backendOn(instance: WebAssembly.Instance, imageBytes?: number): Physics2DBackend {
  let image: ReturnType<typeof Image.define>;
  let isTaken = false;
  return makeSyncBox2dBackend(
    (b) => {
      image = Image.define(imageBytes ?? defaultBox2dBytes(b.options.maxEntities));
      b.resource(image.bytes, image.restored);
    },
    (app: App) => {
      if (isTaken) throw new Error("[physics2d-box2d] each App needs a box2dPhysics2d of its own");
      isTaken = true;
      const native = new Native(instance, app.world.maxEntities + 1);
      return new Box2DPhysics2D(app, native, new Image(app.world, image, native));
    },
  );
}
