import type { CaveBackend, CaveWorld } from "../../../physics2d-box2d/src/testing/caveGame";
import { RapierPhysics2D } from "../device";
import { Image } from "../image";
import type { Rapier } from "../rapier";
import { defineSlots, slotsOf } from "../slots";

export interface RapierCaveOptions {
  readonly rapier: Rapier;
  readonly imageBytes: number;
  /** That of the game. */
  readonly maxEntities?: number;
}

export function rapierCave({
  rapier,
  imageBytes,
  maxEntities = 1024,
}: RapierCaveOptions): CaveBackend {
  const imageDef = Image.define(imageBytes);
  const slotsDef = defineSlots(maxEntities);
  return {
    staticGround: true,
    register: (b) => void b.resource(imageDef.bytes, imageDef.restored, slotsDef),
    create(app) {
      const image = new Image(app.world, imageDef);
      const slots = slotsOf(app.world.rawResource(slotsDef));
      const device = new RapierPhysics2D(app, rapier, image, slots);
      const { simulation } = device;
      return {
        device,
        reload() {
          simulation.loadIfRestored();
          simulation.save();
        },
        stateBytes: () => image.size,
        memoryBytes: () => rapier.memory.buffer.byteLength,
        counts: () => simulation.counts(),
      };
    },
  } satisfies CaveBackend<CaveWorld>;
}
