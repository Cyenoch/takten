import { NULL_ENTITY, type EntityId, type World } from "@takten/ecs";

import { hashString } from "@takten/math";

import { MAX_BOARD } from "./components";

export interface Point {
  readonly x: number;
  readonly y: number;
}

/** Keys with their first values, which also fix the types. `"entity"` starts as no entity. */
export type BoardDocs = Readonly<Record<string, number | boolean | "entity" | Point>>;

export type BoardValue<T> = T extends "entity"
  ? EntityId
  : T extends number
    ? number
    : T extends boolean
      ? boolean
      : Point;

/** What an agent knows. A wrong key or type does not compile. */
export interface Board<B extends BoardDocs> {
  get<K extends keyof B & string>(key: K): BoardValue<B[K]>;
  set<K extends keyof B & string>(key: K, value: BoardValue<B[K]>): void;
}

export interface BoardSlot {
  readonly at: number;
  readonly initial: number | boolean | "entity" | Point;
}

export function planBoard(name: string, docs: BoardDocs): ReadonlyMap<string, BoardSlot> {
  const slots = new Map<string, BoardSlot>();
  let at = 0;
  for (const key of Object.keys(docs).sort()) {
    const initial = docs[key] as BoardSlot["initial"];
    slots.set(key, { at, initial });
    at += typeof initial === "object" ? 2 : 1;
  }
  if (at > MAX_BOARD) {
    throw new Error(`[ai] the blackboard of "${name}" needs ${at} numbers, at most ${MAX_BOARD}`);
  }
  return slots;
}

/** What the members of a squad know together. Several brains may use the same one. */
export interface SquadBoard<Q extends BoardDocs = BoardDocs> {
  /** Carries the type. */
  readonly board: Q;
  readonly name: string;
  /** Says in the Arena what the numbers of a squad mean. @internal */
  readonly id: number;
  /** @internal */
  readonly slots: ReadonlyMap<string, BoardSlot>;
}

/** Define it once at module level and pass it to every brain of the squad. */
export function defineSquadBoard<const Q extends BoardDocs>(name: string, board: Q): SquadBoard<Q> {
  const slots = planBoard(name, board);
  return { board, name, slots, id: hashString(JSON.stringify([name, ...slots])) || 1 };
}

export function writeSlot(
  world: World,
  out: { [index: number]: number },
  base: number,
  { at, initial }: BoardSlot,
  value: unknown,
): void {
  if (typeof initial === "object") {
    const { x, y } = value as Point;
    world.markMutated();
    out[base + at] = x;
    out[base + at + 1] = y;
  } else {
    const next = value === "entity" ? NULL_ENTITY : Number(value);
    world.markMutated();
    out[base + at] = next;
  }
}

export function readSlot(
  from: { readonly [index: number]: number },
  base: number,
  { at, initial }: BoardSlot,
): number | boolean | Point {
  const value = from[base + at] as number;
  if (typeof initial === "object") return { x: value, y: from[base + at + 1] as number };
  return typeof initial === "boolean" ? value !== 0 : value;
}
