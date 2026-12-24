import { defineRawResource, defineRuntimeResource, type World } from "@takten/ecs";

import type { Native } from "./native";

/**
 * The whole state of the simulated world, in the Arena: rollback, save games, late joining and the state hash work with
 * it like with any other state. The WASM instance is only where it is computed.
 */
export class Image {
  static define(capacity: number) {
    return {
      bytes: defineRawResource("Box2DImage", capacity, { resizable: true }),
      /** Whether the Arena was replaced since the instance last had its state. */
      restored: defineRuntimeResource("Box2DRestored", {
        create: () => ({ yes: false }),
        onRestore: (restored) => {
          restored.yes = true;
        },
      }),
    };
  }

  private readonly restored: { yes: boolean };
  /** Incremented whenever `loadIfRestored()` replaces the WASM instance state. */
  loadCount = 0;

  constructor(
    private readonly world: World,
    private readonly def: ReturnType<typeof Image.define>,
    private readonly native: Native,
  ) {
    this.restored = world.getResource(def.restored);
  }

  get size(): number {
    return this.world.readRawResource(this.def.bytes).length;
  }

  /** After every step, before its results get into the components: it can fail. */
  save(): void {
    const { native, world } = this;
    const { bytes } = this.def;
    const size = native.call.save();
    if (size <= 0) {
      throw new Error("[physics2d-box2d] failed to save the state of physics");
    }
    if (size > bytes.maxByteLength) {
      throw new Error(
        `[physics2d-box2d] the state of physics has ${size} bytes; raise imageBytes of box2dPhysics2d, which is ${bytes.maxByteLength}`,
      );
    }
    const at = native.call.image_ptr(0);
    if (at === 0) {
      throw new Error("[physics2d-box2d] missing buffer for saved physics state");
    }
    world.resizeRawResource(bytes, size).set(native.bytes.subarray(at, at + size));
  }

  /** Throws away what the instance did since the last `save`. */
  discard(): void {
    this.restored.yes = true;
  }

  /** Before everything that reads or changes the instance. */
  loadIfRestored(): void {
    const { native, restored } = this;
    if (!restored.yes) return;
    restored.yes = false;
    this.loadCount++;
    const bytes = this.world.readRawResource(this.def.bytes);
    if (bytes.length === 0) {
      native.call.reset_world();
      return;
    }
    const at = native.call.image_ptr(bytes.length);
    if (at === 0) {
      throw new Error("[physics2d-box2d] failed to allocate buffer for physics state");
    }
    native.bytes.set(bytes, at);
    if (native.call.load() === 0) {
      throw new Error("[physics2d-box2d] the state of physics comes from another version of Box2D");
    }
  }
}
