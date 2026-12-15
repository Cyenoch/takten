import type { EntityId, World } from "@takten/ecs";
import type { App } from "@takten/core";

import { planBoard, type Board, type BoardDocs, type BoardSlot, type SquadBoard } from "./board";
import type {
  CheckDoc,
  ConsiderationDoc,
  Curve,
  NodeDoc,
  OptionDoc,
  Params,
  StateDoc,
  TransitionDoc,
} from "./doc";
import type { TurnKind } from "./squad";

export type Status = "success" | "failure" | "running";

/** What an action or check works with. The same object is used for every agent: do not keep it. */
export interface Mind<B extends BoardDocs = BoardDocs, Q extends BoardDocs = {}> {
  readonly app: App;
  readonly world: World;
  readonly entity: EntityId;
  readonly board: Board<B>;
  /** What its squad knows together; undefined without a squad. What one member writes, the next to think reads. */
  readonly squad: Board<Q> | undefined;
  /** Current simulation step. */
  readonly step: number;
  /** Steps since the action started; 0 the first time. 0 in checks. */
  readonly elapsed: number;
  /**
   * Says in `tick` that this action now uses a part of the entity, e.g. `"walk"`. A `priority` node runs the new
   * branch before it stops the old one: `owns` tells the old one's `stop` whether that part is still its own.
   */
  claim(part: string): void;
  /** In `stop`: no other action has claimed the part in this thought. */
  owns(part: string): boolean;
}

/**
 * Actions and checks keep no state of their own: what must last goes to the blackboard or to components. Add, remove
 * and destroy through `world.commands`.
 */
export interface Action<B extends BoardDocs = BoardDocs, P = Params, Q extends BoardDocs = {}> {
  /** Parameters a tree may set, with their defaults. */
  readonly params?: P;
  tick(mind: Mind<B, Q>, params: P): Status;
  /** It was running and something else is done instead. Not called when it ends by itself. */
  stop?(mind: Mind<B, Q>, params: P): void;
}

export interface Check<B extends BoardDocs = BoardDocs, P = Params, Q extends BoardDocs = {}> {
  readonly params?: P;
  test(mind: Mind<B, Q>, params: P): boolean;
}

/** A number about the situation, for utility nodes: a distance, the health left. Must not change anything. */
export interface Score<B extends BoardDocs = BoardDocs, P = Params, Q extends BoardDocs = {}> {
  readonly params?: P;
  value(mind: Mind<B, Q>, params: P): number;
}

/** A brain of any type, as the engine runs it. @internal */
export interface AnyBrain {
  readonly name: string;
  readonly slots: ReadonlyMap<string, BoardSlot>;
  readonly squad: SquadBoard | undefined;
  readonly actions: ReadonlyMap<string, Action>;
  readonly checks: ReadonlyMap<string, Check>;
  readonly scores: ReadonlyMap<string, Score>;
}

type Given<P> = {
  readonly [K in keyof P]?: P[K] extends number ? number : P[K] extends boolean ? boolean : string;
};

/** A blackboard with the actions and checks that use it. Trees are written with its functions, or as JSON. */
export interface Brain<B extends BoardDocs, A, C, S = unknown> extends AnyBrain {
  /** Carries the type of the blackboard. */
  readonly board: B;
  act<K extends keyof A & string>(name: K, params?: Given<A[K]>): NodeDoc;
  check<K extends keyof C & string>(name: K, params?: Given<C[K]>): CheckDoc;
  checkNot<K extends keyof C & string>(name: K, params?: Given<C[K]>): CheckDoc;
  guard<K extends keyof C & string>(name: K, child: NodeDoc, params?: Given<C[K]>): NodeDoc;
  /** `consider("distance", 200, 0)`: 0 at a distance of 200, 1 at 0. */
  consider<K extends keyof S & string>(
    name: K,
    from: number,
    to: number,
    options?: { readonly curve?: Curve; readonly params?: Given<S[K]> },
  ): ConsiderationDoc;
}

/** Define it once at module level. Its name is how tree files refer to it. */
export function defineBrain<
  const B extends BoardDocs,
  A,
  C,
  S = {},
  Q extends BoardDocs = {},
>(def: {
  readonly name: string;
  readonly board: B;
  readonly squad?: SquadBoard<Q>;
  readonly actions: { readonly [K in keyof A]: Action<B, A[K], Q> };
  readonly checks: { readonly [K in keyof C]: Check<B, C[K], Q> };
  readonly scores?: { readonly [K in keyof S]: Score<B, S[K], Q> };
}): Brain<B, A, C, S> {
  const ref = (name: string, params?: object) => ({
    name,
    ...(params ? { with: params as Params } : {}),
  });
  return {
    name: def.name,
    board: def.board,
    slots: planBoard(def.name, def.board),
    squad: def.squad,
    // The engine hands each function the blackboard and the parameters it was defined with.
    actions: new Map(Object.entries(def.actions)) as unknown as ReadonlyMap<string, Action>,
    checks: new Map(Object.entries(def.checks)) as unknown as ReadonlyMap<string, Check>,
    scores: new Map(Object.entries(def.scores ?? {})) as unknown as ReadonlyMap<string, Score>,
    act: (name, params) => ({ type: "act", ...ref(name, params) }),
    check: (name, params) => ({ type: "check", ...ref(name, params) }),
    checkNot: (name, params) => ({ type: "check", not: true, ...ref(name, params) }),
    guard: (name, child, params) => ({ type: "guard", child, ...ref(name, params) }),
    consider: (name, from, to, { curve = "linear", params } = {}) => ({
      ...ref(name, params),
      from,
      to,
      curve,
    }),
  };
}

export const sequence = (...children: readonly NodeDoc[]): NodeDoc => ({
  type: "sequence",
  children,
});
export const selector = (...children: readonly NodeDoc[]): NodeDoc => ({
  type: "selector",
  children,
});
export const priority = (...children: readonly NodeDoc[]): NodeDoc => ({
  type: "priority",
  children,
});
export const parallel = (until: "all" | "one", ...children: readonly NodeDoc[]): NodeDoc => ({
  type: "parallel",
  until,
  children,
});
export const invert = (child: NodeDoc): NodeDoc => ({ type: "invert", child });
export const succeed = (child: NodeDoc): NodeDoc => ({ type: "succeed", child });
export const repeat = (times: number, child: NodeDoc): NodeDoc => ({
  type: "repeat",
  times,
  child,
});
export const cooldown = (steps: number, child: NodeDoc): NodeDoc => ({
  type: "cooldown",
  steps,
  child,
});
export const timeout = (steps: number, child: NodeDoc): NodeDoc => ({
  type: "timeout",
  steps,
  child,
});
export const turn = (kind: TurnKind, child: NodeDoc, priority = 0): NodeDoc => ({
  type: "turn",
  kind,
  priority,
  child,
});
export const wait = (steps: number): NodeDoc => ({ type: "wait", steps });
export const utility = (momentum: number, ...options: readonly OptionDoc[]): NodeDoc => ({
  type: "utility",
  momentum,
  options,
});
export const option = (
  child: NodeDoc,
  score: readonly ConsiderationDoc[],
  weight = 1,
): OptionDoc => ({ child, score, weight });
/** State names are checked: `machine("patrol", { patrol: { child }, ... }, [{ from: "patrol", to: "chase", when }])`. */
export const machine = <const S extends Readonly<Record<string, StateDoc>>>(
  start: keyof S & string,
  states: S,
  transitions: readonly TransitionDoc<keyof S & string>[],
): NodeDoc => ({ type: "machine", start, states, transitions });
