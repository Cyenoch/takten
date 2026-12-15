import { defineRawResource, type RawResourceDef, type World } from "@takten/ecs";

const HEADER_WORDS = 2;
const WORDS_PER_SLOT = 4;

/** One `still` value that is no time: the body slept at the end of the step. */
export const ASLEEP = -1;

/**
 * What each entity slot looked like at the end of the previous step, kept in the Arena so that a rollback restores it.
 * Comparing with it tells which colliders changed since.
 */
export class SlotState {
  /** Hash of the settings that act on every body. */
  readonly settings: Uint32Array;
  /** The entity, if it had a collider or a body; else 0. */
  readonly id: Uint32Array;
  /** Fingerprint of its collider; 0 if it belongs to an awake dynamic body, which is always looked at. */
  readonly print: Uint32Array;
  /** Seconds a dynamic body has been at rest, or `ASLEEP`. */
  readonly still: Float32Array;
  /** Of a sleeping body: fingerprint of all its joints. */
  readonly joints: Uint32Array;

  static define(maxEntities: number): RawResourceDef {
    const words = HEADER_WORDS + (maxEntities + 1) * WORDS_PER_SLOT;
    return defineRawResource("Physics2DSlots", words * 4);
  }

  constructor(world: World, def: RawResourceDef) {
    const { buffer, byteOffset } = world.rawResource(def);
    const n = world.maxEntities + 1;
    const at = (column: number) => byteOffset + (HEADER_WORDS + column * n) * 4;
    this.settings = new Uint32Array(buffer, byteOffset, 1);
    this.id = new Uint32Array(buffer, at(0), n);
    this.print = new Uint32Array(buffer, at(1), n);
    this.still = new Float32Array(buffer, at(2), n);
    this.joints = new Uint32Array(buffer, at(3), n);
  }
}
