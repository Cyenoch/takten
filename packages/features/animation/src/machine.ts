import { v2 } from "@takten/math";
import { easeId } from "@takten/tween";

import { blendWeights, nearestPoint } from "./blendSpace";
import type { Clip } from "./clip";
import { MAX_FADING_POINTS } from "./components";
import { parseCondition, type ParameterDocs, type ParameterValues, type Test } from "./condition";
import { readLayers, takeKey, type MachineLayerDoc, type ClipRef3D } from "./layerSource";
import type { ModelBindingData } from "./modelData";
import type { MachineData } from "./data";
import {
  isInside,
  type AnyDefinedMachine,
  type EnumParamDef,
  type MachineParamsSchema,
  type MachineStateConfig,
  type MachineTransitionConfig,
  type TransitionContext,
  type TransitionPredicate,
} from "./machineDef";
import type { MachineDoc, MotionDoc, StateDoc } from "./machineDoc";
import { TICKS_PER_STEP, toFadeSteps, type LoopMode } from "./time";

export { isInside };

export interface BlendMotion {
  readonly kind: "blend";
  readonly x: number;
  /** -1 for a one-dimensional space. */
  readonly y: number;
  readonly nearest: boolean;
  /** Above 0 the weights change over time, and are in `AnimationStateMachine.fading` from `firstWeight` on. */
  readonly fadeSteps: number;
  readonly firstWeight: number;
  readonly xs: readonly number[];
  readonly ys: readonly number[];
  readonly motions: readonly Motion[];
  readonly weights: number[];
}

export type Motion =
  | {
      readonly kind: "clip";
      readonly clip: number;
      readonly take?: Clip;
      /** Index of the parameter that holds the time in seconds, or -1 to play it. */
      readonly at: number;
    }
  | BlendMotion
  | {
      readonly kind: "add";
      readonly base: Motion;
      readonly delta: Motion;
      /** Parameter index, or -1 for full weight. */
      readonly weight: number;
    };

export interface Transition {
  /** Index in `Machine.transitionIds`. */
  readonly index: number;
  /** Index of the state it enters. */
  readonly to: number;
  readonly priority: number;
  /**
   * The state or group this transition leads to, if the machine is already there. While it applies, it keeps the
   * machine there against transitions of lower priority instead of starting the state over.
   */
  readonly holds: string | undefined;
  readonly when: Test | undefined;
  readonly atEnd: boolean;
  readonly afterSteps: number;
  readonly fadeSteps: number;
  readonly ease: number;
  readonly sync: boolean;
}

export interface State {
  readonly name: string;
  readonly motion: Motion;
  readonly loop?: LoopMode | undefined;
  /** Parameter index, or -1 for the constant `speed`. */
  readonly speedParameter: number;
  readonly speed: number;
  /** Every blend space of the motion whose points fade. */
  readonly fading: readonly BlendMotion[];
  /** Everything that can be taken from here, best first. */
  readonly transitions: readonly Transition[];
}

/** A state machine ready to run. Immutable, so it needs no place in the Arena. */
export interface Machine {
  readonly layers?: readonly MachineLayerDoc[];
  readonly references?: Readonly<Record<string, ModelBindingData>>;
  readonly modelTake?: (ref: Exclude<ClipRef3D, string>) => ModelBindingData | undefined;
  readonly handles?: readonly number[];
  readonly name: string;
  readonly parameters: MachineParamsSchema;
  readonly parameterNames: readonly string[];
  readonly enumIndices: ReadonlyMap<string, ReadonlyMap<string, number>>;
  readonly start: number;
  readonly states: readonly State[];
  readonly transitionIds: readonly string[];
  /** @internal Binds transient transition-predicate context without per-step heap allocations. */
  readonly beginEval?: (
    values: ParameterValues,
    time: number,
    normalizedTime: number,
    atEnd: boolean,
    state: string,
  ) => void;
  /** @internal */
  readonly endEval?: () => void;
}

type PlayedState = Extract<StateDoc, { readonly machine?: undefined }>;

const NO_ENUMS: ReadonlyMap<string, ReadonlyMap<string, number>> = new Map();
const EMPTY_VALUES: ParameterValues = { get: () => 0 };

function createMotionCompiler(
  name: string,
  parameterNames: readonly string[],
  stepDt: number,
  clip: (name: string) => number,
  take?: (ref: Exclude<ClipRef3D, string>) => Clip,
) {
  const index = (parameter: string | undefined) =>
    parameter === undefined ? -1 : parameterNames.indexOf(parameter);
  let fadingPoints = 0;

  const compileMotion = (motion: MotionDoc, fading: BlendMotion[]): Motion => {
    if (motion.clip !== undefined) {
      const ref = motion.clip;
      if (typeof ref === "string") return { kind: "clip", clip: clip(ref), at: index(motion.at) };
      if (!take) throw new Error(name + ": unresolved take " + takeKey(ref));
      return { kind: "clip", clip: 0, take: take(ref), at: index(motion.at) };
    }
    if (motion.add !== undefined) {
      const { base, delta, weight } = motion.add;
      return {
        kind: "add",
        base: compileMotion(base, fading),
        delta: compileMotion(delta, fading),
        weight: index(weight),
      };
    }
    const { x, y, nearest = false, fade = 0, points } = motion.blend;
    const list = Object.keys(points)
      .sort()
      .map((id) => points[id] as (typeof points)[string]);
    const firstWeight = fadingPoints;
    if (fade > 0) fadingPoints += list.length;
    if (fadingPoints > MAX_FADING_POINTS) {
      throw new Error(
        `[animation] ${name}: blend spaces with "fade" have more than ${MAX_FADING_POINTS} points together`,
      );
    }
    const blend: BlendMotion = {
      kind: "blend",
      x: index(x),
      y: index(y),
      nearest,
      fadeSteps: toFadeSteps(fade, stepDt),
      firstWeight,
      xs: list.map((p) => p.x),
      ys: list.map((p) => p.y ?? 0),
      motions: list.map((point) => compileMotion(point, fading)),
      weights: list.map(() => 0),
    };
    if (blend.fadeSteps > 0) fading.push(blend);
    return blend;
  };

  return { index, compileMotion };
}

/** Turns compiled data into a machine for this App. `clip` turns a clip name into its handle. */
export function loadMachine(
  name: string,
  doc: MachineData,
  stepDt: number,
  clip: (name: string) => number,
  take?: (ref: Exclude<ClipRef3D, string>) => Clip,
): Machine {
  const parameters = doc.parameters ?? {};
  const parameterNames = Object.keys(parameters).sort();
  const stateNames = Object.keys(doc.states).sort();
  const { index, compileMotion } = createMotionCompiler(name, parameterNames, stepDt, clip, take);

  const transitionIds = Object.keys(doc.transitions ?? {}).sort();
  const transitions = transitionIds.map((id, idx) => {
    const t = (doc.transitions ?? {})[id] as NonNullable<MachineDoc["transitions"]>[string];
    const target = doc.groups?.[t.to] ?? t.to;
    return {
      doc: t,
      compiled: {
        index: idx,
        to: stateNames.indexOf(target),
        priority: t.priority ?? 0,
        when:
          t.when === undefined
            ? undefined
            : parseCondition(t.when, parameterNames, parameters as ParameterDocs),
        atEnd: t.atEnd ?? false,
        afterSteps: Math.round((t.after ?? 0) / stepDt),
        fadeSteps: toFadeSteps(t.duration ?? 0, stepDt),
        ease: easeId(t.ease ?? "linear"),
        sync: t.sync ?? false,
      } satisfies Omit<Transition, "holds">,
    };
  });
  transitions.sort((a, b) => b.compiled.priority - a.compiled.priority);

  return {
    name,
    parameters,
    parameterNames,
    ...(doc.layers !== undefined && {
      layers: readLayers(doc.layers, parameters, (path, reason) => {
        throw new Error(name + "/layers/" + path.join("/") + ": " + reason);
      }),
    }),
    ...(doc.references && { references: doc.references }),
    enumIndices: NO_ENUMS,
    start: stateNames.indexOf(doc.start),
    transitionIds,
    states: stateNames.map((state) => {
      const played = doc.states[state] as StateDoc;
      if (played.machine !== undefined) {
        throw new Error(
          `[animation] ${name}: state "${state}" stands for a machine that was not compiled in`,
        );
      }
      const { speed = 1, ...motion } = played as PlayedState;
      const fading: BlendMotion[] = [];
      return {
        name: state,
        motion: compileMotion(motion, fading),
        fading,
        speedParameter: typeof speed === "string" ? index(speed) : -1,
        speed: typeof speed === "string" ? 1 : speed,
        transitions: transitions
          .filter(({ doc: t }) => isInside(state, t.from))
          .map(({ doc: t, compiled }) => ({
            ...compiled,
            // Only a transition that names this very state as its origin starts it over.
            holds: t.from !== state && isInside(state, t.to) ? t.to : undefined,
          })),
      };
    }),
  };
}

function buildEvalContext(
  parameterNames: readonly string[],
  parameters: MachineParamsSchema,
): {
  readonly ctx: TransitionContext;
  readonly beginEval: NonNullable<Machine["beginEval"]>;
  readonly endEval: NonNullable<Machine["endEval"]>;
} {
  const bound = {
    values: EMPTY_VALUES,
    time: 0,
    normalizedTime: 0,
    atEnd: false,
    state: "",
  };
  const paramsView: Record<string, unknown> = {};
  for (let i = 0; i < parameterNames.length; i++) {
    const paramName = parameterNames[i]!;
    const def = parameters[paramName];
    const slot = i;
    Object.defineProperty(paramsView, paramName, {
      enumerable: true,
      get() {
        const raw = bound.values.get(slot);
        if (typeof def === "number") return raw;
        if (typeof def === "object" && def !== null && "enum" in def) {
          return def.enum[raw] ?? def.enum[0];
        }
        return raw !== 0;
      },
    });
  }
  Object.freeze(paramsView);
  const ctx: TransitionContext = Object.freeze({
    params: paramsView,
    get time() {
      return bound.time;
    },
    get normalizedTime() {
      return bound.normalizedTime;
    },
    get atEnd() {
      return bound.atEnd;
    },
    get state() {
      return bound.state;
    },
  });
  return {
    ctx,
    beginEval(values, time, normalizedTime, atEnd, state) {
      bound.values = values;
      bound.time = time;
      bound.normalizedTime = normalizedTime;
      bound.atEnd = atEnd;
      bound.state = state;
    },
    endEval() {
      bound.values = EMPTY_VALUES;
      bound.state = "";
    },
  };
}

/** Turns a TS-as-Data `DefinedMachine` into a runtime `Machine` for this App. */
export function loadDefinedMachine(
  name: string,
  def: AnyDefinedMachine,
  stepDt: number,
  clip: (name: string) => number,
  take?: (ref: Exclude<ClipRef3D, string>) => Clip,
): Machine {
  const parameters = def.params as MachineParamsSchema;
  const parameterNames = Object.keys(parameters).sort();
  const enumIndices = new Map<string, ReadonlyMap<string, number>>();
  for (const paramName of parameterNames) {
    const schema = parameters[paramName];
    if (typeof schema === "object" && schema !== null && "enum" in schema) {
      const map = new Map<string, number>();
      schema.enum.forEach((value, idx) => map.set(value, idx));
      enumIndices.set(paramName, map);
    }
  }
  const stateNames = Object.keys(def.states).sort();
  const { index, compileMotion } = createMotionCompiler(name, parameterNames, stepDt, clip, take);
  const { ctx, beginEval, endEval } = buildEvalContext(parameterNames, parameters);

  const transitionIds = def.metadata.transitions.map((t) => t.id);
  const indexById = new Map<string, number>(transitionIds.map((id, idx) => [id, idx]));

  interface PreparedTransition {
    readonly toPlace: string;
    readonly allowSelf: boolean;
    readonly isAnyState: boolean;
    readonly order: number;
    readonly compiled: Transition;
  }

  let nextOrder = 0;
  const compileTransition = (
    t: MachineTransitionConfig<any, any, any>,
    id: string,
    isAnyState: boolean,
  ): PreparedTransition => {
    const target = def.groups[t.to] ?? t.to;
    const whenFn = t.when as TransitionPredicate | undefined;
    return {
      toPlace: t.to,
      allowSelf: t.allowSelf ?? !isAnyState,
      isAnyState,
      order: nextOrder++,
      compiled: {
        index: indexById.get(id)!,
        to: stateNames.indexOf(target),
        priority: t.priority ?? 0,
        holds: undefined,
        when: whenFn === undefined ? undefined : () => whenFn(ctx),
        atEnd: t.atEnd ?? false,
        afterSteps: Math.round((t.after ?? 0) / stepDt),
        fadeSteps: toFadeSteps(t.fade ?? 0, stepDt),
        ease: easeId(t.ease ?? "linear"),
        sync: t.sync ?? false,
      },
    };
  };

  const anyStateTransitions = def.anyState.map((t, idx) =>
    compileTransition(t, def.metadata.anyState[idx]!.id, true),
  );

  const states: State[] = stateNames.map((stateName) => {
    const stateDef = def.states[stateName] as MachineStateConfig<any, any, any>;
    const meta = def.metadata.states[stateName]!;
    const {
      speed = 1,
      loop: _loop,
      tags: _tags,
      transitions: stateTrans = [],
      ...motion
    } = stateDef;
    const fading: BlendMotion[] = [];
    const localTransitions = stateTrans.map((t, idx) =>
      compileTransition(t, meta.transitions[idx]!.id, false),
    );
    const combined = [...anyStateTransitions, ...localTransitions]
      .filter((item) => item.isAnyState || item.allowSelf || !isInside(stateName, item.toPlace))
      .sort((a, b) => b.compiled.priority - a.compiled.priority || a.order - b.order)
      .map((item) =>
        item.isAnyState && !item.allowSelf && isInside(stateName, item.toPlace)
          ? { ...item.compiled, holds: item.toPlace }
          : item.compiled,
      );

    return {
      name: stateName,
      motion: compileMotion(motion as unknown as MotionDoc, fading),
      loop: meta.loop,
      fading,
      speedParameter: typeof speed === "string" ? index(speed) : -1,
      speed: typeof speed === "string" ? 1 : speed,
      transitions: combined,
    };
  });

  return {
    name,
    parameters,
    parameterNames,
    enumIndices,
    ...(def.layers && { layers: def.layers }),
    start: stateNames.indexOf(def.initial),
    states,
    transitionIds,
    beginEval,
    endEval,
  };
}

/** The transition to take now, if any. */
export function chooseTransition(
  machine: Machine,
  from: State,
  applies: (t: Transition) => boolean,
): Transition | undefined {
  let held: Transition | undefined;
  for (const t of from.transitions) {
    if (held?.holds !== undefined && t.priority < held.priority) {
      if (!isInside((machine.states[t.to] as State).name, held.holds)) continue;
    }
    if (!applies(t)) continue;
    if (t.holds === undefined) return t;
    held ??= t;
  }
  return undefined;
}

/**
 * The transition to take first on the shortest way from one state to another. Nothing if there is no way. Conditions
 * do not count: whoever travels has decided already.
 */
export function firstHop(machine: Machine, from: number, to: number): Transition | undefined {
  const reached = new Map<number, Transition | undefined>([[from, undefined]]);
  // Grows as it runs. The first transition to reach a state wins, so ties go to the better one.
  const queue = [from];
  for (const at of queue) {
    for (const t of (machine.states[at] as State).transitions) {
      if (t.holds !== undefined || reached.has(t.to)) continue;
      reached.set(t.to, reached.get(at) ?? t);
      queue.push(t.to);
    }
  }
  return reached.get(to);
}

/** Moves the weights of a fading blend space one step towards its closest point, or all the way at once. */
export function advanceFading(
  { x, y, xs, ys, fadeSteps, firstWeight }: BlendMotion,
  values: ParameterValues,
  fading: ParameterValues & { set(index: number, value: number): void },
  atOnce: boolean,
  steps = 1,
): void {
  const best = nearestPoint(xs, ys, values.get(x), y < 0 ? 0 : values.get(y));
  const before = fading.get(firstWeight + best);
  const sum = before + steps / fadeSteps;
  // The sum of n times 1 / n can miss 1 by a rounding error.
  const after = atOnce || sum > 1 - 1e-9 ? 1 : sum;
  for (let i = 0; i < xs.length; i++) {
    const at = firstWeight + i;
    if (i === best) fading.set(at, after);
    else fading.set(at, after === 1 ? 0 : (fading.get(at) * (1 - after)) / (1 - before));
  }
}

/** Clips a motion plays right now and how much of each. */
export class Leaves {
  readonly clips: Clip[] = [];
  readonly weights: number[] = [];
  readonly additive: boolean[] = [];
  /** Ticks into the clip where a parameter decides that; -1 for clips that play. */
  readonly fixed: number[] = [];

  constructor(
    private readonly clipOf: (handle: number) => Clip,
    private readonly stepDt: number,
  ) {}

  /** `fading` are the weights of the blend spaces that change over time. */
  collect(motion: Motion, values: ParameterValues, fading: ParameterValues): this {
    this.clips.length = 0;
    this.weights.length = 0;
    this.additive.length = 0;
    this.fixed.length = 0;
    this.add(motion, values, fading, 1, false);
    return this;
  }

  /** Index of the playing clip that counts most: it sends the events. 0 if none plays. */
  main(): number {
    let best = -1;
    for (let i = 0; i < this.clips.length; i++) {
      if (this.additive[i] || (this.fixed[i] as number) >= 0) continue;
      if (best < 0 || (this.weights[i] as number) > (this.weights[best] as number)) best = i;
    }
    return Math.max(0, best);
  }

  /** Length of one round in ticks: clips of different lengths are stretched to stay in step. */
  length(): number {
    let total = 0;
    let weight = 0;
    for (let i = 0; i < this.clips.length; i++) {
      if (this.additive[i] || (this.fixed[i] as number) >= 0) continue;
      total += (this.weights[i] as number) * (this.clips[i] as Clip).length;
      weight += this.weights[i] as number;
    }
    return weight > 0 ? total / weight : (this.clips[0] as Clip).length;
  }

  private add(
    motion: Motion,
    values: ParameterValues,
    fading: ParameterValues,
    weight: number,
    additive: boolean,
  ): void {
    if (motion.kind === "clip") {
      const clip = motion.take ?? this.clipOf(motion.clip);
      this.clips.push(clip);
      this.weights.push(weight);
      this.additive.push(additive);
      const ticks = motion.at < 0 ? -1 : (values.get(motion.at) / this.stepDt) * TICKS_PER_STEP;
      this.fixed.push(motion.at < 0 ? -1 : v2.clamp(Math.round(ticks), 0, clip.length));
      return;
    }
    if (motion.kind === "add") {
      this.add(motion.base, values, fading, weight, additive);
      const amount = motion.weight < 0 ? 1 : values.get(motion.weight);
      if (amount !== 0) this.add(motion.delta, values, fading, weight * amount, true);
      return;
    }
    const { weights, firstWeight } = motion;
    if (motion.fadeSteps > 0) {
      for (let i = 0; i < weights.length; i++) weights[i] = fading.get(firstWeight + i);
    } else {
      const y = motion.y < 0 ? 0 : values.get(motion.y);
      blendWeights(motion.xs, motion.ys, values.get(motion.x), y, motion.nearest, weights);
    }
    for (let i = 0; i < weights.length; i++) {
      const w = weights[i] as number;
      if (w > 0) this.add(motion.motions[i] as Motion, values, fading, weight * w, additive);
    }
  }
}

/** What a parameter holds when the machine starts. */
export function startValue(machine: Machine, parameter: string): number {
  const value = machine.parameters[parameter];
  if (typeof value === "number") return value;
  if (typeof value === "object" && value !== null && "enum" in value) {
    const def = (value as EnumParamDef).default ?? (value as EnumParamDef).enum[0];
    return Math.max(0, (value as EnumParamDef).enum.indexOf(def));
  }
  return value === true ? 1 : 0;
}

/** Length of one round of a state that mixes clips: they share this time and stretch to fit it. */
export const MIXED_LENGTH = 2 ** 28;

export const lengthOfMotion = (motion: Motion, clipOf: (handle: number) => Clip): number =>
  motion.kind === "clip" ? (motion.take ?? clipOf(motion.clip)).length : MIXED_LENGTH;

/** Every playing clip of a motion must loop the same way: they share one playback time. */
export function loopModeOf(motion: Motion, clipOf: (handle: number) => Clip): LoopMode {
  return playingLoopMode(motion, clipOf) ?? "loop";
}

/** The loop mode of a state, or an error that says where the clips do not fit together. */
export function loopModeOfState(
  machine: Machine,
  state: State,
  clipOf: (handle: number) => Clip,
): LoopMode {
  if (state.loop !== undefined) return state.loop;
  try {
    return loopModeOf(state.motion, clipOf);
  } catch (cause) {
    const reason = (cause as Error).message;
    throw new Error(`[animation] ${machine.name}, state "${state.name}": ${reason}`, { cause });
  }
}

export function modelLeaves(motion: Motion): Extract<Motion, { kind: "clip" }>[] {
  if (motion.kind === "clip") return [motion];
  if (motion.kind === "add") return [...modelLeaves(motion.base), ...modelLeaves(motion.delta)];
  return motion.motions.flatMap(modelLeaves);
}

/** Handles of every clip a motion can play. */
export function clipsOf(motion: Motion): number[] {
  return modelLeaves(motion).flatMap((leaf) => (leaf.take ? [] : [leaf.clip]));
}

function playingLoopMode(motion: Motion, clipOf: (handle: number) => Clip): LoopMode | undefined {
  if (motion.kind === "clip")
    return motion.at < 0 ? (motion.take ?? clipOf(motion.clip)).loop : undefined;
  if (motion.kind === "add") return playingLoopMode(motion.base, clipOf);
  const modes = motion.motions
    .map((m) => playingLoopMode(m, clipOf))
    .filter((mode) => mode !== undefined);
  if (modes.some((mode) => mode !== modes[0])) {
    throw new Error(`the clips of a blend space must have the same loop mode, got ${modes.join()}`);
  }
  return modes[0];
}
