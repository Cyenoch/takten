import { NULL_ENTITY, defineEvent, type EntityId } from "@takten/ecs";

/*
 * Emitted in the `physics` phase, once per pair of colliders. Systems read them later in the same step with
 * `world.events.peek(ContactBegin2D, (ev) => ...)`; presentation uses `app.onceEvent`. The objects are reused: copy
 * what you keep.
 */

export interface ContactEvent2D {
  /** The colliders, lower slot first. After a destroy, the entities of an end event may no longer be alive. */
  a: EntityId;
  b: EntityId;
  /** Of static ground, whose owner is the entity; 0 for colliders. Each tag of an owner has events of its own. */
  tagA: number;
  tagB: number;
  /** The bodies they belong to, see `bodyOf`. */
  bodyA: EntityId;
  bodyB: EntityId;
  /** Unit normal from `a` to `b`. */
  nx: number;
  ny: number;
  /** World position of the deepest contact point. */
  x: number;
  y: number;
}

export interface SensorEvent2D {
  sensor: EntityId;
  other: EntityId;
  /** As in `ContactEvent2D`. */
  sensorTag: number;
  otherTag: number;
  sensorBody: EntityId;
  otherBody: EntityId;
  /** Unit normal from the sensor to the other collider. */
  nx: number;
  ny: number;
  x: number;
  y: number;
}

const contact = (): ContactEvent2D => ({
  a: NULL_ENTITY,
  b: NULL_ENTITY,
  tagA: 0,
  tagB: 0,
  bodyA: NULL_ENTITY,
  bodyB: NULL_ENTITY,
  nx: 0,
  ny: 0,
  x: 0,
  y: 0,
});
const resetContact = (ev: ContactEvent2D): void => {
  Object.assign(ev, contact());
};
const sensor = (): SensorEvent2D => ({
  sensor: NULL_ENTITY,
  other: NULL_ENTITY,
  sensorTag: 0,
  otherTag: 0,
  sensorBody: NULL_ENTITY,
  otherBody: NULL_ENTITY,
  nx: 0,
  ny: 0,
  x: 0,
  y: 0,
});
const resetSensor = (ev: SensorEvent2D): void => {
  Object.assign(ev, sensor());
};

/** Two solid colliders started touching; at least one belongs to a dynamic body. */
export const ContactBegin2D = defineEvent("ContactBegin2D", contact, resetContact);
/** They separated, or one was destroyed. Normal and point are the last ones known. */
export const ContactEnd2D = defineEvent("ContactEnd2D", contact, resetContact);
export const SensorEnter2D = defineEvent("SensorEnter2D", sensor, resetSensor);
/** The overlap ended, or one of the two was destroyed. Normal and point are the last ones known. */
export const SensorExit2D = defineEvent("SensorExit2D", sensor, resetSensor);

export interface JointBreakEvent2D {
  /** Destroyed together with this event. */
  joint: EntityId;
  a: EntityId;
  /** `NULL_ENTITY` for a joint with the world. */
  b: EntityId;
  /** What it had to hold. */
  force: number;
  torque: number;
  /** World position of the joint. */
  x: number;
  y: number;
}

const jointBreak = (): JointBreakEvent2D => ({
  joint: NULL_ENTITY,
  a: NULL_ENTITY,
  b: NULL_ENTITY,
  force: 0,
  torque: 0,
  x: 0,
  y: 0,
});

/** A joint had to hold more than its `breakForce` or `breakTorque`. */
export const JointBreak2D = defineEvent("JointBreak2D", jointBreak, (ev) => {
  Object.assign(ev, jointBreak());
});
