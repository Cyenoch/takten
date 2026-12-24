import {
  defineRawResource,
  entitySlot,
  type EntityId,
  type RawResourceDef,
  type World,
} from "@takten/ecs";

/** The pair touches: a begin or enter event was sent. */
export const TOUCHING = 1;
/** The pair goes through each other until it separates: a one-way platform entered from the wrong side. */
export const PASSING = 2;
export const SENSOR_A = 4;
export const SENSOR_B = 8;
/** The sensor is an area. */
export const AREA = 16;

export const contactKey = (slotA: number, partA: number, slotB: number, partB: number): number =>
  (slotA * 16 + partA) * 0x100000 + slotB * 16 + partB;

const WORDS_PER_CONTACT = 14;

/**
 * The contacts of the previous step, kept in the Arena so that a rollback restores them: the solver's impulses (warm
 * starting) and which pairs were already reported. Sorted by slot and part of `a`, then of `b`; rows past `count` are zero.
 */
export class ContactCache {
  readonly capacity: number;
  readonly a: Uint32Array;
  readonly b: Uint32Array;
  readonly bodyA: Uint32Array;
  readonly bodyB: Uint32Array;
  readonly flags: Uint32Array;
  /** Number of points in bits 0-7, their ids in bits 8-15 and 16-23, the parts of `a` and `b` in 24-27 and 28-31. */
  readonly points: Uint32Array;
  /** Two per contact. */
  readonly normalImpulse: Float32Array;
  readonly tangentImpulse: Float32Array;
  readonly nx: Float32Array;
  readonly ny: Float32Array;
  readonly x: Float32Array;
  readonly y: Float32Array;
  private readonly bytes: Uint8Array;
  private readonly header: Uint32Array;

  static define(capacity: number): RawResourceDef {
    return defineRawResource("Physics2DContacts", 8 + capacity * WORDS_PER_CONTACT * 4);
  }

  constructor(
    private readonly world: World,
    def: RawResourceDef,
  ) {
    const bytes = world.rawResource(def);
    this.bytes = bytes;
    this.capacity = (bytes.byteLength - 8) / (WORDS_PER_CONTACT * 4);
    const n = this.capacity;
    let at = bytes.byteOffset + 8;
    const column = <T>(
      make: new (b: ArrayBufferLike, at: number, n: number) => T,
      rows: number,
    ): T => {
      const view = new make(bytes.buffer, at, rows);
      at += rows * 4;
      return view;
    };
    this.header = new Uint32Array(bytes.buffer, bytes.byteOffset, 1);
    this.a = column(Uint32Array, n);
    this.b = column(Uint32Array, n);
    this.bodyA = column(Uint32Array, n);
    this.bodyB = column(Uint32Array, n);
    this.flags = column(Uint32Array, n);
    this.points = column(Uint32Array, n);
    this.normalImpulse = column(Float32Array, n * 2);
    this.tangentImpulse = column(Float32Array, n * 2);
    this.nx = column(Float32Array, n);
    this.ny = column(Float32Array, n);
    this.x = column(Float32Array, n);
    this.y = column(Float32Array, n);
  }

  get count(): number {
    return this.header[0]!;
  }

  /** Where row `i` belongs in the order of the rows. */
  key(i: number): number {
    const points = this.points[i]!;
    return contactKey(
      entitySlot(this.entityA(i)),
      (points >>> 24) & 15,
      entitySlot(this.entityB(i)),
      points >>> 28,
    );
  }

  entityA(i: number): EntityId {
    return this.a[i] as EntityId;
  }

  entityB(i: number): EntityId {
    return this.b[i] as EntityId;
  }

  /** Sets the number of rows; the caller then writes all of them. Zeroing keeps stale rows out of the state hash. */
  reset(count: number): void {
    this.world.markMutated();
    this.bytes.fill(0);
    this.header[0] = count;
  }
}
