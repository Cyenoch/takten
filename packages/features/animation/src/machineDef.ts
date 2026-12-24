import { easeNames, type EaseName } from "@takten/tween";

import {
  readLayers,
  readClipRef,
  type MachineLayerDoc,
  type ClipRef3D,
  type TypedLayers,
} from "./layerSource";
import { MAX_PARAMETERS } from "./components";
import type { NumberParameter } from "./condition";
import { LOOP_MODES, type LoopMode } from "./time";

/** `air` for `air/jump`; every state is in the group `*`. */
export const isInside = (state: string, place: string): boolean =>
  place === "*" || state === place || state.startsWith(`${place}/`);

export interface EnumParamDef<
  TValues extends readonly [string, ...string[]] = readonly [string, ...string[]],
  TDefault extends TValues[number] = TValues[number],
> {
  readonly enum: TValues;
  readonly default?: TDefault;
}

export type MachineParamSchema = number | boolean | "trigger" | EnumParamDef;
export type MachineParamsSchema = Readonly<Record<string, MachineParamSchema>>;

export type InferParamValue<S> = S extends number
  ? number
  : S extends "trigger"
    ? boolean
    : S extends boolean
      ? boolean
      : S extends EnumParamDef<infer TValues, any>
        ? TValues[number]
        : never;

export type InferParams<P extends MachineParamsSchema> = {
  readonly [K in keyof P]: InferParamValue<P[K]>;
};

export type MachineParamsOf<M> =
  M extends DefinedMachine<infer P, any, any> ? P : MachineParamsSchema;

type GroupsOf<TState extends string> = TState extends `${infer Head}/${infer Rest}`
  ? Head | `${Head}/${GroupsOf<Rest>}`
  : never;

type StatePlace<TState extends string> = TState | GroupsOf<TState>;

export interface TransitionContext<
  TParams extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>,
  TState extends string = string,
> {
  readonly params: Readonly<TParams>;
  readonly time: number;
  readonly normalizedTime: number;
  readonly atEnd: boolean;
  readonly state: TState;
}

export type TransitionPredicate<
  TParams extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>,
  TState extends string = string,
> = (ctx: TransitionContext<TParams, TState>) => boolean;

export interface MachineTransitionConfig<
  TParams extends MachineParamsSchema = MachineParamsSchema,
  TStateName extends string = string,
  TTarget extends string = TStateName,
> {
  readonly id?: string;
  readonly label?: string;
  readonly to: TTarget;
  readonly when?: TransitionPredicate<InferParams<TParams>, TStateName>;
  readonly atEnd?: boolean;
  readonly after?: number;
  readonly fade?: number;
  readonly ease?: EaseName;
  readonly priority?: number;
  readonly sync?: boolean;
  readonly allowSelf?: boolean;
}

export type AnyStateTransitionConfig<
  TParams extends MachineParamsSchema = MachineParamsSchema,
  TStateName extends string = string,
  TTarget extends string = TStateName,
> = MachineTransitionConfig<TParams, TStateName, TTarget>;

export interface MachineBlendSpaceConfig<P extends MachineParamsSchema = MachineParamsSchema> {
  readonly x: NumberParameter<P>;
  readonly y?: NumberParameter<P>;
  readonly nearest?: boolean;
  readonly fade?: number;
  readonly points: Readonly<
    Record<string, MachineMotionConfig<P> & { readonly x: number; readonly y?: number }>
  >;
}

export interface MachineAddConfig<P extends MachineParamsSchema = MachineParamsSchema> {
  readonly base: MachineMotionConfig<P>;
  readonly delta: MachineMotionConfig<P>;
  readonly weight?: NumberParameter<P>;
}

export type MachineMotionConfig<P extends MachineParamsSchema = MachineParamsSchema> =
  | {
      readonly clip: ClipRef3D;
      readonly at?: NumberParameter<P>;
      readonly blend?: undefined;
      readonly add?: undefined;
    }
  | {
      readonly blend: MachineBlendSpaceConfig<P>;
      readonly clip?: undefined;
      readonly at?: undefined;
      readonly add?: undefined;
    }
  | {
      readonly add: MachineAddConfig<P>;
      readonly clip?: undefined;
      readonly at?: undefined;
      readonly blend?: undefined;
    };

export type MachineStateConfig<
  TParams extends MachineParamsSchema = MachineParamsSchema,
  TStateName extends string = string,
  TTarget extends string = TStateName,
> = MachineMotionConfig<TParams> & {
  readonly loop?: boolean | LoopMode;
  readonly speed?: number | NumberParameter<TParams>;
  readonly tags?: readonly string[];
  readonly transitions?: readonly MachineTransitionConfig<TParams, TStateName, TTarget>[];
};

export interface MachineConfig<
  TParams extends MachineParamsSchema = MachineParamsSchema,
  TStates extends Record<string, unknown> = Record<string, unknown>,
  TName extends string | undefined = string | undefined,
> {
  readonly name?: TName;
  readonly params?: TParams;
  readonly layers?: TypedLayers<NoInfer<TParams>>;
  readonly initial: keyof NoInfer<TStates> & string;
  readonly groups?: {
    readonly [G in GroupsOf<keyof NoInfer<TStates> & string>]?: keyof NoInfer<TStates> &
      `${G}/${string}`;
  };
  readonly states: TStates & {
    readonly [K in keyof TStates]: MachineStateConfig<
      NoInfer<TParams>,
      NoInfer<keyof TStates & string>,
      StatePlace<NoInfer<keyof TStates & string>>
    >;
  };
  readonly anyState?: readonly AnyStateTransitionConfig<
    NoInfer<TParams>,
    NoInfer<keyof TStates & string>,
    StatePlace<NoInfer<keyof TStates & string>>
  >[];
}

export interface MachineStatePatch<
  TParams extends MachineParamsSchema = MachineParamsSchema,
  TStateName extends string = string,
  TTarget extends string = TStateName,
> {
  readonly clip?: ClipRef3D;
  readonly at?: NumberParameter<TParams>;
  readonly blend?: MachineBlendSpaceConfig<TParams>;
  readonly add?: MachineAddConfig<TParams>;
  readonly loop?: boolean | LoopMode;
  readonly speed?: number | NumberParameter<TParams>;
  readonly tags?: readonly string[] | ((prev: readonly string[]) => readonly string[]);
  readonly transitions?:
    | readonly MachineTransitionConfig<TParams, TStateName, TTarget>[]
    | ((
        prev: readonly MachineTransitionConfig<TParams, TStateName, TTarget>[],
      ) => readonly MachineTransitionConfig<TParams, TStateName, TTarget>[]);
}

export interface MachineExtendPatch<
  TBaseParams extends MachineParamsSchema,
  TBaseStates extends Record<string, unknown>,
  TPatchParams extends MachineParamsSchema = {},
  TPatchStates extends Record<string, unknown> = {},
  TName extends string | undefined = string | undefined,
> {
  readonly name?: TName;
  readonly params?: TPatchParams;
  readonly layers?: readonly MachineLayerDoc[];
  readonly initial?: keyof (Omit<TBaseStates, keyof TPatchStates> & TPatchStates) & string;
  readonly groups?: {
    readonly [
      G in GroupsOf<keyof (Omit<TBaseStates, keyof TPatchStates> & TPatchStates) & string>
    ]?: keyof (Omit<TBaseStates, keyof TPatchStates> & TPatchStates) & `${G}/${string}`;
  };
  readonly states?: TPatchStates & {
    readonly [K in keyof TPatchStates]: K extends keyof TBaseStates
      ? MachineStatePatch<
          NoInfer<Omit<TBaseParams, keyof TPatchParams> & TPatchParams>,
          NoInfer<keyof (Omit<TBaseStates, keyof TPatchStates> & TPatchStates) & string>,
          StatePlace<NoInfer<keyof (Omit<TBaseStates, keyof TPatchStates> & TPatchStates) & string>>
        >
      : MachineStateConfig<
          NoInfer<Omit<TBaseParams, keyof TPatchParams> & TPatchParams>,
          NoInfer<keyof (Omit<TBaseStates, keyof TPatchStates> & TPatchStates) & string>,
          StatePlace<NoInfer<keyof (Omit<TBaseStates, keyof TPatchStates> & TPatchStates) & string>>
        >;
  };
  readonly anyState?:
    | readonly AnyStateTransitionConfig<
        NoInfer<Omit<TBaseParams, keyof TPatchParams> & TPatchParams>,
        NoInfer<keyof (Omit<TBaseStates, keyof TPatchStates> & TPatchStates) & string>,
        StatePlace<NoInfer<keyof (Omit<TBaseStates, keyof TPatchStates> & TPatchStates) & string>>
      >[]
    | ((
        prev: readonly AnyStateTransitionConfig<
          NoInfer<Omit<TBaseParams, keyof TPatchParams> & TPatchParams>,
          NoInfer<keyof (Omit<TBaseStates, keyof TPatchStates> & TPatchStates) & string>,
          StatePlace<NoInfer<keyof (Omit<TBaseStates, keyof TPatchStates> & TPatchStates) & string>>
        >[],
      ) => readonly AnyStateTransitionConfig<
        NoInfer<Omit<TBaseParams, keyof TPatchParams> & TPatchParams>,
        NoInfer<keyof (Omit<TBaseStates, keyof TPatchStates> & TPatchStates) & string>,
        StatePlace<NoInfer<keyof (Omit<TBaseStates, keyof TPatchStates> & TPatchStates) & string>>
      >[]);
}

export interface MachineParamMeta {
  readonly name: string;
  readonly kind: "number" | "boolean" | "trigger" | "enum";
  readonly defaultValue: number | boolean | string;
  readonly values?: readonly string[];
}

export interface MachineTransitionMeta {
  readonly id: string;
  readonly label: string;
  readonly from: string;
  readonly to: string;
  readonly priority: number;
  readonly allowSelf: boolean;
  readonly hasCondition: boolean;
  readonly atEnd: boolean;
  readonly after: number | undefined;
  readonly fade: number;
  readonly ease: EaseName;
  readonly sync: boolean;
}

export interface MachineMotionMeta {
  readonly kind: "clip" | "blend" | "add";
  readonly clip?: ClipRef3D;
  readonly at?: string;
  readonly blend?: {
    readonly x: string;
    readonly y?: string;
    readonly nearest: boolean;
    readonly fade: number;
    readonly points: Readonly<
      Record<string, MachineMotionMeta & { readonly x: number; readonly y?: number }>
    >;
  };
  readonly add?: {
    readonly base: MachineMotionMeta;
    readonly delta: MachineMotionMeta;
    readonly weight?: string;
  };
}

export interface MachineStateMeta {
  readonly name: string;
  readonly motion: MachineMotionMeta;
  readonly loop: LoopMode | undefined;
  readonly speed: number | string;
  readonly tags: readonly string[];
  readonly clips: readonly string[];
  readonly transitions: readonly MachineTransitionMeta[];
}

export interface MachineMetadata {
  readonly name: string | undefined;
  readonly initial: string;
  readonly params: Readonly<Record<string, MachineParamMeta>>;
  readonly states: Readonly<Record<string, MachineStateMeta>>;
  readonly groups: Readonly<Record<string, string>>;
  readonly transitions: readonly MachineTransitionMeta[];
  readonly anyState: readonly MachineTransitionMeta[];
}

const DEFINED_MACHINE = Symbol.for("@takten/animation/DefinedMachine");

export interface DefinedMachine<
  TParams extends MachineParamsSchema = MachineParamsSchema,
  TStates extends Record<string, unknown> = Record<string, unknown>,
  TName extends string | undefined = string | undefined,
> {
  readonly [DEFINED_MACHINE]: true;
  readonly name: TName;
  readonly params: Readonly<TParams>;
  readonly layers?: readonly MachineLayerDoc[];
  readonly initial: keyof TStates & string;
  readonly groups: Readonly<Record<string, string>>;
  readonly states: Readonly<TStates>;
  readonly anyState: readonly AnyStateTransitionConfig<
    TParams,
    keyof TStates & string,
    StatePlace<keyof TStates & string>
  >[];
  readonly metadata: MachineMetadata;
}

export type AnyDefinedMachine = DefinedMachine<any, any, any>;

export function isDefinedMachine(value: unknown): value is AnyDefinedMachine {
  return typeof value === "object" && value !== null && DEFINED_MACHINE in value;
}

/**
 * Defines a closed enum parameter stored deterministically as an integer index in the Arena.
 * Preserves full literal union types in transition predicates and `machineParameters`.
 */
export function enumParam<const TValues extends readonly [string, ...string[]]>(
  values: TValues,
  defaultValue: NoInfer<TValues[number]> = values[0],
): EnumParamDef<TValues, TValues[number]> {
  validateEnumValues(values, defaultValue, "enumParam");
  return Object.freeze({
    enum: Object.freeze([...values]) as unknown as TValues,
    default: defaultValue,
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(label: string, path: string, message: string): never {
  throw new Error(`[animation] ${label}${path ? ` (${path})` : ""}: ${message}`);
}

function checkAllowedKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
  path: string,
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      fail(label, path ? `${path}.${key}` : key, `unknown property "${key}"`);
    }
  }
}

function validateEnumValues(
  values: unknown,
  defaultValue: unknown,
  label: string,
  path = "",
): readonly string[] {
  if (!Array.isArray(values) || values.length === 0 || values.length > 65536) {
    fail(label, path, `enum requires 1 to 65536 values`);
  }
  const seen = new Set<string>();
  for (const item of values) {
    if (typeof item !== "string" || item.trim().length === 0) {
      fail(label, path, `enum values must be non-empty strings`);
    }
    if (seen.has(item)) {
      fail(label, path, `duplicate enum value "${item}"`);
    }
    seen.add(item);
  }
  if (defaultValue !== undefined && (typeof defaultValue !== "string" || !seen.has(defaultValue))) {
    fail(
      label,
      path,
      `enum default "${String(defaultValue)}" must be one of [${values.join(", ")}]`,
    );
  }
  return values;
}

function isEnumParam(value: unknown): value is EnumParamDef {
  return isPlainObject(value) && Object.hasOwn(value, "enum");
}

function normalizeLoop(value: unknown, label: string, path: string): LoopMode | undefined {
  if (value === undefined) return undefined;
  if (value === true) return "loop";
  if (value === false) return "none";
  if (typeof value === "string" && (LOOP_MODES as readonly string[]).includes(value)) {
    return value as LoopMode;
  }
  fail(label, path, `expected loop to be a boolean or one of ${LOOP_MODES.join(", ")}`);
}

function assertNumberParam(
  params: MachineParamsSchema,
  name: unknown,
  label: string,
  path: string,
): string {
  if (typeof name !== "string" || typeof params[name] !== "number") {
    fail(label, path, `"${String(name)}" is not a declared number parameter`);
  }
  return name;
}

function validateAndCloneMotion(
  raw: unknown,
  params: MachineParamsSchema,
  label: string,
  path: string,
  context: "state" | "motion" | "blendPoint",
  clipsOut: string[],
): { readonly config: Record<string, unknown>; readonly meta: MachineMotionMeta } {
  if (!isPlainObject(raw)) fail(label, path, "expected a motion object");
  const allowed = [
    "clip",
    "at",
    "blend",
    "add",
    ...(context === "blendPoint"
      ? ["x", "y"]
      : context === "state"
        ? ["loop", "speed", "tags", "transitions"]
        : []),
  ];
  checkAllowedKeys(raw, allowed, label, path);
  const kinds = ["clip", "blend", "add"].filter((k) => raw[k] !== undefined);
  if (kinds.length !== 1) {
    fail(label, path, `expected exactly one of "clip", "blend", or "add"`);
  }

  if (raw["clip"] !== undefined) {
    const clip = readClipRef(raw["clip"], (key, reason) =>
      fail(label, [path, "clip", ...key].join("."), reason),
    );
    clipsOut.push(typeof clip === "string" ? clip : clip.library);
    const out: Record<string, unknown> = { clip };
    let at: string | undefined;
    if (raw["at"] !== undefined) {
      at = assertNumberParam(params, raw["at"], label, `${path}.at`);
      out["at"] = at;
    }
    return {
      config: out,
      meta: { kind: "clip", clip, ...(at !== undefined && { at }) },
    };
  }

  if (raw["at"] !== undefined) {
    fail(label, `${path}.at`, `"at" is only valid with "clip"`);
  }

  if (raw["blend"] !== undefined) {
    const rawBlend = raw["blend"];
    const blendPath = `${path}.blend`;
    if (!isPlainObject(rawBlend)) fail(label, blendPath, "expected a blend space object");
    checkAllowedKeys(rawBlend, ["x", "y", "nearest", "fade", "points"], label, blendPath);
    const x = assertNumberParam(params, rawBlend["x"], label, `${blendPath}.x`);
    const flat = rawBlend["y"] === undefined;
    const y = flat ? undefined : assertNumberParam(params, rawBlend["y"], label, `${blendPath}.y`);
    const nearest = rawBlend["nearest"] ?? false;
    if (typeof nearest !== "boolean") fail(label, `${blendPath}.nearest`, "expected a boolean");
    const fade = rawBlend["fade"] ?? 0;
    if (typeof fade !== "number" || !Number.isFinite(fade) || fade < 0) {
      fail(label, `${blendPath}.fade`, "expected a non-negative finite number");
    }
    if (fade > 0 && !nearest) {
      fail(label, `${blendPath}.fade`, `"fade" requires "nearest: true"`);
    }
    const rawPoints = rawBlend["points"];
    if (!isPlainObject(rawPoints) || Object.keys(rawPoints).length === 0) {
      fail(label, `${blendPath}.points`, "expected a non-empty points object");
    }
    const points: Record<string, unknown> = {};
    const metaPoints: Record<
      string,
      MachineMotionMeta & { readonly x: number; readonly y?: number }
    > = {};
    const coords = new Map<string, string>();
    for (const [pointId, rawPoint] of Object.entries(rawPoints)) {
      const pointPath = `${blendPath}.points.${pointId}`;
      if (!isPlainObject(rawPoint)) fail(label, pointPath, "expected a blend point object");
      const px = rawPoint["x"];
      if (typeof px !== "number" || !Number.isFinite(px)) {
        fail(label, `${pointPath}.x`, "expected a finite number");
      }
      const py = rawPoint["y"];
      if (flat && py !== undefined) {
        fail(label, `${pointPath}.y`, `"y" requires blend.y parameter`);
      }
      if (!flat && (typeof py !== "number" || !Number.isFinite(py))) {
        fail(label, `${pointPath}.y`, "expected a finite number");
      }
      const key = `${px},${flat ? 0 : py}`;
      const existing = coords.get(key);
      if (existing !== undefined) {
        fail(label, pointPath, `coordinates (${key}) duplicate point "${existing}"`);
      }
      coords.set(key, pointId);
      const child = validateAndCloneMotion(
        rawPoint,
        params,
        label,
        pointPath,
        "blendPoint",
        clipsOut,
      );
      points[pointId] = {
        ...child.config,
        x: px,
        ...(!flat && { y: py }),
      };
      metaPoints[pointId] = {
        ...child.meta,
        x: px,
        ...(!flat && { y: py as number }),
      };
    }
    const blendConfig: Record<string, unknown> = {
      x,
      ...(y !== undefined && { y }),
      ...(rawBlend["nearest"] !== undefined && { nearest }),
      ...(rawBlend["fade"] !== undefined && { fade }),
      points,
    };
    return {
      config: { blend: blendConfig },
      meta: {
        kind: "blend",
        blend: { x, ...(y !== undefined && { y }), nearest, fade, points: metaPoints },
      },
    };
  }

  const rawAdd = raw["add"];
  const addPath = `${path}.add`;
  if (!isPlainObject(rawAdd)) fail(label, addPath, "expected an add motion object");
  checkAllowedKeys(rawAdd, ["base", "delta", "weight"], label, addPath);
  const base = validateAndCloneMotion(
    rawAdd["base"],
    params,
    label,
    `${addPath}.base`,
    "motion",
    clipsOut,
  );
  const delta = validateAndCloneMotion(
    rawAdd["delta"],
    params,
    label,
    `${addPath}.delta`,
    "motion",
    clipsOut,
  );
  let weight: string | undefined;
  if (rawAdd["weight"] !== undefined) {
    weight = assertNumberParam(params, rawAdd["weight"], label, `${addPath}.weight`);
  }
  return {
    config: {
      add: {
        base: base.config,
        delta: delta.config,
        ...(weight !== undefined && { weight }),
      },
    },
    meta: {
      kind: "add",
      add: {
        base: base.meta,
        delta: delta.meta,
        ...(weight !== undefined && { weight }),
      },
    },
  };
}

function validateTransition(
  raw: unknown,
  from: string,
  isAnyState: boolean,
  stateNames: readonly string[],
  groupNames: readonly string[],
  usedIds: Set<string>,
  label: string,
  path: string,
): { readonly config: Record<string, unknown>; readonly meta: MachineTransitionMeta } {
  if (!isPlainObject(raw)) fail(label, path, "expected a transition object");
  checkAllowedKeys(
    raw,
    [
      "id",
      "label",
      "to",
      "when",
      "atEnd",
      "after",
      "fade",
      "ease",
      "priority",
      "sync",
      "allowSelf",
    ],
    label,
    path,
  );

  const to = raw["to"];
  if (typeof to !== "string" || to.trim().length === 0) {
    fail(label, `${path}.to`, "expected a non-empty target state name");
  }
  if (!stateNames.includes(to) && !groupNames.includes(to)) {
    const isGroup = stateNames.some((s) => isInside(s, to));
    fail(
      label,
      `${path}.to`,
      isGroup ? `add the start state of group "${to}" to groups` : `unknown target state "${to}"`,
    );
  }

  let explicitId: string | undefined;
  if (raw["id"] !== undefined) {
    if (typeof raw["id"] !== "string" || raw["id"].trim().length === 0) {
      fail(label, `${path}.id`, "transition id must be a non-empty string");
    }
    explicitId = raw["id"];
    if (usedIds.has(explicitId)) {
      fail(label, `${path}.id`, `duplicate transition id "${explicitId}"`);
    }
  }

  let customLabel: string | undefined;
  if (raw["label"] !== undefined) {
    if (typeof raw["label"] !== "string" || raw["label"].trim().length === 0) {
      fail(label, `${path}.label`, "transition label must be a non-empty string");
    }
    customLabel = raw["label"];
  }

  const when = raw["when"];
  if (when !== undefined && typeof when !== "function") {
    fail(label, `${path}.when`, "expected a predicate function (ctx) => boolean");
  }

  const atEnd = raw["atEnd"] ?? false;
  if (typeof atEnd !== "boolean") {
    fail(label, `${path}.atEnd`, "expected a boolean");
  }

  const after = raw["after"];
  if (after !== undefined && (typeof after !== "number" || !Number.isFinite(after) || after < 0)) {
    fail(label, `${path}.after`, "expected a non-negative finite number");
  }

  if (when === undefined && !atEnd && after === undefined) {
    fail(label, path, `transition must specify at least one of "when", "atEnd: true", or "after"`);
  }

  const fade = raw["fade"] ?? 0;
  if (typeof fade !== "number" || !Number.isFinite(fade) || fade < 0) {
    fail(label, `${path}.fade`, "expected a non-negative finite number");
  }

  const ease = (raw["ease"] ?? "linear") as EaseName;
  if (typeof ease !== "string" || !(easeNames as readonly string[]).includes(ease)) {
    fail(label, `${path}.ease`, `unknown ease "${String(ease)}"`);
  }

  const priority = raw["priority"] ?? 0;
  if (typeof priority !== "number" || !Number.isFinite(priority)) {
    fail(label, `${path}.priority`, "expected a finite number");
  }

  const sync = raw["sync"] ?? false;
  if (typeof sync !== "boolean") {
    fail(label, `${path}.sync`, "expected a boolean");
  }

  const allowSelf = raw["allowSelf"] ?? !isAnyState;
  if (typeof allowSelf !== "boolean") {
    fail(label, `${path}.allowSelf`, "expected a boolean");
  }

  let id = explicitId;
  if (id === undefined) {
    const baseId = `${isAnyState ? "any" : from}->${to}`;
    id = baseId;
    let suffix = 2;
    while (usedIds.has(id)) {
      id = `${baseId}#${suffix++}`;
    }
  }
  usedIds.add(id);

  const edgeLabel = customLabel ?? explicitId ?? `${isAnyState ? "any" : from} -> ${to}`;

  const config: Record<string, unknown> = {
    to,
    ...(explicitId !== undefined && { id: explicitId }),
    ...(customLabel !== undefined && { label: customLabel }),
    ...(when !== undefined && { when }),
    ...(raw["atEnd"] !== undefined && { atEnd }),
    ...(after !== undefined && { after }),
    ...(raw["fade"] !== undefined && { fade }),
    ...(raw["ease"] !== undefined && { ease }),
    ...(raw["priority"] !== undefined && { priority }),
    ...(raw["sync"] !== undefined && { sync }),
    ...(raw["allowSelf"] !== undefined && { allowSelf }),
  };

  const meta: MachineTransitionMeta = {
    id,
    label: edgeLabel,
    from: isAnyState ? "*" : from,
    to,
    priority,
    allowSelf,
    hasCondition: when !== undefined,
    atEnd,
    after,
    fade,
    ease,
    sync,
  };

  return { config, meta };
}

function deepFreeze<T>(value: T): T {
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
    return Object.freeze(value);
  }
  if (typeof value === "object" && value !== null) {
    for (const key of Object.keys(value)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    return Object.freeze(value);
  }
  return value;
}

/**
 * Defines and eagerly validates a TypeScript-as-Data animation state machine.
 * Pass `defineMachine(config)` for an anonymous or `name`-field machine, or `defineMachine(name, config)`.
 */
export function defineMachine<
  const TParams extends MachineParamsSchema = {},
  const TStates extends Record<string, unknown> = Record<string, never>,
  const TName extends string | undefined = undefined,
>(config: MachineConfig<TParams, TStates, TName>): DefinedMachine<TParams, TStates, TName>;
export function defineMachine<
  const TName extends string,
  const TParams extends MachineParamsSchema = {},
  const TStates extends Record<string, unknown> = Record<string, never>,
>(
  name: TName,
  config: Omit<MachineConfig<TParams, TStates, TName>, "name">,
): DefinedMachine<TParams, TStates, TName>;
export function defineMachine(
  nameOrConfig: string | MachineConfig<any, any, any>,
  maybeConfig?: Omit<MachineConfig<any, any, any>, "name">,
): AnyDefinedMachine {
  let name: string | undefined;
  let raw: unknown;
  if (typeof nameOrConfig === "string") {
    if (nameOrConfig.trim().length === 0) {
      throw new Error("[animation] defineMachine: machine name must be a non-empty string");
    }
    name = nameOrConfig;
    raw = maybeConfig;
  } else {
    raw = nameOrConfig;
    if (isPlainObject(raw) && raw["name"] !== undefined) {
      if (typeof raw["name"] !== "string" || raw["name"].trim().length === 0) {
        throw new Error("[animation] defineMachine: machine name must be a non-empty string");
      }
      name = raw["name"];
    }
  }

  const label = name ? `machine "${name}"` : "defineMachine";
  if (!isPlainObject(raw)) fail(label, "", "expected a machine configuration object");
  checkAllowedKeys(
    raw,
    ["name", "params", "initial", "groups", "states", "anyState", "layers"],
    label,
    "",
  );

  // 1. Parameters
  const rawParams = raw["params"] ?? {};
  if (!isPlainObject(rawParams)) fail(label, "params", "expected a params object");
  const paramEntries = Object.entries(rawParams);
  if (paramEntries.length > MAX_PARAMETERS) {
    fail(label, "params", `at most ${MAX_PARAMETERS} parameters are supported`);
  }
  const params: Record<string, MachineParamSchema> = {};
  const paramMeta: Record<string, MachineParamMeta> = {};
  for (const [paramName, paramVal] of paramEntries) {
    const paramPath = `params.${paramName}`;
    if (!/^[A-Za-z_]\w*$/.test(paramName)) {
      fail(label, paramPath, `"${paramName}" is not a valid parameter name`);
    }
    if (typeof paramVal === "number") {
      if (!Number.isFinite(paramVal)) fail(label, paramPath, "number default must be finite");
      params[paramName] = paramVal;
      paramMeta[paramName] = { name: paramName, kind: "number", defaultValue: paramVal };
    } else if (typeof paramVal === "boolean") {
      params[paramName] = paramVal;
      paramMeta[paramName] = { name: paramName, kind: "boolean", defaultValue: paramVal };
    } else if (paramVal === "trigger") {
      params[paramName] = "trigger";
      paramMeta[paramName] = { name: paramName, kind: "trigger", defaultValue: false };
    } else if (isEnumParam(paramVal)) {
      checkAllowedKeys(
        paramVal as unknown as Record<string, unknown>,
        ["enum", "default"],
        label,
        paramPath,
      );
      const values = validateEnumValues(paramVal.enum, paramVal.default, label, paramPath);
      const def = paramVal.default ?? values[0]!;
      params[paramName] = { enum: [...values] as [string, ...string[]], default: def };
      paramMeta[paramName] = {
        name: paramName,
        kind: "enum",
        defaultValue: def,
        values: [...values],
      };
    } else {
      fail(label, paramPath, `expected a finite number, boolean, "trigger", or enumParam(...)`);
    }
  }

  // 2. States (structure, motions, tags, speed, loop)
  const rawStates = raw["states"];
  if (!isPlainObject(rawStates) || Object.keys(rawStates).length === 0) {
    fail(label, "states", "expected at least one state");
  }
  const stateNames = Object.keys(rawStates);
  for (const stateName of stateNames) {
    if (!/^[\w-]+(\/[\w-]+)*$/.test(stateName)) {
      fail(label, `states.${stateName}`, `"${stateName}" is not a valid state name`);
    }
    if (stateNames.some((other) => other !== stateName && isInside(other, stateName))) {
      fail(label, `states.${stateName}`, `a group cannot also be a state`);
    }
  }

  // 3. Initial state & groups
  const initial = raw["initial"];
  if (typeof initial !== "string" || !stateNames.includes(initial)) {
    fail(label, "initial", `unknown initial state "${String(initial)}"`);
  }

  const rawGroups = raw["groups"] ?? {};
  if (!isPlainObject(rawGroups)) fail(label, "groups", "expected a groups object");
  const groups: Record<string, string> = {};
  for (const [groupName, groupStart] of Object.entries(rawGroups)) {
    if (
      typeof groupStart !== "string" ||
      !stateNames.includes(groupStart) ||
      !isInside(groupStart, groupName) ||
      groupStart === groupName
    ) {
      fail(label, `groups.${groupName}`, `expected a state inside group "${groupName}"`);
    }
    groups[groupName] = groupStart;
  }
  const groupNames = Object.keys(groups);

  // 4. Transitions (anyState first, then per-state)
  const usedIds = new Set<string>();
  const allTransitions: MachineTransitionMeta[] = [];

  const rawAnyState = raw["anyState"] ?? [];
  if (!Array.isArray(rawAnyState)) fail(label, "anyState", "expected an array of transitions");
  const anyStateConfigs: Record<string, unknown>[] = [];
  const anyStateMeta: MachineTransitionMeta[] = [];
  for (let i = 0; i < rawAnyState.length; i++) {
    const t = validateTransition(
      rawAnyState[i],
      "*",
      true,
      stateNames,
      groupNames,
      usedIds,
      label,
      `anyState[${i}]`,
    );
    anyStateConfigs.push(t.config);
    anyStateMeta.push(t.meta);
    allTransitions.push(t.meta);
  }

  const states: Record<string, unknown> = {};
  const statesMeta: Record<string, MachineStateMeta> = {};

  for (const stateName of stateNames) {
    const rawState = rawStates[stateName];
    const statePath = `states.${stateName}`;
    const clips: string[] = [];
    const motion = validateAndCloneMotion(rawState, params, label, statePath, "state", clips);
    const stateObj = rawState as Record<string, unknown>;

    const loop = normalizeLoop(stateObj["loop"], label, `${statePath}.loop`);
    const rawSpeed = stateObj["speed"] ?? 1;
    let speed: number | string = 1;
    if (typeof rawSpeed === "number") {
      if (!Number.isFinite(rawSpeed)) fail(label, `${statePath}.speed`, "expected a finite number");
      speed = rawSpeed;
    } else if (typeof rawSpeed === "string") {
      speed = assertNumberParam(params, rawSpeed, label, `${statePath}.speed`);
    } else {
      fail(label, `${statePath}.speed`, "expected a finite number or number parameter name");
    }

    const rawTags = stateObj["tags"] ?? [];
    if (!Array.isArray(rawTags)) fail(label, `${statePath}.tags`, "expected an array of strings");
    const tags: string[] = [];
    for (let i = 0; i < rawTags.length; i++) {
      const tag = rawTags[i];
      if (typeof tag !== "string" || tag.trim().length === 0) {
        fail(label, `${statePath}.tags[${i}]`, "expected a non-empty string tag");
      }
      if (!tags.includes(tag)) tags.push(tag);
    }

    const rawTransitions = stateObj["transitions"] ?? [];
    if (!Array.isArray(rawTransitions)) {
      fail(label, `${statePath}.transitions`, "expected an array of transitions");
    }
    const stateTransitions: Record<string, unknown>[] = [];
    const stateTransitionsMeta: MachineTransitionMeta[] = [];
    for (let i = 0; i < rawTransitions.length; i++) {
      const t = validateTransition(
        rawTransitions[i],
        stateName,
        false,
        stateNames,
        groupNames,
        usedIds,
        label,
        `${statePath}.transitions[${i}]`,
      );
      stateTransitions.push(t.config);
      stateTransitionsMeta.push(t.meta);
      allTransitions.push(t.meta);
    }

    states[stateName] = {
      ...motion.config,
      ...(stateObj["loop"] !== undefined && { loop }),
      ...(stateObj["speed"] !== undefined && { speed }),
      ...(stateObj["tags"] !== undefined && { tags }),
      ...(stateObj["transitions"] !== undefined && { transitions: stateTransitions }),
    };

    statesMeta[stateName] = {
      name: stateName,
      motion: motion.meta,
      loop,
      speed,
      tags,
      clips: [...new Set(clips)],
      transitions: stateTransitionsMeta,
    };
  }

  const metadata: MachineMetadata = {
    name,
    initial,
    params: paramMeta,
    states: statesMeta,
    groups,
    transitions: allTransitions,
    anyState: anyStateMeta,
  };

  const machine: Record<string, unknown> = {
    ...(raw["layers"] !== undefined && {
      layers: readLayers(raw["layers"], params, (path, reason) =>
        fail(label, ["layers", ...path].join("."), reason),
      ),
    }),
    name,
    params,
    initial,
    groups,
    states,
    anyState: anyStateConfigs,
    metadata,
  };
  Object.defineProperty(machine, DEFINED_MACHINE, {
    value: true,
    enumerable: false,
  });

  return deepFreeze(machine) as unknown as AnyDefinedMachine;
}

function stripMotionFields(state: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(state)) {
    if (key !== "clip" && key !== "at" && key !== "blend" && key !== "add") {
      out[key] = state[key];
    }
  }
  return out;
}

function copyMotionFields(source: Record<string, unknown>, target: Record<string, unknown>): void {
  for (const key of ["clip", "at", "blend", "add"] as const) {
    if (source[key] !== undefined) target[key] = source[key];
  }
}

/**
 * Composes a new validated animation state machine from `base` and `patch` without mutating `base`.
 * Existing state `transitions` and `anyState` append by default, or transform via `(prev) => next`.
 */
export function extendMachine<
  TBaseParams extends MachineParamsSchema,
  TBaseStates extends Record<string, unknown>,
  const TPatchParams extends MachineParamsSchema = {},
  const TPatchStates extends Record<string, unknown> = {},
  const TName extends string | undefined = undefined,
>(
  base: DefinedMachine<TBaseParams, TBaseStates, any>,
  patch: MachineExtendPatch<TBaseParams, TBaseStates, TPatchParams, TPatchStates, TName>,
): DefinedMachine<
  Omit<TBaseParams, keyof TPatchParams> & TPatchParams,
  Omit<TBaseStates, keyof TPatchStates> & TPatchStates,
  TName
>;
export function extendMachine<
  const TName extends string,
  TBaseParams extends MachineParamsSchema,
  TBaseStates extends Record<string, unknown>,
  const TPatchParams extends MachineParamsSchema = {},
  const TPatchStates extends Record<string, unknown> = {},
>(
  name: TName,
  base: DefinedMachine<TBaseParams, TBaseStates, any>,
  patch: Omit<
    MachineExtendPatch<TBaseParams, TBaseStates, TPatchParams, TPatchStates, TName>,
    "name"
  >,
): DefinedMachine<
  Omit<TBaseParams, keyof TPatchParams> & TPatchParams,
  Omit<TBaseStates, keyof TPatchStates> & TPatchStates,
  TName
>;
export function extendMachine(
  nameOrBase: string | AnyDefinedMachine,
  baseOrPatch: AnyDefinedMachine | object,
  maybePatch?: object,
): AnyDefinedMachine {
  let name: string | undefined;
  let base: AnyDefinedMachine;
  let patch: Record<string, unknown>;
  const hasExplicitNameArg = typeof nameOrBase === "string";
  if (hasExplicitNameArg) {
    if (nameOrBase.trim().length === 0) {
      fail("extendMachine", "name", "machine name must be a non-empty string");
    }
    name = nameOrBase;
    base = baseOrPatch as AnyDefinedMachine;
    patch = (maybePatch ?? {}) as Record<string, unknown>;
  } else {
    base = nameOrBase;
    patch = (baseOrPatch ?? {}) as Record<string, unknown>;
  }

  const label = name ? `machine "${name}"` : "extendMachine";
  if (!isDefinedMachine(base)) {
    fail(label, "", "expected a base machine created with defineMachine");
  }
  if (!isPlainObject(patch)) {
    fail(label, "", "expected a patch object");
  }
  checkAllowedKeys(
    patch,
    hasExplicitNameArg
      ? ["params", "initial", "groups", "states", "anyState", "layers"]
      : ["name", "params", "initial", "groups", "states", "anyState", "layers"],
    label,
    "",
  );
  if (!hasExplicitNameArg && Object.hasOwn(patch, "name") && patch["name"] !== undefined) {
    const patchName = patch["name"];
    if (typeof patchName !== "string" || patchName.trim().length === 0) {
      fail(label, "name", "machine name must be a non-empty string");
    }
    name = patchName;
  }

  const mergedParams: Record<string, MachineParamSchema> = { ...base.params };
  if (patch["params"] !== undefined) {
    if (!isPlainObject(patch["params"])) fail(label, "params", "expected a params object");
    for (const [k, v] of Object.entries(patch["params"])) {
      if (v === undefined) delete mergedParams[k];
      else mergedParams[k] = v as MachineParamSchema;
    }
  }

  const mergedGroups: Record<string, string> = { ...base.groups };
  if (patch["groups"] !== undefined) {
    if (!isPlainObject(patch["groups"])) fail(label, "groups", "expected a groups object");
    for (const [k, v] of Object.entries(patch["groups"])) {
      if (v === undefined) delete mergedGroups[k];
      else mergedGroups[k] = v as string;
    }
  }

  const mergedStates: Record<string, Record<string, unknown>> = {};
  for (const [stateName, stateVal] of Object.entries(base.states)) {
    mergedStates[stateName] = { ...(stateVal as Record<string, unknown>) };
  }

  if (patch["states"] !== undefined) {
    if (!isPlainObject(patch["states"])) fail(label, "states", "expected a states object");
    for (const [stateName, patchState] of Object.entries(patch["states"])) {
      if (patchState === undefined) {
        delete mergedStates[stateName];
        continue;
      }
      if (!isPlainObject(patchState)) fail(label, `states.${stateName}`, "expected a state object");
      const prev = mergedStates[stateName];
      if (!prev) {
        mergedStates[stateName] = { ...patchState };
        continue;
      }
      checkAllowedKeys(
        patchState,
        ["clip", "at", "blend", "add", "loop", "speed", "tags", "transitions"],
        label,
        `states.${stateName}`,
      );

      const hasNewMotion =
        patchState["clip"] !== undefined ||
        patchState["blend"] !== undefined ||
        patchState["add"] !== undefined;
      const nextState = hasNewMotion ? stripMotionFields(prev) : { ...prev };
      if (hasNewMotion) {
        copyMotionFields(patchState, nextState);
      } else if (Object.hasOwn(patchState, "at")) {
        if (patchState["at"] === undefined) delete nextState["at"];
        else nextState["at"] = patchState["at"];
      }
      if (Object.hasOwn(patchState, "loop")) {
        if (patchState["loop"] === undefined) delete nextState["loop"];
        else nextState["loop"] = patchState["loop"];
      }
      if (Object.hasOwn(patchState, "speed")) {
        if (patchState["speed"] === undefined) delete nextState["speed"];
        else nextState["speed"] = patchState["speed"];
      }

      if (Object.hasOwn(patchState, "tags")) {
        const rawTags = patchState["tags"];
        if (rawTags === undefined) delete nextState["tags"];
        else {
          nextState["tags"] =
            typeof rawTags === "function"
              ? rawTags((prev["tags"] as readonly string[] | undefined) ?? [])
              : rawTags;
        }
      }

      if (Object.hasOwn(patchState, "transitions")) {
        const prevTransitions = (prev["transitions"] as readonly unknown[] | undefined) ?? [];
        const rawTransitions = patchState["transitions"];
        if (rawTransitions === undefined) delete nextState["transitions"];
        else {
          nextState["transitions"] =
            typeof rawTransitions === "function"
              ? rawTransitions(prevTransitions)
              : Array.isArray(rawTransitions)
                ? [...prevTransitions, ...rawTransitions]
                : rawTransitions;
        }
      }

      mergedStates[stateName] = nextState;
    }
  }

  let mergedAnyState: unknown = [...base.anyState];
  if (Object.hasOwn(patch, "anyState")) {
    const rawAny = patch["anyState"];
    mergedAnyState =
      typeof rawAny === "function"
        ? rawAny([...base.anyState])
        : Array.isArray(rawAny)
          ? [...base.anyState, ...rawAny]
          : rawAny;
  }

  const mergedConfig = {
    layers: patch["layers"] ?? base.layers,
    params: mergedParams,
    initial: (patch["initial"] ?? base.initial) as string,
    ...(Object.keys(mergedGroups).length > 0 && { groups: mergedGroups }),
    states: mergedStates,
    anyState: mergedAnyState,
  };

  return name !== undefined
    ? defineMachine(name, mergedConfig as never)
    : defineMachine(mergedConfig as never);
}
