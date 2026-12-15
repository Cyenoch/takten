import type { BusEffect } from "./busEffects";

declare const BUS_ID: unique symbol;

export type BusId = number & { readonly [BUS_ID]: true };

export type Buses<TName extends string = never> = Readonly<
  Record<"master" | "music" | "sfx" | TName, BusId>
>;

export interface BusDef<TParent extends string = string> {
  /** The bus it feeds, one that is defined before it. Default: `master`. */
  readonly parent?: "master" | "music" | "sfx" | TParent;
  /** What it starts with; `AudioMixer.setEffects` changes them. */
  readonly effects?: readonly BusEffect[];
}

/** @internal */
export interface BusLayout {
  /** By bus id. */
  readonly names: readonly string[];
  /** By bus id. A parent has a lower id; the master, bus 0, has itself. */
  readonly parents: readonly BusId[];
  readonly effects: readonly (readonly BusEffect[])[];
}

/** Kept apart, because `Buses` is also the list of names that documents use. */
const layouts = new WeakMap<object, BusLayout>();

/**
 * `defineBuses({ ui: {}, steps: { parent: "sfx" } })`. Adds to `master`, `music` and `sfx`, numbered in the order given.
 */
export function defineBuses<const TName extends string = never>(
  custom: Readonly<Record<TName, BusDef<NoInfer<TName>>>> = {} as Record<TName, never>,
): Buses<TName> {
  const defs: [string, BusDef][] = [
    ["master", {}],
    ["music", {}],
    ["sfx", {}],
    ...Object.entries<BusDef>(custom),
  ];
  // Bus ids are stored in u8 fields.
  if (defs.length > 256) throw new Error(`defineBuses: ${defs.length} buses, max 256`);
  const buses: Record<string, BusId> = {};
  const parents: BusId[] = [];
  for (const [name, { parent = "master" }] of defs) {
    if (name in buses) throw new Error(`defineBuses: bus "${name}" is defined twice`);
    const parentId = name === "master" ? (0 as BusId) : buses[parent];
    if (parentId === undefined) {
      throw new Error(`defineBuses: "${name}" feeds "${parent}", which is not defined before it`);
    }
    buses[name] = parents.length as BusId;
    parents.push(parentId);
  }
  layouts.set(buses, {
    names: defs.map(([name]) => name),
    parents,
    effects: defs.map(([, def]) => def.effects ?? []),
  });
  return buses as Buses<TName>;
}

/** @internal */
export function layoutOf(buses: Buses<string>): BusLayout {
  const layout = layouts.get(buses);
  if (!layout) throw new Error("[audio] audioPlugin({ buses }) needs the result of defineBuses()");
  return layout;
}

export const DEFAULT_BUSES = defineBuses();
