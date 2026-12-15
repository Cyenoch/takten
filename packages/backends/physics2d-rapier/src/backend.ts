import type { RawResourceDef } from "@takten/ecs";
import { DEFAULT_MAX_ENTITIES, type AppOptions } from "@takten/core";
import type { Physics2DBackend } from "@takten/physics2d";

import { RapierPhysics2D } from "./device";
import { Image } from "./image";
import { makeSyncRapierBackend } from "./layer";
import type { Rapier } from "./rapier";
import { defineSlots, slotsOf } from "./slots";

export interface RapierPhysics2DOptions {
  /** Room in the Arena for the simulated world; a larger one throws. About 2 KB per body in a pile. Default: 1,000,000. */
  readonly imageBytes?: number;
}

/** One backend can serve several apps, and one instance several backends. */
export function backendOf(
  rapier: Rapier,
  { imageBytes = 1_000_000 }: RapierPhysics2DOptions = {},
): Physics2DBackend {
  const image = Image.define(imageBytes);
  const defined = new Map<number, RawResourceDef>();
  const slotsFor = ({ maxEntities = DEFAULT_MAX_ENTITIES }: AppOptions): RawResourceDef => {
    const def = defined.get(maxEntities) ?? defineSlots(maxEntities);
    defined.set(maxEntities, def);
    return def;
  };
  return makeSyncRapierBackend(
    (b) => void b.resource(image.bytes, image.restored, slotsFor(b.options)),
    (app) =>
      new RapierPhysics2D(
        app,
        rapier,
        new Image(app.world, image),
        slotsOf(app.world.rawResource(slotsFor(app.options))),
      ),
  );
}
