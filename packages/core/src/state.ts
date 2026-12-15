import { defineBinaryResource, u8, type BinaryResourceDef, type SystemFn } from "@takten/ecs";

import type { AnyAppBuilder, App, Plugin, SystemFactory } from "./app";

const NONE = 255;

const stateSchema = {
  current: u8(0),
  /** Requested state, applied at the start of the next step; 255 = none. */
  next: u8(NONE),
  /** State entered at the start of this step; 255 = none. */
  entered: u8(NONE),
  /** State left at the start of this step; 255 = none. */
  exited: u8(NONE),
  /** 1 once the first step has run. In the Arena, so restoring to step 0 enters the initial state again. */
  started: u8(0),
} as const;

type StateResource = BinaryResourceDef<string, typeof stateSchema>;

/**
 * A finite set of app states (menu, playing, paused, ...). The current state lives in the Arena,
 * so it is part of snapshots, replays and the state hash. Transitions apply at the start of a step.
 */
export interface StateDef<S extends string> {
  readonly name: string;
  readonly values: readonly S[];
  readonly initial: S;
  readonly resource: StateResource;
}

export function defineState<const S extends string>(
  name: string,
  values: readonly S[],
  initial: S,
): StateDef<S> {
  if (values.length === 0 || values.length >= NONE) {
    throw new Error(`defineState("${name}"): needs 1..254 values`);
  }
  if (new Set(values).size !== values.length) {
    throw new Error(`defineState("${name}"): duplicate values`);
  }
  if (!values.includes(initial)) {
    throw new Error(`defineState("${name}"): initial "${initial}" is not one of the values`);
  }
  return { name, values, initial, resource: defineBinaryResource(`State.${name}`, stateSchema) };
}

function indexOf<S extends string>(def: StateDef<S>, value: S): number {
  const i = def.values.indexOf(value);
  if (i < 0) throw new Error(`state "${def.name}" has no value "${value}"`);
  return i;
}

/** Registers the state and the transition system at the head of the `first` phase. Add it before plugins that use the state. */
export function statePlugin<S extends string>(def: StateDef<S>): Plugin {
  return {
    name: `state:${def.name}`,
    build(b) {
      b.resource(def.resource);
      b.startup((app) => {
        const r = app.world.resource(def.resource);
        r.current = indexOf(def, def.initial);
        r.entered = r.current;
      });
      b.system("first", `state.${def.name}.transition`, (app) => {
        const r = app.world.resource(def.resource);
        return () => {
          // The initial state counts as entered on the first step, so onEnter systems run once at start.
          if (r.started === 0) {
            r.started = 1;
            if (r.next === NONE) return;
          }
          r.entered = NONE;
          r.exited = NONE;
          if (r.next === NONE) return;
          if (r.next !== r.current) {
            r.exited = r.current;
            r.entered = r.next;
            r.current = r.next;
          }
          r.next = NONE;
        };
      });
    },
  };
}

export function currentState<S extends string>(app: App, def: StateDef<S>): S {
  return def.values[app.world.resource(def.resource).current] as S;
}

/** Requests a transition; it happens at the start of the next step. The last request in a step wins. */
export function setState<S extends string>(app: App, def: StateDef<S>, value: S): void {
  app.world.resource(def.resource).next = indexOf(def, value);
}

/** Wraps a system so it only runs while `def` is `value`. */
export function inState<S extends string>(
  def: StateDef<S>,
  value: S,
  factory: SystemFactory,
): SystemFactory {
  return (app) => {
    const fn = factory(app);
    const r = app.world.resource(def.resource);
    const want = indexOf(def, value);
    const wrapped: SystemFn = (world, dt) => {
      if (r.current === want) fn(world, dt);
    };
    return wrapped;
  };
}

/** Runs once in the `first` phase of the step on which `def` becomes `value`. */
export function onEnter<S extends string>(
  b: AnyAppBuilder,
  def: StateDef<S>,
  value: S,
  name: string,
  factory: SystemFactory,
): void {
  b.system("first", name, (app) => {
    const fn = factory(app);
    const r = app.world.resource(def.resource);
    const want = indexOf(def, value);
    return (world, dt) => {
      if (r.entered === want) fn(world, dt);
    };
  });
}

/** Runs once in the `first` phase of the step on which `def` stops being `value`. */
export function onExit<S extends string>(
  b: AnyAppBuilder,
  def: StateDef<S>,
  value: S,
  name: string,
  factory: SystemFactory,
): void {
  b.system("first", name, (app) => {
    const fn = factory(app);
    const r = app.world.resource(def.resource);
    const want = indexOf(def, value);
    return (world, dt) => {
      if (r.exited === want) fn(world, dt);
    };
  });
}
