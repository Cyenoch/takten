import {
  isNullEntity,
  type AnyDataComponentDef,
  type ComponentSchema,
  type EntityId,
  type FieldRef,
  type ScalarFieldDef,
  type ScalarFieldKind,
  type World,
} from "@takten/ecs";
import { v2 } from "@takten/math";

import { sampleCurve, type Curve } from "./curve";
import { easeFns, easeNames, type EaseFn } from "./easing";

type NumericKind = Exclude<ScalarFieldKind, "bool" | "eid">;

/** Names of the number fields of a component schema (no booleans, entity ids or fixed arrays). */
export type NumericKeys<TSchema extends ComponentSchema> = {
  [K in keyof TSchema & string]: TSchema[K] extends ScalarFieldDef<NumericKind, number> ? K : never;
}[keyof TSchema & string];

type BooleanKeys<TSchema extends ComponentSchema> = {
  [K in keyof TSchema & string]: TSchema[K] extends ScalarFieldDef<"bool", boolean> ? K : never;
}[keyof TSchema & string];

/**
 * `"Transform2D.x"` for every number field of the given components; with `TKind` = `"bool"`, every boolean one.
 * A wrong component or field name is a type error.
 */
export type PropertyPath<
  TComponent extends AnyDataComponentDef,
  TKind extends "number" | "bool" = "number",
> = TComponent extends {
  readonly name: infer TName extends string;
  readonly schema: infer TSchema extends ComponentSchema;
}
  ? `${TName}.${TKind extends "bool" ? BooleanKeys<TSchema> : NumericKeys<TSchema>}`
  : never;

/**
 * A function tweens may call inside the step. It must follow the rules for systems: state only in the World,
 * randomness only from `world.rng`.
 */
export interface TweenAction {
  readonly name: string;
  readonly run: (world: World, target: EntityId, value: number) => void;
}

/** Defines an action. List it in `tweenPlugin({ actions: [...] })`. */
export function defineTweenAction(name: string, run: TweenAction["run"]): TweenAction {
  return { name, run };
}

/** Something a tween writes its value to. */
export interface TweenOutput {
  has(target: EntityId): boolean;
  get(target: EntityId): number;
  set(target: EntityId, value: number): void;
}

const INTEGER_RANGE: Partial<Record<string, readonly [min: number, max: number]>> = {
  i8: [-0x80, 0x7f],
  u8: [0, 0xff],
  i16: [-0x8000, 0x7fff],
  u16: [0, 0xffff],
  i32: [-0x80000000, 0x7fffffff],
  u32: [0, 0xffffffff],
};

/** Access to a number field chosen by data; a boolean field reads and writes as 0 and 1. */
export function fieldOutput(
  world: World,
  component: AnyDataComponentDef,
  field: string,
): TweenOutput {
  const kind = component.schema[field]?.kind;
  if (kind === undefined || kind === "fixedArray" || kind === "eid") {
    throw new Error(`[tween] "${component.name}.${field}" is not a number or boolean field`);
  }
  // The schema's keys are only known at run time here, so the key type is `never`.
  if (kind === "bool") {
    const flag = world.field(component, field as never) as FieldRef<boolean>;
    return {
      has: flag.has,
      get: (e) => Number(flag.get(e)),
      set: (e, value) => flag.set(e, value >= 0.5),
    };
  }
  const ref = world.field(component, field as never) as FieldRef<number>;
  const range = INTEGER_RANGE[kind];
  if (range === undefined) return ref;
  const [min, max] = range;
  return {
    has: ref.has,
    get: ref.get,
    // An overshooting ease must not wrap around.
    set: (e, value) => ref.set(e, v2.clamp(Math.floor(value + 0.5), min, max)),
  };
}

function actionOutput(world: World, action: TweenAction): TweenOutput {
  return {
    has: (e) => isNullEntity(e) || world.isActive(e),
    get: () => {
      throw new Error(`[tween] action "${action.name}" has no current value; pass \`from\``);
    },
    set: (e, value) => action.run(world, e, value),
  };
}

/**
 * Everything a tween may write to, numbered in declaration order: the number fields of the listed components,
 * then the actions. The numbers are stored in the Arena, so they are fixed when the app is built: numbering on
 * first use would depend on timelines a rollback discards.
 */
export class TweenOutputs {
  readonly list: readonly TweenOutput[];
  private readonly keys: readonly {
    readonly owner: AnyDataComponentDef | TweenAction;
    readonly field?: string;
  }[];

  constructor(
    world: World,
    components: readonly AnyDataComponentDef[],
    actions: readonly TweenAction[],
  ) {
    const list: TweenOutput[] = [];
    const keys: { owner: AnyDataComponentDef | TweenAction; field?: string }[] = [];
    for (const component of components) {
      for (const [field, def] of Object.entries(component.schema)) {
        if (def.isFixedArray || def.kind === "bool" || def.kind === "eid") continue;
        list.push(fieldOutput(world, component, field));
        keys.push({ owner: component, field });
      }
    }
    for (const action of actions) {
      list.push(actionOutput(world, action));
      keys.push({ owner: action });
    }
    this.list = list;
    this.keys = keys;
  }

  /** Whether an output is a field, not an action. */
  isField(output: number): boolean {
    return (this.keys[output] as (typeof this.keys)[number]).field !== undefined;
  }

  /** The output of a field, or -1 if it cannot be tweened. */
  indexOf(component: AnyDataComponentDef, field: string): number {
    return this.keys.findIndex((k) => k.owner === component && k.field === field);
  }

  field(component: AnyDataComponentDef, field: string): number {
    const i = this.indexOf(component, field);
    if (i < 0) {
      throw new Error(
        `[tween] "${component.name}.${field}" cannot be tweened; list ${component.name} in tweenPlugin({ targets: [...] })`,
      );
    }
    return i;
  }

  action(action: TweenAction): number {
    const i = this.keys.findIndex((k) => k.owner === action);
    if (i < 0) {
      throw new Error(
        `[tween] action "${action.name}" is not registered; list it in tweenPlugin({ actions: [...] })`,
      );
    }
    return i;
  }
}

/**
 * Deterministic easing and curve lookup table fixed when the app is built.
 * Built-in `easeFns` occupy `0..easeNames.length - 1`, followed by registered custom easings and curves.
 */
export class TweenEaseRegistry {
  readonly fns: readonly EaseFn[];
  private readonly easingIds = new Map<string, number>();
  private readonly curveIds = new Map<string, number>();

  constructor(
    customEasings: Readonly<Record<string, EaseFn>> = {},
    customCurves: Readonly<Record<string, Curve>> = {},
  ) {
    const fns: EaseFn[] = [...easeFns];
    for (let i = 0; i < easeNames.length; i++) {
      this.easingIds.set(easeNames[i] as string, i);
    }
    for (const name of Object.keys(customEasings).sort()) {
      if (this.easingIds.has(name)) {
        throw new Error(`[tween] custom easing "${name}" collides with built-in easing`);
      }
      const fn = customEasings[name];
      if (typeof fn !== "function") {
        throw new Error(`[tween] custom easing "${name}" must be a function`);
      }
      this.easingIds.set(name, fns.length);
      fns.push(fn);
    }
    for (const name of Object.keys(customCurves).sort()) {
      const curve = customCurves[name];
      if (!Array.isArray(curve) || curve.length === 0) {
        throw new Error(`[tween] custom curve "${name}" must be a non-empty Curve array`);
      }
      this.curveIds.set(name, fns.length);
      fns.push((t) => sampleCurve(curve, t));
    }
    if (fns.length > 0x10000) {
      throw new Error(`[tween] total easings and curves (${fns.length}) exceed 65536 limit`);
    }
    this.fns = fns;
  }

  resolveEase(name: string): number {
    const id = this.easingIds.get(name);
    if (id === undefined) {
      throw new Error(
        `[tween] unknown ease "${name}"; register custom easings in tweenPlugin({ easings: { ... } })`,
      );
    }
    return id;
  }

  resolveCurve(name: string): number {
    const id = this.curveIds.get(name);
    if (id === undefined) {
      throw new Error(
        `[tween] curve "${name}" is not registered; register it in tweenPlugin({ curves: { ... } })`,
      );
    }
    return id;
  }
}
