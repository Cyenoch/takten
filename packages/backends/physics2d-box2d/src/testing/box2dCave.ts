import { Box2DPhysics2D } from "../device";
import { Image } from "../image";
import { Native } from "../native";
import type { CaveBackend, CaveWorld } from "./caveGame";

export interface Box2DCaveWorld extends CaveWorld {
  readonly native: Native;
  readonly image: Image;
}

export interface Box2DCaveOptions {
  /** A new instance for each game. Mini games get instances from the platform and never see a module. */
  readonly instantiate: () => WebAssembly.Instance;
  readonly imageBytes: number;
}

export function box2dCave({
  instantiate,
  imageBytes,
}: Box2DCaveOptions): CaveBackend<Box2DCaveWorld> {
  const imageDef = Image.define(imageBytes);
  return {
    staticGround: true,
    register: (b) => void b.resource(imageDef.bytes, imageDef.restored),
    create(app) {
      const native = new Native(instantiate(), app.world.maxEntities + 1);
      const image = new Image(app.world, imageDef, native);
      return {
        native,
        image,
        device: new Box2DPhysics2D(app, native, image),
        reload() {
          image.loadIfRestored();
          image.save();
        },
        stateBytes: () => image.size,
        memoryBytes: () => native.bytes.length,
        counts() {
          native.call.statistics();
          const [
            awake,
            bodies,
            shapes,
            copiesMade,
            copiesRemoved,
            outside,
            contacts,
            joints,
            repeated,
          ] = native.ioWords;
          return {
            awake: awake!,
            bodies: bodies!,
            joints: joints!,
            shapes: shapes!,
            copiesMade: copiesMade!,
            copiesRemoved: copiesRemoved!,
            outside: outside!,
            contacts: contacts!,
            repeated: repeated!,
          };
        },
      };
    },
  };
}
