import {
  NULL_ENTITY,
  isNullEntity,
  type AnyDataComponentDef,
  type ComponentInit,
  type ComponentSchema,
  type EntityId,
  type World,
} from "@takten/ecs";
import type { App } from "@takten/core";

import {
  MIX_ANGLE,
  MIX_COLOR,
  MIX_NUMBER,
  PARALLEL,
  SEQUENCE,
  Tween,
  TweenGroup,
  TweenIn,
  TweenOf,
  TweenOrder,
} from "./components";
import { type EaseName } from "./easing";
import type { NumericKeys, TweenAction } from "./outputs";
import { Tweens } from "./player";
import {
  DEFAULT_SPRING_PRECISION,
  validateSpringOptions,
  validateSpringPrecision,
  type SpringOptions,
} from "./spring";

export type TweenEaseOption = EaseName | (string & {});

export interface TweenTimingBase {
  /** Seconds to wait before the first iteration. */
  readonly delay?: number;
  /** Extra iterations after the first; -1 repeats forever. */
  readonly repeat?: number;
  /** Every second iteration runs backwards. */
  readonly yoyo?: boolean;
  /** Playback speed; 2 is twice as fast, 0 stands still. */
  readonly speed?: number;
}

export type TweenTiming = TweenTimingBase &
  (
    | {
        /** Seconds per iteration, rounded to whole steps (at least one). */
        readonly duration: number;
        /** Built-in easing name or custom easing registered in `tweenPlugin({ easings })`. */
        readonly ease?: TweenEaseOption;
        /** Custom curve name registered in `tweenPlugin({ curves })`. */
        readonly curve?: string;
        readonly spring?: undefined;
        readonly velocity?: undefined;
        readonly precision?: undefined;
      }
    | {
        /** Deterministic spring parameters using `@takten/math`. */
        readonly spring: SpringOptions;
        /** Optional fixed duration in seconds; omit to settle automatically at rest. */
        readonly duration?: number;
        /** Initial velocity in units per second. Default: 0. */
        readonly velocity?: number;
        /** Settlement threshold in target units. Default: 0.001. */
        readonly precision?: number;
        readonly ease?: undefined;
        readonly curve?: undefined;
      }
  );

/** Where a tween ends: at `to`, or `by` away from where it starts. */
export type TweenEnd<T = number> =
  { readonly to: T; readonly by?: undefined } | { readonly by: T; readonly to?: undefined };

export interface TweenOverwrite {
  /**
   * What happens to tweens of older timelines on the same field when this one starts moving. `"replace"`, the default,
   * cancels them; their groups play on without them, and a group without members is cancelled as well. With `"keep"`
   * all of them go on, and the newest one that moves writes. A timeline is an outermost group, or a tween without one, and is as old as
   * that. Tweens of one timeline never cancel each other.
   */
  readonly overwrite?: "replace" | "keep";
}

export type TweenOptions = TweenTiming &
  TweenOverwrite & {
    /**
     * Defaults to the field's value when the tween starts moving, after its delay and earlier sequence members.
     * In a looping group it is read again every round, so a `by` adds up.
     */
    readonly from?: number;
  } & (
    | (TweenEnd & {
        /** The field is a packed colour: mix its four bytes separately. */
        readonly color?: boolean;
        readonly angle?: undefined;
      })
    | {
        readonly to: number;
        readonly by?: undefined;
        readonly color?: undefined;
        /** The field is an angle in radians: turn the shorter way. It still ends at exactly `to`. */
        readonly angle: boolean;
      }
  );

export interface TweenGroupOptions {
  /** Seconds to wait before the first round. */
  readonly delay?: number;
  /** Extra rounds after the first; -1 repeats forever. */
  readonly repeat?: number;
  /** Playback speed of everything in the group. */
  readonly speed?: number;
  /** Cancels the group when this entity dies. */
  readonly owner?: EntityId;
}

function toSteps(app: App, seconds: number, what: string): number {
  const steps = Math.round(seconds / app.stepDt);
  if (!(steps >= 0 && steps <= 0xffffffff)) {
    throw new Error(`[tween] ${what} must be a number of seconds >= 0, got ${seconds}`);
  }
  return steps;
}

function checkRepeat(repeat: number): number {
  if (!Number.isInteger(repeat) || repeat < -1 || repeat > 0x7fffffff) {
    throw new Error(`[tween] repeat must be an integer in [-1, 2147483647], got ${repeat}`);
  }
  return repeat;
}

function checkFinite(value: number, what: string): number {
  if (!Number.isFinite(value)) {
    throw new Error(`[tween] ${what} must be a finite number, got ${value}`);
  }
  return value;
}

function checkSpeed(speed: number): number {
  if (!(speed >= 0 && speed < Infinity)) {
    throw new Error(`[tween] speed must be a number >= 0, got ${speed}`);
  }
  return speed;
}

function timing(app: App, options: TweenTiming): Partial<ComponentInit<(typeof Tween)["schema"]>> {
  const delay = toSteps(app, options.delay ?? 0, "delay");
  const speed = checkSpeed(options.speed ?? 1);
  const repeat = checkRepeat(options.repeat ?? 0);
  const yoyo = options.yoyo ?? false;
  if (options.spring !== undefined) {
    if (options.ease !== undefined || options.curve !== undefined) {
      throw new Error("[tween] cannot specify spring together with ease or curve");
    }
    validateSpringOptions(options.spring);
    const initialVelocity = options.velocity ?? 0;
    if (!Number.isFinite(initialVelocity)) {
      throw new Error(`[tween] velocity must be a finite number, got ${initialVelocity}`);
    }
    const precision = validateSpringPrecision(options.precision ?? DEFAULT_SPRING_PRECISION);
    const hasDuration = options.duration !== undefined;
    if (!hasDuration && (repeat !== 0 || yoyo)) {
      throw new Error("[tween] auto-settling spring without duration cannot use repeat or yoyo");
    }
    return {
      ease: 0,
      isSpring: true,
      frequency: options.spring.frequency,
      damping: options.spring.damping,
      initialVelocity,
      springVelocity: initialVelocity,
      precision,
      yoyo,
      speed,
      delay,
      elapsed: -delay,
      duration: hasDuration ? Math.max(1, toSteps(app, options.duration!, "duration")) : 0,
      repeat,
    };
  }
  if (options.duration === undefined) {
    throw new Error("[tween] must specify duration or spring");
  }
  if (options.ease !== undefined && options.curve !== undefined) {
    throw new Error("[tween] cannot specify both ease and curve");
  }
  const { easings } = app.get(Tweens);
  const ease =
    options.curve !== undefined
      ? easings.resolveCurve(options.curve)
      : easings.resolveEase(options.ease ?? "linear");
  return {
    ease,
    isSpring: false,
    yoyo,
    speed,
    delay,
    elapsed: -delay,
    duration: Math.max(1, toSteps(app, options.duration, "duration")),
    repeat,
  };
}

function nextOrder(world: World): number {
  return world.resource(TweenOrder).next++;
}

function spawnTween(
  app: App,
  { target = NULL_ENTITY, ...init }: ComponentInit<(typeof Tween)["schema"]>,
): EntityId {
  const { world } = app;
  if (!isNullEntity(target) && !world.isAlive(target)) {
    throw new Error(`[tween] target entity ${target} is not alive`);
  }
  app.get(Tweens).assertCapacity(1, 0);
  const orderRes = world.resource(TweenOrder);
  const savedOrder = orderRes.next;
  const e = world.spawn();
  try {
    world.add(e, Tween, { ...init, target, order: nextOrder(world) });
    if (!isNullEntity(target)) world.relate(e, TweenOf, target);
    return e;
  } catch (error) {
    orderRes.next = savedOrder;
    if (world.isAlive(e)) world.destroyImmediate(e);
    throw error;
  }
}

/**
 * Tweens one number field of `target` and returns the tween's entity. It ends by itself; destroy the entity to
 * cancel it. It is also cancelled when `target` dies or loses the component, and by a newer tween on the same field
 * (see `overwrite`).
 */
export function tween<TSchema extends ComponentSchema>(
  app: App,
  target: EntityId,
  component: AnyDataComponentDef<TSchema>,
  field: NumericKeys<TSchema>,
  options: TweenOptions,
): EntityId {
  const output = app.get(Tweens).outputs.field(component, field);
  if (!app.world.has(target, component)) {
    throw new Error(`[tween] entity ${target} has no ${component.name} (tweening "${field}")`);
  }
  if (options.from !== undefined) checkFinite(options.from, "from");
  if (options.to !== undefined) checkFinite(options.to, "to");
  if (options.by !== undefined) checkFinite(options.by, "by");
  return spawnTween(app, {
    ...timing(app, options),
    target,
    output,
    mix: options.color ? MIX_COLOR : options.angle ? MIX_ANGLE : MIX_NUMBER,
    replaces: options.overwrite !== "keep",
    fromCurrent: options.from === undefined,
    from: options.from ?? 0,
    relative: options.by !== undefined,
    by: options.by ?? 0,
    to: options.to ?? 0,
  });
}

/** Tweens several fields of one component together; returns a parallel group. */
export function tweenFields<TSchema extends ComponentSchema>(
  app: App,
  target: EntityId,
  component: AnyDataComponentDef<TSchema>,
  options: TweenTiming &
    TweenOverwrite &
    TweenEnd<{ readonly [K in NumericKeys<TSchema>]?: number }>,
): EntityId {
  const { to, by, ...rest } = options;
  const ends = Object.entries((to ?? by) as Readonly<Record<string, number>>);
  const player = app.get(Tweens);
  if (!app.world.has(target, component)) {
    throw new Error(`[tween] entity ${target} has no ${component.name}`);
  }
  const prepared: { readonly output: number; readonly value: number }[] = [];
  for (const [field, value] of ends) {
    const output = player.outputs.field(component, field);
    checkFinite(value, to === undefined ? `by.${field}` : `to.${field}`);
    prepared.push({ output, value });
  }
  const baseTiming = timing(app, rest as TweenTiming);
  player.assertCapacity(prepared.length, 1);

  const orderRes = app.world.resource(TweenOrder);
  const savedOrder = orderRes.next;
  const children: EntityId[] = [];
  const relative = to === undefined;
  const replaces = rest.overwrite !== "keep";
  try {
    for (const { output, value } of prepared) {
      children.push(
        spawnTween(app, {
          ...baseTiming,
          target,
          output,
          mix: MIX_NUMBER,
          replaces,
          fromCurrent: true,
          from: 0,
          relative,
          by: relative ? value : 0,
          to: relative ? 0 : value,
        }),
      );
    }
    return parallel(app, children);
  } catch (error) {
    for (const child of children) {
      if (app.world.isAlive(child)) app.world.destroyImmediate(child);
    }
    orderRes.next = savedOrder;
    throw error;
  }
}

/** Calls `action` with the tween's value on every step. `target` may be `NULL_ENTITY`. */
export function tweenAction(
  app: App,
  target: EntityId,
  action: TweenAction,
  options: TweenTiming & { readonly from: number; readonly to: number },
): EntityId {
  checkFinite(options.from, "from");
  checkFinite(options.to, "to");
  const output = app.get(Tweens).outputs.action(action);
  return spawnTween(app, {
    ...timing(app, options),
    target,
    output,
    from: options.from,
    to: options.to,
  });
}

/** Calls `action` once with `value`: at its place in a sequence, or after `delay` seconds. */
export function tweenCall(
  app: App,
  target: EntityId,
  action: TweenAction,
  { value = 0, delay = 0 }: { readonly value?: number; readonly delay?: number } = {},
): EntityId {
  checkFinite(value, "value");
  const steps = toSteps(app, delay, "delay");
  const output = app.get(Tweens).outputs.action(action);
  return spawnTween(app, {
    target,
    output,
    to: value,
    delay: steps,
    elapsed: -steps,
  });
}

/** A pause in a sequence. */
export function tweenWait(app: App, seconds: number): EntityId {
  return spawnTween(app, { duration: toSteps(app, seconds, "wait") });
}

/** Plays tweens or groups one after another; returns the group's entity. */
export function sequence(
  app: App,
  members: readonly EntityId[],
  options?: TweenGroupOptions,
): EntityId {
  return group(app, SEQUENCE, members, options);
}

export interface ParallelOptions extends TweenGroupOptions {
  /**
   * Seconds of the group's time between the starts of one member and the next: member `k` starts `k * stagger` into
   * every round, before its own delay. Rounded to whole steps once, so the starts are evenly spaced.
   */
  readonly stagger?: number;
}

/** Plays tweens or groups together and ends with the longest; returns the group's entity. */
export function parallel(
  app: App,
  members: readonly EntityId[],
  options?: ParallelOptions,
): EntityId {
  return group(app, PARALLEL, members, options);
}

function group(
  app: App,
  mode: number,
  members: readonly EntityId[],
  { delay = 0, repeat = 0, speed = 1, owner = NULL_ENTITY, stagger = 0 }: ParallelOptions = {},
): EntityId {
  const { world } = app;
  if (!isNullEntity(owner) && !world.isAlive(owner)) {
    throw new Error(`[tween] group owner ${owner} is not alive`);
  }
  for (const m of members) {
    if (!world.has(m, Tween) && !world.has(m, TweenGroup)) {
      throw new Error(`[tween] group member ${m} is not a running tween or group`);
    }
  }
  const steps = toSteps(app, delay, "delay");
  const init = {
    mode,
    owner,
    delay: steps,
    wait: steps,
    stagger: toSteps(app, stagger, "stagger"),
    repeat: checkRepeat(repeat),
    speed: checkSpeed(speed),
  };
  app.get(Tweens).assertCapacity(0, 1);
  const orderRes = world.resource(TweenOrder);
  const savedOrder = orderRes.next;
  const e = world.spawn();
  try {
    world.add(e, TweenGroup, { ...init, order: nextOrder(world) });
    if (!isNullEntity(owner)) world.relate(e, TweenOf, owner);
    // `eachSource` visits the newest edge first, so relating backwards makes it visit in play order.
    for (let i = members.length - 1; i >= 0; i--) {
      const m = members[i] as EntityId;
      world.relate(m, TweenIn, e);
      if (world.has(m, TweenGroup)) world.setField(m, TweenGroup, "slot", i);
      else world.setField(m, Tween, "slot", i);
    }
    return e;
  } catch (error) {
    orderRes.next = savedOrder;
    if (world.isAlive(e)) world.destroyImmediate(e);
    throw error;
  }
}

/** Freezes a tween, or a group with everything in it. */
export function pauseTween(world: World, e: EntityId): void {
  if (world.has(e, TweenGroup)) world.setField(e, TweenGroup, "paused", true);
  else world.setField(e, Tween, "paused", true);
}

/** Continues a paused tween or group where it stopped. */
export function resumeTween(world: World, e: EntityId): void {
  if (world.has(e, TweenGroup)) world.setField(e, TweenGroup, "paused", false);
  else world.setField(e, Tween, "paused", false);
}

/** Changes the playback speed of a tween or a whole group. */
export function setTweenSpeed(world: World, e: EntityId, speed: number): void {
  checkSpeed(speed);
  if (world.has(e, TweenGroup)) world.setField(e, TweenGroup, "speed", speed);
  else world.setField(e, Tween, "speed", speed);
}

/** Puts a tween or group back to its beginning; it goes on playing unless it is paused. */
export function restartTween(app: App, e: EntityId): void {
  app.get(Tweens).restart(e);
}

/** Plays an outermost tween or group ahead by some seconds at once, on top of its normal progress. */
export function advanceTween(app: App, e: EntityId, seconds: number): void {
  if (!isNullEntity(app.world.getTarget(e, TweenIn))) {
    throw new Error(`[tween] ${e} is part of a group; advance the outermost group instead`);
  }
  app.get(Tweens).advanceRoots([e], toSteps(app, seconds, "advanceTween"));
}
