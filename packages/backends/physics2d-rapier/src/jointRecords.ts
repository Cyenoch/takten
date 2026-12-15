import type { Rapier, Raw } from "./rapier";

/*
 * The JavaScript API of Rapier cannot tell what a joint has to hold, and cannot make a joint with any set of free axes,
 * although Rapier itself can. Both are in places that do not move, because the version of Rapier is fixed. Each place is
 * checked when it is used, so another version would fail at once and not give wrong numbers.
 */

/** Bytes of one joint in the serialized world, and from the start of the last one to the end of the world. */
const STRIDE = 246;
const LAST_FROM_END = 396;
/** In a joint: per axis (x, y, angle) the impulse of its limit and its motor, of what is locked, and the handle. */
const LIMIT = 36;
const LIMIT_STRIDE = 12;
const MOTOR = 84;
const MOTOR_STRIDE = 28;
const LOCKED = 177;
const HANDLE = 189;

export interface JointLoad {
  /** Newton-seconds (and their moment) of the last substep. */
  readonly linear: number;
  readonly angular: number;
}

/** Visits what each joint had to hold in the last substep. `world` is what `EngineWorld.saveJoints` wrote. */
export function eachJointLoad(
  world: Uint8Array,
  count: number,
  visit: (handle: number, load: JointLoad) => void,
): void {
  const view = new DataView(world.buffer, world.byteOffset, world.byteLength);
  const impulse = (at: number, axis: number) => {
    const limit = view.getFloat32(at + LIMIT + axis * LIMIT_STRIDE, true);
    const motor = view.getFloat32(at + MOTOR + axis * MOTOR_STRIDE, true);
    return limit + motor + view.getFloat32(at + LOCKED + axis * 4, true);
  };
  for (let k = 0; k < count; k++) {
    const at = world.length - LAST_FROM_END - k * STRIDE;
    const [x, y] = [impulse(at, 0), impulse(at, 1)];
    visit(view.getFloat64(at + HANDLE, true), {
      linear: Math.sqrt(x * x + y * y),
      angular: Math.abs(impulse(at, 2)),
    });
  }
}

type GenericJoint = Raw<"RawGenericJoint">;

/** Bits of the axes that a joint locks. */
export const Axes = { X: 1, Y: 2, Angle: 4 } as const;

const places = new WeakMap<Rapier, number>();

/** Where a joint in the memory of the instance has its locked axes: the one byte that fits four kinds of joint. */
function placeOfLocks(rapier: Rapier): number {
  const known = places.get(rapier);
  if (known !== undefined) return known;
  const { RawGenericJoint, RawRotation, RawVector } = rapier.raw;
  const zero = RawVector.zero();
  const right = new RawVector(1, 0);
  const turn = RawRotation.identity();
  const samples = [
    { joint: RawGenericJoint.fixed(zero, turn, zero, turn), locked: Axes.X | Axes.Y | Axes.Angle },
    { joint: RawGenericJoint.revolute(zero, zero)!, locked: Axes.X | Axes.Y },
    {
      joint: RawGenericJoint.prismatic(zero, zero, right, false, 0, 0)!,
      locked: Axes.Y | Axes.Angle,
    },
    { joint: RawGenericJoint.rope(1, zero, zero), locked: 0 },
  ];
  const size = 256;
  const bytes = samples.map(
    ({ joint }) => new Uint8Array(rapier.memory.buffer, addressOf(joint), size),
  );
  const found: number[] = [];
  for (let i = 0; i < size; i++) {
    if (samples.every(({ locked }, k) => bytes[k]![i] === locked)) found.push(i);
  }
  for (const temporary of [zero, right, turn, ...samples.map(({ joint }) => joint)])
    temporary.free();
  if (found.length !== 1) {
    throw new Error(
      `[physics2d-rapier] this version of Rapier is unknown: ${found.length} places for locked axes`,
    );
  }
  places.set(rapier, found[0]!);
  return found[0]!;
}

const addressOf = (joint: GenericJoint): number =>
  (joint as unknown as { readonly __wbg_ptr: number }).__wbg_ptr;

/** A joint that keeps the bodies from moving along `locked`, and lets them move along all other axes. */
export function genericJoint(rapier: Rapier, locked: number): GenericJoint {
  const { RawGenericJoint, RawRotation, RawVector } = rapier.raw;
  const at = placeOfLocks(rapier);
  const zero = RawVector.zero();
  const turn = RawRotation.identity();
  const joint = RawGenericJoint.fixed(zero, turn, zero, turn);
  zero.free();
  turn.free();
  new Uint8Array(rapier.memory.buffer)[addressOf(joint) + at] = locked;
  return joint;
}
