import { defineRawResource } from "@takten/ecs";

/** Which handles of a slot are in use. */
export const Has = {
  Body: 1,
  Collider: 2,
  /** The solid shape of a static collider whose `collider` is only its outline, for sensors. */
  Twin: 4,
  /** The sides of a moving surface that do not move. */
  Still: 8,
  /** The kinematic body that gives a moving surface its velocity. */
  Belt: 16,
  Joint: 32,
  /** A motor beside a spring on the same axis. */
  Motor: 64,
} as const;

export const POSE = 6;

const F64 = ["body", "collider", "twin", "still", "belt", "joint", "motor"] as const;
const U32 = [
  "has",
  "bodyEntity",
  /** `BodyType`, when `Has.Body` is set. */
  "bodyType",
  "bodyPrint",
  "asleep",
  /** Over the areas a body is in. */
  "areas",
  "colliderEntity",
  /** The body of the collider, or the collider itself. */
  "owner",
  "colliderPrint",
  /** Of what a static collider is in the simulated world, 0 if it is not there. */
  "form",
  "jointEntity",
  "jointPrint",
  /** Of the parts that cannot be changed in an existing joint. */
  "jointShape",
  /** Slots of the bodies of a joint, 0 for the world. */
  "jointA",
  "jointB",
] as const;
const F32 = [
  /** How far the farthest point of a body is from its origin, and of a collider from that of its body. */
  "radius",
  "partRadius",
  /** Half the width of a collider of a body where it is thinnest. */
  "thickness",
  /** Seconds that a body has been at rest. */
  "rest",
  /** How deep a collider is in the one-way colliders that hold it. */
  "sunk",
] as const;

/** Of the settings that wake all bodies when they change. */
const HEADER_BYTES = 16;
const SLOT_BYTES = F64.length * 8 + (U32.length + F32.length + POSE) * 4;

type Columns = Readonly<
  Record<(typeof F64)[number], Float64Array> &
    Record<(typeof U32)[number], Uint32Array> &
    Record<(typeof F32)[number], Float32Array>
>;

/**
 * What the backend knows about each entity slot: handles, and what they were made from. `pose` is position, rotation and
 * velocity of a body as the components had them after the last step. Slot 0 has the body that stands for the world.
 */
export interface Slots extends Columns {
  readonly count: number;
  readonly pose: Float32Array;
  readonly gravity: Float64Array;
  readonly bytes: Uint8Array;
}

export const defineSlots = (maxEntities: number) =>
  defineRawResource("RapierSlots", HEADER_BYTES + (maxEntities + 1) * SLOT_BYTES);

export function slotsOf(bytes: Uint8Array): Slots {
  const count = (bytes.length - HEADER_BYTES) / SLOT_BYTES;
  const { buffer } = bytes;
  let at = bytes.byteOffset + HEADER_BYTES;
  const columns: Record<string, Float64Array | Uint32Array | Float32Array> = {};
  const take = (
    names: readonly string[],
    View: Float64ArrayConstructor | Uint32ArrayConstructor | Float32ArrayConstructor,
  ) => {
    for (const name of names) {
      columns[name] = new View(buffer as ArrayBuffer, at, count);
      at += count * View.BYTES_PER_ELEMENT;
    }
  };
  take(F64, Float64Array);
  take(U32, Uint32Array);
  take(F32, Float32Array);
  return {
    ...(columns as Columns),
    count,
    pose: new Float32Array(buffer, at, count * POSE),
    gravity: new Float64Array(buffer, bytes.byteOffset, 2),
    bytes,
  };
}
