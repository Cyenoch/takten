import {
  NULL_ENTITY,
  bool,
  defineBinaryResource,
  defineComponent,
  defineEvent,
  defineRelation,
  eid,
  f64,
  i32,
  u16,
  u32,
  u8,
} from "@takten/ecs";

/** `Tween.output` of a tween that only waits. */
export const NO_OUTPUT = 0xffff;

/** How values between `from` and `to` are mixed. */
export const MIX_NUMBER = 0;
/** Packed colours: each of the four bytes on its own. */
export const MIX_COLOR = 1;
/** Angles in radians, the shorter way round. */
export const MIX_ANGLE = 2;

/** Numbers the timelines in the order they are created. @internal */
export const TweenOrder = defineBinaryResource("TweenOrder", { next: u32(0) });

/**
 * One timeline on an entity of its own: a field, a tween action or a pause. Created by the functions in `api.ts`.
 * Times are in steps. At speed 1 they are whole numbers, so a tween never drifts and ends on an exact step.
 */
export const Tween = defineComponent(
  "Tween",
  {
    target: eid(),
    /** Index into the app's tween outputs (fields, then actions), or `NO_OUTPUT`. */
    output: u16(NO_OUTPUT),
    /** Index into the app's easing/curve table (`easeFns` + registered custom easings/curves). */
    ease: u16(0),
    /** `MIX_NUMBER`, `MIX_COLOR` or `MIX_ANGLE`. */
    mix: u8(MIX_NUMBER),
    yoyo: bool(false),
    /** When it starts moving, it cancels the tweens of older timelines on the same field. */
    replaces: bool(false),
    /** From `TweenOrder`. */
    order: u32(0),
    paused: bool(false),
    /** `from` is read from the target each time the tween starts moving. */
    fromCurrent: bool(false),
    /** `to` is `from + by`, worked out each time the tween starts moving. */
    relative: bool(false),
    /** It has started moving: `from` and `to` are set. */
    started: bool(false),
    /** It has ended and waits for its group to loop or end. */
    done: bool(false),
    /** True when driven by deterministic `springStep` instead of an easing curve. */
    isSpring: bool(false),
    from: f64(0),
    to: f64(0),
    by: f64(0),
    speed: f64(1),
    delay: u32(0),
    /** Steps per iteration. 0 for an action call or auto-settling spring. */
    duration: u32(0),
    /** Extra iterations after the first; -1 repeats forever. */
    repeat: i32(0),
    /** Steps played, starting at `-delay`. */
    elapsed: f64(0),
    /** Spring stiffness in Hz (when `isSpring` is true). */
    frequency: f64(0),
    /** Spring damping ratio (when `isSpring` is true). */
    damping: f64(0),
    /** Current spring value stored in the Arena for rollback determinism. */
    springValue: f64(0),
    /** Current spring velocity (units/sec) stored in the Arena for rollback determinism. */
    springVelocity: f64(0),
    /** Place in its group when the group was created; a staggered group starts it by this. */
    slot: u32(0),
    /** Initial spring velocity (units/sec) used on start and `restartTween`. */
    initialVelocity: f64(0),
    /** Spring settlement threshold in target units. */
    precision: f64(0.001),
  },
  { storage: "sparse", capacity: 256 },
);

export const SEQUENCE = 0;
export const PARALLEL = 1;

/** Plays its `TweenIn` members one after another (`SEQUENCE`) or together (`PARALLEL`). */
export const TweenGroup = defineComponent(
  "TweenGroup",
  {
    mode: u8(SEQUENCE),
    /** From `TweenOrder`. */
    order: u32(0),
    paused: bool(false),
    done: bool(false),
    /** The group is cancelled when this entity dies; null for none. */
    owner: eid(),
    speed: f64(1),
    /** Extra rounds after the first; -1 repeats forever. */
    repeat: i32(0),
    /** Rounds completed. */
    round: u32(0),
    /** Steps to wait before the first round. */
    delay: u32(0),
    /** Steps of `delay` still to wait, in the group's own time. */
    wait: f64(0),
    /** Place in its own group when that group was created; a staggered group starts it by this. */
    slot: u32(0),
    /** `PARALLEL` only: steps between the starts of one member and the next. */
    stagger: u32(0),
    /** Steps of the current round played, in the group's own time; kept while `stagger` is set. */
    elapsed: f64(0),
  },
  { storage: "sparse", capacity: 64 },
);

/** Member tween or group → its group. Destroying a group cancels everything in it. */
export const TweenIn = defineRelation("TweenIn", { acyclic: true, onDeleteTarget: "cascade" });

/** Tween → its target, group → its owner: they are cancelled with it, also while they are paused or not reached yet. */
export const TweenOf = defineRelation("TweenOf", { onDeleteTarget: "cascade" });

/**
 * A tween or group ran to its end; not sent for cancelled ones. Members of a looping group send it every round.
 * `target` is null for groups. Tween events are sent in `update` and gone at the end of the step: systems `peek`
 * them after `tween.advance`, presentation uses `app.onceEvent`.
 */
export const TweenFinished = defineEvent(
  "TweenFinished",
  () => ({ tween: NULL_ENTITY, target: NULL_ENTITY }),
  (ev) => {
    ev.tween = NULL_ENTITY;
    ev.target = NULL_ENTITY;
  },
);

/** A repeating tween or group completed a round and goes on. `round` counts from 1. */
export const TweenLooped = defineEvent(
  "TweenLooped",
  () => ({ tween: NULL_ENTITY, round: 0 }),
  (ev) => {
    ev.tween = NULL_ENTITY;
    ev.round = 0;
  },
);
