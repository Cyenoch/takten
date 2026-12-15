import type { EntityId, World } from "@takten/ecs";
import { ContactBegin2D, ContactEnd2D, SensorEnter2D, SensorExit2D } from "@takten/physics2d";

import { SENSOR_A, SENSOR_B, TOUCHING, type ContactCache } from "./contactCache";
import type { Contacts } from "./contacts";

/** What both the cache and the running step know about a contact. */
interface Rows {
  readonly a: Uint32Array;
  readonly b: Uint32Array;
  readonly bodyA: Uint32Array;
  readonly bodyB: Uint32Array;
  readonly flags: ArrayLike<number>;
  readonly nx: ArrayLike<number>;
  readonly ny: ArrayLike<number>;
  readonly x: ArrayLike<number>;
  readonly y: ArrayLike<number>;
}

const KIND = TOUCHING | SENSOR_A | SENSOR_B;

/** Whether `row` of `rows` touches, and is of the same two colliders and the same kind as touching row `as` of `of`. */
function isSame(rows: Rows, row: number, of: Rows, as: number): boolean {
  return (
    rows.a[row] === of.a[as] &&
    rows.b[row] === of.b[as] &&
    (rows.flags[row]! & KIND) === (of.flags[as]! & KIND)
  );
}

/** Whether one of the first `count` rows is the same contact as touching row `as` of `of`. */
function touches(rows: Rows, count: number, of: Rows, as: number): boolean {
  for (let k = 0; k < count; k++) if (isSame(rows, k, of, as)) return true;
  return false;
}

/**
 * Compares the contacts of this step with those of the previous one. A collider touching several edges of a chain, or
 * going from one to the next, is in one contact with it.
 */
export function emitContactEvents(world: World, contacts: Contacts, cache: ContactCache): void {
  const { ended } = contacts;
  for (let k = 0; k < ended.length; k++) {
    const row = ended[k]!;
    if ((cache.flags[row]! & TOUCHING) === 0) continue;
    if (cache.points[row]! >>> 24 !== 0) {
      const again = ended.slice(0, k).some((r) => isSame(cache, r, cache, row));
      if (again || touches(contacts, contacts.count, cache, row)) continue;
    }
    emit(world, false, cache, row);
  }
  for (let row = 0; row < contacts.count; row++) {
    if ((contacts.flags[row]! & TOUCHING) === 0 || (contacts.before[row]! & TOUCHING) !== 0) {
      continue;
    }
    if (
      contacts.parts[row] !== 0 &&
      (touches(contacts, row, contacts, row) || touches(cache, cache.count, contacts, row))
    ) {
      continue;
    }
    emit(world, true, contacts, row);
  }
}

function emit(world: World, begun: boolean, rows: Rows, row: number): void {
  const flags = rows.flags[row]!;
  const a = rows.a[row] as EntityId;
  const b = rows.b[row] as EntityId;
  const bodyA = rows.bodyA[row] as EntityId;
  const bodyB = rows.bodyB[row] as EntityId;
  if ((flags & (SENSOR_A | SENSOR_B)) === 0) {
    const ev = world.events.alloc(begun ? ContactBegin2D : ContactEnd2D);
    ev.a = a;
    ev.b = b;
    ev.bodyA = bodyA;
    ev.bodyB = bodyB;
    ev.nx = rows.nx[row]!;
    ev.ny = rows.ny[row]!;
    ev.x = rows.x[row]!;
    ev.y = rows.y[row]!;
    return;
  }
  const sensorIsA = (flags & SENSOR_A) !== 0;
  const ev = world.events.alloc(begun ? SensorEnter2D : SensorExit2D);
  ev.sensor = sensorIsA ? a : b;
  ev.other = sensorIsA ? b : a;
  ev.sensorBody = sensorIsA ? bodyA : bodyB;
  ev.otherBody = sensorIsA ? bodyB : bodyA;
  ev.nx = sensorIsA ? rows.nx[row]! : -rows.nx[row]!;
  ev.ny = sensorIsA ? rows.ny[row]! : -rows.ny[row]!;
  ev.x = rows.x[row]!;
  ev.y = rows.y[row]!;
}
