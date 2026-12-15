import {
  compileWfc,
  type WfcCountDef,
  type WfcDef,
  type WfcPathDef,
} from "@takten/procgen/tilemap";
import { EMPTY, formatCell, parseCell, readPattern, type TileSet } from "@takten/tilemap";

import { tilesOf } from "./cells";

export type Constraint = WfcCountDef | WfcPathDef;
export const SIDES = ["above", "right", "below", "left"] as const;
export type Side = (typeof SIDES)[number];

/** The tiles that the rules know, as files write them without flips. */
export function tilesIn(def: WfcDef, tileset: TileSet): readonly string[] {
  if (def.model !== "terrains") {
    return tilesOf((def.samples ?? []).flatMap((sample) => Array.from(readPattern(sample).cells)));
  }
  const { options } = compileWfc(def, tileset);
  return tilesOf("tiles" in options ? Object.keys(options.tiles).map(parseCell) : []);
}

/** What a file calls a tile: its name, or the tile itself. */
export const refOf = ({ names = {} }: Pick<WfcDef, "names">, tile: string): string =>
  Object.keys(names).find((name) => names[name] === tile) ?? tile;

export const isEmptyTile = (tile: string): boolean => tile === formatCell(EMPTY);

/** What a table of the file has for a tile. */
export const valueOf = <T>(
  def: WfcDef,
  table: Readonly<Record<string, T>> | undefined,
  tile: string,
): T | undefined => table?.[refOf(def, tile)] ?? table?.[tile];

type Path = WfcPathDef["path"];
const isList = (path: Path): path is readonly string[] => Array.isArray(path);

/** The open sides of each tile of a path. */
export const openSides = (path: Path): ReadonlyMap<string, readonly Side[]> =>
  new Map(isList(path) ? path.map((ref) => [ref, SIDES] as const) : Object.entries(path));

/** The tiles of a constraint. A file never has one without any. */
export const tilesOfConstraint = (constraint: Constraint): readonly string[] =>
  "count" in constraint ? constraint.count : [...openSides(constraint.path).keys()];

/** What a file cannot have: it is not finished yet. */
export function problemOfConstraint(constraint: Constraint): "noTiles" | "limits" | null {
  if (tilesOfConstraint(constraint).length === 0) return "noTiles";
  if (!("count" in constraint)) return null;
  const { min = 0, max = Infinity } = constraint;
  return min > max ? "limits" : null;
}

/** As short as the file format allows. */
export const pathOf = (open: ReadonlyMap<string, readonly Side[]>): Path =>
  [...open.values()].every((sides) => sides.length === SIDES.length)
    ? [...open.keys()]
    : Object.fromEntries(open);

/** The tiles that may stand at each edge; an edge without any is not limited. */
export const edgeLists = ({ edges }: WfcDef): Readonly<Record<Side, readonly string[]>> => {
  const at = (side: Side): readonly string[] =>
    edges === undefined ? [] : Array.isArray(edges) ? edges : ((edges as never)[side] ?? []);
  return { above: at("above"), right: at("right"), below: at("below"), left: at("left") };
};

/** Leaves out `undefined` and empty tables and lists, which files don't have. */
export function tidy(def: WfcDef): WfcDef {
  const isNothing = (value: unknown) =>
    value === undefined ||
    (typeof value === "object" && value !== null && Object.keys(value).length === 0);
  return Object.fromEntries(
    Object.entries(def).filter(([, value]) => !isNothing(value)),
  ) as unknown as WfcDef;
}

/** Two sides whose corner could have no tile, which a file cannot have. */
export function cornerProblem(
  lists: Readonly<Record<Side, readonly string[]>>,
): readonly [Side, Side] | null {
  for (const row of ["above", "below"] as const) {
    for (const column of ["left", "right"] as const) {
      const [a, b] = [lists[row], lists[column]];
      if (a.length > 0 && b.length > 0 && !a.some((ref) => b.includes(ref))) return [row, column];
    }
  }
  return null;
}

export function withEdges(def: WfcDef, lists: Readonly<Record<Side, readonly string[]>>): WfcDef {
  const [first, ...others] = SIDES.map((side) => lists[side].toSorted());
  const isOne = others.every((list) => list.join(" ") === first?.join(" "));
  const some = Object.fromEntries(
    SIDES.flatMap((s) => (lists[s].length > 0 ? [[s, lists[s]]] : [])),
  );
  return tidy({ ...def, edges: isOne ? lists.above : some });
}

/** The file with another word for each tile it names, or without the tile where `change` gives null. */
function withRefs(def: WfcDef, change: (ref: string) => string | null): WfcDef {
  const list = (refs: readonly string[]) => refs.flatMap((ref) => change(ref) ?? []);
  const table = <T>(values: Readonly<Record<string, T>>) =>
    Object.fromEntries(
      Object.entries(values).flatMap(([ref, value]) => {
        const next = change(ref);
        return next === null ? [] : [[next, value] as const];
      }),
    );
  const lists = edgeLists(def);
  const constraints = (def.constraints ?? []).flatMap((constraint): Constraint[] => {
    const next =
      "count" in constraint
        ? { ...constraint, count: list(constraint.count) }
        : {
            ...constraint,
            path: isList(constraint.path) ? list(constraint.path) : table(constraint.path),
          };
    return tilesOfConstraint(next).length > 0 ? [next] : [];
  });
  return withEdges(
    {
      ...def,
      symmetric: table(def.symmetric ?? {}),
      weights: table(def.weights ?? {}),
      onlyAtEdges: list(def.onlyAtEdges ?? []),
      constraints,
    },
    {
      above: list(lists.above),
      right: list(lists.right),
      below: list(lists.below),
      left: list(lists.left),
    },
  );
}

/** A table by tiles with the names that the file has for them. */
export const named = <T>(
  def: Pick<WfcDef, "names">,
  table: Readonly<Record<string, T>>,
): Readonly<Record<string, T>> =>
  Object.fromEntries(Object.entries(table).map(([tile, value]) => [refOf(def, tile), value]));

/** Whether a tile cannot have this name: another has it, or it reads like a tile. */
export function isNoName({ names = {} }: WfcDef, tile: string, name: string): boolean {
  return /^\d+:\d+,\d+/.test(name) || name === "." || (names[name] ?? tile) !== tile;
}

/** Gives a tile a name, or takes it away, everywhere in the file. */
export function withName(def: WfcDef, tile: string, name: string): WfcDef {
  const old = refOf(def, tile);
  const next = name === "" ? tile : name;
  const others = Object.entries(def.names ?? {}).filter(([, named]) => named !== tile);
  const names = Object.fromEntries(name === "" ? others : [...others, [name, tile]]);
  return tidy({
    ...withRefs(def, (ref) => (ref === old || ref === tile ? next : ref)),
    names,
  });
}

/** Without a sample, and without what the file says about tiles that only this one had. */
export function withoutSample(def: WfcDef, index: number): WfcDef {
  const samples = (def.samples ?? []).filter((_, i) => i !== index);
  const left = new Set(tilesOf(samples.flatMap((sample) => Array.from(readPattern(sample).cells))));
  const names = def.names ?? {};
  const kept = withRefs(def, (ref) => (left.has(names[ref] ?? ref) ? ref : null));
  const known = Object.entries(names).filter(([, tile]) => left.has(tile));
  return tidy({ ...kept, samples, names: Object.fromEntries(known) });
}
