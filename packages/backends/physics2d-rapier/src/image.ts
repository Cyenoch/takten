import { defineRawResource, defineRuntimeResource, type World } from "@takten/ecs";

/** The lengths of the three parts. */
const HEADER_BYTES = 12;

const lengthsIn = (bytes: Uint8Array) => new Uint32Array(bytes.buffer, bytes.byteOffset, 3);

/**
 * The whole state of the simulated world, in the Arena. First what Rapier wrote, then which static ground is in it, then
 * which sensors overlap static ground. Before the first step it has no bytes.
 */
export class Image {
  static define(capacity: number) {
    return {
      bytes: defineRawResource("RapierImage", HEADER_BYTES + capacity, { resizable: true }),
      restored: defineRuntimeResource("RapierRestored", {
        create: () => ({ yes: false }),
        onRestore: (restored) => {
          restored.yes = true;
        },
      }),
    };
  }

  readonly restored: { yes: boolean };

  constructor(
    private readonly arena: World,
    private readonly def: ReturnType<typeof Image.define>,
  ) {
    this.restored = arena.getResource(def.restored);
  }

  get size(): number {
    return Math.max(0, this.arena.readRawResource(this.def.bytes).length - HEADER_BYTES);
  }

  get world(): Uint8Array {
    return this.part(0);
  }

  get ground(): Uint8Array {
    return this.part(1);
  }

  get overlaps(): Uint8Array {
    return this.part(2);
  }

  write(world: Uint8Array, ground: Uint8Array, overlaps: Uint8Array): void {
    const size = world.length + ground.length + overlaps.length;
    const capacity = this.def.bytes.maxByteLength - HEADER_BYTES;
    if (size > capacity) {
      throw new Error(
        `[physics2d-rapier] the state of physics has ${size} bytes, more than imageBytes: ${capacity}`,
      );
    }
    const bytes = this.arena.resizeRawResource(this.def.bytes, HEADER_BYTES + size);
    let at = HEADER_BYTES;
    [world, ground, overlaps].forEach((part, i) => {
      lengthsIn(bytes)[i] = part.length;
      bytes.set(part, at);
      at += part.length;
    });
  }

  private part(index: number): Uint8Array {
    const bytes = this.arena.readRawResource(this.def.bytes);
    if (bytes.length === 0) return bytes;
    const lengths = lengthsIn(bytes);
    const from = HEADER_BYTES + lengths.subarray(0, index).reduce((sum, length) => sum + length, 0);
    return bytes.subarray(from, from + lengths[index]!);
  }
}
